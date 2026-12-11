#include "common.h"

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

napi_value flock_acquire(napi_env env, napi_callback_info info) {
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

  uint64_t deadline = 0;
  bool deadline_set = false;
  uint64_t backoff_ns = 100000ULL;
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
      if (!deadline_set) {
        deadline = now + (uint64_t)wait_ms * 1000000ULL;
        deadline_set = true;
      }
      if (now >= deadline) return make_flock_error(env, "busy");
      uint64_t remaining = deadline - now;
      uint64_t step_ns = remaining < backoff_ns ? remaining : backoff_ns;
      if (backoff_ns < 2000000ULL) {
        backoff_ns *= 2;
        if (backoff_ns > 2000000ULL) backoff_ns = 2000000ULL;
      }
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

napi_value flock_release(napi_env env, napi_callback_info info) {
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
  uid_t euid = geteuid();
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
    if (!S_ISREG(st.st_mode) || st.st_nlink > 1 || st.st_uid != euid || (st.st_mode & 0077) != 0)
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
        st.st_uid != euid || (st.st_mode & 0077) != 0 || current.st_dev != st.st_dev ||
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

napi_value flock_probe(napi_env env, napi_callback_info info) {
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
