#include "common.h"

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
    if (path_buf_used + PATH_MAX > path_buf_cap) {
      size_t next_cap = path_buf_cap;
      while (next_cap < path_buf_used + PATH_MAX) {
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
    size_t len = 0;
    if (read_utf8(env, item, path_buf + path_buf_used, PATH_MAX, &len, true) != UTF8_READ ||
        len == 0 || !is_safe_relative_path(path_buf + path_buf_used, len))
      return reject(env, "A valid relative path string is required");
    offsets[i] = path_buf_used;
    lengths[i] = len;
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
    size_t chunk_size = 16;
    size_t chunk_count = (stat_count + chunk_size - 1) / chunk_size;
    dispatch_queue_t queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    dispatch_apply(chunk_count, queue, ^(size_t chunk) {
      size_t start = chunk * chunk_size;
      size_t end = start + chunk_size;
      if (end > stat_count) end = stat_count;
      for (size_t slot = start; slot < end; slot += 1) {
        uint32_t idx = stat_indices[slot];
        inspect_one_worktree_file(
            dirfd, expected_dev, check_hardlinks, check_parent_symlinks, path_buf + offsets[idx],
            &results[idx]);
      }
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

napi_value inspect_worktree_files(napi_env env, napi_callback_info info) {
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
      malloc((size_t)count * 64 + PATH_MAX),
      (size_t)count * 64 + PATH_MAX,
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
