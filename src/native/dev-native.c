#include <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/event.h>
#include <sys/file.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/proc.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <time.h>
#include <unistd.h>
#include <uuid/uuid.h>

#define PROCESS_COLUMNS 5
#define KNOWN_COLUMNS 5
#define PROCESS_READ_ATTEMPTS 8

typedef struct {
  uint32_t length;
  uuid_t uuid;
} __attribute__((packed)) VolumeUuidReply;

typedef struct {
  int fd;
  int32_t key;
} VnodeEntry;

typedef struct {
  int kq;
  VnodeEntry *entries;
  size_t count;
  size_t capacity;
} VnodeWatcher;

typedef struct {
  struct kinfo_proc *procs;
  size_t capacity;
  int *flock_fds;
  size_t flock_count;
  size_t flock_capacity;
  VnodeWatcher *watchers;
  size_t watcher_count;
  size_t watcher_capacity;
} NativeState;

static void close_vnode_watcher(VnodeWatcher *watcher) {
  if (watcher->entries != NULL) {
    for (size_t i = 0; i < watcher->count; i += 1) {
      if (watcher->entries[i].fd >= 0) close(watcher->entries[i].fd);
    }
    free(watcher->entries);
    watcher->entries = NULL;
  }
  watcher->count = 0;
  watcher->capacity = 0;
  if (watcher->kq >= 0) {
    close(watcher->kq);
    watcher->kq = -1;
  }
}

static void finalize_native_state(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  NativeState *state = (NativeState *)data;
  if (state != NULL) {
    for (size_t i = 0; i < state->flock_count; i += 1) {
      if (state->flock_fds[i] >= 0) close(state->flock_fds[i]);
    }
    free(state->flock_fds);
    for (size_t i = 0; i < state->watcher_count; i += 1) {
      close_vnode_watcher(&state->watchers[i]);
    }
    free(state->watchers);
    free(state->procs);
    free(state);
  }
}

static void format_errno(char *buffer, size_t size, const char *call, int code) {
  char errbuf[128];
  if (strerror_r(code, errbuf, sizeof errbuf) != 0)
    snprintf(errbuf, sizeof errbuf, "errno %d", code);
  snprintf(buffer, size, "%s: %s", call, errbuf);
}

static napi_value fail(napi_env env, const char *call, int code) {
  char message[256];
  format_errno(message, sizeof message, call, code);
  napi_throw_error(env, NULL, message);
  return NULL;
}

static napi_value reject(napi_env env, const char *message) {
  napi_throw_error(env, NULL, message);
  return NULL;
}

static bool double_to_int32_exact(double raw, int32_t *out) {
  if (!isfinite(raw) || trunc(raw) != raw || raw < (double)INT32_MIN || raw > (double)INT32_MAX)
    return false;
  *out = (int32_t)raw;
  return true;
}

static bool read_uint32_exact(napi_env env, napi_value value, uint32_t *out, const char *message) {
  double raw = 0.0;
  if (napi_get_value_double(env, value, &raw) != napi_ok || !isfinite(raw) || trunc(raw) != raw ||
      raw < 0.0 || raw > (double)UINT32_MAX) {
    reject(env, message);
    return false;
  }
  *out = (uint32_t)raw;
  return true;
}

static bool read_int32_exact(napi_env env, napi_value value, int32_t *out, const char *message) {
  double raw = 0.0;
  if (napi_get_value_double(env, value, &raw) != napi_ok || !double_to_int32_exact(raw, out)) {
    reject(env, message);
    return false;
  }
  return true;
}

#define REQUIRE(call)                                                          \
  do {                                                                         \
    if ((call) != napi_ok) return reject(env, "Node-API call failed: " #call); \
  } while (0)

static bool read_string(napi_env env, napi_value value, char *path, napi_value *failure) {
  size_t length = 0;
  *failure = NULL;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) {
    *failure = reject(env, "A path string is required");
    return false;
  }
  if (length >= PATH_MAX) {
    *failure = reject(env, "The path is too long");
    return false;
  }
  if (napi_get_value_string_utf8(env, value, path, PATH_MAX, &length) != napi_ok) {
    *failure = reject(env, "Cannot read the path string");
    return false;
  }
  if (memchr(path, '\0', length) != NULL) {
    *failure = reject(env, "The path contains a NUL byte");
    return false;
  }
  return true;
}

static bool read_path(napi_env env, napi_callback_info info, char *path, napi_value *failure) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    *failure = reject(env, "A path string is required");
    return false;
  }
  return read_string(env, argv[0], path, failure);
}

static napi_value text(napi_env env, const char *value) {
  napi_value result = NULL;
  if (napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result) != napi_ok)
    return reject(env, "Node-API call failed: napi_create_string_utf8");
  return result;
}

static napi_value make_observe_error(
    napi_env env, const char *kind, uint32_t index, const char *message) {
  napi_value object;
  napi_value kind_value = text(env, kind);
  if (kind_value == NULL) return NULL;
  napi_value index_value;
  REQUIRE(napi_create_uint32(env, index, &index_value));
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_set_named_property(env, object, "kind", kind_value));
  REQUIRE(napi_set_named_property(env, object, "index", index_value));
  if (message != NULL) {
    napi_value msg_value = text(env, message);
    if (msg_value == NULL) return NULL;
    REQUIRE(napi_set_named_property(env, object, "message", msg_value));
  }
  return object;
}

static napi_value make_observe_unavailable(
    napi_env env, uint32_t index, const char *call, int code) {
  char message[256];
  format_errno(message, sizeof message, call, code);
  return make_observe_error(env, "unavailable", index, message);
}

static napi_value make_verify_error(napi_env env, const char *kind, const char *target) {
  napi_value object;
  napi_value ok_value;
  napi_value kind_value = text(env, kind);
  if (kind_value == NULL) return NULL;
  napi_value target_value = text(env, target);
  if (target_value == NULL) return NULL;
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_get_boolean(env, false, &ok_value));
  REQUIRE(napi_set_named_property(env, object, "ok", ok_value));
  REQUIRE(napi_set_named_property(env, object, "kind", kind_value));
  REQUIRE(napi_set_named_property(env, object, "target", target_value));
  return object;
}

static napi_value observe_directories(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "A path array is required");
  bool is_array = false;
  REQUIRE(napi_is_array(env, argv[0], &is_array));
  if (!is_array) return reject(env, "A path array is required");
  uint32_t count = 0;
  REQUIRE(napi_get_array_length(env, argv[0], &count));
  napi_value results;
  REQUIRE(napi_create_array_with_length(env, count, &results));

  struct attrlist request;
  memset(&request, 0, sizeof request);
  request.bitmapcount = ATTR_BIT_MAP_COUNT;
  request.volattr = ATTR_VOL_INFO | ATTR_VOL_UUID;

  for (uint32_t index = 0; index < count; index += 1) {
    napi_value item;
    REQUIRE(napi_get_element(env, argv[0], index, &item));
    char path[PATH_MAX];
    napi_value failure;
    if (!read_string(env, item, path, &failure)) return failure;

    struct stat before;
    if (lstat(path, &before) != 0)
      return make_observe_unavailable(env, index, "lstat", errno);
    if (!S_ISDIR(before.st_mode))
      return make_observe_error(env, "not-directory", index, NULL);

    int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0)
      return make_observe_unavailable(env, index, "open", errno);

    struct stat opened;
    if (fstat(fd, &opened) != 0) {
      int code = errno;
      close(fd);
      return make_observe_unavailable(env, index, "fstat", code);
    }

    char resolved_before[PATH_MAX];
    if (fcntl(fd, F_GETPATH, resolved_before) != 0) {
      int code = errno;
      close(fd);
      return make_observe_unavailable(env, index, "fcntl", code);
    }
    if (strcmp(resolved_before, path) != 0) {
      close(fd);
      return make_observe_error(env, "noncanonical", index, NULL);
    }

    VolumeUuidReply reply;
    memset(&reply, 0, sizeof reply);
    if (fgetattrlist(fd, &request, &reply, sizeof reply, 0) != 0) {
      int code = errno;
      close(fd);
      return make_observe_unavailable(env, index, "fgetattrlist", code);
    }
    if (reply.length < sizeof reply) {
      close(fd);
      return make_observe_unavailable(env, index, "fgetattrlist", ENOTSUP);
    }

    struct stat after;
    if (lstat(path, &after) != 0) {
      int code = errno;
      close(fd);
      return make_observe_unavailable(env, index, "lstat", code);
    }
    if (!S_ISDIR(after.st_mode)) {
      close(fd);
      return make_observe_error(env, "not-directory", index, NULL);
    }

    char resolved_after[PATH_MAX];
    if (fcntl(fd, F_GETPATH, resolved_after) != 0) {
      int code = errno;
      close(fd);
      return make_observe_unavailable(env, index, "fcntl", code);
    }
    close(fd);

    if (before.st_dev != opened.st_dev || before.st_ino != opened.st_ino ||
        after.st_dev != opened.st_dev || after.st_ino != opened.st_ino ||
        strcmp(resolved_after, path) != 0) {
      return make_observe_error(env, "changed", index, NULL);
    }

    char device[32];
    char inode[32];
    char uuid[37];
    snprintf(device, sizeof device, "%llu", (unsigned long long)(uint64_t)opened.st_dev);
    snprintf(inode, sizeof inode, "%llu", (unsigned long long)opened.st_ino);
    uuid_unparse_upper(reply.uuid, uuid);

    napi_value tuple;
    napi_value device_text = text(env, device);
    if (device_text == NULL) return NULL;
    napi_value inode_text = text(env, inode);
    if (inode_text == NULL) return NULL;
    napi_value uuid_text = text(env, uuid);
    if (uuid_text == NULL) return NULL;
    REQUIRE(napi_create_array_with_length(env, 3, &tuple));
    REQUIRE(napi_set_element(env, tuple, 0, device_text));
    REQUIRE(napi_set_element(env, tuple, 1, inode_text));
    REQUIRE(napi_set_element(env, tuple, 2, uuid_text));
    REQUIRE(napi_set_element(env, results, index, tuple));
  }

  return results;
}

static bool check_sqlite_sidecars(
    napi_env env, const char *path, uid_t expected_uid, napi_value *error_out) {
  static const char *const suffixes[3] = {"-wal", "-shm", "-journal"};
  size_t path_len = strlen(path);
  for (size_t i = 0; i < 3; i += 1) {
    size_t suffix_len = strlen(suffixes[i]);
    if (path_len + suffix_len >= PATH_MAX) {
      *error_out = reject(env, "The SQLite companion path is too long");
      return false;
    }
    char sidecar[PATH_MAX];
    memcpy(sidecar, path, path_len);
    memcpy(sidecar + path_len, suffixes[i], suffix_len + 1);
    struct stat sidecar_stat;
    if (lstat(sidecar, &sidecar_stat) != 0) {
      if (errno == ENOENT) continue;
      *error_out = fail(env, "lstat", errno);
      return false;
    }
    if (!S_ISREG(sidecar_stat.st_mode) || sidecar_stat.st_uid != expected_uid ||
        (sidecar_stat.st_mode & 0077) != 0) {
      *error_out = make_verify_error(env, "sidecar-unsafe", sidecar);
      return false;
    }
  }
  return true;
}

static napi_value verify_sqlite_sidecars(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "A database path and expected uid are required");
  char path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], path, &failure)) return failure;
  uint32_t expected_uid_raw = 0;
  if (!read_uint32_exact(env, argv[1], &expected_uid_raw, "A valid unsigned integer uid is required"))
    return NULL;
  napi_value error_out = NULL;
  if (!check_sqlite_sidecars(env, path, (uid_t)expected_uid_raw, &error_out)) return error_out;
  napi_value null_val;
  REQUIRE(napi_get_null(env, &null_val));
  return null_val;
}

static napi_value verify_sqlite_files(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "Database path and uid are required");
  char path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], path, &failure)) return failure;
  uint32_t expected_uid_raw = 0;
  if (!read_uint32_exact(env, argv[1], &expected_uid_raw, "A valid unsigned integer uid is required"))
    return NULL;
  uid_t expected_uid = (uid_t)expected_uid_raw;

  if (argc >= 3) {
    napi_valuetype parent_type = napi_undefined;
    REQUIRE(napi_typeof(env, argv[2], &parent_type));
    if (parent_type != napi_undefined && parent_type != napi_null) {
      char parent_dir[PATH_MAX];
      if (!read_string(env, argv[2], parent_dir, &failure)) return failure;
      struct stat dir_stat;
      if (lstat(parent_dir, &dir_stat) != 0) {
        if (errno == ENOENT) return make_verify_error(env, "dir-missing", parent_dir);
        return fail(env, "lstat", errno);
      }
      if (!S_ISDIR(dir_stat.st_mode))
        return make_verify_error(env, "dir-unsafe", parent_dir);
      if (dir_stat.st_uid != expected_uid || (dir_stat.st_mode & 0077) != 0)
        return make_verify_error(env, "dir-not-private", parent_dir);
    }
  }

  struct stat db_stat;
  if (lstat(path, &db_stat) != 0) {
    if (errno == ENOENT) return make_verify_error(env, "missing", path);
    return fail(env, "lstat", errno);
  }
  if (!S_ISREG(db_stat.st_mode) || db_stat.st_nlink != 1)
    return make_verify_error(env, "file-unsafe", path);
  if (db_stat.st_uid != expected_uid || (db_stat.st_mode & 0077) != 0)
    return make_verify_error(env, "file-not-private", path);

  napi_value sidecar_error = NULL;
  if (!check_sqlite_sidecars(env, path, expected_uid, &sidecar_error)) return sidecar_error;

  char identity[80];
  snprintf(
      identity,
      sizeof identity,
      "%llu:%llu",
      (unsigned long long)(uint64_t)db_stat.st_dev,
      (unsigned long long)db_stat.st_ino);

  napi_value object;
  napi_value ok_value;
  napi_value identity_value = text(env, identity);
  if (identity_value == NULL) return NULL;
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_get_boolean(env, true, &ok_value));
  REQUIRE(napi_set_named_property(env, object, "ok", ok_value));
  REQUIRE(napi_set_named_property(env, object, "identity", identity_value));
  return object;
}

static napi_value filesystem(napi_env env, napi_callback_info info) {
  char path[PATH_MAX];
  napi_value failure;
  if (!read_path(env, info, path, &failure)) return failure;
  struct statfs fs;
  if (statfs(path, &fs) != 0) return fail(env, "statfs", errno);
  napi_value result;
  napi_value local;
  napi_value fstype_text = text(env, fs.f_fstypename);
  if (fstype_text == NULL) return NULL;
  napi_value mount_text = text(env, fs.f_mntonname);
  if (mount_text == NULL) return NULL;
  REQUIRE(napi_create_array_with_length(env, 3, &result));
  REQUIRE(napi_get_boolean(env, (fs.f_flags & MNT_LOCAL) != 0, &local));
  REQUIRE(napi_set_element(env, result, 0, fstype_text));
  REQUIRE(napi_set_element(env, result, 1, local));
  REQUIRE(napi_set_element(env, result, 2, mount_text));
  return result;
}

static napi_value rename_exclusive(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  char from[PATH_MAX];
  char to[PATH_MAX];
  napi_value failure;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "Source and destination path strings are required");
  if (!read_string(env, argv[0], from, &failure) || !read_string(env, argv[1], to, &failure))
    return failure;
  bool renamed = renamex_np(from, to, RENAME_EXCL) == 0;
  if (!renamed && errno != EEXIST) return fail(env, "renamex_np", errno);
  napi_value result;
  REQUIRE(napi_get_boolean(env, renamed, &result));
  return result;
}

static bool proc_buffer_target(size_t base, size_t *out) {
  size_t slack = base / 4;
  size_t pad = sizeof(struct kinfo_proc) * 32;
  if (base > SIZE_MAX - slack) return false;
  size_t grown = base + slack;
  if (grown > SIZE_MAX - pad) return false;
  *out = grown + pad;
  return true;
}

static bool ensure_proc_buffer(napi_env env, NativeState *state, size_t needed) {
  if (needed < sizeof(struct kinfo_proc)) needed = sizeof(struct kinfo_proc);
  if (needed <= state->capacity && state->procs != NULL) return true;
  struct kinfo_proc *grown = realloc(state->procs, needed);
  if (grown == NULL) {
    fail(env, "realloc", ENOMEM);
    return false;
  }
  state->procs = grown;
  state->capacity = needed;
  return true;
}

static bool read_proc_table(
    napi_env env, NativeState *state, const struct kinfo_proc **out_procs, size_t *out_count) {
  int mib[3] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
  if (state->capacity == 0 || state->procs == NULL) {
    size_t initial = 0;
    if (sysctl(mib, 3, NULL, &initial, NULL, 0) != 0) {
      fail(env, "sysctl size", errno);
      return false;
    }
    size_t target = 0;
    if (!proc_buffer_target(initial, &target)) {
      fail(env, "sysctl size", ENOMEM);
      return false;
    }
    if (!ensure_proc_buffer(env, state, target)) return false;
  }
  for (int attempt = 0; attempt < PROCESS_READ_ATTEMPTS; attempt += 1) {
    size_t size = state->capacity;
    if (sysctl(mib, 3, state->procs, &size, NULL, 0) == 0) {
      *out_procs = state->procs;
      *out_count = size / sizeof(struct kinfo_proc);
      return true;
    }
    if (errno != ENOMEM) {
      fail(env, "sysctl", errno);
      return false;
    }
    size_t needed = 0;
    if (sysctl(mib, 3, NULL, &needed, NULL, 0) != 0) {
      fail(env, "sysctl size", errno);
      return false;
    }
    size_t target = 0;
    if (!proc_buffer_target(needed, &target)) {
      fail(env, "sysctl size", ENOMEM);
      return false;
    }
    if (target <= state->capacity) {
      if (state->capacity > SIZE_MAX / 2) {
        fail(env, "sysctl size", ENOMEM);
        return false;
      }
      target = state->capacity * 2;
    }
    if (!ensure_proc_buffer(env, state, target)) return false;
  }
  fail(env, "sysctl", ENOMEM);
  return false;
}

static NativeState *get_state(napi_env env) {
  void *data = NULL;
  if (napi_get_instance_data(env, &data) != napi_ok || data == NULL) {
    reject(env, "Native addon state is unavailable");
    return NULL;
  }
  return (NativeState *)data;
}

static napi_value process_info(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "A process ID is required");
  int32_t pid = 0;
  if (!read_int32_exact(env, argv[0], &pid, "A positive process ID is required")) return NULL;
  if (pid <= 0) return reject(env, "A positive process ID is required");
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  struct kinfo_proc proc;
  size_t size = sizeof proc;
  if (sysctl(mib, 4, &proc, &size, NULL, 0) != 0) {
    if (errno == ESRCH) {
      napi_value null_value;
      REQUIRE(napi_get_null(env, &null_value));
      return null_value;
    }
    return fail(env, "sysctl", errno);
  }
  if (size < sizeof proc || proc.kp_proc.p_stat == SZOMB) {
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }
  napi_value buffer;
  napi_value array;
  double *out = NULL;
  if (napi_create_arraybuffer(env, PROCESS_COLUMNS * sizeof(double), (void **)&out, &buffer) !=
      napi_ok)
    return reject(env, "Node-API call failed: napi_create_arraybuffer");
  out[0] = proc.kp_proc.p_pid;
  out[1] = proc.kp_eproc.e_ppid;
  out[2] = proc.kp_eproc.e_pgid;
  out[3] = (double)proc.kp_proc.p_starttime.tv_sec;
  out[4] = proc.kp_proc.p_starttime.tv_usec;
  REQUIRE(napi_create_typedarray(env, napi_float64_array, PROCESS_COLUMNS, buffer, 0, &array));
  return array;
}

static napi_value process_table(napi_env env, napi_callback_info info) {
  (void)info;
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  const struct kinfo_proc *procs = NULL;
  size_t count = 0;
  if (!read_proc_table(env, state, &procs, &count)) return NULL;
  size_t live = 0;
  for (size_t index = 0; index < count; index += 1)
    if (procs[index].kp_proc.p_stat != SZOMB) live += 1;
  napi_value buffer;
  napi_value array;
  double *rows = NULL;
  if (napi_create_arraybuffer(
          env, live * PROCESS_COLUMNS * sizeof(double), (void **)&rows, &buffer) != napi_ok)
    return reject(env, "Node-API call failed: napi_create_arraybuffer");
  size_t row = 0;
  for (size_t index = 0; index < count; index += 1) {
    const struct kinfo_proc *item = &procs[index];
    if (item->kp_proc.p_stat == SZOMB) continue;
    double *out = rows + row * PROCESS_COLUMNS;
    out[0] = item->kp_proc.p_pid;
    out[1] = item->kp_eproc.e_ppid;
    out[2] = item->kp_eproc.e_pgid;
    out[3] = (double)item->kp_proc.p_starttime.tv_sec;
    out[4] = item->kp_proc.p_starttime.tv_usec;
    row += 1;
  }
  REQUIRE(napi_create_typedarray(
      env, napi_float64_array, live * PROCESS_COLUMNS, buffer, 0, &array));
  return array;
}

typedef struct {
  int32_t pid;
  size_t index;
  bool occupied;
} PidSlot;

static size_t pid_hash(int32_t pid) {
  uint32_t x = (uint32_t)pid;
  x = ((x >> 16) ^ x) * 0x45d9f3bu;
  x = ((x >> 16) ^ x) * 0x45d9f3bu;
  x = (x >> 16) ^ x;
  return (size_t)x;
}

static bool pid_map_find(const PidSlot *slots, size_t mask, int32_t pid, size_t *out_index) {
  size_t slot = pid_hash(pid) & mask;
  while (slots[slot].occupied) {
    if (slots[slot].pid == pid) {
      *out_index = slots[slot].index;
      return true;
    }
    slot = (slot + 1) & mask;
  }
  return false;
}

static bool pid_map_insert_if_absent(PidSlot *slots, size_t mask, int32_t pid, size_t index) {
  size_t slot = pid_hash(pid) & mask;
  while (slots[slot].occupied) {
    if (slots[slot].pid == pid) return false;
    slot = (slot + 1) & mask;
  }
  slots[slot].occupied = true;
  slots[slot].pid = pid;
  slots[slot].index = index;
  return true;
}

static napi_value owned_process_family(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4)
    return reject(env, "Process family arguments are required");

  int32_t target_pid = 0;
  if (!read_int32_exact(env, argv[0], &target_pid, "A numeric process ID is required")) return NULL;

  bool has_root = false;
  int32_t root_pid = 0;
  int32_t root_group = 0;
  double root_sec = 0;
  double root_usec = 0;
  bool root_has_birth = false;
  napi_valuetype root_type = napi_undefined;
  REQUIRE(napi_typeof(env, argv[1], &root_type));
  if (root_type != napi_null && root_type != napi_undefined) {
    napi_typedarray_type array_type;
    size_t root_len = 0;
    void *root_ptr = NULL;
    if (napi_get_typedarray_info(env, argv[1], &array_type, &root_len, &root_ptr, NULL, NULL) !=
            napi_ok ||
        array_type != napi_float64_array || root_len < KNOWN_COLUMNS)
      return reject(env, "Root process description must be a 5-element Float64Array");
    const double *root_vals = (const double *)root_ptr;
    if (!double_to_int32_exact(root_vals[0], &root_pid) ||
        !double_to_int32_exact(root_vals[1], &root_group))
      return reject(env, "Root process ID and group must be valid 32-bit integers");
    has_root = true;
    root_sec = root_vals[2];
    root_usec = root_vals[3];
    root_has_birth = root_vals[4] != 0.0;
  }

  bool root_exited = false;
  if (napi_get_value_bool(env, argv[2], &root_exited) != napi_ok)
    return reject(env, "A boolean rootExited flag is required");

  napi_typedarray_type known_type;
  size_t known_len = 0;
  void *known_ptr = NULL;
  if (napi_get_typedarray_info(env, argv[3], &known_type, &known_len, &known_ptr, NULL, NULL) !=
          napi_ok ||
      known_type != napi_float64_array || (known_len % KNOWN_COLUMNS) != 0)
    return reject(env, "Known processes must be a Float64Array of 5-element rows");
  const double *known = (const double *)known_ptr;
  size_t known_count = known_len / KNOWN_COLUMNS;
  for (size_t k = 0; k < known_count; k += 1) {
    const double *row = known + k * KNOWN_COLUMNS;
    int32_t checked_pid = 0;
    int32_t checked_group = 0;
    if (!double_to_int32_exact(row[0], &checked_pid) ||
        !double_to_int32_exact(row[1], &checked_group))
      return reject(env, "Known process IDs and groups must be valid 32-bit integers");
  }

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  const struct kinfo_proc *procs = NULL;
  size_t raw_count = 0;
  if (!read_proc_table(env, state, &procs, &raw_count)) return NULL;

  if (raw_count > SIZE_MAX / 4 - 1) return fail(env, "malloc", ENOMEM);
  size_t table_size = 64;
  while (table_size < (raw_count + 1) * 2) table_size *= 2;
  size_t mask = table_size - 1;

  size_t *live_indices = malloc((raw_count > 0 ? raw_count : 1) * sizeof(size_t));
  PidSlot *pid_map = calloc(table_size, sizeof(PidSlot));
  if (live_indices == NULL || pid_map == NULL) {
    free(live_indices);
    free(pid_map);
    return fail(env, "malloc", ENOMEM);
  }

  size_t live_count = 0;
  for (size_t i = 0; i < raw_count; i += 1) {
    if (procs[i].kp_proc.p_stat == SZOMB) continue;
    int32_t pid = procs[i].kp_proc.p_pid;
    if (pid_map_insert_if_absent(pid_map, mask, pid, live_count)) {
      live_indices[live_count] = i;
      live_count += 1;
    }
  }

  if (has_root) {
    size_t root_live_idx = 0;
    if (pid_map_find(pid_map, mask, root_pid, &root_live_idx)) {
      const struct kinfo_proc *cur = &procs[live_indices[root_live_idx]];
      bool reused = !root_has_birth
                        ? root_exited
                        : ((double)cur->kp_proc.p_starttime.tv_sec != root_sec ||
                           (double)cur->kp_proc.p_starttime.tv_usec != root_usec);
      if (reused) {
        free(live_indices);
        free(pid_map);
        napi_value null_value;
        REQUIRE(napi_get_null(env, &null_value));
        return null_value;
      }
    }
  }

  uint8_t *marks = calloc(live_count > 0 ? live_count : 1, sizeof(uint8_t));
  size_t *queue = malloc((live_count > 0 ? live_count : 1) * sizeof(size_t));
  if (marks == NULL || queue == NULL) {
    free(live_indices);
    free(pid_map);
    free(marks);
    free(queue);
    return fail(env, "malloc", ENOMEM);
  }

  bool has_remembered = has_root;
  int32_t rem_pid = root_pid;
  int32_t rem_group = root_group;
  double rem_sec = root_sec;
  double rem_usec = root_usec;
  bool rem_has_birth = root_has_birth;

  for (size_t k = 0; k < known_count; k += 1) {
    const double *row = known + k * KNOWN_COLUMNS;
    int32_t k_pid = (int32_t)row[0];
    int32_t k_group = (int32_t)row[1];
    double k_sec = row[2];
    double k_usec = row[3];
    bool k_has_birth = row[4] != 0.0;
    if (!has_remembered && k_pid == target_pid) {
      has_remembered = true;
      rem_pid = k_pid;
      rem_group = k_group;
      rem_sec = k_sec;
      rem_usec = k_usec;
      rem_has_birth = k_has_birth;
    }
    size_t idx = 0;
    if (pid_map_find(pid_map, mask, k_pid, &idx)) {
      const struct kinfo_proc *cur = &procs[live_indices[idx]];
      if (k_has_birth && (double)cur->kp_proc.p_starttime.tv_sec == k_sec &&
          (double)cur->kp_proc.p_starttime.tv_usec == k_usec) {
        marks[idx] = 1;
      } else {
        marks[idx] = 2;
      }
    }
  }

  size_t current_root_idx = 0;
  bool has_current_root = pid_map_find(pid_map, mask, target_pid, &current_root_idx);
  bool root_matches = false;
  if (has_current_root) {
    const struct kinfo_proc *cur = &procs[live_indices[current_root_idx]];
    if (!has_remembered) {
      root_matches = true;
    } else if (rem_has_birth) {
      root_matches = rem_pid == target_pid &&
                     (double)cur->kp_proc.p_starttime.tv_sec == rem_sec &&
                     (double)cur->kp_proc.p_starttime.tv_usec == rem_usec;
    } else {
      root_matches = true;
    }
  }

  bool has_group = false;
  int32_t group_id = 0;
  if (root_matches) {
    if (marks[current_root_idx] != 2) marks[current_root_idx] = 1;
    has_group = true;
    group_id = procs[live_indices[current_root_idx]].kp_eproc.e_pgid;
  } else if (!has_current_root && has_remembered && rem_has_birth) {
    has_group = true;
    group_id = rem_group;
  }

  if (has_group) {
    for (size_t i = 0; i < live_count; i += 1) {
      if (marks[i] == 0 && procs[live_indices[i]].kp_eproc.e_pgid == group_id) marks[i] = 1;
    }
  }

  size_t q_head = 0;
  size_t q_tail = 0;
  for (size_t i = 0; i < live_count; i += 1) {
    if (marks[i] == 1) queue[q_tail++] = i;
  }

  while (q_head < q_tail) {
    size_t parent_idx = queue[q_head++];
    int32_t parent_pid = procs[live_indices[parent_idx]].kp_proc.p_pid;
    for (size_t i = 0; i < live_count; i += 1) {
      if (marks[i] == 0 && procs[live_indices[i]].kp_eproc.e_ppid == parent_pid) {
        marks[i] = 1;
        queue[q_tail++] = i;
      }
    }
  }

  size_t selected_count = 0;
  for (size_t i = 0; i < live_count; i += 1) {
    if (marks[i] == 1) selected_count += 1;
  }

  napi_value buffer;
  napi_value array;
  double *out_rows = NULL;
  if (napi_create_arraybuffer(
          env, selected_count * PROCESS_COLUMNS * sizeof(double), (void **)&out_rows, &buffer) !=
      napi_ok) {
    free(live_indices);
    free(pid_map);
    free(marks);
    free(queue);
    return reject(env, "Node-API call failed: napi_create_arraybuffer");
  }

  size_t out_row = 0;
  for (size_t i = 0; i < live_count; i += 1) {
    if (marks[i] != 1) continue;
    const struct kinfo_proc *item = &procs[live_indices[i]];
    double *out = out_rows + out_row * PROCESS_COLUMNS;
    out[0] = item->kp_proc.p_pid;
    out[1] = item->kp_eproc.e_ppid;
    out[2] = item->kp_eproc.e_pgid;
    out[3] = (double)item->kp_proc.p_starttime.tv_sec;
    out[4] = item->kp_proc.p_starttime.tv_usec;
    out_row += 1;
  }

  free(live_indices);
  free(pid_map);
  free(marks);
  free(queue);

  REQUIRE(napi_create_typedarray(
      env, napi_float64_array, selected_count * PROCESS_COLUMNS, buffer, 0, &array));
  return array;
}

typedef struct {
  uint8_t kind;
  double size;
  int err;
} WorktreeFileResult;

static bool is_safe_relative_path(const char *path, size_t len) {
  if (len == 0 || path[0] == '/') return false;
  size_t segment_start = 0;
  for (size_t i = 0; i <= len; i += 1) {
    if (i == len || path[i] == '/') {
      size_t segment_len = i - segment_start;
      if (segment_len == 2 && path[segment_start] == '.' && path[segment_start + 1] == '.')
        return false;
      segment_start = i + 1;
    }
  }
  return true;
}

static void inspect_one_worktree_file(
    int dirfd,
    uint64_t expected_dev,
    bool check_hardlinks,
    const char *rel_path,
    WorktreeFileResult *out) {
  struct stat st;
  if (fstatat(dirfd, rel_path, &st, AT_SYMLINK_NOFOLLOW) != 0) {
    out->kind = errno == ENOENT ? 2 : 3;
    out->size = 0.0;
    out->err = errno;
    return;
  }
  if ((uint64_t)st.st_dev != expected_dev) {
    out->kind = 4;
    out->size = 0.0;
    out->err = 0;
    return;
  }
  out->size = (double)st.st_size;
  out->err = 0;
  if (S_ISLNK(st.st_mode)) {
    out->kind = 1;
    return;
  }
  if (S_ISREG(st.st_mode)) {
    out->kind = (check_hardlinks && st.st_nlink != 1) ? 5 : 0;
    return;
  }
  out->kind = 6;
}

static napi_value inspect_worktree_files(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4)
    return reject(env, "Worktree root, device, paths and hardlink flag are required");
  char root_path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], root_path, &failure)) return failure;
  size_t dev_len = 0;
  if (napi_get_value_string_utf8(env, argv[1], NULL, 0, &dev_len) != napi_ok || dev_len == 0 ||
      dev_len >= 32)
    return reject(env, "A numeric device string is required");
  char dev_str[32];
  size_t dev_written = 0;
  if (napi_get_value_string_utf8(env, argv[1], dev_str, sizeof dev_str, &dev_written) != napi_ok ||
      dev_written != dev_len)
    return reject(env, "A numeric device string is required");
  for (size_t i = 0; i < dev_written; i += 1) {
    if (dev_str[i] < '0' || dev_str[i] > '9')
      return reject(env, "A numeric device string is required");
  }
  char *dev_end = NULL;
  errno = 0;
  unsigned long long dev_val = strtoull(dev_str, &dev_end, 10);
  if (errno != 0 || dev_end == NULL || *dev_end != '\0')
    return reject(env, "A numeric device string is required");
  uint64_t expected_dev = (uint64_t)dev_val;

  bool is_array = false;
  REQUIRE(napi_is_array(env, argv[2], &is_array));
  if (!is_array) return reject(env, "A path array is required");
  uint32_t count = 0;
  REQUIRE(napi_get_array_length(env, argv[2], &count));

  bool check_hardlinks = false;
  if (napi_get_value_bool(env, argv[3], &check_hardlinks) != napi_ok)
    return reject(env, "A boolean checkHardlinks flag is required");

  if (count == 0) {
    napi_value empty_buf;
    napi_value empty_arr;
    void *empty_ptr = NULL;
    REQUIRE(napi_create_arraybuffer(env, 0, &empty_ptr, &empty_buf));
    REQUIRE(napi_create_typedarray(env, napi_float64_array, 0, empty_buf, 0, &empty_arr));
    return empty_arr;
  }

  int dirfd = open(root_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dirfd < 0) return fail(env, "open", errno);

  size_t path_buf_cap = (size_t)count * 64 + 256;
  char *path_buf = malloc(path_buf_cap);
  size_t *offsets = malloc((size_t)count * sizeof(size_t));
  WorktreeFileResult *results = calloc((size_t)count, sizeof(WorktreeFileResult));
  napi_value err_return = NULL;
  if (path_buf == NULL || offsets == NULL || results == NULL) {
    err_return = fail(env, "malloc", ENOMEM);
    goto cleanup;
  }

  size_t path_buf_used = 0;
  for (uint32_t i = 0; i < count; i += 1) {
    napi_value item;
    if (napi_get_element(env, argv[2], i, &item) != napi_ok) {
      err_return = reject(env, "Node-API call failed: napi_get_element");
      goto cleanup;
    }
    size_t len = 0;
    if (napi_get_value_string_utf8(env, item, NULL, 0, &len) != napi_ok || len == 0 ||
        len >= PATH_MAX) {
      err_return = reject(env, "A valid relative path string is required");
      goto cleanup;
    }
    if (path_buf_used + len + 1 > path_buf_cap) {
      size_t next_cap = path_buf_cap;
      while (next_cap < path_buf_used + len + 1) {
        if (next_cap > SIZE_MAX / 2) {
          err_return = fail(env, "realloc", ENOMEM);
          goto cleanup;
        }
        next_cap *= 2;
      }
      char *grown = realloc(path_buf, next_cap);
      if (grown == NULL) {
        err_return = fail(env, "realloc", ENOMEM);
        goto cleanup;
      }
      path_buf = grown;
      path_buf_cap = next_cap;
    }
    offsets[i] = path_buf_used;
    size_t written = 0;
    if (napi_get_value_string_utf8(env, item, path_buf + path_buf_used, len + 1, &written) !=
            napi_ok ||
        written != len || memchr(path_buf + path_buf_used, '\0', written) != NULL ||
        !is_safe_relative_path(path_buf + path_buf_used, written)) {
      err_return = reject(env, "A valid relative path string is required");
      goto cleanup;
    }
    path_buf_used += written + 1;
  }

  if (count >= 64) {
    dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    dispatch_apply((size_t)count, queue, ^(size_t idx) {
      inspect_one_worktree_file(
          dirfd, expected_dev, check_hardlinks, path_buf + offsets[idx], &results[idx]);
    });
  } else {
    for (uint32_t i = 0; i < count; i += 1) {
      inspect_one_worktree_file(
          dirfd, expected_dev, check_hardlinks, path_buf + offsets[i], &results[i]);
    }
  }
  close(dirfd);
  dirfd = -1;
  free(path_buf);
  path_buf = NULL;
  free(offsets);
  offsets = NULL;

  napi_value buffer;
  napi_value array;
  double *out = NULL;
  if (napi_create_arraybuffer(env, (size_t)count * 3 * sizeof(double), (void **)&out, &buffer) !=
      napi_ok) {
    err_return = reject(env, "Node-API call failed: napi_create_arraybuffer");
    goto cleanup;
  }
  for (uint32_t i = 0; i < count; i += 1) {
    out[(size_t)i * 3] = (double)results[i].kind;
    out[(size_t)i * 3 + 1] = results[i].size;
    out[(size_t)i * 3 + 2] = (double)results[i].err;
  }
  free(results);
  results = NULL;
  REQUIRE(napi_create_typedarray(env, napi_float64_array, (size_t)count * 3, buffer, 0, &array));
  return array;

cleanup:
  if (dirfd >= 0) close(dirfd);
  free(path_buf);
  free(offsets);
  free(results);
  return err_return;
}

static uint64_t monotonic_ns(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static napi_value make_flock_error(napi_env env, const char *kind) {
  napi_value object;
  napi_value ok_value;
  napi_value kind_value = text(env, kind);
  if (kind_value == NULL) return NULL;
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_get_boolean(env, false, &ok_value));
  REQUIRE(napi_set_named_property(env, object, "ok", ok_value));
  REQUIRE(napi_set_named_property(env, object, "kind", kind_value));
  return object;
}

static bool state_track_flock_fd(napi_env env, NativeState *state, int fd) {
  if (state->flock_count == state->flock_capacity) {
    size_t next_cap = state->flock_capacity == 0 ? 16 : state->flock_capacity * 2;
    if (next_cap < state->flock_capacity || next_cap > SIZE_MAX / sizeof(int)) {
      fail(env, "realloc", ENOMEM);
      return false;
    }
    int *grown = realloc(state->flock_fds, next_cap * sizeof(int));
    if (grown == NULL) {
      fail(env, "realloc", ENOMEM);
      return false;
    }
    state->flock_fds = grown;
    state->flock_capacity = next_cap;
  }
  state->flock_fds[state->flock_count] = fd;
  state->flock_count += 1;
  return true;
}

static bool state_untrack_flock_fd(NativeState *state, int fd) {
  for (size_t i = 0; i < state->flock_count; i += 1) {
    if (state->flock_fds[i] == fd) {
      state->flock_count -= 1;
      state->flock_fds[i] = state->flock_fds[state->flock_count];
      return true;
    }
  }
  return false;
}

static napi_value flock_acquire(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4)
    return reject(env, "Lock path, shared flag, waitMs and create flag are required");
  char path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], path, &failure)) return failure;
  bool shared = false;
  if (napi_get_value_bool(env, argv[1], &shared) != napi_ok)
    return reject(env, "A boolean shared flag is required");
  uint32_t wait_ms = 0;
  if (!read_uint32_exact(env, argv[2], &wait_ms, "A non-negative integer waitMs is required"))
    return NULL;
  bool create = false;
  if (napi_get_value_bool(env, argv[3], &create) != napi_ok)
    return reject(env, "A boolean create flag is required");

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;

  uint64_t deadline = wait_ms > 0 ? monotonic_ns() + (uint64_t)wait_ms * 1000000ULL : 0;
  int lock_op = (shared ? LOCK_SH : LOCK_EX) | LOCK_NB;

  for (int race = 0; race < 8; race += 1) {
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | (create ? O_CREAT : 0), 0600);
    if (fd < 0) {
      if (errno == ENOENT) return make_flock_error(env, "missing");
      if (errno == ELOOP || errno == EISDIR) return make_flock_error(env, "unsafe");
      return fail(env, "open", errno);
    }
    struct stat st;
    if (fstat(fd, &st) != 0) {
      int code = errno;
      close(fd);
      return fail(env, "fstat", code);
    }
    if (!S_ISREG(st.st_mode)) {
      close(fd);
      return make_flock_error(env, "unsafe");
    }
    for (;;) {
      if (flock(fd, lock_op) == 0) break;
      if (errno == EINTR) continue;
      if (errno != EWOULDBLOCK) {
        int code = errno;
        close(fd);
        return fail(env, "flock", code);
      }
      if (wait_ms == 0) {
        close(fd);
        return make_flock_error(env, "busy");
      }
      uint64_t now = monotonic_ns();
      if (now >= deadline) {
        close(fd);
        return make_flock_error(env, "busy");
      }
      uint64_t remaining = deadline - now;
      uint64_t step_ns = remaining < 2000000ULL ? remaining : 2000000ULL;
      struct timespec delay;
      delay.tv_sec = (time_t)(step_ns / 1000000000ULL);
      delay.tv_nsec = (long)(step_ns % 1000000000ULL);
      nanosleep(&delay, NULL);
    }

    if (fstat(fd, &st) != 0) {
      int code = errno;
      close(fd);
      return fail(env, "fstat", code);
    }
    struct stat current;
    if (lstat(path, &current) != 0) {
      int code = errno;
      close(fd);
      if (code == ENOENT) {
        if (create && race + 1 < 8) continue;
        return make_flock_error(env, "missing");
      }
      return fail(env, "lstat", code);
    }
    if (!S_ISREG(st.st_mode) || !S_ISREG(current.st_mode) || current.st_dev != st.st_dev ||
        current.st_ino != st.st_ino || current.st_uid != st.st_uid ||
        (current.st_mode & 07777) != (st.st_mode & 07777) || current.st_nlink != st.st_nlink) {
      close(fd);
      if (create && race + 1 < 8) continue;
      return make_flock_error(env, "unsafe");
    }

    char dev_str[32];
    char ino_str[32];
    snprintf(dev_str, sizeof dev_str, "%llu", (unsigned long long)(uint64_t)st.st_dev);
    snprintf(ino_str, sizeof ino_str, "%llu", (unsigned long long)st.st_ino);

    napi_value object = NULL;
    napi_value ok_val = NULL;
    napi_value fd_val = NULL;
    napi_value dev_val = NULL;
    napi_value ino_val = NULL;
    napi_value uid_val = NULL;
    napi_value mode_val = NULL;
    napi_value nlink_val = NULL;
    if (napi_create_object(env, &object) != napi_ok ||
        napi_get_boolean(env, true, &ok_val) != napi_ok ||
        napi_create_int32(env, fd, &fd_val) != napi_ok ||
        napi_create_string_utf8(env, dev_str, NAPI_AUTO_LENGTH, &dev_val) != napi_ok ||
        napi_create_string_utf8(env, ino_str, NAPI_AUTO_LENGTH, &ino_val) != napi_ok ||
        napi_create_uint32(env, (uint32_t)st.st_uid, &uid_val) != napi_ok ||
        napi_create_uint32(env, (uint32_t)(st.st_mode & 07777), &mode_val) != napi_ok ||
        napi_create_uint32(env, (uint32_t)st.st_nlink, &nlink_val) != napi_ok ||
        napi_set_named_property(env, object, "ok", ok_val) != napi_ok ||
        napi_set_named_property(env, object, "fd", fd_val) != napi_ok ||
        napi_set_named_property(env, object, "dev", dev_val) != napi_ok ||
        napi_set_named_property(env, object, "ino", ino_val) != napi_ok ||
        napi_set_named_property(env, object, "uid", uid_val) != napi_ok ||
        napi_set_named_property(env, object, "mode", mode_val) != napi_ok ||
        napi_set_named_property(env, object, "nlink", nlink_val) != napi_ok) {
      close(fd);
      return reject(env, "Node-API call failed while building flock result");
    }
    if (!state_track_flock_fd(env, state, fd)) {
      close(fd);
      return NULL;
    }
    return object;
  }
  return make_flock_error(env, "unsafe");
}

static napi_value flock_release(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "A lock file descriptor is required");
  int32_t fd = -1;
  if (!read_int32_exact(env, argv[0], &fd, "A non-negative file descriptor is required"))
    return NULL;
  if (fd < 0) return reject(env, "A non-negative file descriptor is required");
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  if (!state_untrack_flock_fd(state, fd))
    return reject(env, "Lock file descriptor is not held by this runtime");
  if (close(fd) != 0) return fail(env, "close", errno);
  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  return undef;
}

static napi_value flock_probe(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "Lock path and shared flag are required");
  char path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], path, &failure)) return failure;
  bool shared = false;
  if (napi_get_value_bool(env, argv[1], &shared) != napi_ok)
    return reject(env, "A boolean shared flag is required");

  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (fd < 0) {
    if (errno == ENOENT) return text(env, "missing");
    if (errno == ELOOP || errno == EISDIR) return text(env, "unsafe");
    return fail(env, "open", errno);
  }
  struct stat st;
  if (fstat(fd, &st) != 0) {
    int code = errno;
    close(fd);
    return fail(env, "fstat", code);
  }
  if (st.st_nlink == 0) {
    close(fd);
    return text(env, "missing");
  }
  if (!S_ISREG(st.st_mode) || st.st_nlink > 1 || st.st_uid != geteuid() ||
      (st.st_mode & 0077) != 0) {
    close(fd);
    return text(env, "unsafe");
  }
  int lock_op = (shared ? LOCK_SH : LOCK_EX) | LOCK_NB;
  for (;;) {
    if (flock(fd, lock_op) == 0) {
      close(fd);
      return text(env, "free");
    }
    if (errno == EINTR) continue;
    if (errno == EWOULDBLOCK) {
      close(fd);
      return text(env, "held");
    }
    int code = errno;
    close(fd);
    return fail(env, "flock", code);
  }
}

static VnodeWatcher *find_watcher(napi_env env, NativeState *state, int32_t id) {
  if (id < 0 || (size_t)id >= state->watcher_count || state->watchers[id].kq < 0) {
    reject(env, "Invalid vnode watcher handle");
    return NULL;
  }
  return &state->watchers[id];
}

static napi_value vnode_watcher_create(napi_env env, napi_callback_info info) {
  (void)info;
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  int kq = kqueue();
  if (kq < 0) return fail(env, "kqueue", errno);
  if (fcntl(kq, F_SETFD, FD_CLOEXEC) != 0) {
    int code = errno;
    close(kq);
    return fail(env, "fcntl", code);
  }
  size_t slot = state->watcher_count;
  for (size_t i = 0; i < state->watcher_count; i += 1) {
    if (state->watchers[i].kq < 0) {
      slot = i;
      break;
    }
  }
  if (slot > (size_t)INT32_MAX) {
    close(kq);
    return reject(env, "Too many vnode watchers");
  }
  if (slot == state->watcher_count) {
    if (state->watcher_count == state->watcher_capacity) {
      size_t next_cap = state->watcher_capacity == 0 ? 8 : state->watcher_capacity * 2;
      if (next_cap < state->watcher_capacity || next_cap > SIZE_MAX / sizeof(VnodeWatcher)) {
        close(kq);
        return fail(env, "realloc", ENOMEM);
      }
      VnodeWatcher *grown = realloc(state->watchers, next_cap * sizeof(VnodeWatcher));
      if (grown == NULL) {
        close(kq);
        return fail(env, "realloc", ENOMEM);
      }
      state->watchers = grown;
      state->watcher_capacity = next_cap;
    }
    state->watcher_count += 1;
  }
  state->watchers[slot].kq = kq;
  state->watchers[slot].entries = NULL;
  state->watchers[slot].count = 0;
  state->watchers[slot].capacity = 0;
  napi_value id_value = NULL;
  if (napi_create_int32(env, (int32_t)slot, &id_value) != napi_ok) {
    close_vnode_watcher(&state->watchers[slot]);
    return reject(env, "Node-API call failed: napi_create_int32");
  }
  return id_value;
}

static napi_value vnode_watcher_watch(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4)
    return reject(env, "Watcher id, key, path and isDir flag are required");
  int32_t id = -1;
  if (!read_int32_exact(env, argv[0], &id, "A valid watcher id is required")) return NULL;
  int32_t key = 0;
  if (!read_int32_exact(env, argv[1], &key, "A valid watch key is required")) return NULL;
  char path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[2], path, &failure)) return failure;
  bool is_dir = false;
  if (napi_get_value_bool(env, argv[3], &is_dir) != napi_ok)
    return reject(env, "A boolean isDir flag is required");

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  VnodeWatcher *watcher = find_watcher(env, state, id);
  if (watcher == NULL) return NULL;

  int fd = open(path, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) {
    napi_value result;
    REQUIRE(napi_get_boolean(env, false, &result));
    return result;
  }
  uint32_t fflags = is_dir
                        ? (uint32_t)(NOTE_WRITE | NOTE_DELETE | NOTE_RENAME | NOTE_ATTRIB | NOTE_REVOKE)
                        : (uint32_t)(NOTE_DELETE | NOTE_RENAME | NOTE_ATTRIB | NOTE_LINK | NOTE_REVOKE);
  struct kevent change;
  EV_SET(&change, (uintptr_t)fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0,
         (void *)(uintptr_t)(uint32_t)key);
  int registered = -1;
  do {
    registered = kevent(watcher->kq, &change, 1, NULL, 0, NULL);
  } while (registered != 0 && errno == EINTR);
  if (registered != 0) {
    close(fd);
    napi_value result;
    REQUIRE(napi_get_boolean(env, false, &result));
    return result;
  }
  if (watcher->count == watcher->capacity) {
    size_t next_cap = watcher->capacity == 0 ? 16 : watcher->capacity * 2;
    if (next_cap < watcher->capacity || next_cap > SIZE_MAX / sizeof(VnodeEntry)) {
      close(fd);
      return fail(env, "realloc", ENOMEM);
    }
    VnodeEntry *grown = realloc(watcher->entries, next_cap * sizeof(VnodeEntry));
    if (grown == NULL) {
      close(fd);
      return fail(env, "realloc", ENOMEM);
    }
    watcher->entries = grown;
    watcher->capacity = next_cap;
  }
  watcher->entries[watcher->count].fd = fd;
  watcher->entries[watcher->count].key = key;
  watcher->count += 1;
  napi_value result;
  REQUIRE(napi_get_boolean(env, true, &result));
  return result;
}

static napi_value vnode_watcher_unwatch(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "Watcher id and key are required");
  int32_t id = -1;
  if (!read_int32_exact(env, argv[0], &id, "A valid watcher id is required")) return NULL;
  int32_t key = 0;
  if (!read_int32_exact(env, argv[1], &key, "A valid watch key is required")) return NULL;
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  VnodeWatcher *watcher = find_watcher(env, state, id);
  if (watcher == NULL) return NULL;
  size_t write_idx = 0;
  for (size_t i = 0; i < watcher->count; i += 1) {
    if (watcher->entries[i].key == key) {
      if (watcher->entries[i].fd >= 0) close(watcher->entries[i].fd);
    } else {
      watcher->entries[write_idx] = watcher->entries[i];
      write_idx += 1;
    }
  }
  watcher->count = write_idx;
  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  return undef;
}

static napi_value vnode_watcher_poll(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "Watcher id is required");
  int32_t id = -1;
  if (!read_int32_exact(env, argv[0], &id, "A valid watcher id is required")) return NULL;
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  VnodeWatcher *watcher = find_watcher(env, state, id);
  if (watcher == NULL) return NULL;

  struct timespec zero = {0, 0};
  struct kevent events[64];
  int32_t keys_stack[64];
  int32_t *keys = keys_stack;
  size_t key_count = 0;
  size_t key_cap = 64;
  bool heap_keys = false;

  for (;;) {
    int ready = kevent(watcher->kq, NULL, 0, events, 64, &zero);
    if (ready < 0) {
      if (errno == EINTR) continue;
      int code = errno;
      if (heap_keys) free(keys);
      return fail(env, "kevent", code);
    }
    if (ready == 0) break;
    for (int i = 0; i < ready; i += 1) {
      int32_t key = (int32_t)(uint32_t)(uintptr_t)events[i].udata;
      bool seen = false;
      for (size_t j = 0; j < key_count; j += 1) {
        if (keys[j] == key) {
          seen = true;
          break;
        }
      }
      if (seen) continue;
      if (key_count == key_cap) {
        if (key_cap > SIZE_MAX / (2 * sizeof(int32_t))) {
          if (heap_keys) free(keys);
          return fail(env, "realloc", ENOMEM);
        }
        size_t next_cap = key_cap * 2;
        int32_t *grown = heap_keys ? realloc(keys, next_cap * sizeof(int32_t))
                                   : malloc(next_cap * sizeof(int32_t));
        if (grown == NULL) {
          if (heap_keys) free(keys);
          return fail(env, "realloc", ENOMEM);
        }
        if (!heap_keys) memcpy(grown, keys_stack, key_count * sizeof(int32_t));
        keys = grown;
        key_cap = next_cap;
        heap_keys = true;
      }
      keys[key_count] = key;
      key_count += 1;
    }
    if (ready < 64) break;
  }

  if (key_count == 0) {
    if (heap_keys) free(keys);
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }

  napi_value buffer;
  napi_value array;
  int32_t *out = NULL;
  if (napi_create_arraybuffer(env, key_count * sizeof(int32_t), (void **)&out, &buffer) !=
      napi_ok) {
    if (heap_keys) free(keys);
    return reject(env, "Node-API call failed: napi_create_arraybuffer");
  }
  memcpy(out, keys, key_count * sizeof(int32_t));
  if (heap_keys) free(keys);
  REQUIRE(napi_create_typedarray(env, napi_int32_array, key_count, buffer, 0, &array));
  return array;
}

static napi_value vnode_watcher_close(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "Watcher id is required");
  int32_t id = -1;
  if (!read_int32_exact(env, argv[0], &id, "A valid watcher id is required")) return NULL;
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  if (id >= 0 && (size_t)id < state->watcher_count) close_vnode_watcher(&state->watchers[id]);
  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  return undef;
}

static bool read_small_regular_file(const char *path, char *out, size_t out_size, size_t *out_len) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (fd < 0) return false;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 ||
      (uint64_t)st.st_size >= (uint64_t)out_size) {
    close(fd);
    return false;
  }
  size_t total = 0;
  while (total < (size_t)st.st_size) {
    ssize_t n = read(fd, out + total, (size_t)st.st_size - total);
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return false;
    }
    if (n == 0) break;
    total += (size_t)n;
  }
  close(fd);
  if (total == 0 || memchr(out, '\0', total) != NULL) return false;
  out[total] = '\0';
  *out_len = total;
  return true;
}

static bool resolve_git_link_target(const char *base_dir, const char *target, char *canonical) {
  char joined[PATH_MAX];
  if (target[0] == '/') {
    size_t target_len = strlen(target);
    if (target_len >= sizeof joined) return false;
    memcpy(joined, target, target_len + 1);
  } else {
    int written = snprintf(joined, sizeof joined, "%s/%s", base_dir, target);
    if (written < 0 || (size_t)written >= sizeof joined) return false;
  }
  return realpath(joined, canonical) != NULL;
}

static napi_value verify_git_workspace_links(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3)
    return reject(env, "Checkout, common and admin paths are required");
  char checkout[PATH_MAX];
  char common[PATH_MAX];
  char admin[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], checkout, &failure) ||
      !read_string(env, argv[1], common, &failure) || !read_string(env, argv[2], admin, &failure))
    return failure;

  napi_value null_val;
  REQUIRE(napi_get_null(env, &null_val));

  char dotgit[PATH_MAX];
  int dotgit_len = snprintf(dotgit, sizeof dotgit, "%s/.git", checkout);
  if (dotgit_len < 0 || (size_t)dotgit_len >= sizeof dotgit) return null_val;
  if (strcmp(dotgit, admin) == 0) {
    struct stat dg;
    struct stat ad;
    if (lstat(dotgit, &dg) != 0 || lstat(admin, &ad) != 0 || !S_ISDIR(dg.st_mode) ||
        dg.st_dev != ad.st_dev || dg.st_ino != ad.st_ino)
      return null_val;
  } else {
    char content[PATH_MAX + 64];
    size_t content_len = 0;
    if (!read_small_regular_file(dotgit, content, sizeof content, &content_len)) return null_val;
    if (content_len < 7 || strncmp(content, "gitdir:", 7) != 0) return null_val;
    char *target = content + 7;
    while (*target == ' ' || *target == '\t') target += 1;
    size_t tlen = strlen(target);
    while (tlen > 0 && (target[tlen - 1] == '\n' || target[tlen - 1] == '\r')) {
      target[tlen - 1] = '\0';
      tlen -= 1;
    }
    if (tlen == 0 || strchr(target, '\n') != NULL) return null_val;
    char resolved_admin[PATH_MAX];
    if (!resolve_git_link_target(checkout, target, resolved_admin) ||
        strcmp(resolved_admin, admin) != 0)
      return null_val;
  }

  char commondir[PATH_MAX];
  int commondir_len = snprintf(commondir, sizeof commondir, "%s/commondir", admin);
  if (commondir_len < 0 || (size_t)commondir_len >= sizeof commondir) return null_val;
  if (strcmp(admin, common) == 0) {
    struct stat cd_st;
    if (lstat(commondir, &cd_st) == 0 || errno != ENOENT) return null_val;
  } else {
    char content[PATH_MAX + 64];
    size_t content_len = 0;
    if (!read_small_regular_file(commondir, content, sizeof content, &content_len))
      return null_val;
    size_t tlen = content_len;
    while (tlen > 0 && (content[tlen - 1] == '\n' || content[tlen - 1] == '\r')) {
      content[tlen - 1] = '\0';
      tlen -= 1;
    }
    if (tlen == 0 || strchr(content, '\n') != NULL) return null_val;
    char resolved_common[PATH_MAX];
    if (!resolve_git_link_target(admin, content, resolved_common) ||
        strcmp(resolved_common, common) != 0)
      return null_val;
  }

  char head_path[PATH_MAX];
  int head_len = snprintf(head_path, sizeof head_path, "%s/HEAD", admin);
  if (head_len < 0 || (size_t)head_len >= sizeof head_path) return null_val;
  struct stat head_st;
  if (lstat(head_path, &head_st) != 0 || !S_ISREG(head_st.st_mode)) return null_val;

  char objects_path[PATH_MAX];
  int objects_len = snprintf(objects_path, sizeof objects_path, "%s/objects", common);
  if (objects_len < 0 || (size_t)objects_len >= sizeof objects_path) return null_val;
  struct stat objects_st;
  if (lstat(objects_path, &objects_st) != 0 || !S_ISDIR(objects_st.st_mode)) return null_val;

  if (strcmp(admin, common) != 0) {
    char admin_gitdir[PATH_MAX];
    int ag_len = snprintf(admin_gitdir, sizeof admin_gitdir, "%s/gitdir", admin);
    if (ag_len < 0 || (size_t)ag_len >= sizeof admin_gitdir) return null_val;
    char ag_content[PATH_MAX + 64];
    size_t ag_content_len = 0;
    if (!read_small_regular_file(admin_gitdir, ag_content, sizeof ag_content, &ag_content_len))
      return null_val;
    size_t ag_tlen = ag_content_len;
    while (ag_tlen > 0 && (ag_content[ag_tlen - 1] == '\n' || ag_content[ag_tlen - 1] == '\r')) {
      ag_content[ag_tlen - 1] = '\0';
      ag_tlen -= 1;
    }
    if (ag_tlen == 0 || strchr(ag_content, '\n') != NULL) return null_val;
    char resolved_dotgit[PATH_MAX];
    if (!resolve_git_link_target(admin, ag_content, resolved_dotgit) ||
        strcmp(resolved_dotgit, dotgit) != 0)
      return null_val;
  }

  char config_path[PATH_MAX];
  int config_len = snprintf(config_path, sizeof config_path, "%s/config", common);
  if (config_len < 0 || (size_t)config_len >= sizeof config_path) return null_val;
  struct stat cfg_st;
  if (lstat(config_path, &cfg_st) != 0 || !S_ISREG(cfg_st.st_mode)) return null_val;
  char config_stamp[160];
  snprintf(
      config_stamp,
      sizeof config_stamp,
      "%llu:%llu:%lld:%lld:%ld:%lld:%ld",
      (unsigned long long)(uint64_t)cfg_st.st_dev,
      (unsigned long long)cfg_st.st_ino,
      (long long)cfg_st.st_size,
      (long long)cfg_st.st_mtimespec.tv_sec,
      cfg_st.st_mtimespec.tv_nsec,
      (long long)cfg_st.st_ctimespec.tv_sec,
      cfg_st.st_ctimespec.tv_nsec);

  return text(env, config_stamp);
}

NAPI_MODULE_INIT() {
  NativeState *state = calloc(1, sizeof(NativeState));
  if (state == NULL) return fail(env, "calloc", ENOMEM);
  if (napi_set_instance_data(env, state, finalize_native_state, NULL) != napi_ok) {
    free(state);
    return reject(env, "Node-API call failed: napi_set_instance_data");
  }
  napi_value function;
  REQUIRE(napi_create_function(
      env, "observeDirectories", NAPI_AUTO_LENGTH, observe_directories, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "observeDirectories", function));
  REQUIRE(napi_create_function(
      env, "verifySqliteFiles", NAPI_AUTO_LENGTH, verify_sqlite_files, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "verifySqliteFiles", function));
  REQUIRE(napi_create_function(
      env, "verifySqliteSidecars", NAPI_AUTO_LENGTH, verify_sqlite_sidecars, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "verifySqliteSidecars", function));
  REQUIRE(napi_create_function(env, "filesystem", NAPI_AUTO_LENGTH, filesystem, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "filesystem", function));
  REQUIRE(napi_create_function(
      env, "processInfo", NAPI_AUTO_LENGTH, process_info, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "processInfo", function));
  REQUIRE(napi_create_function(
      env, "processTable", NAPI_AUTO_LENGTH, process_table, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "processTable", function));
  REQUIRE(napi_create_function(
      env, "ownedProcessFamily", NAPI_AUTO_LENGTH, owned_process_family, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "ownedProcessFamily", function));
  REQUIRE(napi_create_function(
      env, "renameExclusive", NAPI_AUTO_LENGTH, rename_exclusive, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "renameExclusive", function));
  REQUIRE(napi_create_function(
      env, "inspectWorktreeFiles", NAPI_AUTO_LENGTH, inspect_worktree_files, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "inspectWorktreeFiles", function));
  REQUIRE(napi_create_function(
      env, "flockAcquire", NAPI_AUTO_LENGTH, flock_acquire, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "flockAcquire", function));
  REQUIRE(napi_create_function(
      env, "flockRelease", NAPI_AUTO_LENGTH, flock_release, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "flockRelease", function));
  REQUIRE(napi_create_function(
      env, "flockProbe", NAPI_AUTO_LENGTH, flock_probe, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "flockProbe", function));
  REQUIRE(napi_create_function(
      env, "vnodeWatcherCreate", NAPI_AUTO_LENGTH, vnode_watcher_create, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "vnodeWatcherCreate", function));
  REQUIRE(napi_create_function(
      env, "vnodeWatcherWatch", NAPI_AUTO_LENGTH, vnode_watcher_watch, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "vnodeWatcherWatch", function));
  REQUIRE(napi_create_function(
      env, "vnodeWatcherUnwatch", NAPI_AUTO_LENGTH, vnode_watcher_unwatch, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "vnodeWatcherUnwatch", function));
  REQUIRE(napi_create_function(
      env, "vnodeWatcherPoll", NAPI_AUTO_LENGTH, vnode_watcher_poll, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "vnodeWatcherPoll", function));
  REQUIRE(napi_create_function(
      env, "vnodeWatcherClose", NAPI_AUTO_LENGTH, vnode_watcher_close, NULL, &function));
  REQUIRE(napi_set_named_property(env, exports, "vnodeWatcherClose", function));
  REQUIRE(napi_create_function(
      env,
      "verifyGitWorkspaceLinks",
      NAPI_AUTO_LENGTH,
      verify_git_workspace_links,
      NULL,
      &function));
  REQUIRE(napi_set_named_property(env, exports, "verifyGitWorkspaceLinks", function));
  return exports;
}
