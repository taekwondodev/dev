#include <copyfile.h>
#include <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach_time.h>
#include <math.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/event.h>
#include <sys/file.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/proc.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/vnode.h>
#include <time.h>
#include <unistd.h>

static uint64_t dev_to_u64(dev_t dev) {
  return (uint64_t)(uint32_t)dev;
}

static int safe_open_flags(int flags) {
  int safe = flags | O_NOFOLLOW | O_CLOEXEC;
  if ((flags & O_ACCMODE) == O_RDONLY && (flags & (O_DIRECTORY | O_EVTONLY)) == 0)
    safe |= O_NONBLOCK;
  return safe;
}

static bool has_nonroot_trailing_slash(const char *path) {
  size_t len = strlen(path);
  return len > 1 && path[len - 1] == '/';
}

static int open_nofollow(const char *path, int flags) {
  if (has_nonroot_trailing_slash(path)) {
    errno = EINVAL;
    return -1;
  }
  int safe = safe_open_flags(flags);
  int fd;
  do {
    fd = open(path, safe, 0600);
  } while (fd < 0 && errno == EINTR);
  return fd;
}

static int openat_nofollow(int dirfd, const char *name, int flags) {
  if (has_nonroot_trailing_slash(name)) {
    errno = EINVAL;
    return -1;
  }
  int safe = safe_open_flags(flags);
  int fd;
  do {
    fd = openat(dirfd, name, safe, 0600);
  } while (fd < 0 && errno == EINTR);
  return fd;
}

static int chmod_nofollow_at(int dirfd, const char *name, mode_t mode) {
  if (has_nonroot_trailing_slash(name)) {
    errno = EINVAL;
    return -1;
  }
  int res;
  do {
    res = fchmodat(dirfd, name, mode, AT_SYMLINK_NOFOLLOW);
  } while (res != 0 && errno == EINTR);
  return res;
}

static int fchmod_retry(int fd, mode_t mode) {
  int res;
  do {
    res = fchmod(fd, mode);
  } while (res != 0 && errno == EINTR);
  return res;
}

static int open_dir_0700_at(int dirfd, const char *name, int *out_err) {
  int fd = openat_nofollow(dirfd, name, O_RDONLY | O_DIRECTORY);
  int err = fd < 0 ? errno : 0;
  if (fd < 0 && err == EACCES) {
    if (chmod_nofollow_at(dirfd, name, 0700) == 0) {
      fd = openat_nofollow(dirfd, name, O_RDONLY | O_DIRECTORY);
      err = fd < 0 ? errno : 0;
    }
  }
  if (out_err != NULL) *out_err = err;
  return fd;
}

static int clone_private_at(int src_fd, int dst_dirfd, const char *dst_name) {
  int res;
  do {
    res = fclonefileat(src_fd, dst_dirfd, dst_name, CLONE_NOOWNERCOPY);
  } while (res != 0 && errno == EINTR);
  return res;
}

static int lock_flock_fd(int fd, int operation) {
  for (;;) {
    if (flock(fd, operation) == 0) return 0;
    if (errno != EINTR) return errno;
  }
}

static void unlock_flock_fd(int fd) {
  while (flock(fd, LOCK_UN) != 0 && errno == EINTR) {}
}

static int release_flock_fd(int fd) {
  unlock_flock_fd(fd);
  if (close(fd) != 0 && errno != EINTR) return -1;
  return 0;
}

static void close_fd_scope(int *fd) {
  if (*fd >= 0) {
    int saved = errno;
    close(*fd);
    errno = saved;
  }
}

static void unlock_flock_scope(int *fd) {
  if (*fd >= 0) {
    int saved = errno;
    unlock_flock_fd(*fd);
    errno = saved;
  }
}

static int take_fd(int *fd) {
  int owned = *fd;
  *fd = -1;
  return owned;
}

#define SCOPED_FD __attribute__((cleanup(close_fd_scope))) int
#define SCOPED_FLOCK __attribute__((cleanup(unlock_flock_scope))) int

#undef strcpy
#undef strcat
#undef sprintf
#undef vsprintf
#pragma GCC poison strcpy strcat sprintf vsprintf gets strerror strtok gmtime localtime asctime ctime readdir rand srand ttyname getpwnam getpwuid getgrnam getgrgid getlogin getenv setenv unsetenv putenv chmod fchmod creat utime utimes clonefile clonefileat fclonefileat open openat fchmodat utimensat flock

#define PROCESS_COLUMNS 5
#define KNOWN_COLUMNS 5
#define PROCESS_READ_ATTEMPTS 8
#define MAX_INSPECTED_OUTPUT_FILES 64
#define MAX_PID_FD_BUFFER_BYTES (16U * 1024U * 1024U)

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
  mach_timebase_info_data_t timebase;
  bool timebase_ready;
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
      if (state->flock_fds[i] >= 0) release_flock_fd(state->flock_fds[i]);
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

#define MAX_JS_SAFE_INTEGER 9007199254740991.0
#define FLOCK_RACE_ATTEMPTS 8

static bool double_to_int32_exact(double raw, int32_t *out) {
  if (!isfinite(raw) || raw < (double)INT32_MIN || raw > (double)INT32_MAX) return false;
  int32_t integer = (int32_t)raw;
  if ((double)integer < raw || (double)integer > raw) return false;
  *out = integer;
  return true;
}

static bool double_to_int64_exact(double raw, int64_t *out) {
  if (!isfinite(raw) || raw < 0.0 || raw > MAX_JS_SAFE_INTEGER) return false;
  int64_t integer = (int64_t)raw;
  if ((double)integer < raw || (double)integer > raw) return false;
  *out = integer;
  return true;
}

static bool read_uint32_exact(napi_env env, napi_value value, uint32_t *out, const char *message) {
  double raw = 0.0;
  if (napi_get_value_double(env, value, &raw) != napi_ok || !isfinite(raw) || raw < 0.0 ||
      raw > (double)UINT32_MAX) {
    reject(env, message);
    return false;
  }
  uint32_t integer = (uint32_t)raw;
  if ((double)integer < raw || (double)integer > raw) {
    reject(env, message);
    return false;
  }
  *out = integer;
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

typedef enum {
  UTF8_READ,
  UTF8_NOT_STRING,
  UTF8_TOO_LONG,
  UTF8_UNREADABLE,
  UTF8_HAS_NUL,
} Utf8Read;

static bool utf8_length(napi_env env, napi_value value, size_t *length) {
  return napi_get_value_string_utf8(env, value, NULL, 0, length) == napi_ok;
}

static Utf8Read read_utf8_known(
    napi_env env, napi_value value, char *buffer, size_t expected, bool c_string) {
  size_t written = 0;
  if (napi_get_value_string_utf8(env, value, buffer, expected + 1, &written) != napi_ok ||
      written != expected)
    return UTF8_UNREADABLE;
  if (c_string && memchr(buffer, '\0', written) != NULL) return UTF8_HAS_NUL;
  return UTF8_READ;
}

static Utf8Read read_utf8(
    napi_env env, napi_value value, char *buffer, size_t capacity, size_t *length,
    bool c_string) {
  size_t probed = 0;
  if (!utf8_length(env, value, &probed)) return UTF8_NOT_STRING;
  if (probed >= capacity) return UTF8_TOO_LONG;
  Utf8Read status = read_utf8_known(env, value, buffer, probed, c_string);
  if (status != UTF8_READ) return status;
  *length = probed;
  return UTF8_READ;
}

#pragma GCC poison napi_get_value_string_utf8

static bool read_string(napi_env env, napi_value value, char *path, napi_value *failure) {
  size_t length = 0;
  *failure = NULL;
  Utf8Read status = read_utf8(env, value, path, PATH_MAX, &length, true);
  if (status == UTF8_READ) return true;
  if (status == UTF8_NOT_STRING) *failure = reject(env, "A path string is required");
  else if (status == UTF8_TOO_LONG) *failure = reject(env, "The path is too long");
  else if (status == UTF8_HAS_NUL) *failure = reject(env, "The path contains a NUL byte");
  else *failure = reject(env, "Cannot read the path string");
  return false;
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

typedef struct {
  char text[PATH_MAX];
} NonrootPath;

typedef struct {
  char text[PATH_MAX];
} AbsolutePath;

static napi_value text(napi_env env, const char *value) {
  napi_value result = NULL;
  if (napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result) != napi_ok)
    return reject(env, "Node-API call failed: napi_create_string_utf8");
  return result;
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
    if (!S_ISREG(sidecar_stat.st_mode) || sidecar_stat.st_nlink != 1 ||
        sidecar_stat.st_uid != expected_uid || (sidecar_stat.st_mode & 0077) != 0) {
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
      if (has_nonroot_trailing_slash(parent_dir))
        return make_verify_error(env, "dir-unsafe", parent_dir);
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

  if (has_nonroot_trailing_slash(path)) return make_verify_error(env, "file-unsafe", path);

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
      (unsigned long long)dev_to_u64(db_stat.st_dev),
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

__attribute__((no_sanitize("unsigned-integer-overflow"))) static size_t pid_hash(int32_t pid) {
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

typedef enum {
  PROCESS_MARK_UNVISITED = 0,
  PROCESS_MARK_OWNED = 1,
  PROCESS_MARK_FOREIGN = 2,
} ProcessMark;

typedef struct {
  bool reused;
  size_t *indices;
  size_t count;
} OwnedFamilySelection;

static bool format_sec_nsec_ns(int64_t sec, int64_t nsec, char *buf, size_t buf_size) {
  if (nsec < 0 || nsec >= 1000000000LL) return false;
  if (sec >= 0) {
    if ((uint64_t)sec > (UINT64_MAX - (uint64_t)nsec) / 1000000000ULL) return false;
    uint64_t ns = (uint64_t)sec * 1000000000ULL + (uint64_t)nsec;
    int written = snprintf(buf, buf_size, "%llu", (unsigned long long)ns);
    return written > 0 && (size_t)written < buf_size;
  }
  if (sec < INT64_MIN / 1000000000LL) return false;
  int64_t ns = sec * 1000000000LL + nsec;
  int written = snprintf(buf, buf_size, "%lld", (long long)ns);
  return written > 0 && (size_t)written < buf_size;
}

static bool find_owned_family(
    napi_env env,
    napi_callback_info info,
    NativeState **state_out,
    const struct kinfo_proc **procs_out,
    OwnedFamilySelection *selection_out) {
  selection_out->reused = false;
  selection_out->indices = NULL;
  selection_out->count = 0;

  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4) {
    reject(env, "Process family arguments are required");
    return false;
  }

  int32_t target_pid = 0;
  if (!read_int32_exact(env, argv[0], &target_pid, "A numeric process ID is required"))
    return false;

  bool has_root = false;
  int32_t root_pid = 0;
  int32_t root_group = 0;
  int64_t root_sec = 0;
  int64_t root_usec = 0;
  bool root_has_birth = false;
  napi_valuetype root_type = napi_undefined;
  if (napi_typeof(env, argv[1], &root_type) != napi_ok) {
    reject(env, "Node-API call failed: napi_typeof");
    return false;
  }
  if (root_type != napi_null && root_type != napi_undefined) {
    napi_typedarray_type array_type;
    size_t root_len = 0;
    void *root_ptr = NULL;
    if (napi_get_typedarray_info(env, argv[1], &array_type, &root_len, &root_ptr, NULL, NULL) !=
            napi_ok ||
        array_type != napi_float64_array || root_len < KNOWN_COLUMNS) {
      reject(env, "Root process description must be a 5-element Float64Array");
      return false;
    }
    const double *root_vals = (const double *)root_ptr;
    if (!double_to_int32_exact(root_vals[0], &root_pid) ||
        !double_to_int32_exact(root_vals[1], &root_group)) {
      reject(env, "Root process ID and group must be valid 32-bit integers");
      return false;
    }
    has_root = true;
    root_has_birth = root_vals[4] > 0.5 || root_vals[4] < -0.5;
    if (root_has_birth && (!double_to_int64_exact(root_vals[2], &root_sec) ||
                           !double_to_int64_exact(root_vals[3], &root_usec))) {
      reject(env, "Root process birth time must be valid integers");
      return false;
    }
  }

  bool root_exited = false;
  if (napi_get_value_bool(env, argv[2], &root_exited) != napi_ok) {
    reject(env, "A boolean rootExited flag is required");
    return false;
  }

  napi_typedarray_type known_type;
  size_t known_len = 0;
  void *known_ptr = NULL;
  if (napi_get_typedarray_info(env, argv[3], &known_type, &known_len, &known_ptr, NULL, NULL) !=
          napi_ok ||
      known_type != napi_float64_array || (known_len % KNOWN_COLUMNS) != 0) {
    reject(env, "Known processes must be a Float64Array of 5-element rows");
    return false;
  }
  const double *known = (const double *)known_ptr;
  size_t known_count = known_len / KNOWN_COLUMNS;
  for (size_t k = 0; k < known_count; k += 1) {
    const double *row = known + k * KNOWN_COLUMNS;
    int32_t checked_pid = 0;
    int32_t checked_group = 0;
    if (!double_to_int32_exact(row[0], &checked_pid) ||
        !double_to_int32_exact(row[1], &checked_group)) {
      reject(env, "Known process IDs and groups must be valid 32-bit integers");
      return false;
    }
    if (row[4] > 0.5 || row[4] < -0.5) {
      int64_t checked_sec = 0;
      int64_t checked_usec = 0;
      if (!double_to_int64_exact(row[2], &checked_sec) ||
          !double_to_int64_exact(row[3], &checked_usec)) {
        reject(env, "Known process birth times must be valid integers");
        return false;
      }
    }
  }

  NativeState *state = get_state(env);
  if (state == NULL) return false;
  const struct kinfo_proc *procs = NULL;
  size_t raw_count = 0;
  if (!read_proc_table(env, state, &procs, &raw_count)) return false;

  if (raw_count > SIZE_MAX / 4 - 1) {
    fail(env, "malloc", ENOMEM);
    return false;
  }
  size_t table_size = 64;
  while (table_size < (raw_count + 1) * 2) table_size *= 2;
  size_t mask = table_size - 1;

  size_t *live_indices = malloc((raw_count > 0 ? raw_count : 1) * sizeof(size_t));
  PidSlot *pid_map = calloc(table_size, sizeof(PidSlot));
  if (live_indices == NULL || pid_map == NULL) {
    free(live_indices);
    free(pid_map);
    fail(env, "malloc", ENOMEM);
    return false;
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
                        : ((int64_t)cur->kp_proc.p_starttime.tv_sec != root_sec ||
                           (int64_t)cur->kp_proc.p_starttime.tv_usec != root_usec);
      if (reused) {
        free(live_indices);
        free(pid_map);
        selection_out->reused = true;
        *state_out = state;
        *procs_out = procs;
        return true;
      }
    }
  }

  ProcessMark *marks = calloc(live_count > 0 ? live_count : 1, sizeof(ProcessMark));
  size_t *queue = malloc((live_count > 0 ? live_count : 1) * sizeof(size_t));
  if (marks == NULL || queue == NULL) {
    free(live_indices);
    free(pid_map);
    free(marks);
    free(queue);
    fail(env, "malloc", ENOMEM);
    return false;
  }

  bool has_remembered = has_root;
  int32_t rem_pid = root_pid;
  int32_t rem_group = root_group;
  int64_t rem_sec = root_sec;
  int64_t rem_usec = root_usec;
  bool rem_has_birth = root_has_birth;

  for (size_t k = 0; k < known_count; k += 1) {
    const double *row = known + k * KNOWN_COLUMNS;
    int32_t k_pid = (int32_t)row[0];
    int32_t k_group = (int32_t)row[1];
    bool k_has_birth = row[4] > 0.5 || row[4] < -0.5;
    int64_t k_sec = k_has_birth ? (int64_t)row[2] : 0;
    int64_t k_usec = k_has_birth ? (int64_t)row[3] : 0;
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
      if (k_has_birth && (int64_t)cur->kp_proc.p_starttime.tv_sec == k_sec &&
          (int64_t)cur->kp_proc.p_starttime.tv_usec == k_usec) {
        marks[idx] = PROCESS_MARK_OWNED;
      } else {
        marks[idx] = PROCESS_MARK_FOREIGN;
      }
    }
  }

  size_t current_root_idx = 0;
  bool has_current_root = pid_map_find(pid_map, mask, target_pid, &current_root_idx);
  bool root_matches = false;
  if (has_current_root) {
    const struct kinfo_proc *cur = &procs[live_indices[current_root_idx]];
    root_matches = !has_remembered || !rem_has_birth ||
                   (rem_pid == target_pid &&
                    (int64_t)cur->kp_proc.p_starttime.tv_sec == rem_sec &&
                    (int64_t)cur->kp_proc.p_starttime.tv_usec == rem_usec);
  }

  bool has_group = false;
  int32_t group_id = 0;
  if (root_matches) {
    if (marks[current_root_idx] != PROCESS_MARK_FOREIGN)
      marks[current_root_idx] = PROCESS_MARK_OWNED;
    has_group = true;
    group_id = procs[live_indices[current_root_idx]].kp_eproc.e_pgid;
  } else if (!has_current_root && has_remembered && rem_has_birth) {
    has_group = true;
    group_id = rem_group;
  }

  if (has_group) {
    for (size_t i = 0; i < live_count; i += 1) {
      if (marks[i] == PROCESS_MARK_UNVISITED &&
          procs[live_indices[i]].kp_eproc.e_pgid == group_id)
        marks[i] = PROCESS_MARK_OWNED;
    }
  }

  size_t q_head = 0;
  size_t q_tail = 0;
  for (size_t i = 0; i < live_count; i += 1) {
    if (marks[i] == PROCESS_MARK_OWNED) queue[q_tail++] = i;
  }

  while (q_head < q_tail) {
    size_t parent_idx = queue[q_head++];
    int32_t parent_pid = procs[live_indices[parent_idx]].kp_proc.p_pid;
    for (size_t i = 0; i < live_count; i += 1) {
      if (marks[i] == PROCESS_MARK_UNVISITED &&
          procs[live_indices[i]].kp_eproc.e_ppid == parent_pid) {
        marks[i] = PROCESS_MARK_OWNED;
        queue[q_tail++] = i;
      }
    }
  }

  size_t selected_count = 0;
  for (size_t i = 0; i < live_count; i += 1) {
    if (marks[i] == PROCESS_MARK_OWNED) {
      live_indices[selected_count] = live_indices[i];
      selected_count += 1;
    }
  }

  free(pid_map);
  free(marks);
  free(queue);

  selection_out->indices = live_indices;
  selection_out->count = selected_count;
  *state_out = state;
  *procs_out = procs;
  return true;
}

static napi_value owned_process_family(napi_env env, napi_callback_info info) {
  NativeState *state = NULL;
  const struct kinfo_proc *procs = NULL;
  OwnedFamilySelection selection;
  if (!find_owned_family(env, info, &state, &procs, &selection)) return NULL;
  if (selection.reused) {
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }

  napi_value buffer;
  napi_value array;
  double *out_rows = NULL;
  if (napi_create_arraybuffer(
          env, selection.count * PROCESS_COLUMNS * sizeof(double), (void **)&out_rows, &buffer) !=
      napi_ok) {
    free(selection.indices);
    return reject(env, "Node-API call failed: napi_create_arraybuffer");
  }

  for (size_t i = 0; i < selection.count; i += 1) {
    const struct kinfo_proc *item = &procs[selection.indices[i]];
    double *out = out_rows + i * PROCESS_COLUMNS;
    out[0] = item->kp_proc.p_pid;
    out[1] = item->kp_eproc.e_ppid;
    out[2] = item->kp_eproc.e_pgid;
    out[3] = (double)item->kp_proc.p_starttime.tv_sec;
    out[4] = item->kp_proc.p_starttime.tv_usec;
  }

  free(selection.indices);

  REQUIRE(napi_create_typedarray(
      env, napi_float64_array, selection.count * PROCESS_COLUMNS, buffer, 0, &array));
  return array;
}

typedef struct {
  int32_t pid;
  int32_t parent;
  int32_t group;
  int64_t birth_sec;
  int32_t birth_usec;
  char name[MAXCOMLEN + 1];
  double cpu_ns;
  double read_bytes;
  double write_bytes;
  uint32_t network_sockets;
} InspectedProcess;

typedef struct {
  uint64_t dev;
  uint64_t ino;
  int64_t size;
  int64_t mtime_sec;
  int64_t mtime_nsec;
  char path[MAXPATHLEN];
} InspectedOutputFile;

static mach_timebase_info_data_t ensure_timebase(NativeState *state) {
  if (!state->timebase_ready) {
    mach_timebase_info(&state->timebase);
    if (state->timebase.denom == 0) {
      state->timebase.numer = 1;
      state->timebase.denom = 1;
    }
    state->timebase_ready = true;
  }
  return state->timebase;
}

static bool record_output_file(
    InspectedOutputFile *files,
    size_t *file_count,
    const struct vnode_fdinfowithpath *vinfo) {
  if ((vinfo->pfi.fi_openflags & FWRITE) == 0) return false;
  if (!S_ISREG(vinfo->pvip.vip_vi.vi_stat.vst_mode)) return false;
  if (vinfo->pvip.vip_path[0] != '/') return false;
  uint64_t dev = (uint64_t)vinfo->pvip.vip_vi.vi_stat.vst_dev;
  uint64_t ino = (uint64_t)vinfo->pvip.vip_vi.vi_stat.vst_ino;
  int64_t size = (int64_t)vinfo->pvip.vip_vi.vi_stat.vst_size;
  int64_t mtime_sec = vinfo->pvip.vip_vi.vi_stat.vst_mtime;
  int64_t mtime_nsec = vinfo->pvip.vip_vi.vi_stat.vst_mtimensec;
  for (size_t i = 0; i < *file_count; i += 1) {
    if (files[i].dev == dev && files[i].ino == ino) {
      if (mtime_sec > files[i].mtime_sec ||
          (mtime_sec == files[i].mtime_sec && mtime_nsec > files[i].mtime_nsec) ||
          size > files[i].size) {
        files[i].size = size;
        files[i].mtime_sec = mtime_sec;
        files[i].mtime_nsec = mtime_nsec;
      }
      return true;
    }
  }
  if (*file_count >= MAX_INSPECTED_OUTPUT_FILES) return false;
  InspectedOutputFile *entry = &files[*file_count];
  entry->dev = dev;
  entry->ino = ino;
  entry->size = size;
  entry->mtime_sec = mtime_sec;
  entry->mtime_nsec = mtime_nsec;
  size_t path_len = strnlen(vinfo->pvip.vip_path, sizeof vinfo->pvip.vip_path);
  if (path_len >= sizeof entry->path) path_len = sizeof entry->path - 1;
  memcpy(entry->path, vinfo->pvip.vip_path, path_len);
  entry->path[path_len] = '\0';
  *file_count += 1;
  return true;
}

static napi_value inspect_process_family(napi_env env, napi_callback_info info) {
  NativeState *state = NULL;
  const struct kinfo_proc *procs = NULL;
  OwnedFamilySelection selection;
  if (!find_owned_family(env, info, &state, &procs, &selection)) return NULL;
  if (selection.reused) {
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }

  mach_timebase_info_data_t tb = ensure_timebase(state);
  InspectedProcess *items = calloc(selection.count > 0 ? selection.count : 1, sizeof(InspectedProcess));
  InspectedOutputFile *files = calloc(MAX_INSPECTED_OUTPUT_FILES, sizeof(InspectedOutputFile));
  if (items == NULL || files == NULL) {
    free(selection.indices);
    free(items);
    free(files);
    return fail(env, "calloc", ENOMEM);
  }

  struct proc_fdinfo *fd_buf = NULL;
  size_t fd_buf_cap = 0;
  size_t file_count = 0;

  for (size_t i = 0; i < selection.count; i += 1) {
    const struct kinfo_proc *item = &procs[selection.indices[i]];
    InspectedProcess *out = &items[i];
    int32_t pid = item->kp_proc.p_pid;
    out->pid = pid;
    out->parent = item->kp_eproc.e_ppid;
    out->group = item->kp_eproc.e_pgid;
    out->birth_sec = (int64_t)item->kp_proc.p_starttime.tv_sec;
    out->birth_usec = item->kp_proc.p_starttime.tv_usec;
    size_t name_len = strnlen(item->kp_proc.p_comm, sizeof item->kp_proc.p_comm);
    if (name_len >= sizeof out->name) name_len = sizeof out->name - 1;
    memcpy(out->name, item->kp_proc.p_comm, name_len);
    out->name[name_len] = '\0';

    struct rusage_info_v4 ru;
    memset(&ru, 0, sizeof ru);
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)(void *)&ru) == 0) {
      double ticks = (double)ru.ri_user_time + (double)ru.ri_system_time +
                     (double)ru.ri_child_user_time + (double)ru.ri_child_system_time;
      out->cpu_ns = (ticks * (double)tb.numer) / (double)tb.denom;
      out->read_bytes = (double)ru.ri_diskio_bytesread;
      uint64_t writes = ru.ri_logical_writes > ru.ri_diskio_byteswritten
                            ? ru.ri_logical_writes
                            : ru.ri_diskio_byteswritten;
      out->write_bytes = (double)writes;
    }

    int needed = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
    if (needed <= 0) continue;
    size_t raw_bytes = (size_t)needed;
    if (raw_bytes > MAX_PID_FD_BUFFER_BYTES) continue;
    size_t target_bytes = raw_bytes + 16U * sizeof(struct proc_fdinfo);
    if (target_bytes > MAX_PID_FD_BUFFER_BYTES) target_bytes = MAX_PID_FD_BUFFER_BYTES;
    if (target_bytes > fd_buf_cap) {
      struct proc_fdinfo *grown = realloc(fd_buf, target_bytes);
      if (grown == NULL) continue;
      fd_buf = grown;
      fd_buf_cap = target_bytes;
    }
    int actual = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fd_buf, (int)fd_buf_cap);
    if (actual <= 0) continue;
    size_t fd_count = (size_t)actual / sizeof(struct proc_fdinfo);
    for (size_t j = 0; j < fd_count; j += 1) {
      if (fd_buf[j].proc_fdtype == PROX_FDTYPE_SOCKET) {
        struct socket_fdinfo sinfo;
        int sret = proc_pidfdinfo(
            pid, fd_buf[j].proc_fd, PROC_PIDFDSOCKETINFO, &sinfo, (int)sizeof sinfo);
        if (sret == (int)sizeof sinfo &&
            (sinfo.psi.soi_family == AF_INET || sinfo.psi.soi_family == AF_INET6)) {
          out->network_sockets += 1;
        }
      } else if (
          (fd_buf[j].proc_fd == 1 || fd_buf[j].proc_fd == 2) &&
          fd_buf[j].proc_fdtype == PROX_FDTYPE_VNODE) {
        struct vnode_fdinfowithpath vinfo;
        int vret = proc_pidfdinfo(
            pid, fd_buf[j].proc_fd, PROC_PIDFDVNODEPATHINFO, &vinfo, (int)sizeof vinfo);
        if (vret == (int)sizeof vinfo) {
          record_output_file(files, &file_count, &vinfo);
        }
      }
    }
  }

  free(fd_buf);
  free(selection.indices);

  napi_value result = NULL;
  napi_value processes_array = NULL;
  napi_value files_array = NULL;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_array_with_length(env, selection.count, &processes_array) != napi_ok ||
      napi_create_array_with_length(env, file_count, &files_array) != napi_ok) {
    free(items);
    free(files);
    return reject(env, "Node-API call failed while creating process family inspection");
  }

  for (size_t i = 0; i < selection.count; i += 1) {
    const InspectedProcess *item = &items[i];
    char birth[48];
    snprintf(birth, sizeof birth, "%lld.%06d", (long long)item->birth_sec, item->birth_usec);
    napi_value obj = NULL;
    napi_value v_pid = NULL;
    napi_value v_parent = NULL;
    napi_value v_group = NULL;
    napi_value v_birth = NULL;
    napi_value v_name = NULL;
    napi_value v_cpu = NULL;
    napi_value v_read = NULL;
    napi_value v_write = NULL;
    napi_value v_sockets = NULL;
    if (napi_create_object(env, &obj) != napi_ok ||
        napi_create_int32(env, item->pid, &v_pid) != napi_ok ||
        napi_create_int32(env, item->parent, &v_parent) != napi_ok ||
        napi_create_int32(env, item->group, &v_group) != napi_ok ||
        napi_create_string_utf8(env, birth, NAPI_AUTO_LENGTH, &v_birth) != napi_ok ||
        napi_create_string_utf8(env, item->name, NAPI_AUTO_LENGTH, &v_name) != napi_ok ||
        napi_create_double(env, item->cpu_ns, &v_cpu) != napi_ok ||
        napi_create_double(env, item->read_bytes, &v_read) != napi_ok ||
        napi_create_double(env, item->write_bytes, &v_write) != napi_ok ||
        napi_create_uint32(env, item->network_sockets, &v_sockets) != napi_ok ||
        napi_set_named_property(env, obj, "pid", v_pid) != napi_ok ||
        napi_set_named_property(env, obj, "parent", v_parent) != napi_ok ||
        napi_set_named_property(env, obj, "group", v_group) != napi_ok ||
        napi_set_named_property(env, obj, "birth", v_birth) != napi_ok ||
        napi_set_named_property(env, obj, "name", v_name) != napi_ok ||
        napi_set_named_property(env, obj, "cpuNs", v_cpu) != napi_ok ||
        napi_set_named_property(env, obj, "readBytes", v_read) != napi_ok ||
        napi_set_named_property(env, obj, "writeBytes", v_write) != napi_ok ||
        napi_set_named_property(env, obj, "networkSockets", v_sockets) != napi_ok ||
        napi_set_element(env, processes_array, (uint32_t)i, obj) != napi_ok) {
      free(items);
      free(files);
      return reject(env, "Node-API call failed while populating process family inspection");
    }
  }

  for (size_t i = 0; i < file_count; i += 1) {
    const InspectedOutputFile *file = &files[i];
    char dev_str[32];
    char ino_str[32];
    char mtime_str[32];
    snprintf(dev_str, sizeof dev_str, "%llu", (unsigned long long)file->dev);
    snprintf(ino_str, sizeof ino_str, "%llu", (unsigned long long)file->ino);
    if (!format_sec_nsec_ns(file->mtime_sec, file->mtime_nsec, mtime_str, sizeof mtime_str)) {
      snprintf(mtime_str, sizeof mtime_str, "0");
    }
    napi_value obj = NULL;
    napi_value v_path = NULL;
    napi_value v_dev = NULL;
    napi_value v_ino = NULL;
    napi_value v_size = NULL;
    napi_value v_mtime = NULL;
    if (napi_create_object(env, &obj) != napi_ok ||
        napi_create_string_utf8(env, file->path, NAPI_AUTO_LENGTH, &v_path) != napi_ok ||
        napi_create_string_utf8(env, dev_str, NAPI_AUTO_LENGTH, &v_dev) != napi_ok ||
        napi_create_string_utf8(env, ino_str, NAPI_AUTO_LENGTH, &v_ino) != napi_ok ||
        napi_create_double(env, (double)file->size, &v_size) != napi_ok ||
        napi_create_string_utf8(env, mtime_str, NAPI_AUTO_LENGTH, &v_mtime) != napi_ok ||
        napi_set_named_property(env, obj, "path", v_path) != napi_ok ||
        napi_set_named_property(env, obj, "dev", v_dev) != napi_ok ||
        napi_set_named_property(env, obj, "ino", v_ino) != napi_ok ||
        napi_set_named_property(env, obj, "size", v_size) != napi_ok ||
        napi_set_named_property(env, obj, "mtimeNs", v_mtime) != napi_ok ||
        napi_set_element(env, files_array, (uint32_t)i, obj) != napi_ok) {
      free(items);
      free(files);
      return reject(env, "Node-API call failed while populating output file inspection");
    }
  }

  free(items);
  free(files);

  REQUIRE(napi_set_named_property(env, result, "processes", processes_array));
  REQUIRE(napi_set_named_property(env, result, "outputFiles", files_array));
  return result;
}

typedef enum {
  WORKTREE_FILE_REGULAR = 0,
  WORKTREE_FILE_SYMLINK = 1,
  WORKTREE_FILE_MISSING = 2,
  WORKTREE_FILE_STAT_ERROR = 3,
  WORKTREE_FILE_WRONG_DEVICE = 4,
  WORKTREE_FILE_HARDLINK = 5,
  WORKTREE_FILE_OTHER = 6,
  WORKTREE_FILE_SYMLINK_ANCESTOR = 7,
} WorktreeFileKind;

typedef struct {
  WorktreeFileKind kind;
  double size;
  int err;
} WorktreeFileResult;

__attribute__((no_sanitize("unsigned-integer-overflow"))) static uint32_t fnv1a_bytes(
    const char *data, size_t len) {
  uint32_t hash = 2166136261u;
  for (size_t i = 0; i < len; i += 1) {
    hash ^= (uint8_t)data[i];
    hash *= 16777619u;
  }
  return hash;
}

typedef enum {
  PARENT_UNOCCUPIED = 0,
  PARENT_OK = 1,
  PARENT_SYMLINK = 2,
  PARENT_MISSING = 3,
  PARENT_ERROR = 4,
  PARENT_WRONG_DEVICE = 5,
} ParentState;

typedef struct {
  const char *key;
  size_t len;
  uint32_t hash;
  ParentState state;
  int err;
} ParentSlot;

typedef struct {
  ParentSlot *slots;
  size_t cap;
  size_t count;
} ParentCache;

static bool parent_cache_init(ParentCache *cache, size_t initial_cap) {
  cache->slots = calloc(initial_cap, sizeof(ParentSlot));
  if (cache->slots == NULL) {
    cache->cap = 0;
    cache->count = 0;
    return false;
  }
  cache->cap = initial_cap;
  cache->count = 0;
  return true;
}

static void parent_cache_free(ParentCache *cache) {
  free(cache->slots);
  cache->slots = NULL;
  cache->cap = 0;
  cache->count = 0;
}

static bool parent_cache_find(
    const ParentCache *cache, const char *key, size_t len, uint32_t hash, ParentState *out_state,
    int *out_err) {
  size_t mask = cache->cap - 1;
  size_t idx = (size_t)hash & mask;
  while (cache->slots[idx].state != PARENT_UNOCCUPIED) {
    const ParentSlot *slot = &cache->slots[idx];
    if (slot->hash == hash && slot->len == len && memcmp(slot->key, key, len) == 0) {
      *out_state = slot->state;
      *out_err = slot->err;
      return true;
    }
    idx = (idx + 1) & mask;
  }
  return false;
}

static bool parent_cache_grow(ParentCache *cache) {
  if (cache->cap > SIZE_MAX / (2 * sizeof(ParentSlot))) return false;
  size_t next_cap = cache->cap * 2;
  ParentSlot *next_slots = calloc(next_cap, sizeof(ParentSlot));
  if (next_slots == NULL) return false;
  size_t mask = next_cap - 1;
  for (size_t i = 0; i < cache->cap; i += 1) {
    if (cache->slots[i].state == PARENT_UNOCCUPIED) continue;
    size_t idx = (size_t)cache->slots[i].hash & mask;
    while (next_slots[idx].state != PARENT_UNOCCUPIED) idx = (idx + 1) & mask;
    next_slots[idx] = cache->slots[i];
  }
  free(cache->slots);
  cache->slots = next_slots;
  cache->cap = next_cap;
  return true;
}

static bool parent_cache_insert(
    ParentCache *cache, const char *key, size_t len, uint32_t hash, ParentState state, int err) {
  if ((cache->count + 1) * 2 >= cache->cap) {
    if (!parent_cache_grow(cache)) return false;
  }
  size_t mask = cache->cap - 1;
  size_t idx = (size_t)hash & mask;
  while (cache->slots[idx].state != PARENT_UNOCCUPIED) {
    ParentSlot *slot = &cache->slots[idx];
    if (slot->hash == hash && slot->len == len && memcmp(slot->key, key, len) == 0) {
      slot->state = state;
      slot->err = err;
      return true;
    }
    idx = (idx + 1) & mask;
  }
  cache->slots[idx].key = key;
  cache->slots[idx].len = len;
  cache->slots[idx].hash = hash;
  cache->slots[idx].state = state;
  cache->slots[idx].err = err;
  cache->count += 1;
  return true;
}

static bool verify_parent_ancestors(
    int dirfd,
    uint64_t expected_dev,
    ParentCache *cache,
    const char *path,
    size_t parent_len,
    ParentState *out_state,
    int *out_err) {
  uint32_t full_hash = fnv1a_bytes(path, parent_len);
  if (parent_cache_find(cache, path, parent_len, full_hash, out_state, out_err)) return true;

  for (size_t pos = 1; pos <= parent_len; pos += 1) {
    if (pos < parent_len && path[pos] != '/') continue;
    if (path[pos - 1] == '/') continue;
    uint32_t seg_hash = pos == parent_len ? full_hash : fnv1a_bytes(path, pos);
    ParentState seg_state = PARENT_UNOCCUPIED;
    int seg_err = 0;
    if (!parent_cache_find(cache, path, pos, seg_hash, &seg_state, &seg_err)) {
      char prefix[PATH_MAX];
      memcpy(prefix, path, pos);
      prefix[pos] = '\0';
      struct stat st;
      if (fstatat(
              dirfd, prefix, &st,
              AT_SYMLINK_NOFOLLOW | AT_SYMLINK_NOFOLLOW_ANY | AT_RESOLVE_BENEATH) != 0) {
        seg_err = errno;
        if (seg_err == ELOOP) {
          seg_state = PARENT_SYMLINK;
          seg_err = 0;
        } else {
          seg_state = seg_err == ENOENT ? PARENT_MISSING : PARENT_ERROR;
        }
      } else if (S_ISLNK(st.st_mode)) {
        seg_state = PARENT_SYMLINK;
        seg_err = 0;
      } else if (!S_ISDIR(st.st_mode)) {
        seg_state = PARENT_ERROR;
        seg_err = ENOTDIR;
      } else if (dev_to_u64(st.st_dev) != expected_dev) {
        seg_state = PARENT_WRONG_DEVICE;
        seg_err = 0;
      } else {
        seg_state = PARENT_OK;
        seg_err = 0;
      }
      if (!parent_cache_insert(cache, path, pos, seg_hash, seg_state, seg_err)) return false;
    }
    if (seg_state != PARENT_OK) {
      if (pos < parent_len) {
        if (!parent_cache_insert(cache, path, parent_len, full_hash, seg_state, seg_err))
          return false;
      }
      *out_state = seg_state;
      *out_err = seg_err;
      return true;
    }
  }
  *out_state = PARENT_OK;
  *out_err = 0;
  return true;
}

static bool is_safe_relative_path(const char *path, size_t len) {
  if (len == 0 || path[0] == '/' || path[len - 1] == '/') return false;
  size_t segment_start = 0;
  for (size_t i = 0; i <= len; i += 1) {
    if (i == len || path[i] == '/') {
      size_t segment_len = i - segment_start;
      if (segment_len == 0) return false;
      if (segment_len == 1 && path[segment_start] == '.') return false;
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
    bool check_parent_symlinks,
    const char *rel_path,
    WorktreeFileResult *out) {
  struct stat st;
  int flags = check_parent_symlinks
                  ? (AT_SYMLINK_NOFOLLOW | AT_SYMLINK_NOFOLLOW_ANY | AT_RESOLVE_BENEATH)
                  : AT_SYMLINK_NOFOLLOW;
  if (fstatat(dirfd, rel_path, &st, flags) != 0) {
    int code = errno;
    if (check_parent_symlinks && code == ELOOP) {
      out->kind = WORKTREE_FILE_SYMLINK_ANCESTOR;
      out->size = 0.0;
      out->err = 0;
      return;
    }
    out->kind = code == ENOENT ? WORKTREE_FILE_MISSING : WORKTREE_FILE_STAT_ERROR;
    out->size = 0.0;
    out->err = code;
    return;
  }
  if (dev_to_u64(st.st_dev) != expected_dev) {
    out->kind = WORKTREE_FILE_WRONG_DEVICE;
    out->size = 0.0;
    out->err = 0;
    return;
  }
  out->size = (double)st.st_size;
  out->err = 0;
  if (S_ISLNK(st.st_mode)) {
    out->kind = WORKTREE_FILE_SYMLINK;
    return;
  }
  if (S_ISREG(st.st_mode)) {
    out->kind =
        (check_hardlinks && st.st_nlink != 1) ? WORKTREE_FILE_HARDLINK : WORKTREE_FILE_REGULAR;
    return;
  }
  out->kind = WORKTREE_FILE_OTHER;
}

typedef struct {
  char *path_buf;
  size_t path_buf_cap;
  size_t *offsets;
  size_t *lengths;
  uint32_t *stat_indices;
  WorktreeFileResult *results;
  ParentCache parent_cache;
} WorktreeScratch;

static void worktree_scratch_free(WorktreeScratch *scratch) {
  free(scratch->path_buf);
  free(scratch->offsets);
  free(scratch->lengths);
  free(scratch->stat_indices);
  free(scratch->results);
  parent_cache_free(&scratch->parent_cache);
}

static napi_value inspect_worktree_paths(
    napi_env env,
    napi_value paths,
    uint32_t count,
    int dirfd,
    uint64_t expected_dev,
    bool check_hardlinks,
    bool check_parent_symlinks,
    WorktreeScratch *scratch) {
  char *path_buf = scratch->path_buf;
  size_t path_buf_cap = scratch->path_buf_cap;
  size_t *offsets = scratch->offsets;
  size_t *lengths = scratch->lengths;
  uint32_t *stat_indices = scratch->stat_indices;
  WorktreeFileResult *results = scratch->results;
  size_t path_buf_used = 0;
  for (uint32_t i = 0; i < count; i += 1) {
    napi_value item;
    REQUIRE(napi_get_element(env, paths, i, &item));
    size_t len = 0;
    if (!utf8_length(env, item, &len) || len == 0 || len >= PATH_MAX)
      return reject(env, "A valid relative path string is required");
    if (path_buf_used + len + 1 > path_buf_cap) {
      size_t next_cap = path_buf_cap;
      while (next_cap < path_buf_used + len + 1) {
        if (next_cap > SIZE_MAX / 2) return fail(env, "realloc", ENOMEM);
        next_cap *= 2;
      }
      char *grown = realloc(scratch->path_buf, next_cap);
      if (grown == NULL) return fail(env, "realloc", ENOMEM);
      scratch->path_buf = grown;
      scratch->path_buf_cap = next_cap;
      path_buf = grown;
      path_buf_cap = next_cap;
    }
    offsets[i] = path_buf_used;
    lengths[i] = len;
    if (read_utf8_known(env, item, path_buf + path_buf_used, len, true) != UTF8_READ ||
        !is_safe_relative_path(path_buf + path_buf_used, len))
      return reject(env, "A valid relative path string is required");
    path_buf_used += len + 1;
  }

  size_t stat_count = 0;
  if (check_parent_symlinks) {
    for (uint32_t i = 0; i < count; i += 1) {
      const char *rel = path_buf + offsets[i];
      size_t len = lengths[i];
      size_t last_slash = len;
      for (size_t pos = len; pos > 0; pos -= 1) {
        if (rel[pos - 1] == '/') {
          last_slash = pos - 1;
          break;
        }
      }
      if (last_slash < len && last_slash > 0) {
        ParentState state = PARENT_OK;
        int parent_err = 0;
        if (!verify_parent_ancestors(
                dirfd, expected_dev, &scratch->parent_cache, rel, last_slash, &state, &parent_err))
          return fail(env, "calloc", ENOMEM);
        if (state == PARENT_SYMLINK) {
          results[i].kind = WORKTREE_FILE_SYMLINK_ANCESTOR;
          results[i].size = 0.0;
          results[i].err = 0;
          continue;
        }
        if (state == PARENT_WRONG_DEVICE) {
          results[i].kind = WORKTREE_FILE_WRONG_DEVICE;
          results[i].size = 0.0;
          results[i].err = 0;
          continue;
        }
        if (state == PARENT_MISSING) {
          results[i].kind = WORKTREE_FILE_MISSING;
          results[i].size = 0.0;
          results[i].err = parent_err;
          continue;
        }
        if (state == PARENT_ERROR) {
          results[i].kind = WORKTREE_FILE_STAT_ERROR;
          results[i].size = 0.0;
          results[i].err = parent_err;
          continue;
        }
      }
      stat_indices[stat_count] = i;
      stat_count += 1;
    }
  } else {
    for (uint32_t i = 0; i < count; i += 1) stat_indices[i] = i;
    stat_count = (size_t)count;
  }
  parent_cache_free(&scratch->parent_cache);

  if (stat_count >= 64) {
    dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    dispatch_apply(stat_count, queue, ^(size_t slot) {
      uint32_t idx = stat_indices[slot];
      inspect_one_worktree_file(
          dirfd, expected_dev, check_hardlinks, check_parent_symlinks, path_buf + offsets[idx],
          &results[idx]);
    });
  } else {
    for (size_t slot = 0; slot < stat_count; slot += 1) {
      uint32_t idx = stat_indices[slot];
      inspect_one_worktree_file(
          dirfd, expected_dev, check_hardlinks, check_parent_symlinks, path_buf + offsets[idx],
          &results[idx]);
    }
  }
  napi_value buffer;
  napi_value array;
  double *out = NULL;
  REQUIRE(
      napi_create_arraybuffer(env, (size_t)count * 3 * sizeof(double), (void **)&out, &buffer));
  for (uint32_t i = 0; i < count; i += 1) {
    out[(size_t)i * 3] = (double)results[i].kind;
    out[(size_t)i * 3 + 1] = results[i].size;
    out[(size_t)i * 3 + 2] = (double)results[i].err;
  }
  REQUIRE(napi_create_typedarray(env, napi_float64_array, (size_t)count * 3, buffer, 0, &array));
  return array;
}

static napi_value inspect_worktree_files(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 5)
    return reject(
        env, "Worktree root, device, paths, hardlink flag and parent-symlink flag are required");
  char root_path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], root_path, &failure)) return failure;
  char dev_str[32];
  size_t dev_written = 0;
  if (read_utf8(env, argv[1], dev_str, sizeof dev_str, &dev_written, true) != UTF8_READ ||
      dev_written == 0)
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

  bool check_parent_symlinks = false;
  if (napi_get_value_bool(env, argv[4], &check_parent_symlinks) != napi_ok)
    return reject(env, "A boolean checkParentSymlinks flag is required");

  if (count == 0) {
    napi_value empty_buf;
    napi_value empty_arr;
    void *empty_ptr = NULL;
    REQUIRE(napi_create_arraybuffer(env, 0, &empty_ptr, &empty_buf));
    REQUIRE(napi_create_typedarray(env, napi_float64_array, 0, empty_buf, 0, &empty_arr));
    return empty_arr;
  }

  SCOPED_FD dirfd = open_nofollow(root_path, O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) return fail(env, "open", errno);

  WorktreeScratch scratch = {
      malloc((size_t)count * 64 + 256),
      (size_t)count * 64 + 256,
      malloc((size_t)count * sizeof(size_t)),
      malloc((size_t)count * sizeof(size_t)),
      malloc((size_t)count * sizeof(uint32_t)),
      calloc((size_t)count, sizeof(WorktreeFileResult)),
      {NULL, 0, 0},
  };
  napi_value result = NULL;
  if (scratch.path_buf == NULL || scratch.offsets == NULL || scratch.lengths == NULL ||
      scratch.stat_indices == NULL || scratch.results == NULL)
    result = fail(env, "malloc", ENOMEM);
  else if (check_parent_symlinks && !parent_cache_init(&scratch.parent_cache, 64))
    result = fail(env, "calloc", ENOMEM);
  else
    result = inspect_worktree_paths(
        env, argv[2], count, dirfd, expected_dev, check_hardlinks, check_parent_symlinks, &scratch);
  worktree_scratch_free(&scratch);
  return result;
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

  for (int race = 0; race < FLOCK_RACE_ATTEMPTS; race += 1) {
    SCOPED_FD fd = open_nofollow(path, O_RDONLY | (create ? O_CREAT : 0));
    if (fd < 0) {
      if (errno == ENOENT) return make_flock_error(env, "missing");
      if (errno == ELOOP || errno == EISDIR || errno == EOPNOTSUPP)
        return make_flock_error(env, "unsafe");
      return fail(env, "open", errno);
    }
    struct stat st;
    if (fstat(fd, &st) != 0) return fail(env, "fstat", errno);
    if (!S_ISREG(st.st_mode)) return make_flock_error(env, "unsafe");
    for (;;) {
      int lock_code = lock_flock_fd(fd, lock_op);
      if (lock_code == 0) break;
      if (lock_code != EWOULDBLOCK) return fail(env, "flock", lock_code);
      if (wait_ms == 0) return make_flock_error(env, "busy");
      uint64_t now = monotonic_ns();
      if (now >= deadline) return make_flock_error(env, "busy");
      uint64_t remaining = deadline - now;
      uint64_t step_ns = remaining < 2000000ULL ? remaining : 2000000ULL;
      struct timespec delay;
      delay.tv_sec = (time_t)(step_ns / 1000000000ULL);
      delay.tv_nsec = (long)(step_ns % 1000000000ULL);
      nanosleep(&delay, NULL);
    }
    SCOPED_FLOCK locked = fd;

    if (fstat(fd, &st) != 0) return fail(env, "fstat", errno);
    if (st.st_nlink == 0) {
      if (create && race + 1 < FLOCK_RACE_ATTEMPTS) continue;
      return make_flock_error(env, "missing");
    }
    struct stat current;
    if (lstat(path, &current) != 0) {
      int code = errno;
      if (code == ENOENT) {
        if (create && race + 1 < FLOCK_RACE_ATTEMPTS) continue;
        return make_flock_error(env, "missing");
      }
      return fail(env, "lstat", code);
    }
    if (current.st_nlink == 0) {
      if (create && race + 1 < FLOCK_RACE_ATTEMPTS) continue;
      return make_flock_error(env, "missing");
    }
    if (!S_ISREG(st.st_mode) || !S_ISREG(current.st_mode) || current.st_dev != st.st_dev ||
        current.st_ino != st.st_ino || current.st_uid != st.st_uid ||
        (current.st_mode & 07777) != (st.st_mode & 07777) || current.st_nlink != st.st_nlink) {
      if (create && race + 1 < FLOCK_RACE_ATTEMPTS) continue;
      return make_flock_error(env, "unsafe");
    }

    char dev_str[32];
    char ino_str[32];
    snprintf(dev_str, sizeof dev_str, "%llu", (unsigned long long)dev_to_u64(st.st_dev));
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
        napi_set_named_property(env, object, "nlink", nlink_val) != napi_ok)
      return reject(env, "Node-API call failed while building flock result");
    if (!state_track_flock_fd(env, state, fd)) return NULL;
    take_fd(&locked);
    take_fd(&fd);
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
  if (release_flock_fd(fd) != 0) return fail(env, "close", errno);
  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  return undef;
}

static int read_up_to(int fd, char *buffer, size_t want, size_t *total) {
  *total = 0;
  while (*total < want) {
    ssize_t n = read(fd, buffer + *total, want - *total);
    if (n < 0) {
      if (errno == EINTR) continue;
      return errno;
    }
    if (n == 0) return 0;
    *total += (size_t)n;
  }
  return 0;
}

static napi_value probe_flock_marker(
    napi_env env, const char *path, bool shared, const char *expected, size_t expected_len) {
  for (int race = 0; race < FLOCK_RACE_ATTEMPTS; race += 1) {
    SCOPED_FD fd = open_nofollow(path, O_RDONLY);
    if (fd < 0) {
      int code = errno;
      if (code == ENOENT) return text(env, "missing");
      if (code == ELOOP || code == EISDIR || code == EOPNOTSUPP) return text(env, "unsafe");
      return fail(env, "open", code);
    }
    struct stat st;
    if (fstat(fd, &st) != 0) return fail(env, "fstat", errno);
    if (st.st_nlink == 0) {
      if (race + 1 < FLOCK_RACE_ATTEMPTS) continue;
      return text(env, "missing");
    }
    if (!S_ISREG(st.st_mode) || st.st_nlink > 1 || st.st_uid != geteuid() ||
        (st.st_mode & 0077) != 0)
      return text(env, "unsafe");
    int lock_code = lock_flock_fd(fd, (shared ? LOCK_SH : LOCK_EX) | LOCK_NB);
    if (lock_code == EWOULDBLOCK) return text(env, "held");
    if (lock_code != 0) return fail(env, "flock", lock_code);
    SCOPED_FLOCK locked = fd;
    if (fstat(fd, &st) != 0) return fail(env, "fstat", errno);
    if (st.st_nlink == 0) {
      if (race + 1 < FLOCK_RACE_ATTEMPTS) continue;
      return text(env, "missing");
    }
    struct stat current;
    if (lstat(path, &current) != 0) {
      int code = errno;
      if (code == ENOENT) {
        if (race + 1 < FLOCK_RACE_ATTEMPTS) continue;
        return text(env, "missing");
      }
      return fail(env, "lstat", code);
    }
    if (current.st_nlink == 0) {
      if (race + 1 < FLOCK_RACE_ATTEMPTS) continue;
      return text(env, "missing");
    }
    if (!S_ISREG(st.st_mode) || !S_ISREG(current.st_mode) || st.st_nlink > 1 ||
        st.st_uid != geteuid() || (st.st_mode & 0077) != 0 || current.st_dev != st.st_dev ||
        current.st_ino != st.st_ino || current.st_uid != st.st_uid ||
        (current.st_mode & 07777) != (st.st_mode & 07777) || current.st_nlink != st.st_nlink) {
      if (S_ISREG(current.st_mode) && race + 1 < FLOCK_RACE_ATTEMPTS) continue;
      return text(env, "unsafe");
    }
    if (expected == NULL) return text(env, "free");
    size_t want = expected_len + 1;
    char actual_stack[4096];
    char *actual_heap = want > sizeof actual_stack ? malloc(want) : NULL;
    if (want > sizeof actual_stack && actual_heap == NULL) return fail(env, "malloc", ENOMEM);
    char *actual = actual_heap != NULL ? actual_heap : actual_stack;
    size_t total = 0;
    int read_code = read_up_to(fd, actual, want, &total);
    if (read_code != 0) {
      free(actual_heap);
      return fail(env, "read", read_code);
    }
    bool matched =
        total == expected_len && (expected_len == 0 || memcmp(actual, expected, expected_len) == 0);
    free(actual_heap);
    return text(env, matched ? "free" : "mismatch");
  }
  return text(env, "unsafe");
}

static napi_value flock_probe(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "Lock path and shared flag are required");
  char path[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], path, &failure)) return failure;
  bool shared = false;
  if (napi_get_value_bool(env, argv[1], &shared) != napi_ok)
    return reject(env, "A boolean shared flag is required");

  napi_valuetype marker_type = napi_undefined;
  if (argc >= 3) REQUIRE(napi_typeof(env, argv[2], &marker_type));
  if (marker_type == napi_undefined || marker_type == napi_null)
    return probe_flock_marker(env, path, shared, NULL, 0);
  size_t expected_len = 0;
  if (!utf8_length(env, argv[2], &expected_len))
    return reject(env, "An expected marker string is required");
  if (expected_len > 65536) return reject(env, "Expected marker is too long");
  char expected_stack[4096];
  char *expected_heap =
      expected_len >= sizeof expected_stack ? malloc(expected_len + 1) : NULL;
  if (expected_len >= sizeof expected_stack && expected_heap == NULL)
    return fail(env, "malloc", ENOMEM);
  char *expected = expected_heap != NULL ? expected_heap : expected_stack;
  napi_value result =
      read_utf8_known(env, argv[2], expected, expected_len, false) != UTF8_READ
          ? reject(env, "Cannot read expected marker string")
          : probe_flock_marker(env, path, shared, expected, expected_len);
  free(expected_heap);
  return result;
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
  size_t argc = 5;
  napi_value argv[5];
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
  bool watch_write = false;
  if (argc >= 5) {
    napi_valuetype write_type = napi_undefined;
    REQUIRE(napi_typeof(env, argv[4], &write_type));
    if (write_type != napi_undefined && write_type != napi_null) {
      if (napi_get_value_bool(env, argv[4], &watch_write) != napi_ok)
        return reject(env, "A boolean watchWrite flag is required");
    }
  }

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  VnodeWatcher *watcher = find_watcher(env, state, id);
  if (watcher == NULL) return NULL;

  SCOPED_FD fd = open_nofollow(path, O_EVTONLY | (is_dir ? O_DIRECTORY : 0));
  if (fd < 0) {
    napi_value result;
    REQUIRE(napi_get_boolean(env, false, &result));
    return result;
  }
  uint32_t fflags =
      is_dir
          ? (uint32_t)(NOTE_WRITE | NOTE_DELETE | NOTE_RENAME | NOTE_ATTRIB | NOTE_REVOKE)
          : (watch_write
                 ? (uint32_t)(NOTE_WRITE | NOTE_EXTEND | NOTE_DELETE | NOTE_RENAME | NOTE_ATTRIB |
                              NOTE_LINK | NOTE_REVOKE)
                 : (uint32_t)(NOTE_DELETE | NOTE_RENAME | NOTE_ATTRIB | NOTE_LINK | NOTE_REVOKE));
  struct kevent change;
  EV_SET(&change, (uintptr_t)fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0,
         (void *)(uintptr_t)(uint32_t)key);
  int registered = -1;
  do {
    registered = kevent(watcher->kq, &change, 1, NULL, 0, NULL);
  } while (registered != 0 && errno == EINTR);
  if (registered != 0) {
    napi_value result;
    REQUIRE(napi_get_boolean(env, false, &result));
    return result;
  }
  if (watcher->count == watcher->capacity) {
    size_t next_cap = watcher->capacity == 0 ? 16 : watcher->capacity * 2;
    if (next_cap < watcher->capacity || next_cap > SIZE_MAX / sizeof(VnodeEntry))
      return fail(env, "realloc", ENOMEM);
    VnodeEntry *grown = realloc(watcher->entries, next_cap * sizeof(VnodeEntry));
    if (grown == NULL) return fail(env, "realloc", ENOMEM);
    watcher->entries = grown;
    watcher->capacity = next_cap;
  }
  watcher->entries[watcher->count].fd = take_fd(&fd);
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
  int fd = open_nofollow(path, O_RDONLY);
  if (fd < 0) return false;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 ||
      (uint64_t)st.st_size >= (uint64_t)out_size) {
    close(fd);
    return false;
  }
  size_t total = 0;
  for (;;) {
    if (total == out_size) {
      close(fd);
      return false;
    }
    ssize_t n = read(fd, out + total, out_size - total);
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return false;
    }
    if (n == 0) break;
    total += (size_t)n;
  }
  close(fd);
  if (total == 0 || total >= out_size || memchr(out, '\0', total) != NULL) return false;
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

static bool is_canonical_real_directory(const char *path) {
  struct stat st;
  if (lstat(path, &st) != 0 || !S_ISDIR(st.st_mode)) return false;
  char resolved[PATH_MAX];
  if (realpath(path, resolved) == NULL) return false;
  return strcmp(resolved, path) == 0;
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

  if (!is_canonical_real_directory(checkout) || !is_canonical_real_directory(common) ||
      !is_canonical_real_directory(admin))
    return null_val;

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
      (unsigned long long)dev_to_u64(cfg_st.st_dev),
      (unsigned long long)cfg_st.st_ino,
      (long long)cfg_st.st_size,
      (long long)cfg_st.st_mtimespec.tv_sec,
      cfg_st.st_mtimespec.tv_nsec,
      (long long)cfg_st.st_ctimespec.tv_sec,
      cfg_st.st_ctimespec.tv_nsec);

  return text(env, config_stamp);
}

#define COW_BULK_BUF_SIZE 32768
#define COW_MAX_DEPTH 64
#define REMOVE_MAX_DEPTH 128

typedef struct {
  size_t name_offset;
  size_t name_len;
  uint32_t objtype;
  uint32_t mode;
  dev_t dev;
  uint64_t ino;
  uint32_t nlink;
  int64_t size;
  struct timespec mtime;
  struct timespec atime;
  bool has_meta;
} BulkEntry;

typedef struct {
  BulkEntry *entries;
  size_t count;
  size_t cap;
  char *names;
  size_t names_used;
  size_t names_cap;
} BulkDirList;

typedef struct {
  size_t index;
  uint32_t hash;
  bool occupied;
} BulkNameSlot;

typedef struct {
  BulkNameSlot *slots;
  size_t cap;
} BulkNameMap;

static void bulk_dir_list_free(BulkDirList *list) {
  free(list->entries);
  free(list->names);
  list->entries = NULL;
  list->names = NULL;
  list->count = 0;
  list->cap = 0;
  list->names_used = 0;
  list->names_cap = 0;
}

static bool bulk_dir_list_append(
    BulkDirList *list,
    const char *name,
    size_t name_len,
    uint32_t objtype,
    uint32_t mode,
    dev_t dev,
    uint64_t ino,
    uint32_t nlink,
    int64_t size,
    struct timespec mtime,
    struct timespec atime,
    bool has_meta) {
  if (list->count == list->cap) {
    size_t next_cap = list->cap == 0 ? 32 : list->cap * 2;
    if (next_cap < list->cap || next_cap > SIZE_MAX / sizeof(BulkEntry)) return false;
    BulkEntry *grown = realloc(list->entries, next_cap * sizeof(BulkEntry));
    if (grown == NULL) return false;
    list->entries = grown;
    list->cap = next_cap;
  }
  if (name_len >= SIZE_MAX - 1 || list->names_used > SIZE_MAX - name_len - 1) return false;
  size_t needed = list->names_used + name_len + 1;
  if (needed > list->names_cap) {
    size_t next_cap = list->names_cap == 0 ? 1024 : list->names_cap;
    while (next_cap < needed) {
      if (next_cap > SIZE_MAX / 2) return false;
      next_cap *= 2;
    }
    char *grown = realloc(list->names, next_cap);
    if (grown == NULL) return false;
    list->names = grown;
    list->names_cap = next_cap;
  }
  size_t offset = list->names_used;
  memcpy(list->names + offset, name, name_len);
  list->names[offset + name_len] = '\0';
  list->names_used = needed;
  BulkEntry *entry = &list->entries[list->count];
  entry->name_offset = offset;
  entry->name_len = name_len;
  entry->objtype = objtype;
  entry->mode = mode;
  entry->dev = dev;
  entry->ino = ino;
  entry->nlink = nlink;
  entry->size = size;
  entry->mtime = mtime;
  entry->atime = atime;
  entry->has_meta = has_meta;
  list->count += 1;
  return true;
}

static bool bulk_name_map_build(BulkNameMap *map, const BulkDirList *list) {
  size_t cap = 32;
  while (cap < (list->count + 1) * 2) {
    if (cap > SIZE_MAX / (2 * sizeof(BulkNameSlot))) return false;
    cap *= 2;
  }
  map->slots = calloc(cap, sizeof(BulkNameSlot));
  if (map->slots == NULL) {
    map->cap = 0;
    return false;
  }
  map->cap = cap;
  size_t mask = cap - 1;
  for (size_t i = 0; i < list->count; i += 1) {
    const BulkEntry *entry = &list->entries[i];
    const char *name = list->names + entry->name_offset;
    uint32_t hash = fnv1a_bytes(name, entry->name_len);
    size_t slot = (size_t)hash & mask;
    while (map->slots[slot].occupied) {
      const BulkEntry *existing = &list->entries[map->slots[slot].index];
      if (map->slots[slot].hash == hash && existing->name_len == entry->name_len &&
          memcmp(list->names + existing->name_offset, name, entry->name_len) == 0) {
        map->slots[slot].index = i;
        break;
      }
      slot = (slot + 1) & mask;
    }
    if (!map->slots[slot].occupied) {
      map->slots[slot].occupied = true;
      map->slots[slot].hash = hash;
      map->slots[slot].index = i;
    }
  }
  return true;
}

static bool bulk_name_map_find(
    const BulkNameMap *map, const BulkDirList *list, const char *name, size_t len,
    size_t *out_index) {
  if (map->cap == 0 || map->slots == NULL || list->entries == NULL || list->names == NULL)
    return false;
  uint32_t hash = fnv1a_bytes(name, len);
  size_t mask = map->cap - 1;
  size_t slot = (size_t)hash & mask;
  while (map->slots[slot].occupied) {
    const BulkEntry *entry = &list->entries[map->slots[slot].index];
    if (map->slots[slot].hash == hash && entry->name_len == len &&
        memcmp(list->names + entry->name_offset, name, len) == 0) {
      *out_index = map->slots[slot].index;
      return true;
    }
    slot = (slot + 1) & mask;
  }
  return false;
}

static int read_dir_bulk(
    int dirfd, void *bulk_buf, bool with_meta, BulkDirList *out, const char **err_call) {
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  if (with_meta) {
    al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE |
                    ATTR_CMN_MODTIME | ATTR_CMN_ACCTIME | ATTR_CMN_ACCESSMASK | ATTR_CMN_FILEID;
    al.fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_DATALENGTH;
  } else {
    al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE;
  }
  for (;;) {
    int count = getattrlistbulk(dirfd, &al, bulk_buf, COW_BULK_BUF_SIZE, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      *err_call = "getattrlistbulk";
      return errno;
    }
    if (count == 0) return 0;
    size_t offset = 0;
    for (int i = 0; i < count; i += 1) {
      if (offset > COW_BULK_BUF_SIZE - sizeof(uint32_t)) {
        *err_call = "getattrlistbulk";
        return EIO;
      }
      uint32_t entry_len = 0;
      memcpy(&entry_len, (const char *)bulk_buf + offset, sizeof entry_len);
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          entry_len > COW_BULK_BUF_SIZE - offset) {
        *err_call = "getattrlistbulk";
        return EIO;
      }
      const char *entry_start = (const char *)bulk_buf + offset;
      const char *entry_end = entry_start + entry_len;
      const char *cur = entry_start + sizeof(uint32_t);
      attribute_set_t ret;
      memcpy(&ret, cur, sizeof ret);
      cur += sizeof ret;

      const char *name = NULL;
      size_t name_len = 0;
      if ((ret.commonattr & ATTR_CMN_NAME) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(attrreference_t)) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        attrreference_t ref;
        memcpy(&ref, cur, sizeof ref);
        if (ref.attr_dataoffset < 0 || (size_t)ref.attr_dataoffset > (size_t)(entry_end - cur) ||
            ref.attr_length == 0 ||
            (size_t)ref.attr_length > (size_t)(entry_end - cur) - (size_t)ref.attr_dataoffset) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        name = cur + ref.attr_dataoffset;
        name_len = strnlen(name, (size_t)ref.attr_length);
        cur += sizeof ref;
      }

      dev_t dev = 0;
      bool has_dev = false;
      if ((ret.commonattr & ATTR_CMN_DEVID) != 0) {
        if ((size_t)(entry_end - cur) < sizeof dev) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&dev, cur, sizeof dev);
        has_dev = true;
        cur += sizeof dev;
      }

      uint32_t objtype = VNON;
      bool has_objtype = false;
      if ((ret.commonattr & ATTR_CMN_OBJTYPE) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(fsobj_type_t)) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        fsobj_type_t raw_type = VNON;
        memcpy(&raw_type, cur, sizeof raw_type);
        objtype = raw_type;
        has_objtype = true;
        cur += sizeof raw_type;
      }

      struct timespec mtime = {0, 0};
      bool has_mtime = false;
      if ((ret.commonattr & ATTR_CMN_MODTIME) != 0) {
        if ((size_t)(entry_end - cur) < sizeof mtime) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&mtime, cur, sizeof mtime);
        has_mtime = true;
        cur += sizeof mtime;
      }

      struct timespec atime = {0, 0};
      bool has_atime = false;
      if ((ret.commonattr & ATTR_CMN_ACCTIME) != 0) {
        if ((size_t)(entry_end - cur) < sizeof atime) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&atime, cur, sizeof atime);
        has_atime = true;
        cur += sizeof atime;
      }

      uint32_t mode = 0;
      bool has_mode = false;
      if ((ret.commonattr & ATTR_CMN_ACCESSMASK) != 0) {
        if ((size_t)(entry_end - cur) < sizeof mode) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&mode, cur, sizeof mode);
        has_mode = true;
        cur += sizeof mode;
      }

      uint64_t ino = 0;
      bool has_ino = false;
      if ((ret.commonattr & ATTR_CMN_FILEID) != 0) {
        if ((size_t)(entry_end - cur) < sizeof ino) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&ino, cur, sizeof ino);
        has_ino = true;
        cur += sizeof ino;
      }

      uint32_t nlink = 0;
      bool has_nlink = false;
      if ((ret.fileattr & ATTR_FILE_LINKCOUNT) != 0) {
        if ((size_t)(entry_end - cur) < sizeof nlink) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&nlink, cur, sizeof nlink);
        has_nlink = true;
        cur += sizeof nlink;
      }

      int64_t size = 0;
      bool has_size = false;
      if ((ret.fileattr & ATTR_FILE_DATALENGTH) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(off_t)) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        off_t raw_size = 0;
        memcpy(&raw_size, cur, sizeof raw_size);
        size = (int64_t)raw_size;
        has_size = true;
      }

      offset += entry_len;
      if (name == NULL || name_len == 0) continue;
      if ((name_len == 1 && name[0] == '.') || (name_len == 2 && name[0] == '.' && name[1] == '.'))
        continue;
      if (!has_objtype && name_len < PATH_MAX) {
        char name_buf[PATH_MAX];
        memcpy(name_buf, name, name_len);
        name_buf[name_len] = '\0';
        struct stat st;
        if (fstatat(dirfd, name_buf, &st, AT_SYMLINK_NOFOLLOW) == 0) {
          if (S_ISREG(st.st_mode)) objtype = VREG;
          else if (S_ISDIR(st.st_mode)) objtype = VDIR;
          else if (S_ISLNK(st.st_mode)) objtype = VLNK;
          dev = st.st_dev;
          ino = (uint64_t)st.st_ino;
          nlink = (uint32_t)st.st_nlink;
          mode = (uint32_t)(st.st_mode & 07777);
          size = (int64_t)st.st_size;
          mtime = st.st_mtimespec;
          atime = st.st_atimespec;
          has_dev = true;
          has_ino = true;
          has_nlink = true;
          has_mtime = true;
          has_atime = true;
          has_mode = true;
          has_size = true;
        }
      }
      bool has_meta = with_meta && has_dev && has_ino && has_mtime && has_atime && has_mode &&
                      (objtype != VREG || (has_size && has_nlink));
      if (!bulk_dir_list_append(
              out, name, name_len, objtype, mode & 07777u, dev, ino, nlink, size, mtime, atime,
              has_meta)) {
        *err_call = "realloc";
        return ENOMEM;
      }
    }
  }
}

static int remove_entry_at(
    int dirfd, const char *name, bool is_dir_hint, dev_t expected_dev, int depth, void *bulk_buf,
    const char **err_call);

static int remove_dir_contents(
    int dirfd, dev_t expected_dev, int depth, void *bulk_buf, const char **err_call) {
  if (depth > REMOVE_MAX_DEPTH) {
    *err_call = "remove";
    return ELOOP;
  }
  BulkDirList list = {NULL, 0, 0, NULL, 0, 0};
  int code = read_dir_bulk(dirfd, bulk_buf, false, &list, err_call);
  if (code != 0) {
    bulk_dir_list_free(&list);
    return code;
  }
  for (size_t i = 0; i < list.count; i += 1) {
    const BulkEntry *entry = &list.entries[i];
    const char *child_name = list.names + entry->name_offset;
    code = remove_entry_at(
        dirfd, child_name, entry->objtype == VDIR, expected_dev, depth + 1, bulk_buf, err_call);
    if (code != 0) {
      bulk_dir_list_free(&list);
      return code;
    }
  }
  bulk_dir_list_free(&list);
  return 0;
}

static int remove_entry_at(
    int dirfd, const char *name, bool is_dir_hint, dev_t expected_dev, int depth, void *bulk_buf,
    const char **err_call) {
  if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) {
    *err_call = "remove";
    return EINVAL;
  }
  if (!is_dir_hint) {
    if (unlinkat(dirfd, name, 0) == 0 || errno == ENOENT) return 0;
    if (errno != EISDIR && errno != EPERM) {
      *err_call = "unlinkat";
      return errno;
    }
  }
  struct stat st;
  if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
    if (errno == ENOENT) return 0;
    *err_call = "fstatat";
    return errno;
  }
  if (!S_ISDIR(st.st_mode)) {
    if (unlinkat(dirfd, name, 0) == 0 || errno == ENOENT) return 0;
    *err_call = "unlinkat";
    return errno;
  }
  if (st.st_dev != expected_dev) {
    *err_call = "remove";
    return EXDEV;
  }
  int open_err = 0;
  SCOPED_FD subfd = open_dir_0700_at(dirfd, name, &open_err);
  if (subfd < 0) {
    if (open_err == ENOENT) return 0;
    *err_call = "openat";
    return open_err;
  }
  struct stat opened_st;
  if (fstat(subfd, &opened_st) != 0) {
    *err_call = "fstat";
    return errno;
  }
  if (opened_st.st_dev != expected_dev) {
    *err_call = "remove";
    return EXDEV;
  }
  if ((opened_st.st_mode & 0700) != 0700) {
    if (fchmod_retry(subfd, 0700) != 0) {
      *err_call = "fchmod";
      return errno;
    }
  }
  int code = remove_dir_contents(subfd, expected_dev, depth, bulk_buf, err_call);
  close(take_fd(&subfd));
  if (code != 0) return code;
  if (unlinkat(dirfd, name, AT_REMOVEDIR) != 0 && errno != ENOENT) {
    *err_call = "unlinkat";
    return errno;
  }
  return 0;
}

static bool path_ends_with_dot_segment(const char *path) {
  size_t len = strlen(path);
  if (len == 1 && path[0] == '.') return true;
  if (len == 2 && path[0] == '.' && path[1] == '.') return true;
  if (len >= 2 && path[len - 1] == '.' && path[len - 2] == '/') return true;
  if (len >= 3 && path[len - 1] == '.' && path[len - 2] == '.' && path[len - 3] == '/')
    return true;
  return false;
}

static int remove_path_recursive(
    const NonrootPath *target, void *bulk_buf, const char **err_call) {
  const char *path = target->text;
  if (path_ends_with_dot_segment(path)) {
    *err_call = "remove";
    return EINVAL;
  }
  struct stat st;
  if (lstat(path, &st) != 0) {
    if (errno == ENOENT) return 0;
    *err_call = "lstat";
    return errno;
  }
  if (!S_ISDIR(st.st_mode)) {
    if (unlink(path) == 0 || errno == ENOENT) return 0;
    *err_call = "unlink";
    return errno;
  }
  int open_err = 0;
  SCOPED_FD fd = open_dir_0700_at(AT_FDCWD, path, &open_err);
  if (fd < 0) {
    if (open_err == ENOENT) return 0;
    *err_call = "open";
    return open_err;
  }
  struct stat opened_st;
  if (fstat(fd, &opened_st) != 0) {
    *err_call = "fstat";
    return errno;
  }
  if ((opened_st.st_mode & 0700) != 0700) {
    if (fchmod_retry(fd, 0700) != 0) {
      *err_call = "fchmod";
      return errno;
    }
  }
  void *owned_buf = NULL;
  if (bulk_buf == NULL) {
    owned_buf = malloc(COW_BULK_BUF_SIZE);
    if (owned_buf == NULL) {
      *err_call = "malloc";
      return ENOMEM;
    }
    bulk_buf = owned_buf;
  }
  int code = remove_dir_contents(fd, opened_st.st_dev, 0, bulk_buf, err_call);
  free(owned_buf);
  close(take_fd(&fd));
  if (code != 0) return code;
  if (rmdir(path) != 0 && errno != ENOENT) {
    *err_call = "rmdir";
    return errno;
  }
  return 0;
}

static int mkdir_p_private(const NonrootPath *target, const char **err_call) {
  const char *path = target->text;
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof buf) {
    *err_call = "mkdir";
    return EINVAL;
  }
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i < len; i += 1) {
    if (buf[i] != '/') continue;
    buf[i] = '\0';
    if (mkdir(buf, 0700) != 0 && errno != EEXIST) {
      *err_call = "mkdir";
      return errno;
    }
    buf[i] = '/';
  }
  if (mkdir(buf, 0700) != 0 && errno != EEXIST) {
    *err_call = "mkdir";
    return errno;
  }
  int open_err = 0;
  SCOPED_FD fd = open_dir_0700_at(AT_FDCWD, buf, &open_err);
  if (fd < 0) {
    *err_call = "open";
    return open_err;
  }
  if (fchmod_retry(fd, 0700) != 0) {
    *err_call = "fchmod";
    return errno;
  }
  return 0;
}

static int copy_regular_file_at(
    int src_dirfd,
    const char *src_name,
    int dst_dirfd,
    const char *dst_name,
    const char **err_call) {
  SCOPED_FD sfd = openat_nofollow(src_dirfd, src_name, O_RDONLY);
  if (sfd < 0) {
    if (errno == ELOOP) return 0;
    *err_call = "openat";
    return errno;
  }
  struct stat sst;
  if (fstat(sfd, &sst) != 0) {
    *err_call = "fstat";
    return errno;
  }
  if (!S_ISREG(sst.st_mode)) return 0;
  if (clone_private_at(sfd, dst_dirfd, dst_name) == 0) {
    close(take_fd(&sfd));
    if (chmod_nofollow_at(dst_dirfd, dst_name, 0600) != 0) {
      int code = errno;
      unlinkat(dst_dirfd, dst_name, 0);
      *err_call = "fchmodat";
      return code;
    }
    return 0;
  }
  if (errno != EXDEV && errno != ENOTSUP && errno != EOPNOTSUPP && errno != EINVAL) {
    *err_call = "fclonefileat";
    return errno;
  }
  SCOPED_FD dfd = openat_nofollow(dst_dirfd, dst_name, O_WRONLY | O_CREAT | O_EXCL);
  if (dfd < 0) {
    *err_call = "openat";
    return errno;
  }
  for (;;) {
    if (fcopyfile(sfd, dfd, NULL, COPYFILE_DATA) == 0) break;
    int code = errno;
    if (code == EINTR) {
      int trunc_res = -1;
      if (lseek(sfd, 0, SEEK_SET) == 0 && lseek(dfd, 0, SEEK_SET) == 0) {
        do {
          trunc_res = ftruncate(dfd, 0);
        } while (trunc_res != 0 && errno == EINTR);
      }
      if (trunc_res == 0) continue;
      code = errno;
    }
    close(take_fd(&dfd));
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "fcopyfile";
    return code;
  }
  close(take_fd(&sfd));
  if (fchmod_retry(dfd, 0600) != 0) {
    int code = errno;
    close(take_fd(&dfd));
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "fchmod";
    return code;
  }
  struct timespec times[2];
  times[0] = sst.st_atimespec;
  times[1] = sst.st_mtimespec;
  int utime_res;
  do {
    utime_res = futimens(dfd, times);
  } while (utime_res != 0 && errno == EINTR);
  if (utime_res != 0) {
    int code = errno;
    close(take_fd(&dfd));
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "futimens";
    return code;
  }
  if (close(take_fd(&dfd)) != 0 && errno != EINTR) {
    int code = errno;
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "close";
    return code;
  }
  return 0;
}

static bool name_is_skipped(
    const char *name, size_t len, const char *const *skip_names, const size_t *skip_lens,
    size_t skip_count) {
  for (size_t i = 0; i < skip_count; i += 1) {
    if (skip_lens[i] == len && memcmp(skip_names[i], name, len) == 0) return true;
  }
  return false;
}

static int sync_dir_fds(
    int src_fd,
    int dst_fd,
    dev_t dst_dev,
    bool allow_reuse,
    const char *const *skip_names,
    const size_t *skip_lens,
    size_t skip_count,
    int depth,
    void *bulk_buf,
    const char **err_call) {
  if (depth > COW_MAX_DEPTH) {
    *err_call = "syncDirectoryCoW";
    return ELOOP;
  }
  BulkDirList src_list = {NULL, 0, 0, NULL, 0, 0};
  BulkDirList dst_list = {NULL, 0, 0, NULL, 0, 0};
  BulkNameMap kept_map = {NULL, 0};
  BulkNameMap dst_map = {NULL, 0};
  BulkDirList kept_list = {NULL, 0, 0, NULL, 0, 0};
  int code = read_dir_bulk(src_fd, bulk_buf, true, &src_list, err_call);
  if (code != 0) goto done;
  code = read_dir_bulk(dst_fd, bulk_buf, true, &dst_list, err_call);
  if (code != 0) goto done;

  for (size_t i = 0; i < src_list.count; i += 1) {
    const BulkEntry *entry = &src_list.entries[i];
    if (entry->objtype != VREG && entry->objtype != VDIR) continue;
    const char *name = src_list.names + entry->name_offset;
    if (name_is_skipped(name, entry->name_len, skip_names, skip_lens, skip_count)) continue;
    if (!bulk_dir_list_append(
            &kept_list,
            name,
            entry->name_len,
            entry->objtype,
            entry->mode,
            entry->dev,
            entry->ino,
            entry->nlink,
            entry->size,
            entry->mtime,
            entry->atime,
            entry->has_meta)) {
      *err_call = "realloc";
      code = ENOMEM;
      goto done;
    }
  }
  bulk_dir_list_free(&src_list);

  if (!bulk_name_map_build(&kept_map, &kept_list) || !bulk_name_map_build(&dst_map, &dst_list)) {
    *err_call = "calloc";
    code = ENOMEM;
    goto done;
  }

  for (size_t i = 0; i < dst_list.count; i += 1) {
    const BulkEntry *entry = &dst_list.entries[i];
    const char *name = dst_list.names + entry->name_offset;
    size_t kept_idx = 0;
    if (!bulk_name_map_find(&kept_map, &kept_list, name, entry->name_len, &kept_idx)) {
      code =
          remove_entry_at(dst_fd, name, entry->objtype == VDIR, dst_dev, depth, bulk_buf, err_call);
      if (code != 0) goto done;
    }
  }

  for (size_t i = 0; i < kept_list.count; i += 1) {
    BulkEntry *src_entry = &kept_list.entries[i];
    if (src_entry->objtype != VREG) continue;
    const char *name = kept_list.names + src_entry->name_offset;
    if (!src_entry->has_meta) {
      struct stat st;
      if (fstatat(src_fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
        *err_call = "fstatat";
        code = errno;
        goto done;
      }
      if (!S_ISREG(st.st_mode)) continue;
      src_entry->dev = st.st_dev;
      src_entry->ino = (uint64_t)st.st_ino;
      src_entry->nlink = (uint32_t)st.st_nlink;
      src_entry->size = (int64_t)st.st_size;
      src_entry->mtime = st.st_mtimespec;
      src_entry->atime = st.st_atimespec;
      src_entry->mode = (uint32_t)(st.st_mode & 07777);
      src_entry->has_meta = true;
    }
    size_t dst_idx = 0;
    bool dst_exists = bulk_name_map_find(&dst_map, &dst_list, name, src_entry->name_len, &dst_idx);
    if (dst_exists) {
      BulkEntry *dst_entry = &dst_list.entries[dst_idx];
      if (allow_reuse && dst_entry->objtype == VREG) {
        if (!dst_entry->has_meta) {
          struct stat dst_st;
          if (fstatat(dst_fd, name, &dst_st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISREG(dst_st.st_mode)) {
            dst_entry->dev = dst_st.st_dev;
            dst_entry->ino = (uint64_t)dst_st.st_ino;
            dst_entry->nlink = (uint32_t)dst_st.st_nlink;
            dst_entry->size = (int64_t)dst_st.st_size;
            dst_entry->mtime = dst_st.st_mtimespec;
            dst_entry->mode = (uint32_t)(dst_st.st_mode & 07777);
            dst_entry->has_meta = true;
          }
        }
        bool same_file = dst_entry->dev == src_entry->dev && dst_entry->ino == src_entry->ino;
        if (dst_entry->has_meta && !same_file && dst_entry->nlink == 1u &&
            dst_entry->size == src_entry->size &&
            dst_entry->mtime.tv_sec == src_entry->mtime.tv_sec &&
            dst_entry->mtime.tv_nsec == src_entry->mtime.tv_nsec &&
            (dst_entry->mode & 07777u) == 0600u)
          continue;
      }
      code = remove_entry_at(
          dst_fd, name, dst_entry->objtype == VDIR, dst_dev, depth, bulk_buf, err_call);
      if (code != 0) goto done;
    }
    code = copy_regular_file_at(src_fd, name, dst_fd, name, err_call);
    if (code != 0) goto done;
  }

  for (size_t i = 0; i < kept_list.count; i += 1) {
    const BulkEntry *src_entry = &kept_list.entries[i];
    if (src_entry->objtype != VDIR) continue;
    const char *name = kept_list.names + src_entry->name_offset;
    size_t dst_idx = 0;
    bool dst_exists = bulk_name_map_find(&dst_map, &dst_list, name, src_entry->name_len, &dst_idx);
    bool need_mkdir = !dst_exists;
    bool need_chmod = !dst_exists;
    if (dst_exists) {
      const BulkEntry *dst_entry = &dst_list.entries[dst_idx];
      if (dst_entry->objtype != VDIR) {
        code = remove_entry_at(dst_fd, name, false, dst_dev, depth, bulk_buf, err_call);
        if (code != 0) goto done;
        need_mkdir = true;
        need_chmod = true;
      } else {
        if (dst_entry->has_meta && dst_entry->dev != dst_dev) {
          *err_call = "syncDirectoryCoW";
          code = EXDEV;
          goto done;
        }
        if (!dst_entry->has_meta || (dst_entry->mode & 07777u) != 0700u) need_chmod = true;
      }
    }
    if (need_mkdir && mkdirat(dst_fd, name, 0700) != 0 && errno != EEXIST) {
      *err_call = "mkdirat";
      code = errno;
      goto done;
    }
    SCOPED_FD sub_src = openat_nofollow(src_fd, name, O_RDONLY | O_DIRECTORY);
    if (sub_src < 0) {
      *err_call = "openat";
      code = errno;
      goto done;
    }
    int sub_dst_err = 0;
    SCOPED_FD sub_dst = open_dir_0700_at(dst_fd, name, &sub_dst_err);
    if (sub_dst < 0) {
      code = sub_dst_err;
      *err_call = "openat";
      goto done;
    }
    struct stat sub_src_st;
    struct stat sub_dst_st;
    if (fstat(sub_src, &sub_src_st) != 0 || fstat(sub_dst, &sub_dst_st) != 0) {
      code = errno;
      *err_call = "fstat";
      goto done;
    }
    if (sub_src_st.st_dev == sub_dst_st.st_dev && sub_src_st.st_ino == sub_dst_st.st_ino) {
      *err_call = "syncDirectoryCoW";
      code = EINVAL;
      goto done;
    }
    if (sub_dst_st.st_dev != dst_dev) {
      *err_call = "syncDirectoryCoW";
      code = EXDEV;
      goto done;
    }
    if ((need_chmod || (sub_dst_st.st_mode & 07777) != 0700) && fchmod_retry(sub_dst, 0700) != 0) {
      code = errno;
      *err_call = "fchmod";
      goto done;
    }
    code = sync_dir_fds(
        sub_src, sub_dst, dst_dev, allow_reuse, skip_names, skip_lens, skip_count, depth + 1,
        bulk_buf, err_call);
    if (code != 0) goto done;
  }

done:
  free(kept_map.slots);
  free(dst_map.slots);
  bulk_dir_list_free(&src_list);
  bulk_dir_list_free(&dst_list);
  bulk_dir_list_free(&kept_list);
  return code;
}

static bool read_nonroot_path(
    napi_env env, napi_value value, NonrootPath *target, napi_value *failure) {
  if (!read_string(env, value, target->text, failure)) return false;
  size_t len = strlen(target->text);
  if (len == 0 || target->text[len - 1] == '/') {
    *failure = reject(env, "Path must not be empty or end with a trailing slash");
    return false;
  }
  return true;
}

static napi_value sync_file_cow(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3)
    return reject(env, "Source path, destination path and allowReuse flag are required");
  NonrootPath source_path;
  NonrootPath destination_path;
  napi_value failure;
  if (!read_nonroot_path(env, argv[0], &source_path, &failure) ||
      !read_nonroot_path(env, argv[1], &destination_path, &failure))
    return failure;
  if (path_ends_with_dot_segment(destination_path.text))
    return reject(env, "Path must not end with a dot segment");
  const char *source = source_path.text;
  const char *destination = destination_path.text;
  bool allow_reuse = false;
  if (napi_get_value_bool(env, argv[2], &allow_reuse) != napi_ok)
    return reject(env, "A boolean allowReuse flag is required");

  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));

  struct stat src_st;
  if (lstat(source, &src_st) != 0) return fail(env, "lstat", errno);
  if (!S_ISREG(src_st.st_mode)) return undef;

  struct stat dst_st;
  bool dst_exists = false;
  if (lstat(destination, &dst_st) == 0) {
    dst_exists = true;
    if (src_st.st_dev == dst_st.st_dev && src_st.st_ino == dst_st.st_ino)
      return reject(env, "Source and destination refer to the same file");
    if (allow_reuse && S_ISREG(dst_st.st_mode) && dst_st.st_nlink == 1 &&
        dst_st.st_size == src_st.st_size &&
        dst_st.st_mtimespec.tv_sec == src_st.st_mtimespec.tv_sec &&
        dst_st.st_mtimespec.tv_nsec == src_st.st_mtimespec.tv_nsec &&
        (dst_st.st_mode & 07777) == 0600) {
      return undef;
    }
  } else if (errno != ENOENT) {
    return fail(env, "lstat", errno);
  }

  const char *err_call = "syncFileCoW";
  if (dst_exists) {
    int rm_code = remove_path_recursive(&destination_path, NULL, &err_call);
    if (rm_code != 0) return fail(env, err_call, rm_code);
  }

  int copy_code = copy_regular_file_at(AT_FDCWD, source, AT_FDCWD, destination, &err_call);
  if (copy_code != 0) return fail(env, err_call, copy_code);
  return undef;
}

typedef struct {
  char **names;
  size_t *lens;
  size_t count;
} SkipNames;

static void skip_names_free(SkipNames *skip) {
  if (skip->names != NULL) {
    for (size_t i = 0; i < skip->count; i += 1) free(skip->names[i]);
  }
  free(skip->names);
  free(skip->lens);
  skip->names = NULL;
  skip->lens = NULL;
  skip->count = 0;
}

static napi_value sync_directory_into(
    napi_env env,
    napi_value skip_array,
    const NonrootPath *source_path,
    const NonrootPath *destination_path,
    bool allow_reuse,
    SkipNames *skip,
    void *bulk_buf) {
  const char *source = source_path->text;
  const char *destination = destination_path->text;
  for (uint32_t i = 0; i < (uint32_t)skip->count; i += 1) {
    napi_value item;
    REQUIRE(napi_get_element(env, skip_array, i, &item));
    size_t len = 0;
    if (!utf8_length(env, item, &len) || len >= PATH_MAX)
      return reject(env, "A valid skip name string is required");
    skip->names[i] = malloc(len + 1);
    if (skip->names[i] == NULL) return fail(env, "malloc", ENOMEM);
    if (read_utf8_known(env, item, skip->names[i], len, true) != UTF8_READ)
      return reject(env, "A valid skip name string is required");
    skip->lens[i] = len;
  }

  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  const char *err_call = "syncDirectoryCoW";
  struct stat src_st;
  if (lstat(source, &src_st) != 0) {
    if (errno == ENOENT) {
      int rm_code = remove_path_recursive(destination_path, bulk_buf, &err_call);
      return rm_code != 0 ? fail(env, err_call, rm_code) : undef;
    }
    return fail(env, "lstat", errno);
  }
  if (!S_ISDIR(src_st.st_mode)) {
    struct stat check_dst;
    if (lstat(destination, &check_dst) == 0 && src_st.st_dev == check_dst.st_dev &&
        src_st.st_ino == check_dst.st_ino)
      return reject(env, "Source and destination refer to the same entry");
    int rm_code = remove_path_recursive(destination_path, bulk_buf, &err_call);
    return rm_code != 0 ? fail(env, err_call, rm_code) : undef;
  }

  struct stat dst_st;
  if (lstat(destination, &dst_st) != 0) {
    if (errno != ENOENT) return fail(env, "lstat", errno);
    int mk_code = mkdir_p_private(destination_path, &err_call);
    if (mk_code != 0) return fail(env, err_call, mk_code);
  } else {
    if (src_st.st_dev == dst_st.st_dev && src_st.st_ino == dst_st.st_ino)
      return reject(env, "Source and destination refer to the same directory");
    if (!S_ISDIR(dst_st.st_mode)) {
      int rm_code = remove_path_recursive(destination_path, bulk_buf, &err_call);
      if (rm_code != 0) return fail(env, err_call, rm_code);
      int mk_code = mkdir_p_private(destination_path, &err_call);
      if (mk_code != 0) return fail(env, err_call, mk_code);
    }
  }

  SCOPED_FD src_fd = open_nofollow(source, O_RDONLY | O_DIRECTORY);
  if (src_fd < 0) return fail(env, "open", errno);
  int dst_open_err = 0;
  SCOPED_FD dst_fd = open_dir_0700_at(AT_FDCWD, destination, &dst_open_err);
  if (dst_fd < 0) return fail(env, "open", dst_open_err);

  struct stat src_open;
  struct stat dst_open;
  if (fstat(src_fd, &src_open) != 0 || fstat(dst_fd, &dst_open) != 0)
    return fail(env, "fstat", errno);
  if (src_open.st_dev == dst_open.st_dev && src_open.st_ino == dst_open.st_ino)
    return reject(env, "Source and destination refer to the same directory");
  if ((dst_open.st_mode & 07777) != 0700 && fchmod_retry(dst_fd, 0700) != 0)
    return fail(env, "fchmod", errno);

  int sync_code = sync_dir_fds(
      src_fd,
      dst_fd,
      dst_open.st_dev,
      allow_reuse,
      (const char *const *)skip->names,
      skip->lens,
      skip->count,
      0,
      bulk_buf,
      &err_call);
  return sync_code != 0 ? fail(env, err_call, sync_code) : undef;
}

static napi_value sync_directory_cow(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4)
    return reject(
        env, "Source path, destination path, allowReuse flag and skipNames array are required");
  NonrootPath source_path;
  NonrootPath destination_path;
  napi_value failure;
  if (!read_nonroot_path(env, argv[0], &source_path, &failure) ||
      !read_nonroot_path(env, argv[1], &destination_path, &failure))
    return failure;
  if (path_ends_with_dot_segment(destination_path.text))
    return reject(env, "Path must not end with a dot segment");
  bool allow_reuse = false;
  if (napi_get_value_bool(env, argv[2], &allow_reuse) != napi_ok)
    return reject(env, "A boolean allowReuse flag is required");
  bool is_array = false;
  REQUIRE(napi_is_array(env, argv[3], &is_array));
  if (!is_array) return reject(env, "A skipNames string array is required");
  uint32_t skip_count_u32 = 0;
  REQUIRE(napi_get_array_length(env, argv[3], &skip_count_u32));
  size_t skip_count = (size_t)skip_count_u32;

  SkipNames skip = {
      skip_count > 0 ? calloc(skip_count, sizeof(char *)) : NULL,
      skip_count > 0 ? calloc(skip_count, sizeof(size_t)) : NULL,
      skip_count,
  };
  void *bulk_buf = malloc(COW_BULK_BUF_SIZE);
  napi_value result = NULL;
  if (skip_count > 0 && (skip.names == NULL || skip.lens == NULL))
    result = fail(env, "calloc", ENOMEM);
  else if (bulk_buf == NULL)
    result = fail(env, "malloc", ENOMEM);
  else
    result = sync_directory_into(
        env, argv[3], &source_path, &destination_path, allow_reuse, &skip, bulk_buf);
  skip_names_free(&skip);
  free(bulk_buf);
  return result;
}

static bool read_bounded_string(
    napi_env env, napi_value value, char *buf, size_t cap, const char *message) {
  size_t length = 0;
  if (read_utf8(env, value, buf, cap, &length, true) != UTF8_READ || length == 0) {
    reject(env, message);
    return false;
  }
  return true;
}

static bool read_absolute_normalized_path(
    napi_env env, napi_value value, AbsolutePath *target, napi_value *failure) {
  const char *path = target->text;
  if (!read_string(env, value, target->text, failure)) return false;
  size_t len = strlen(path);
  if (len == 0 || path[0] != '/') {
    *failure = reject(env, "An absolute path string is required");
    return false;
  }
  if (len > 1 && path[len - 1] == '/') {
    *failure = reject(env, "Path must not end with a trailing slash");
    return false;
  }
  if (len > 1) {
    size_t seg_start = 1;
    for (size_t i = 1; i <= len; i += 1) {
      if (i == len || path[i] == '/') {
        size_t seg_len = i - seg_start;
        if (seg_len == 0 || (seg_len == 1 && path[seg_start] == '.') ||
            (seg_len == 2 && path[seg_start] == '.' && path[seg_start + 1] == '.')) {
          *failure = reject(env, "A normalized absolute path string is required");
          return false;
        }
        seg_start = i + 1;
      }
    }
  }
  return true;
}

static napi_value remove_path_recursive_js(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "A path string is required");
  NonrootPath target;
  napi_value failure;
  if (!read_nonroot_path(env, argv[0], &target, &failure)) return failure;
  if (path_ends_with_dot_segment(target.text))
    return reject(env, "Path must not end with a dot segment");
  const char *err_call = "removePathRecursive";
  int code = remove_path_recursive(&target, NULL, &err_call);
  if (code != 0) return fail(env, err_call, code);
  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  return undef;
}

static bool is_unsafe_work_errno(int code) {
  return code == ELOOP || code == ENOTDIR || code == EISDIR;
}

static bool is_lower_hex_char(char c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
}

static bool is_attempt_uuid(const char *name, size_t len) {
  if (len != 36) return false;
  for (size_t i = 0; i < 36; i += 1) {
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (name[i] != '-') return false;
    } else if (!is_lower_hex_char(name[i])) {
      return false;
    }
  }
  return true;
}

static bool is_work_log_name(const char *name, size_t len) {
  if ((len == 10 && memcmp(name, "stdout.log", 10) == 0) ||
      (len == 10 && memcmp(name, "stderr.log", 10) == 0) ||
      (len == 10 && memcmp(name, "result.txt", 10) == 0))
    return true;
  return len == 51 && memcmp(name, "result.txt.", 11) == 0 && is_attempt_uuid(name + 11, 36) &&
         memcmp(name + 47, ".tmp", 4) == 0;
}

static int mkdir_p_missing(const AbsolutePath *target) {
  const char *path = target->text;
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof buf) return EINVAL;
  memcpy(buf, path, len + 1);
  size_t existing_len = len;
  while (existing_len > 1) {
    struct stat st;
    if (lstat(buf, &st) == 0) {
      if (S_ISLNK(st.st_mode)) return ELOOP;
      if (!S_ISDIR(st.st_mode)) return ENOTDIR;
      break;
    }
    if (errno != ENOENT) return errno;
    while (existing_len > 1 && buf[existing_len - 1] == '/') existing_len -= 1;
    while (existing_len > 1 && buf[existing_len - 1] != '/') existing_len -= 1;
    while (existing_len > 1 && buf[existing_len - 1] == '/') existing_len -= 1;
    buf[existing_len] = '\0';
  }
  memcpy(buf, path, len + 1);
  for (size_t i = existing_len + 1; i <= len; i += 1) {
    if (i < len && buf[i] != '/') continue;
    if (buf[i - 1] == '/') continue;
    char saved = buf[i];
    buf[i] = '\0';
    if (mkdir(buf, 0700) != 0) {
      if (errno != EEXIST) return errno;
      struct stat existing_st;
      if (lstat(buf, &existing_st) != 0) return errno;
      if (S_ISLNK(existing_st.st_mode)) return ELOOP;
      if (!S_ISDIR(existing_st.st_mode)) return ENOTDIR;
    }
    buf[i] = saved;
  }
  return 0;
}

static bool ensure_work_dir_open(
    int parent_fd,
    const char *name,
    const AbsolutePath *full_path,
    int *out_fd,
    const char **kind_out,
    int *err_out) {
  struct stat st;
  int stat_res = parent_fd >= 0 ? fstatat(parent_fd, name, &st, AT_SYMLINK_NOFOLLOW)
                                : lstat(full_path->text, &st);
  if (stat_res != 0) {
    if (errno != ENOENT) {
      int code = errno;
      *kind_out = is_unsafe_work_errno(code) ? "unsafe-path" : "error";
      *err_out = code;
      return false;
    }
    int mk_err = 0;
    if (parent_fd >= 0) {
      if (mkdirat(parent_fd, name, 0700) != 0 && errno != EEXIST) mk_err = errno;
    } else {
      mk_err = mkdir_p_missing(full_path);
    }
    if (mk_err != 0) {
      *kind_out = is_unsafe_work_errno(mk_err) ? "unsafe-path" : "error";
      *err_out = mk_err;
      return false;
    }
    stat_res = parent_fd >= 0 ? fstatat(parent_fd, name, &st, AT_SYMLINK_NOFOLLOW)
                              : lstat(full_path->text, &st);
    if (stat_res != 0) {
      int code = errno;
      if (code == ENOENT || is_unsafe_work_errno(code)) {
        *kind_out = "unsafe-path";
        *err_out = 0;
      } else {
        *kind_out = "error";
        *err_out = code;
      }
      return false;
    }
  }
  if (!S_ISDIR(st.st_mode)) {
    *kind_out = "unsafe-path";
    *err_out = 0;
    return false;
  }
  SCOPED_FD fd = parent_fd >= 0 ? openat_nofollow(parent_fd, name, O_RDONLY | O_DIRECTORY)
                                : open_nofollow(full_path->text, O_RDONLY | O_DIRECTORY);
  if (fd < 0) {
    int code = errno;
    *kind_out = is_unsafe_work_errno(code) ? "unsafe-path" : "error";
    *err_out = code;
    return false;
  }
  struct stat fst;
  if (fstat(fd, &fst) != 0) {
    int code = errno;
    *kind_out = is_unsafe_work_errno(code) ? "unsafe-path" : "error";
    *err_out = code;
    return false;
  }
  if (!S_ISDIR(fst.st_mode) || fst.st_dev != st.st_dev || fst.st_ino != st.st_ino) {
    *kind_out = "unsafe-path";
    *err_out = 0;
    return false;
  }
  if ((fst.st_mode & 07777) != 0700 && fchmod_retry(fd, 0700) != 0) {
    int code = errno;
    *kind_out = is_unsafe_work_errno(code) ? "unsafe-path" : "error";
    *err_out = code;
    return false;
  }
  if (out_fd != NULL) *out_fd = take_fd(&fd);
  return true;
}

static const char *direct_child_name(const char *parent, const char *child) {
  size_t parent_len = strlen(parent);
  size_t child_len = strlen(child);
  if (parent_len == 1 && parent[0] == '/') {
    if (child_len > 1 && child[0] == '/' && strchr(child + 1, '/') == NULL) return child + 1;
    return NULL;
  }
  if (child_len > parent_len + 1 && strncmp(child, parent, parent_len) == 0 &&
      child[parent_len] == '/' && strchr(child + parent_len + 1, '/') == NULL)
    return child + parent_len + 1;
  return NULL;
}

static napi_value make_work_layout_error(napi_env env, const char *kind, int err_code) {
  napi_value object;
  napi_value ok_val;
  napi_value kind_val = text(env, kind);
  if (kind_val == NULL) return NULL;
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_get_boolean(env, false, &ok_val));
  REQUIRE(napi_set_named_property(env, object, "ok", ok_val));
  REQUIRE(napi_set_named_property(env, object, "kind", kind_val));
  if (err_code != 0) {
    napi_value code_val;
    REQUIRE(napi_create_int32(env, (int32_t)err_code, &code_val));
    REQUIRE(napi_set_named_property(env, object, "err", code_val));
  }
  return object;
}

typedef struct {
  const char *kind;
  int code;
} LayoutFault;

static const LayoutFault LAYOUT_OK = {NULL, 0};

static LayoutFault layout_fault(const char *kind, int code) {
  LayoutFault fault = {kind, code};
  return fault;
}

static LayoutFault layout_errno(int code) {
  return layout_fault(is_unsafe_work_errno(code) ? "unsafe-path" : "error", code);
}

static LayoutFault check_log_entries(int subfd, const BulkDirList *children) {
  for (size_t j = 0; j < children->count; j += 1) {
    const BulkEntry *child = &children->entries[j];
    const char *cname = children->names + child->name_offset;
    if (child->objtype == VLNK) return layout_fault("unsafe-path", 0);
    if (child->objtype != VREG || !is_work_log_name(cname, child->name_len))
      return layout_fault("unsupported-format", 0);
    if (child->has_meta && (child->mode & 07777u) == 0600u) continue;
    SCOPED_FD cfd = openat_nofollow(subfd, cname, O_RDONLY);
    if (cfd < 0) return layout_errno(errno);
    struct stat cst;
    if (fstat(cfd, &cst) != 0) return layout_errno(errno);
    if (!S_ISREG(cst.st_mode)) return layout_fault("unsafe-path", 0);
    if ((cst.st_mode & 07777) != 0600 && fchmod_retry(cfd, 0600) != 0) return layout_errno(errno);
  }
  return LAYOUT_OK;
}

static LayoutFault check_attempt_logs(int subfd, void *bulk_buf) {
  const char *bulk_call = "getattrlistbulk";
  BulkDirList children = {NULL, 0, 0, NULL, 0, 0};
  int code = read_dir_bulk(subfd, bulk_buf, true, &children, &bulk_call);
  LayoutFault fault = code != 0 ? layout_errno(code) : check_log_entries(subfd, &children);
  bulk_dir_list_free(&children);
  return fault;
}

static LayoutFault check_attempt_entries(int root_fd, void *bulk_buf, const BulkDirList *attempts) {
  for (size_t i = 0; i < attempts->count; i += 1) {
    const BulkEntry *entry = &attempts->entries[i];
    const char *name = attempts->names + entry->name_offset;
    if (entry->objtype == VLNK) return layout_fault("unsafe-path", 0);
    if (entry->objtype != VDIR || !is_attempt_uuid(name, entry->name_len))
      return layout_fault("unsupported-format", 0);
    SCOPED_FD subfd = openat_nofollow(root_fd, name, O_RDONLY | O_DIRECTORY);
    if (subfd < 0) return layout_errno(errno);
    if (!entry->has_meta || (entry->mode & 07777u) != 0700u) {
      struct stat st;
      if (fstat(subfd, &st) != 0) return layout_errno(errno);
      if (!S_ISDIR(st.st_mode)) return layout_fault("unsafe-path", 0);
      if ((st.st_mode & 07777) != 0700 && fchmod_retry(subfd, 0700) != 0) return layout_errno(errno);
    }
    LayoutFault fault = check_attempt_logs(subfd, bulk_buf);
    if (fault.kind != NULL) return fault;
  }
  return LAYOUT_OK;
}

static LayoutFault check_work_attempts(int root_fd, void *bulk_buf) {
  const char *bulk_call = "getattrlistbulk";
  BulkDirList attempts = {NULL, 0, 0, NULL, 0, 0};
  int code = read_dir_bulk(root_fd, bulk_buf, true, &attempts, &bulk_call);
  LayoutFault fault =
      code != 0 ? layout_errno(code) : check_attempt_entries(root_fd, bulk_buf, &attempts);
  bulk_dir_list_free(&attempts);
  return fault;
}

static napi_value work_layout_errno(napi_env env, int code) {
  return make_work_layout_error(env, is_unsafe_work_errno(code) ? "unsafe-path" : "error", code);
}

static napi_value inspect_work_store_layout(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4)
    return reject(env, "Home, work, root and database paths are required");
  AbsolutePath home;
  AbsolutePath work;
  AbsolutePath root;
  AbsolutePath db;
  napi_value failure;
  if (!read_absolute_normalized_path(env, argv[0], &home, &failure) ||
      !read_absolute_normalized_path(env, argv[1], &work, &failure) ||
      !read_absolute_normalized_path(env, argv[2], &root, &failure) ||
      !read_absolute_normalized_path(env, argv[3], &db, &failure))
    return failure;
  const char *db_path = db.text;

  const char *err_kind = NULL;
  int err_code = 0;
  SCOPED_FD home_fd = -1;
  SCOPED_FD work_fd = -1;
  SCOPED_FD root_fd = -1;

  if (!ensure_work_dir_open(-1, NULL, &home, &home_fd, &err_kind, &err_code))
    return make_work_layout_error(env, err_kind, err_code);
  const char *work_rel = direct_child_name(home.text, work.text);
  bool work_ok =
      work_rel != NULL
          ? ensure_work_dir_open(home_fd, work_rel, NULL, &work_fd, &err_kind, &err_code)
          : ensure_work_dir_open(-1, NULL, &work, &work_fd, &err_kind, &err_code);
  if (!work_ok) return make_work_layout_error(env, err_kind, err_code);
  const char *root_rel = direct_child_name(work.text, root.text);
  bool root_ok =
      root_rel != NULL
          ? ensure_work_dir_open(work_fd, root_rel, NULL, &root_fd, &err_kind, &err_code)
          : ensure_work_dir_open(-1, NULL, &root, &root_fd, &err_kind, &err_code);
  if (!root_ok) return make_work_layout_error(env, err_kind, err_code);

  void *bulk_buf = malloc(COW_BULK_BUF_SIZE);
  if (bulk_buf == NULL) return fail(env, "malloc", ENOMEM);
  LayoutFault fault = check_work_attempts(root_fd, bulk_buf);
  free(bulk_buf);
  if (fault.kind != NULL) return make_work_layout_error(env, fault.kind, fault.code);
  close(take_fd(&root_fd));

  const char *db_rel = direct_child_name(work.text, db_path);
  bool database_exists = false;
  struct stat db_st;
  int db_stat_res =
      db_rel != NULL ? fstatat(work_fd, db_rel, &db_st, AT_SYMLINK_NOFOLLOW)
                     : lstat(db_path, &db_st);
  if (db_stat_res == 0) {
    if (!S_ISREG(db_st.st_mode)) return make_work_layout_error(env, "unsafe-path", 0);
    database_exists = true;
  } else if (errno != ENOENT) {
    return work_layout_errno(env, errno);
  }

  bool has_sidecars = false;
  static const char *const suffixes[3] = {"-wal", "-shm", "-journal"};
  size_t db_len = strlen(db_path);
  size_t rel_len = db_rel != NULL ? strlen(db_rel) : 0;
  for (size_t i = 0; i < 3; i += 1) {
    size_t slen = strlen(suffixes[i]);
    if (db_len + slen >= PATH_MAX) return make_work_layout_error(env, "error", ENAMETOOLONG);
    struct stat sc_st;
    int sc_res = -1;
    if (db_rel != NULL) {
      char rel_sidecar[PATH_MAX];
      memcpy(rel_sidecar, db_rel, rel_len);
      memcpy(rel_sidecar + rel_len, suffixes[i], slen + 1);
      sc_res = fstatat(work_fd, rel_sidecar, &sc_st, AT_SYMLINK_NOFOLLOW);
    } else {
      char sidecar[PATH_MAX];
      memcpy(sidecar, db_path, db_len);
      memcpy(sidecar + db_len, suffixes[i], slen + 1);
      sc_res = lstat(sidecar, &sc_st);
    }
    if (sc_res == 0) {
      if (!S_ISREG(sc_st.st_mode)) return make_work_layout_error(env, "unsafe-path", 0);
      has_sidecars = true;
    } else if (errno != ENOENT) {
      return work_layout_errno(env, errno);
    }
  }
  close(take_fd(&work_fd));
  close(take_fd(&home_fd));
  if (!database_exists && has_sidecars) return make_work_layout_error(env, "unsafe-path", 0);

  napi_value result;
  napi_value ok_val;
  napi_value exists_val;
  REQUIRE(napi_create_object(env, &result));
  REQUIRE(napi_get_boolean(env, true, &ok_val));
  REQUIRE(napi_get_boolean(env, database_exists, &exists_val));
  REQUIRE(napi_set_named_property(env, result, "ok", ok_val));
  REQUIRE(napi_set_named_property(env, result, "databaseExists", exists_val));
  return result;
}

static char ascii_tolower_char(char c) {
  return (c >= 'A' && c <= 'Z') ? (char)(c + ('a' - 'A')) : c;
}

static bool segment_equals_ci(const char *seg, size_t len, const char *lit) {
  size_t lit_len = strlen(lit);
  if (len != lit_len) return false;
  for (size_t i = 0; i < len; i += 1) {
    if (ascii_tolower_char(seg[i]) != lit[i]) return false;
  }
  return true;
}

static int check_admin_path(const char *path) {
  bool prev_dev = false;
  bool found_private = false;
  const char *p = path;
  for (;;) {
    const char *slash = strchr(p, '/');
    size_t len = slash != NULL ? (size_t)(slash - p) : strlen(p);
    if (segment_equals_ci(p, len, ".git")) return 1;
    if (prev_dev && segment_equals_ci(p, len, "coordination")) found_private = true;
    prev_dev = segment_equals_ci(p, len, ".dev");
    if (slash == NULL) break;
    p = slash + 1;
  }
  return found_private ? 2 : 0;
}

static bool path_is_within(const char *root, const char *candidate) {
  if (root[0] == '/' && root[1] == '\0') return candidate[0] == '/';
  size_t root_len = strlen(root);
  return strncmp(candidate, root, root_len) == 0 &&
         (candidate[root_len] == '\0' || candidate[root_len] == '/');
}

static bool path_is_within_ci(const char *root, const char *candidate) {
  if (root[0] == '/' && root[1] == '\0') return candidate[0] == '/';
  size_t root_len = strlen(root);
  for (size_t i = 0; i < root_len; i += 1) {
    if (candidate[i] == '\0' || ascii_tolower_char(candidate[i]) != ascii_tolower_char(root[i]))
      return false;
  }
  return candidate[root_len] == '\0' || candidate[root_len] == '/';
}

static size_t parent_dir_len(const char *path, size_t len) {
  while (len > 1 && path[len - 1] == '/') len -= 1;
  while (len > 1 && path[len - 1] != '/') len -= 1;
  while (len > 1 && path[len - 1] == '/') len -= 1;
  return len == 0 ? 1 : len;
}

static int canonicalize_allowing_missing(
    const AbsolutePath *target,
    char *out_path,
    char *out_ancestor,
    size_t *out_missing,
    struct stat *out_existing_st,
    const char **err_call) {
  const char *input = target->text;
  char cur[PATH_MAX];
  size_t input_len = strlen(input);
  if (input_len == 0 || input_len >= sizeof cur) {
    *err_call = "lstat";
    return EINVAL;
  }
  memcpy(cur, input, input_len + 1);
  size_t cur_len = input_len;
  size_t missing = 0;
  struct stat st;
  for (;;) {
    if (lstat(cur, &st) == 0) break;
    int code = errno;
    if (code != ENOENT && code != ENOTDIR) {
      *err_call = "lstat";
      return code != 0 ? code : EIO;
    }
    size_t next_len = parent_dir_len(cur, cur_len);
    if (next_len == cur_len) {
      *err_call = "cannot-verify";
      return ENOENT;
    }
    cur[next_len] = '\0';
    cur_len = next_len;
    missing += 1;
  }
  if (out_existing_st != NULL && missing == 0) *out_existing_st = st;
  if (realpath(cur, out_ancestor) == NULL) {
    int code = errno;
    if (S_ISLNK(st.st_mode) && (code == ENOENT || code == ELOOP || code == ENOTDIR)) {
      if (missing == 0) {
        *err_call = "not-regular-file";
      } else {
        size_t cur_bytes = strlen(cur);
        memcpy(out_ancestor, cur, cur_bytes + 1);
        *err_call = "parent-not-dir";
      }
      return code;
    }
    *err_call = "realpath";
    return code != 0 ? code : EIO;
  }
  *out_missing = missing;
  if (missing == 0) {
    size_t anc_len = strlen(out_ancestor);
    memcpy(out_path, out_ancestor, anc_len + 1);
    return 0;
  }
  const char *suffix = input + cur_len;
  while (*suffix == '/') suffix += 1;
  size_t anc_len = strlen(out_ancestor);
  size_t suf_len = strlen(suffix);
  if (anc_len == 1 && out_ancestor[0] == '/') {
    if (1 + suf_len >= PATH_MAX) {
      *err_call = "realpath";
      return ENAMETOOLONG;
    }
    out_path[0] = '/';
    memcpy(out_path + 1, suffix, suf_len + 1);
  } else {
    if (anc_len + 1 + suf_len >= PATH_MAX) {
      *err_call = "realpath";
      return ENAMETOOLONG;
    }
    memcpy(out_path, out_ancestor, anc_len);
    out_path[anc_len] = '/';
    memcpy(out_path + anc_len + 1, suffix, suf_len + 1);
  }
  return 0;
}

static bool lstat_child_exists(const char *dir, const char *child, bool *exists_out, int *err_out) {
  char joined[PATH_MAX];
  int written = (dir[0] == '/' && dir[1] == '\0')
                    ? snprintf(joined, sizeof joined, "/%s", child)
                    : snprintf(joined, sizeof joined, "%s/%s", dir, child);
  if (written < 0 || (size_t)written >= sizeof joined) {
    *err_out = ENAMETOOLONG;
    return false;
  }
  struct stat st;
  if (lstat(joined, &st) == 0) {
    *exists_out = true;
    return true;
  }
  if (errno == ENOENT) {
    *exists_out = false;
    return true;
  }
  *err_out = errno;
  return false;
}

static napi_value make_write_dest_refusal(
    napi_env env, const char *kind, const char *target) {
  napi_value object;
  napi_value kind_val = text(env, kind);
  if (kind_val == NULL) return NULL;
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_set_named_property(env, object, "kind", kind_val));
  if (target != NULL) {
    napi_value target_val = text(env, target);
    if (target_val == NULL) return NULL;
    REQUIRE(napi_set_named_property(env, object, "target", target_val));
  }
  return object;
}

static napi_value make_write_dest_os_error(napi_env env, const char *call, int code) {
  napi_value object;
  napi_value kind_val = text(env, "os-error");
  if (kind_val == NULL) return NULL;
  napi_value call_val = text(env, call);
  if (call_val == NULL) return NULL;
  napi_value err_val;
  REQUIRE(napi_create_int32(env, (int32_t)code, &err_val));
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_set_named_property(env, object, "kind", kind_val));
  REQUIRE(napi_set_named_property(env, object, "call", call_val));
  REQUIRE(napi_set_named_property(env, object, "err", err_val));
  return object;
}

static napi_value inspect_write_destination(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3)
    return reject(env, "Absolute path, checkout path and authority root are required");
  AbsolutePath absolute_path;
  AbsolutePath checkout_path;
  AbsolutePath authority_path;
  char task_id[PATH_MAX];
  bool has_task_id = false;
  napi_value failure;
  if (!read_absolute_normalized_path(env, argv[0], &absolute_path, &failure) ||
      !read_absolute_normalized_path(env, argv[1], &checkout_path, &failure) ||
      !read_absolute_normalized_path(env, argv[2], &authority_path, &failure))
    return failure;
  const char *absolute = absolute_path.text;
  const char *checkout_in = checkout_path.text;
  const char *authority_in = authority_path.text;
  if (argc >= 4) {
    napi_valuetype task_type = napi_undefined;
    REQUIRE(napi_typeof(env, argv[3], &task_type));
    if (task_type != napi_undefined && task_type != napi_null) {
      if (!read_string(env, argv[3], task_id, &failure)) return failure;
      if (task_id[0] == '\0' || strchr(task_id, '/') != NULL || strcmp(task_id, ".") == 0 ||
          strcmp(task_id, "..") == 0)
        return reject(env, "A plain task identifier without path separators is required");
      has_task_id = true;
    }
  }

  int input_admin_hit = check_admin_path(absolute);
  if (input_admin_hit == 1) return make_write_dest_refusal(env, "git-admin", NULL);
  if (input_admin_hit == 2) return make_write_dest_refusal(env, "private-storage", NULL);

  char canonical_path[PATH_MAX];
  char canonical_ancestor[PATH_MAX];
  size_t missing_count = 0;
  struct stat existing_st;
  memset(&existing_st, 0, sizeof existing_st);
  const char *err_call = "lstat";
  int canon_err = canonicalize_allowing_missing(
      &absolute_path, canonical_path, canonical_ancestor, &missing_count, &existing_st, &err_call);
  if (canon_err != 0) {
    if (strcmp(err_call, "cannot-verify") == 0)
      return make_write_dest_refusal(env, "cannot-verify", absolute);
    if (strcmp(err_call, "not-regular-file") == 0)
      return make_write_dest_refusal(env, "not-regular-file", NULL);
    if (strcmp(err_call, "parent-not-dir") == 0)
      return make_write_dest_refusal(env, "parent-not-dir", canonical_ancestor);
    return make_write_dest_os_error(env, err_call, canon_err);
  }

  int admin_hit = check_admin_path(canonical_path);
  if (admin_hit == 1) return make_write_dest_refusal(env, "git-admin", NULL);
  if (admin_hit == 2) return make_write_dest_refusal(env, "private-storage", NULL);

  if (missing_count > 0) {
    struct stat anc_st;
    if (lstat(canonical_ancestor, &anc_st) != 0)
      return make_write_dest_os_error(env, "lstat", errno);
    if (!S_ISDIR(anc_st.st_mode))
      return make_write_dest_refusal(env, "parent-not-dir", canonical_ancestor);
  } else {
    if (!S_ISREG(existing_st.st_mode) || existing_st.st_nlink != 1)
      return make_write_dest_refusal(env, "not-regular-file", NULL);
  }

  char canonical_checkout[PATH_MAX];
  if (realpath(checkout_in, canonical_checkout) == NULL)
    return make_write_dest_os_error(env, "realpath", errno);
  bool workspace = path_is_within(canonical_checkout, canonical_path);

  char canonical_authority[PATH_MAX];
  char authority_ancestor[PATH_MAX];
  size_t auth_missing = 0;
  int auth_err = canonicalize_allowing_missing(
      &authority_path, canonical_authority, authority_ancestor, &auth_missing, NULL, &err_call);
  if (auth_err != 0) {
    if (strcmp(err_call, "cannot-verify") == 0 || strcmp(err_call, "not-regular-file") == 0 ||
        strcmp(err_call, "parent-not-dir") == 0)
      return make_write_dest_refusal(env, "cannot-verify", authority_in);
    return make_write_dest_os_error(env, err_call, auth_err);
  }

  char worktrees_dir[PATH_MAX];
  int wt_len = (canonical_authority[0] == '/' && canonical_authority[1] == '\0')
                   ? snprintf(worktrees_dir, sizeof worktrees_dir, "/worktrees")
                   : snprintf(worktrees_dir, sizeof worktrees_dir, "%s/worktrees", canonical_authority);
  if (wt_len < 0 || (size_t)wt_len >= sizeof worktrees_dir)
    return make_write_dest_os_error(env, "path", ENAMETOOLONG);

  bool artifact = false;
  if (has_task_id) {
    char artifacts_dir[PATH_MAX];
    int art_len =
        (canonical_authority[0] == '/' && canonical_authority[1] == '\0')
            ? snprintf(artifacts_dir, sizeof artifacts_dir, "/artifacts/%s", task_id)
            : snprintf(
                  artifacts_dir, sizeof artifacts_dir, "%s/artifacts/%s", canonical_authority,
                  task_id);
    if (art_len < 0 || (size_t)art_len >= sizeof artifacts_dir)
      return make_write_dest_os_error(env, "path", ENAMETOOLONG);
    artifact = strcmp(canonical_path, artifacts_dir) != 0 &&
               path_is_within(artifacts_dir, canonical_path);
  }

  if (path_is_within_ci(canonical_authority, canonical_path) && !artifact &&
      !(workspace && path_is_within_ci(worktrees_dir, canonical_checkout))) {
    if (path_is_within_ci(worktrees_dir, canonical_path))
      return make_write_dest_refusal(env, "other-worktree", NULL);
    return make_write_dest_refusal(env, "private-storage", NULL);
  }

  if (artifact) {
    napi_value object;
    napi_value kind_val = text(env, "artifact");
    if (kind_val == NULL) return NULL;
    napi_value path_val = text(env, canonical_path);
    if (path_val == NULL) return NULL;
    REQUIRE(napi_create_object(env, &object));
    REQUIRE(napi_set_named_property(env, object, "kind", kind_val));
    REQUIRE(napi_set_named_property(env, object, "path", path_val));
    return object;
  }

  dev_t checkout_dev = 0;
  if (workspace) {
    struct stat co_st;
    if (lstat(canonical_checkout, &co_st) != 0)
      return make_write_dest_os_error(env, "lstat", errno);
    checkout_dev = co_st.st_dev;
    if (missing_count == 0 && existing_st.st_dev != checkout_dev)
      return make_write_dest_refusal(env, "mount-boundary", absolute);
  }

  char dir[PATH_MAX];
  if (missing_count > 0) {
    size_t len = strlen(canonical_ancestor);
    memcpy(dir, canonical_ancestor, len + 1);
  } else {
    size_t plen = parent_dir_len(canonical_path, strlen(canonical_path));
    memcpy(dir, canonical_path, plen);
    dir[plen] = '\0';
  }

  char foreign_checkout[PATH_MAX];
  bool has_foreign = false;
  napi_value git_candidates = NULL;
  uint32_t git_candidate_count = 0;

  for (;;) {
    if (workspace) {
      struct stat dst;
      if (lstat(dir, &dst) != 0) return make_write_dest_os_error(env, "lstat", errno);
      if (dst.st_dev != checkout_dev)
        return make_write_dest_refusal(env, "mount-boundary", absolute);
    }
    bool has_head = false;
    int probe_err = 0;
    if (!lstat_child_exists(dir, "HEAD", &has_head, &probe_err))
      return make_write_dest_os_error(env, "lstat", probe_err);
    if (has_head) {
      bool has_objects = false;
      bool has_refs = false;
      bool has_commondir = false;
      if (!lstat_child_exists(dir, "objects", &has_objects, &probe_err))
        return make_write_dest_os_error(env, "lstat", probe_err);
      if (has_objects && !lstat_child_exists(dir, "refs", &has_refs, &probe_err))
        return make_write_dest_os_error(env, "lstat", probe_err);
      if (!(has_objects && has_refs) &&
          !lstat_child_exists(dir, "commondir", &has_commondir, &probe_err))
        return make_write_dest_os_error(env, "lstat", probe_err);
      if ((has_objects && has_refs) || has_commondir) {
        if (git_candidates == NULL) REQUIRE(napi_create_array(env, &git_candidates));
        napi_value cand_val = text(env, dir);
        if (cand_val == NULL) return NULL;
        REQUIRE(napi_set_element(env, git_candidates, git_candidate_count, cand_val));
        git_candidate_count += 1;
      }
    }
    if (strcmp(dir, canonical_checkout) == 0) break;
    bool has_dotgit = false;
    if (!lstat_child_exists(dir, ".git", &has_dotgit, &probe_err))
      return make_write_dest_os_error(env, "lstat", probe_err);
    if (has_dotgit) {
      size_t dlen = strlen(dir);
      memcpy(foreign_checkout, dir, dlen + 1);
      has_foreign = true;
      break;
    }
    size_t cur_len = strlen(dir);
    size_t next_len = parent_dir_len(dir, cur_len);
    if (next_len == cur_len) break;
    dir[next_len] = '\0';
  }

  napi_value object;
  napi_value kind_val = text(env, "ok");
  if (kind_val == NULL) return NULL;
  napi_value path_val = text(env, canonical_path);
  if (path_val == NULL) return NULL;
  napi_value checkout_val = text(env, canonical_checkout);
  if (checkout_val == NULL) return NULL;
  napi_value workspace_val;
  REQUIRE(napi_get_boolean(env, workspace, &workspace_val));
  REQUIRE(napi_create_object(env, &object));
  REQUIRE(napi_set_named_property(env, object, "kind", kind_val));
  REQUIRE(napi_set_named_property(env, object, "path", path_val));
  REQUIRE(napi_set_named_property(env, object, "checkout", checkout_val));
  REQUIRE(napi_set_named_property(env, object, "workspace", workspace_val));
  if (has_foreign) {
    napi_value foreign_val = text(env, foreign_checkout);
    if (foreign_val == NULL) return NULL;
    REQUIRE(napi_set_named_property(env, object, "foreignCheckout", foreign_val));
  }
  if (git_candidates != NULL) {
    REQUIRE(napi_set_named_property(env, object, "gitDirCandidates", git_candidates));
  }
  return object;
}

#define SESSION_HEADER_INITIAL_BYTES 4096
#define SESSION_HEADER_MAX_BYTES 65536

typedef struct {
  size_t name_offset;
  size_t name_len;
  uint32_t objtype;
  dev_t dev;
  uint64_t ino;
  uid_t uid;
  uint32_t nlink;
  struct timespec mtime;
  bool has_identity;
} SessionBulkEntry;

typedef struct {
  SessionBulkEntry *entries;
  size_t count;
  size_t cap;
  char *names;
  size_t names_used;
  size_t names_cap;
} SessionBulkList;

static void session_bulk_list_free(SessionBulkList *list) {
  free(list->entries);
  free(list->names);
  list->entries = NULL;
  list->names = NULL;
  list->count = 0;
  list->cap = 0;
  list->names_used = 0;
  list->names_cap = 0;
}

static bool session_bulk_list_append(
    SessionBulkList *list,
    const char *name,
    size_t name_len,
    uint32_t objtype,
    dev_t dev,
    uint64_t ino,
    uid_t uid,
    uint32_t nlink,
    struct timespec mtime,
    bool has_identity) {
  if (list->count == list->cap) {
    size_t next_cap = list->cap == 0 ? 64 : list->cap * 2;
    if (next_cap < list->cap || next_cap > SIZE_MAX / sizeof(SessionBulkEntry)) return false;
    SessionBulkEntry *grown = realloc(list->entries, next_cap * sizeof(SessionBulkEntry));
    if (grown == NULL) return false;
    list->entries = grown;
    list->cap = next_cap;
  }
  if (name_len >= SIZE_MAX - 1 || list->names_used > SIZE_MAX - name_len - 1) return false;
  size_t needed = list->names_used + name_len + 1;
  if (needed > list->names_cap) {
    size_t next_cap = list->names_cap == 0 ? 4096 : list->names_cap;
    while (next_cap < needed) {
      if (next_cap > SIZE_MAX / 2) return false;
      next_cap *= 2;
    }
    char *grown = realloc(list->names, next_cap);
    if (grown == NULL) return false;
    list->names = grown;
    list->names_cap = next_cap;
  }
  size_t offset = list->names_used;
  memcpy(list->names + offset, name, name_len);
  list->names[offset + name_len] = '\0';
  list->names_used = needed;
  SessionBulkEntry *entry = &list->entries[list->count];
  entry->name_offset = offset;
  entry->name_len = name_len;
  entry->objtype = objtype;
  entry->dev = dev;
  entry->ino = ino;
  entry->uid = uid;
  entry->nlink = nlink;
  entry->mtime = mtime;
  entry->has_identity = has_identity;
  list->count += 1;
  return true;
}

static int read_session_dir_bulk(int dirfd, void *bulk_buf, SessionBulkList *out) {
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE |
                  ATTR_CMN_MODTIME | ATTR_CMN_OWNERID | ATTR_CMN_FILEID;
  al.fileattr = ATTR_FILE_LINKCOUNT;
  for (;;) {
    int count = getattrlistbulk(dirfd, &al, bulk_buf, COW_BULK_BUF_SIZE, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      return errno;
    }
    if (count == 0) return 0;
    size_t offset = 0;
    for (int i = 0; i < count; i += 1) {
      if (offset > COW_BULK_BUF_SIZE - sizeof(uint32_t)) return EIO;
      uint32_t entry_len = 0;
      memcpy(&entry_len, (const char *)bulk_buf + offset, sizeof entry_len);
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          entry_len > COW_BULK_BUF_SIZE - offset)
        return EIO;
      const char *entry_start = (const char *)bulk_buf + offset;
      const char *entry_end = entry_start + entry_len;
      const char *cur = entry_start + sizeof(uint32_t);
      attribute_set_t ret;
      memcpy(&ret, cur, sizeof ret);
      cur += sizeof ret;

      const char *name = NULL;
      size_t name_len = 0;
      if ((ret.commonattr & ATTR_CMN_NAME) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(attrreference_t)) return EIO;
        attrreference_t ref;
        memcpy(&ref, cur, sizeof ref);
        if (ref.attr_dataoffset < 0 || (size_t)ref.attr_dataoffset > (size_t)(entry_end - cur) ||
            ref.attr_length == 0 ||
            (size_t)ref.attr_length > (size_t)(entry_end - cur) - (size_t)ref.attr_dataoffset)
          return EIO;
        name = cur + ref.attr_dataoffset;
        name_len = strnlen(name, (size_t)ref.attr_length);
        cur += sizeof ref;
      }

      dev_t dev = 0;
      bool has_dev = false;
      if ((ret.commonattr & ATTR_CMN_DEVID) != 0) {
        if ((size_t)(entry_end - cur) < sizeof dev) return EIO;
        memcpy(&dev, cur, sizeof dev);
        has_dev = true;
        cur += sizeof dev;
      }

      uint32_t objtype = VNON;
      bool has_objtype = false;
      if ((ret.commonattr & ATTR_CMN_OBJTYPE) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(fsobj_type_t)) return EIO;
        fsobj_type_t raw_type = VNON;
        memcpy(&raw_type, cur, sizeof raw_type);
        objtype = raw_type;
        has_objtype = true;
        cur += sizeof raw_type;
      }

      struct timespec mtime = {0, 0};
      bool has_mtime = false;
      if ((ret.commonattr & ATTR_CMN_MODTIME) != 0) {
        if ((size_t)(entry_end - cur) < sizeof mtime) return EIO;
        memcpy(&mtime, cur, sizeof mtime);
        has_mtime = true;
        cur += sizeof mtime;
      }

      uid_t uid = 0;
      bool has_uid = false;
      if ((ret.commonattr & ATTR_CMN_OWNERID) != 0) {
        if ((size_t)(entry_end - cur) < sizeof uid) return EIO;
        memcpy(&uid, cur, sizeof uid);
        has_uid = true;
        cur += sizeof uid;
      }

      uint64_t ino = 0;
      bool has_ino = false;
      if ((ret.commonattr & ATTR_CMN_FILEID) != 0) {
        if ((size_t)(entry_end - cur) < sizeof ino) return EIO;
        memcpy(&ino, cur, sizeof ino);
        has_ino = true;
        cur += sizeof ino;
      }

      uint32_t nlink = 0;
      bool has_nlink = false;
      if ((ret.fileattr & ATTR_FILE_LINKCOUNT) != 0) {
        if ((size_t)(entry_end - cur) < sizeof nlink) return EIO;
        memcpy(&nlink, cur, sizeof nlink);
        has_nlink = true;
      }

      offset += entry_len;
      if (name == NULL || name_len < 6) continue;
      if (memcmp(name + name_len - 6, ".jsonl", 6) != 0) continue;
      bool has_identity =
          has_dev && has_objtype && has_mtime && has_uid && has_ino && has_nlink;
      if (!session_bulk_list_append(
              out, name, name_len, objtype, dev, ino, uid, nlink, mtime, has_identity))
        return ENOMEM;
    }
  }
}

static bool format_timespec_ns(struct timespec ts, char *buf, size_t buf_size) {
  return format_sec_nsec_ns((int64_t)ts.tv_sec, (int64_t)ts.tv_nsec, buf, buf_size);
}

static bool read_first_line(int fd, char *initial_buf, char **heap_buf_out, const char **line_out,
                            size_t *len_out) {
  *heap_buf_out = NULL;
  size_t total = 0;
  while (total < SESSION_HEADER_INITIAL_BYTES) {
    ssize_t n = read(fd, initial_buf + total, SESSION_HEADER_INITIAL_BYTES - total);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (n == 0) break;
    const void *nl = memchr(initial_buf + total, '\n', (size_t)n);
    if (nl != NULL) {
      *line_out = initial_buf;
      *len_out = (size_t)((const char *)nl - initial_buf);
      return true;
    }
    total += (size_t)n;
  }
  if (total < SESSION_HEADER_INITIAL_BYTES) {
    *line_out = initial_buf;
    *len_out = total;
    return true;
  }
  char *large = malloc(SESSION_HEADER_MAX_BYTES);
  if (large == NULL) return false;
  memcpy(large, initial_buf, total);
  while (total < SESSION_HEADER_MAX_BYTES) {
    ssize_t n = read(fd, large + total, SESSION_HEADER_MAX_BYTES - total);
    if (n < 0) {
      if (errno == EINTR) continue;
      free(large);
      return false;
    }
    if (n == 0) {
      *heap_buf_out = large;
      *line_out = large;
      *len_out = total;
      return true;
    }
    const void *nl = memchr(large + total, '\n', (size_t)n);
    if (nl != NULL) {
      *heap_buf_out = large;
      *line_out = large;
      *len_out = (size_t)((const char *)nl - large);
      return true;
    }
    total += (size_t)n;
  }
  free(large);
  return false;
}

static napi_value list_session_headers(
    napi_env env, int dirfd, const SessionBulkList *list, uint32_t retained, uid_t expected_uid) {
  napi_value results;
  if (list->count <= (size_t)retained) {
    REQUIRE(napi_create_array_with_length(env, 0, &results));
    return results;
  }
  REQUIRE(napi_create_array(env, &results));
  uint32_t out_index = 0;
  char initial_buf[SESSION_HEADER_INITIAL_BYTES];

  for (size_t i = 0; i < list->count; i += 1) {
    const SessionBulkEntry *entry = &list->entries[i];
    const char *name = list->names + entry->name_offset;
    dev_t before_dev = entry->dev;
    uint64_t before_ino = entry->ino;
    struct timespec before_mtime = entry->mtime;
    if (entry->has_identity) {
      if (entry->objtype != VREG || entry->nlink != 1 || entry->uid != expected_uid) continue;
    } else {
      struct stat before;
      if (fstatat(dirfd, name, &before, AT_SYMLINK_NOFOLLOW) != 0) continue;
      if (!S_ISREG(before.st_mode) || before.st_nlink != 1 || before.st_uid != expected_uid)
        continue;
      before_dev = before.st_dev;
      before_ino = (uint64_t)before.st_ino;
      before_mtime = before.st_mtimespec;
    }

    SCOPED_FD fd = openat_nofollow(dirfd, name, O_RDONLY);
    if (fd < 0) continue;
    struct stat opened;
    if (fstat(fd, &opened) != 0 || !S_ISREG(opened.st_mode) || opened.st_nlink != 1 ||
        opened.st_uid != expected_uid || opened.st_dev != before_dev ||
        (uint64_t)opened.st_ino != before_ino ||
        opened.st_mtimespec.tv_sec != before_mtime.tv_sec ||
        opened.st_mtimespec.tv_nsec != before_mtime.tv_nsec)
      continue;

    char *heap_buf = NULL;
    const char *line = NULL;
    size_t line_len = 0;
    bool got_line = read_first_line(fd, initial_buf, &heap_buf, &line, &line_len);
    close(take_fd(&fd));
    if (!got_line) continue;

    char dev_str[32];
    char ino_str[32];
    char mtime_str[32];
    snprintf(dev_str, sizeof dev_str, "%llu", (unsigned long long)dev_to_u64(opened.st_dev));
    snprintf(ino_str, sizeof ino_str, "%llu", (unsigned long long)opened.st_ino);
    if (!format_timespec_ns(opened.st_mtimespec, mtime_str, sizeof mtime_str)) {
      free(heap_buf);
      continue;
    }

    napi_value tuple = NULL;
    napi_value name_val = NULL;
    napi_value line_val = NULL;
    napi_value dev_val = NULL;
    napi_value ino_val = NULL;
    napi_value mtime_val = NULL;
    bool built =
        napi_create_string_utf8(env, name, entry->name_len, &name_val) == napi_ok &&
        napi_create_string_utf8(env, line, line_len, &line_val) == napi_ok;
    free(heap_buf);
    if (!built ||
        napi_create_string_utf8(env, dev_str, NAPI_AUTO_LENGTH, &dev_val) != napi_ok ||
        napi_create_string_utf8(env, ino_str, NAPI_AUTO_LENGTH, &ino_val) != napi_ok ||
        napi_create_string_utf8(env, mtime_str, NAPI_AUTO_LENGTH, &mtime_val) != napi_ok ||
        napi_create_array_with_length(env, 5, &tuple) != napi_ok ||
        napi_set_element(env, tuple, 0, name_val) != napi_ok ||
        napi_set_element(env, tuple, 1, line_val) != napi_ok ||
        napi_set_element(env, tuple, 2, dev_val) != napi_ok ||
        napi_set_element(env, tuple, 3, ino_val) != napi_ok ||
        napi_set_element(env, tuple, 4, mtime_val) != napi_ok ||
        napi_set_element(env, results, out_index, tuple) != napi_ok)
      return reject(env, "Node-API call failed while building session inventory");
    out_index += 1;
  }

  return results;
}

static napi_value scan_session_directory(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3)
    return reject(env, "Directory path, expected uid and retained count are required");
  char directory[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], directory, &failure)) return failure;
  uint32_t expected_uid_raw = 0;
  if (!read_uint32_exact(env, argv[1], &expected_uid_raw, "A valid unsigned integer uid is required"))
    return NULL;
  uint32_t retained = 0;
  if (!read_uint32_exact(env, argv[2], &retained, "A valid non-negative retained count is required"))
    return NULL;
  uid_t expected_uid = (uid_t)expected_uid_raw;

  struct stat dir_st;
  if (lstat(directory, &dir_st) != 0) return fail(env, "lstat", errno);
  if (!S_ISDIR(dir_st.st_mode) || dir_st.st_uid != expected_uid)
    return reject(env, "Cleanup requires a directory of the current user");

  SCOPED_FD dirfd = open_nofollow(directory, O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) return fail(env, "open", errno);
  struct stat opened_dir;
  if (fstat(dirfd, &opened_dir) != 0) return fail(env, "fstat", errno);
  if (!S_ISDIR(opened_dir.st_mode) || opened_dir.st_uid != expected_uid ||
      opened_dir.st_dev != dir_st.st_dev || opened_dir.st_ino != dir_st.st_ino)
    return reject(env, "Cleanup requires a directory of the current user");

  void *bulk_buf = malloc(COW_BULK_BUF_SIZE);
  if (bulk_buf == NULL) return fail(env, "malloc", ENOMEM);
  SessionBulkList list = {NULL, 0, 0, NULL, 0, 0};
  int bulk_err = read_session_dir_bulk(dirfd, bulk_buf, &list);
  free(bulk_buf);
  napi_value result = bulk_err != 0
                          ? fail(env, "getattrlistbulk", bulk_err)
                          : list_session_headers(env, dirfd, &list, retained, expected_uid);
  session_bulk_list_free(&list);
  return result;
}

static bool parse_uint64_decimal(const char *str, uint64_t *out) {
  if (str[0] == '\0') return false;
  for (size_t i = 0; str[i] != '\0'; i += 1) {
    if (str[i] < '0' || str[i] > '9') return false;
  }
  char *end = NULL;
  errno = 0;
  unsigned long long val = strtoull(str, &end, 10);
  if (errno != 0 || end == NULL || *end != '\0') return false;
  *out = (uint64_t)val;
  return true;
}

static napi_value unlink_verified_file(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 5)
    return reject(env, "Directory, filename, dev, ino and mtimeNs are required");
  char directory[PATH_MAX];
  char name[PATH_MAX];
  char dev_str[32];
  char ino_str[32];
  char mtime_str[32];
  napi_value failure;
  if (!read_string(env, argv[0], directory, &failure) ||
      !read_string(env, argv[1], name, &failure))
    return failure;
  if (name[0] == '\0' || strchr(name, '/') != NULL || strcmp(name, ".") == 0 ||
      strcmp(name, "..") == 0)
    return reject(env, "A plain filename without path separators is required");

  if (!read_bounded_string(
          env, argv[2], dev_str, sizeof dev_str, "A numeric device string is required") ||
      !read_bounded_string(
          env, argv[3], ino_str, sizeof ino_str, "A numeric inode string is required") ||
      !read_bounded_string(
          env, argv[4], mtime_str, sizeof mtime_str, "A numeric mtimeNs string is required"))
    return NULL;

  uint64_t expected_dev = 0;
  uint64_t expected_ino = 0;
  if (!parse_uint64_decimal(dev_str, &expected_dev) ||
      !parse_uint64_decimal(ino_str, &expected_ino))
    return reject(env, "Numeric device and inode strings are required");

  napi_value false_val;
  REQUIRE(napi_get_boolean(env, false, &false_val));

  SCOPED_FD dirfd = open_nofollow(directory, O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) return false_val;
  struct stat dir_st;
  if (fstat(dirfd, &dir_st) != 0 || dir_st.st_uid != geteuid()) return false_val;
  char resolved[PATH_MAX];
  if (fcntl(dirfd, F_GETPATH, resolved) != 0 || strcmp(resolved, directory) != 0)
    return false_val;
  struct stat st;
  if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) return false_val;
  char actual_mtime[32];
  if (!S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_uid != geteuid() ||
      dev_to_u64(st.st_dev) != expected_dev || (uint64_t)st.st_ino != expected_ino ||
      !format_timespec_ns(st.st_mtimespec, actual_mtime, sizeof actual_mtime) ||
      strcmp(actual_mtime, mtime_str) != 0)
    return false_val;
  bool unlinked = unlinkat(dirfd, name, 0) == 0;
  close(take_fd(&dirfd));
  napi_value result;
  REQUIRE(napi_get_boolean(env, unlinked, &result));
  return result;
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wmissing-prototypes"
NAPI_MODULE_INIT() {
#pragma clang diagnostic pop
  NativeState *state = calloc(1, sizeof(NativeState));
  if (state == NULL) return fail(env, "calloc", ENOMEM);
  if (napi_set_instance_data(env, state, finalize_native_state, NULL) != napi_ok) {
    free(state);
    return reject(env, "Node-API call failed: napi_set_instance_data");
  }
  static const struct {
    const char *name;
    napi_callback fn;
  } EXPORTS[] = {
      {"verifySqliteFiles", verify_sqlite_files},
      {"verifySqliteSidecars", verify_sqlite_sidecars},
      {"filesystem", filesystem},
      {"processInfo", process_info},
      {"processTable", process_table},
      {"ownedProcessFamily", owned_process_family},
      {"inspectProcessFamily", inspect_process_family},
      {"renameExclusive", rename_exclusive},
      {"inspectWorktreeFiles", inspect_worktree_files},
      {"flockAcquire", flock_acquire},
      {"flockRelease", flock_release},
      {"flockProbe", flock_probe},
      {"vnodeWatcherCreate", vnode_watcher_create},
      {"vnodeWatcherWatch", vnode_watcher_watch},
      {"vnodeWatcherUnwatch", vnode_watcher_unwatch},
      {"vnodeWatcherPoll", vnode_watcher_poll},
      {"vnodeWatcherClose", vnode_watcher_close},
      {"verifyGitWorkspaceLinks", verify_git_workspace_links},
      {"syncFileCoW", sync_file_cow},
      {"syncDirectoryCoW", sync_directory_cow},
      {"removePathRecursive", remove_path_recursive_js},
      {"inspectWorkStoreLayout", inspect_work_store_layout},
      {"inspectWriteDestination", inspect_write_destination},
      {"scanSessionDirectory", scan_session_directory},
      {"unlinkVerifiedFile", unlink_verified_file},
  };
  for (size_t i = 0; i < sizeof(EXPORTS) / sizeof(EXPORTS[0]); i += 1) {
    napi_value function;
    REQUIRE(
        napi_create_function(env, EXPORTS[i].name, NAPI_AUTO_LENGTH, EXPORTS[i].fn, NULL, &function));
    REQUIRE(napi_set_named_property(env, exports, EXPORTS[i].name, function));
  }
  return exports;
}
