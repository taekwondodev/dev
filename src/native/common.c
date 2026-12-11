#define DEV_NATIVE_COMMON_IMPL
#include "common.h"

uint64_t dev_to_u64(dev_t dev) {
  return (uint64_t)(uint32_t)dev;
}

static int safe_open_flags(int flags) {
  int safe = flags | O_NOFOLLOW | O_CLOEXEC;
  if ((flags & O_ACCMODE) == O_RDONLY && (flags & (O_DIRECTORY | O_EVTONLY)) == 0)
    safe |= O_NONBLOCK;
  return safe;
}

bool has_nonroot_trailing_slash(const char *path) {
  size_t len = strlen(path);
  return len > 1 && path[len - 1] == '/';
}

int open_nofollow(const char *path, int flags) {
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

int openat_nofollow(int dirfd, const char *name, int flags) {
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

int chmod_nofollow_at(int dirfd, const char *name, mode_t mode) {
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

int fchmod_retry(int fd, mode_t mode) {
  int res;
  do {
    res = fchmod(fd, mode);
  } while (res != 0 && errno == EINTR);
  return res;
}

int open_dir_0700_at(int dirfd, const char *name, int *out_err) {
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

int clone_private_at(int src_fd, int dst_dirfd, const char *dst_name) {
  int res;
  do {
    res = fclonefileat(src_fd, dst_dirfd, dst_name, CLONE_NOOWNERCOPY);
  } while (res != 0 && errno == EINTR);
  return res;
}

int lock_flock_fd(int fd, int operation) {
  for (;;) {
    if (flock(fd, operation) == 0) return 0;
    if (errno != EINTR) return errno;
  }
}

static void unlock_flock_fd(int fd) {
  while (flock(fd, LOCK_UN) != 0 && errno == EINTR) {}
}

// Always unlock before close: concurrent posix_spawn/fork in another thread can
// hold a transient reference to the open file description until exec closes CLOEXEC fds.
int release_flock_fd(int fd) {
  unlock_flock_fd(fd);
  if (close(fd) != 0 && errno != EINTR) return -1;
  return 0;
}

void close_fd_scope(int *fd) {
  if (*fd >= 0) {
    int saved = errno;
    close(*fd);
    errno = saved;
  }
}

void unlock_flock_scope(int *fd) {
  if (*fd >= 0) {
    int saved = errno;
    unlock_flock_fd(*fd);
    errno = saved;
  }
}

int take_fd(int *fd) {
  int owned = *fd;
  *fd = -1;
  return owned;
}

#undef strcpy
#undef strcat
#undef sprintf
#undef vsprintf
#pragma GCC poison strcpy strcat sprintf vsprintf gets strerror strtok gmtime localtime asctime ctime readdir rand srand ttyname getpwnam getpwuid getgrnam getgrgid getlogin getenv setenv unsetenv putenv chmod fchmod creat utime utimes clonefile clonefileat fclonefileat open openat fchmodat utimensat flock

void close_vnode_watcher(VnodeWatcher *watcher) {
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

void finalize_native_state(napi_env env, void *data, void *hint) {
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
    free(state->bulk_buf);
    free(state->fd_buf);
    free(state->output_files);
    free(state->fam_live_indices);
    free(state->fam_pid_map);
    free(state->fam_marks);
    free(state->fam_queue);
    free(state->fam_child_head);
    free(state->fam_child_next);
    free(state);
  }
}

static void format_errno(char *buffer, size_t size, const char *call, int code) {
  char errbuf[128];
  if (strerror_r(code, errbuf, sizeof errbuf) != 0)
    snprintf(errbuf, sizeof errbuf, "errno %d", code);
  snprintf(buffer, size, "%s: %s", call, errbuf);
}

napi_value fail(napi_env env, const char *call, int code) {
  char message[256];
  format_errno(message, sizeof message, call, code);
  napi_throw_error(env, NULL, message);
  return NULL;
}

napi_value reject(napi_env env, const char *message) {
  napi_throw_error(env, NULL, message);
  return NULL;
}

bool double_to_int32_exact(double raw, int32_t *out) {
  if (!isfinite(raw) || raw < (double)INT32_MIN || raw > (double)INT32_MAX) return false;
  int32_t integer = (int32_t)raw;
  if ((double)integer < raw || (double)integer > raw) return false;
  *out = integer;
  return true;
}

bool double_to_int64_exact(double raw, int64_t *out) {
  if (!isfinite(raw) || raw < 0.0 || raw > MAX_JS_SAFE_INTEGER) return false;
  int64_t integer = (int64_t)raw;
  if ((double)integer < raw || (double)integer > raw) return false;
  *out = integer;
  return true;
}

bool read_uint32_exact(napi_env env, napi_value value, uint32_t *out, const char *message) {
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

bool read_int32_exact(napi_env env, napi_value value, int32_t *out, const char *message) {
  double raw = 0.0;
  if (napi_get_value_double(env, value, &raw) != napi_ok || !double_to_int32_exact(raw, out)) {
    reject(env, message);
    return false;
  }
  return true;
}

bool utf8_length(napi_env env, napi_value value, size_t *length) {
  return napi_get_value_string_utf8(env, value, NULL, 0, length) == napi_ok;
}

Utf8Read read_utf8_known(
    napi_env env, napi_value value, char *buffer, size_t expected, bool c_string) {
  size_t written = 0;
  if (napi_get_value_string_utf8(env, value, buffer, expected + 1, &written) != napi_ok ||
      written != expected)
    return UTF8_UNREADABLE;
  if (c_string && memchr(buffer, '\0', written) != NULL) return UTF8_HAS_NUL;
  return UTF8_READ;
}

Utf8Read read_utf8(
    napi_env env, napi_value value, char *buffer, size_t capacity, size_t *length,
    bool c_string) {
  if (capacity == 0) return UTF8_TOO_LONG;
  size_t written = 0;
  if (napi_get_value_string_utf8(env, value, buffer, capacity, &written) != napi_ok)
    return UTF8_NOT_STRING;
  if (capacity - written <= 4) {
    size_t probed = 0;
    if (!utf8_length(env, value, &probed)) return UTF8_UNREADABLE;
    if (probed >= capacity) return UTF8_TOO_LONG;
    if (probed != written) return UTF8_UNREADABLE;
  }
  if (c_string && memchr(buffer, '\0', written) != NULL) return UTF8_HAS_NUL;
  *length = written;
  return UTF8_READ;
}

#pragma GCC poison napi_get_value_string_utf8

bool read_string_len(
    napi_env env, napi_value value, char *path, size_t *out_len, napi_value *failure) {
  size_t length = 0;
  *failure = NULL;
  Utf8Read status = read_utf8(env, value, path, PATH_MAX, &length, true);
  if (status == UTF8_READ) {
    if (out_len != NULL) *out_len = length;
    return true;
  }
  if (status == UTF8_NOT_STRING) *failure = reject(env, "A path string is required");
  else if (status == UTF8_TOO_LONG) *failure = reject(env, "The path is too long");
  else if (status == UTF8_HAS_NUL) *failure = reject(env, "The path contains a NUL byte");
  else *failure = reject(env, "Cannot read the path string");
  return false;
}

bool read_string(napi_env env, napi_value value, char *path, napi_value *failure) {
  return read_string_len(env, value, path, NULL, failure);
}

bool read_path(napi_env env, napi_callback_info info, char *path, napi_value *failure) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    *failure = reject(env, "A path string is required");
    return false;
  }
  return read_string(env, argv[0], path, failure);
}

napi_value text(napi_env env, const char *value) {
  napi_value result = NULL;
  if (napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result) != napi_ok)
    return reject(env, "Node-API call failed: napi_create_string_utf8");
  return result;
}

NativeState *get_state(napi_env env) {
  void *data = NULL;
  if (napi_get_instance_data(env, &data) != napi_ok || data == NULL) {
    reject(env, "Native addon state is unavailable");
    return NULL;
  }
  return (NativeState *)data;
}

void *ensure_bulk_buf(napi_env env, NativeState *state) {
  if (state->bulk_buf == NULL) {
    state->bulk_buf = malloc(COW_BULK_BUF_SIZE);
    if (state->bulk_buf == NULL) {
      fail(env, "malloc", ENOMEM);
      return NULL;
    }
  }
  return state->bulk_buf;
}

__attribute__((no_sanitize("unsigned-integer-overflow"))) uint32_t fnv1a_bytes(
    const char *data, size_t len) {
  uint32_t hash = 2166136261u;
  for (size_t i = 0; i < len; i += 1) {
    hash ^= (uint8_t)data[i];
    hash *= 16777619u;
  }
  return hash;
}

bool read_bounded_string(
    napi_env env, napi_value value, char *buf, size_t cap, const char *message) {
  size_t length = 0;
  if (read_utf8(env, value, buf, cap, &length, true) != UTF8_READ || length == 0) {
    reject(env, message);
    return false;
  }
  return true;
}

bool read_absolute_normalized_path(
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
