#include "common.h"

#define MAX_GIT_INDEX_BYTES (64U * 1024U * 1024U)
#define GIT_INDEX_HEADER_BYTES 12U
#define GIT_INDEX_CE_EXTENDED 0x4000U
#define GIT_INDEX_CE_NAMEMASK 0x0FFFU
#define GIT_INDEX_CE_INTENT_TO_ADD 0x2000U
#define GIT_INDEX_MODE_TYPE_MASK 0170000U
#define GIT_INDEX_MODE_GITLINK 0160000U

static uint32_t read_be32(const uint8_t *p) {
  return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint16_t read_be16(const uint8_t *p) {
  return (uint16_t)(((uint32_t)p[0] << 8) | (uint32_t)p[1]);
}

typedef struct {
  size_t offset;
  size_t len;
} GitIndexSpan;

typedef struct {
  char *text;
  size_t text_len;
  size_t text_cap;
  GitIndexSpan *spans;
  size_t span_count;
  size_t span_cap;
} GitIndexPathList;

static void git_index_path_list_free(GitIndexPathList *list) {
  free(list->text);
  free(list->spans);
  list->text = NULL;
  list->spans = NULL;
  list->text_len = 0;
  list->text_cap = 0;
  list->span_count = 0;
  list->span_cap = 0;
}

static bool git_index_path_list_push(
    GitIndexPathList *list, const char *path, size_t len, bool append_slash) {
  size_t total_len = len + (append_slash ? 1U : 0U);
  if (total_len == 0 || total_len > SIZE_MAX - list->text_len) return false;
  size_t needed_text = list->text_len + total_len;
  if (needed_text > list->text_cap) {
    size_t next_cap = list->text_cap > 0 ? list->text_cap : 4096U;
    while (next_cap < needed_text) {
      if (next_cap > SIZE_MAX / 2U) {
        next_cap = needed_text;
        break;
      }
      next_cap *= 2U;
    }
    char *grown = realloc(list->text, next_cap);
    if (grown == NULL) return false;
    list->text = grown;
    list->text_cap = next_cap;
  }
  if (list->span_count == list->span_cap) {
    size_t next_cap = list->span_cap > 0 ? list->span_cap * 2U : 64U;
    if (next_cap < list->span_count + 1U || next_cap > SIZE_MAX / sizeof(GitIndexSpan))
      return false;
    GitIndexSpan *grown = realloc(list->spans, next_cap * sizeof(GitIndexSpan));
    if (grown == NULL) return false;
    list->spans = grown;
    list->span_cap = next_cap;
  }
  size_t offset = list->text_len;
  memcpy(list->text + offset, path, len);
  if (append_slash) list->text[offset + len] = '/';
  list->text_len = needed_text;
  list->spans[list->span_count].offset = offset;
  list->spans[list->span_count].len = total_len;
  list->span_count += 1U;
  return true;
}

static bool decode_git_varint(const uint8_t *buf, size_t end, size_t *pos_io, size_t *out) {
  size_t pos = *pos_io;
  if (pos >= end) return false;
  uint8_t c = buf[pos++];
  size_t val = (size_t)(c & 0x7FU);
  while ((c & 0x80U) != 0U) {
    if (pos >= end) return false;
    if (val >= (SIZE_MAX >> 7U)) return false;
    val += 1U;
    c = buf[pos++];
    val = (val << 7U) + (size_t)(c & 0x7FU);
  }
  *pos_io = pos;
  *out = val;
  return true;
}

static bool ensure_path_scratch(char **buf_io, size_t *cap_io, size_t needed) {
  if (needed <= *cap_io && *buf_io != NULL) return true;
  size_t next_cap = *cap_io > 0 ? *cap_io : 512U;
  while (next_cap < needed) {
    if (next_cap > SIZE_MAX / 2U) {
      next_cap = needed;
      break;
    }
    next_cap *= 2U;
  }
  char *grown = realloc(*buf_io, next_cap);
  if (grown == NULL) return false;
  *buf_io = grown;
  *cap_io = next_cap;
  return true;
}

static napi_value return_null(napi_env env) {
  napi_value null_val = NULL;
  REQUIRE(napi_get_null(env, &null_val));
  return null_val;
}

napi_value read_git_index_paths(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "An index path and hash byte length are required");
  char index_path[PATH_MAX];
  napi_value failure = NULL;
  if (!read_string(env, argv[0], index_path, &failure)) return failure;
  uint32_t hash_bytes = 0;
  if (!read_uint32_exact(env, argv[1], &hash_bytes, "A valid hash byte length is required"))
    return NULL;
  if (hash_bytes != 20U && hash_bytes != 32U) return return_null(env);

  SCOPED_FD fd = open_nofollow(index_path, O_RDONLY);
  if (fd < 0) return return_null(env);
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) return return_null(env);
  if (st.st_size < (off_t)(GIT_INDEX_HEADER_BYTES + hash_bytes) ||
      (uint64_t)st.st_size > MAX_GIT_INDEX_BYTES)
    return return_null(env);

  size_t file_size = (size_t)st.st_size;
  uint8_t *buf = malloc(file_size);
  if (buf == NULL) return return_null(env);
  size_t loaded = 0;
  while (loaded < file_size) {
    ssize_t n = read(fd, buf + loaded, file_size - loaded);
    if (n < 0) {
      if (errno == EINTR) continue;
      free(buf);
      return return_null(env);
    }
    if (n == 0) {
      free(buf);
      return return_null(env);
    }
    loaded += (size_t)n;
  }

  if (buf[0] != 'D' || buf[1] != 'I' || buf[2] != 'R' || buf[3] != 'C') {
    free(buf);
    return return_null(env);
  }
  uint32_t version = read_be32(buf + 4);
  if (version != 2U && version != 3U && version != 4U) {
    free(buf);
    return return_null(env);
  }
  uint32_t entry_count = read_be32(buf + 8);
  size_t data_end = file_size - (size_t)hash_bytes;
  size_t fixed_prefix = 40U + (size_t)hash_bytes + 2U;
  size_t min_entry = fixed_prefix + 2U;
  if ((size_t)entry_count > (data_end - GIT_INDEX_HEADER_BYTES) / min_entry) {
    free(buf);
    return return_null(env);
  }

  GitIndexPathList list = {0};
  char *prev_path = NULL;
  size_t prev_cap = 0;
  size_t prev_len = 0;
  bool has_prev = false;
  bool prev_is_gitlink = false;
  size_t pos = GIT_INDEX_HEADER_BYTES;
  bool ok = true;

  for (uint32_t i = 0; i < entry_count; i += 1U) {
    size_t entry_start = pos;
    if (data_end - pos < fixed_prefix) {
      ok = false;
      break;
    }
    uint32_t mode = read_be32(buf + pos + 24U);
    bool is_gitlink = (mode & GIT_INDEX_MODE_TYPE_MASK) == GIT_INDEX_MODE_GITLINK;
    uint16_t flags = read_be16(buf + pos + 40U + (size_t)hash_bytes);
    size_t name_len_hint = (size_t)(flags & GIT_INDEX_CE_NAMEMASK);
    pos += fixed_prefix;

    if ((flags & GIT_INDEX_CE_EXTENDED) != 0U) {
      if (version == 2U || data_end - pos < 2U) {
        ok = false;
        break;
      }
      uint16_t ext_flags = read_be16(buf + pos);
      pos += 2U;
      if ((ext_flags & (uint16_t)(~GIT_INDEX_CE_INTENT_TO_ADD)) != 0U) {
        ok = false;
        break;
      }
    }

    const char *cur_path = NULL;
    size_t cur_len = 0;

    if (version == 4U) {
      size_t strip_len = 0;
      if (!decode_git_varint(buf, data_end, &pos, &strip_len) || strip_len > prev_len) {
        ok = false;
        break;
      }
      size_t prefix_len = prev_len - strip_len;
      const uint8_t *nul = memchr(buf + pos, '\0', data_end - pos);
      if (nul == NULL) {
        ok = false;
        break;
      }
      size_t suffix_len = (size_t)(nul - (buf + pos));
      if (suffix_len > SIZE_MAX - prefix_len) {
        ok = false;
        break;
      }
      cur_len = prefix_len + suffix_len;
      if (cur_len == 0U ||
          (name_len_hint < GIT_INDEX_CE_NAMEMASK ? cur_len != name_len_hint
                                                 : cur_len < GIT_INDEX_CE_NAMEMASK)) {
        ok = false;
        break;
      }
      if (!ensure_path_scratch(&prev_path, &prev_cap, cur_len)) {
        ok = false;
        break;
      }
      bool duplicate = false;
      if (has_prev && cur_len == prev_len && strip_len == suffix_len &&
          memcmp(prev_path + prefix_len, buf + pos, suffix_len) == 0) {
        if (prev_is_gitlink != is_gitlink) {
          ok = false;
          break;
        }
        duplicate = true;
      }
      memcpy(prev_path + prefix_len, buf + pos, suffix_len);
      pos = (size_t)(nul - buf) + 1U;
      cur_path = prev_path;
      if (!duplicate && !git_index_path_list_push(&list, cur_path, cur_len, is_gitlink)) {
        ok = false;
        break;
      }
      prev_len = cur_len;
      prev_is_gitlink = is_gitlink;
      has_prev = true;
    } else {
      if (name_len_hint < GIT_INDEX_CE_NAMEMASK) {
        if (data_end - pos <= name_len_hint || buf[pos + name_len_hint] != '\0' ||
            memchr(buf + pos, '\0', name_len_hint) != NULL) {
          ok = false;
          break;
        }
        cur_len = name_len_hint;
      } else {
        const uint8_t *nul = memchr(buf + pos, '\0', data_end - pos);
        if (nul == NULL) {
          ok = false;
          break;
        }
        cur_len = (size_t)(nul - (buf + pos));
        if (cur_len < GIT_INDEX_CE_NAMEMASK) {
          ok = false;
          break;
        }
      }
      if (cur_len == 0U) {
        ok = false;
        break;
      }
      cur_path = (const char *)(buf + pos);
      pos += cur_len + 1U;
      size_t entry_len = pos - entry_start;
      size_t pad = (8U - (entry_len & 7U)) & 7U;
      if (data_end - pos < pad) {
        ok = false;
        break;
      }
      pos += pad;
      bool duplicate = false;
      if (has_prev && cur_len == prev_len && memcmp(cur_path, prev_path, cur_len) == 0) {
        if (prev_is_gitlink != is_gitlink) {
          ok = false;
          break;
        }
        duplicate = true;
      }
      if (!duplicate) {
        if (!git_index_path_list_push(&list, cur_path, cur_len, is_gitlink)) {
          ok = false;
          break;
        }
        if (!ensure_path_scratch(&prev_path, &prev_cap, cur_len)) {
          ok = false;
          break;
        }
        memcpy(prev_path, cur_path, cur_len);
        prev_len = cur_len;
        prev_is_gitlink = is_gitlink;
        has_prev = true;
      }
    }
  }

  free(prev_path);
  prev_path = NULL;

  while (ok && pos < data_end) {
    if (data_end - pos < 8U) {
      ok = false;
      break;
    }
    uint8_t sig0 = buf[pos];
    if (sig0 < 'A' || sig0 > 'Z') {
      ok = false;
      break;
    }
    uint32_t ext_size = read_be32(buf + pos + 4U);
    pos += 8U;
    if ((size_t)ext_size > data_end - pos) {
      ok = false;
      break;
    }
    pos += (size_t)ext_size;
  }

  free(buf);
  if (!ok || pos != data_end) {
    git_index_path_list_free(&list);
    return return_null(env);
  }

  napi_value array = NULL;
  if (napi_create_array_with_length(env, list.span_count, &array) != napi_ok) {
    git_index_path_list_free(&list);
    return reject(env, "Node-API call failed while creating Git index path array");
  }
  for (size_t i = 0; i < list.span_count; i += 1U) {
    napi_value item = NULL;
    if (napi_create_string_utf8(
            env, list.text + list.spans[i].offset, list.spans[i].len, &item) != napi_ok ||
        napi_set_element(env, array, (uint32_t)i, item) != napi_ok) {
      git_index_path_list_free(&list);
      return reject(env, "Node-API call failed while populating Git index path array");
    }
  }
  git_index_path_list_free(&list);
  return array;
}
