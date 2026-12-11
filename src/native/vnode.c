#include "common.h"

static VnodeWatcher *find_watcher(napi_env env, NativeState *state, int32_t id) {
  if (id < 0 || (size_t)id >= state->watcher_count || state->watchers[id].kq < 0) {
    reject(env, "Invalid vnode watcher handle");
    return NULL;
  }
  return &state->watchers[id];
}

napi_value vnode_watcher_create(napi_env env, napi_callback_info info) {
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

napi_value vnode_watcher_watch(napi_env env, napi_callback_info info) {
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

napi_value vnode_watcher_unwatch(napi_env env, napi_callback_info info) {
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

napi_value vnode_watcher_poll(napi_env env, napi_callback_info info) {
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
  if (watcher->count == 0) {
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }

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

napi_value vnode_watcher_close(napi_env env, napi_callback_info info) {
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
