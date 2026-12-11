#include "common.h"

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
  bool has_cached_dev = false;
  dev_t cached_dev = 0;
  napi_value cached_dev_val = NULL;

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
    const char *line = "";
    size_t line_len = 0;
    bool got_line = true;
    if (opened.st_size > 0) {
      got_line = read_first_line(fd, initial_buf, &heap_buf, &line, &line_len);
    }
    close(take_fd(&fd));
    if (!got_line) continue;

    char ino_str[32];
    char mtime_str[32];
    int ino_len = snprintf(ino_str, sizeof ino_str, "%llu", (unsigned long long)opened.st_ino);
    if (ino_len <= 0 || (size_t)ino_len >= sizeof ino_str ||
        !format_timespec_ns(opened.st_mtimespec, mtime_str, sizeof mtime_str)) {
      free(heap_buf);
      continue;
    }

    napi_value dev_val = NULL;
    if (has_cached_dev && opened.st_dev == cached_dev) {
      dev_val = cached_dev_val;
    } else {
      char dev_str[32];
      int dev_len =
          snprintf(dev_str, sizeof dev_str, "%llu", (unsigned long long)dev_to_u64(opened.st_dev));
      if (dev_len <= 0 || (size_t)dev_len >= sizeof dev_str ||
          napi_create_string_utf8(env, dev_str, (size_t)dev_len, &dev_val) != napi_ok) {
        free(heap_buf);
        return reject(env, "Node-API call failed while building session inventory");
      }
      cached_dev = opened.st_dev;
      cached_dev_val = dev_val;
      has_cached_dev = true;
    }

    napi_value tuple = NULL;
    napi_value name_val = NULL;
    napi_value line_val = NULL;
    napi_value ino_val = NULL;
    napi_value mtime_val = NULL;
    bool built =
        napi_create_string_utf8(env, name, entry->name_len, &name_val) == napi_ok &&
        napi_create_string_utf8(env, line, line_len, &line_val) == napi_ok;
    free(heap_buf);
    if (!built ||
        napi_create_string_utf8(env, ino_str, (size_t)ino_len, &ino_val) != napi_ok ||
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

napi_value scan_session_directory(napi_env env, napi_callback_info info) {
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

  SCOPED_FD dirfd = open_nofollow(directory, O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) {
    int code = errno;
    if (code == ELOOP || code == ENOTDIR)
      return reject(env, "Cleanup requires a directory of the current user");
    return fail(env, "open", code);
  }
  struct stat opened_dir;
  if (fstat(dirfd, &opened_dir) != 0) return fail(env, "fstat", errno);
  if (!S_ISDIR(opened_dir.st_mode) || opened_dir.st_uid != expected_uid)
    return reject(env, "Cleanup requires a directory of the current user");

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  void *bulk_buf = ensure_bulk_buf(env, state);
  if (bulk_buf == NULL) return NULL;
  SessionBulkList list = {NULL, 0, 0, NULL, 0, 0};
  int bulk_err = read_session_dir_bulk(dirfd, bulk_buf, &list);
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

napi_value unlink_verified_file(napi_env env, napi_callback_info info) {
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

  uid_t euid = geteuid();
  SCOPED_FD dirfd = open_nofollow(directory, O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) return false_val;
  struct stat dir_st;
  if (fstat(dirfd, &dir_st) != 0 || dir_st.st_uid != euid) return false_val;
  char resolved[PATH_MAX];
  if (fcntl(dirfd, F_GETPATH, resolved) != 0 || strcmp(resolved, directory) != 0)
    return false_val;
  struct stat st;
  if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) return false_val;
  char actual_mtime[32];
  if (!S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_uid != euid ||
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

typedef struct {
  size_t name_offset;
  uint64_t expected_dev;
  uint64_t expected_ino;
  char mtime_str[32];
} VerifiedUnlinkItem;

napi_value unlink_verified_files(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "Directory and file identity tuples are required");
  char directory[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], directory, &failure)) return failure;
  bool is_array = false;
  REQUIRE(napi_is_array(env, argv[1], &is_array));
  if (!is_array) return reject(env, "An array of file identity tuples is required");
  uint32_t count = 0;
  REQUIRE(napi_get_array_length(env, argv[1], &count));

  napi_value zero_val;
  REQUIRE(napi_create_uint32(env, 0, &zero_val));
  if (count == 0) return zero_val;

  VerifiedUnlinkItem *items = malloc((size_t)count * sizeof(VerifiedUnlinkItem));
  size_t names_cap = (size_t)count * 64 + PATH_MAX;
  char *names_buf = malloc(names_cap);
  if (items == NULL || names_buf == NULL) {
    free(items);
    free(names_buf);
    return fail(env, "malloc", ENOMEM);
  }
  size_t names_used = 0;
  for (uint32_t i = 0; i < count; i += 1) {
    napi_value tuple = NULL;
    if (napi_get_element(env, argv[1], i, &tuple) != napi_ok) {
      free(items);
      free(names_buf);
      return reject(env, "Node-API call failed: napi_get_element");
    }
    bool tuple_is_array = false;
    uint32_t tuple_len = 0;
    if (napi_is_array(env, tuple, &tuple_is_array) != napi_ok || !tuple_is_array ||
        napi_get_array_length(env, tuple, &tuple_len) != napi_ok || tuple_len < 4) {
      free(items);
      free(names_buf);
      return reject(env, "Each entry must be a [name, dev, ino, mtimeNs] tuple");
    }
    napi_value v_name = NULL;
    napi_value v_dev = NULL;
    napi_value v_ino = NULL;
    napi_value v_mtime = NULL;
    if (napi_get_element(env, tuple, 0, &v_name) != napi_ok ||
        napi_get_element(env, tuple, 1, &v_dev) != napi_ok ||
        napi_get_element(env, tuple, 2, &v_ino) != napi_ok ||
        napi_get_element(env, tuple, 3, &v_mtime) != napi_ok) {
      free(items);
      free(names_buf);
      return reject(env, "Node-API call failed: napi_get_element");
    }
    if (names_used + PATH_MAX > names_cap) {
      size_t next_cap = names_cap;
      while (next_cap < names_used + PATH_MAX) {
        if (next_cap > SIZE_MAX / 2) {
          free(items);
          free(names_buf);
          return fail(env, "realloc", ENOMEM);
        }
        next_cap *= 2;
      }
      char *grown = realloc(names_buf, next_cap);
      if (grown == NULL) {
        free(items);
        free(names_buf);
        return fail(env, "realloc", ENOMEM);
      }
      names_buf = grown;
      names_cap = next_cap;
    }
    size_t name_len = 0;
    char *name = names_buf + names_used;
    if (!read_string_len(env, v_name, name, &name_len, &failure)) {
      free(items);
      free(names_buf);
      return failure;
    }
    if (name_len == 0 || memchr(name, '/', name_len) != NULL ||
        (name_len == 1 && name[0] == '.') ||
        (name_len == 2 && name[0] == '.' && name[1] == '.')) {
      free(items);
      free(names_buf);
      return reject(env, "A plain filename without path separators is required");
    }
    char dev_str[32];
    char ino_str[32];
    if (!read_bounded_string(
            env, v_dev, dev_str, sizeof dev_str, "A numeric device string is required") ||
        !read_bounded_string(
            env, v_ino, ino_str, sizeof ino_str, "A numeric inode string is required") ||
        !read_bounded_string(
            env, v_mtime, items[i].mtime_str, sizeof items[i].mtime_str,
            "A numeric mtimeNs string is required")) {
      free(items);
      free(names_buf);
      return NULL;
    }
    if (!parse_uint64_decimal(dev_str, &items[i].expected_dev) ||
        !parse_uint64_decimal(ino_str, &items[i].expected_ino)) {
      free(items);
      free(names_buf);
      return reject(env, "Numeric device and inode strings are required");
    }
    items[i].name_offset = names_used;
    names_used += name_len + 1;
  }

  uid_t euid = geteuid();
  SCOPED_FD dirfd = open_nofollow(directory, O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) {
    free(items);
    free(names_buf);
    return zero_val;
  }
  struct stat dir_st;
  if (fstat(dirfd, &dir_st) != 0 || dir_st.st_uid != euid) {
    free(items);
    free(names_buf);
    return zero_val;
  }
  char resolved[PATH_MAX];
  if (fcntl(dirfd, F_GETPATH, resolved) != 0 || strcmp(resolved, directory) != 0) {
    free(items);
    free(names_buf);
    return zero_val;
  }

  uint32_t removed = 0;
  for (uint32_t i = 0; i < count; i += 1) {
    const char *name = names_buf + items[i].name_offset;
    struct stat st;
    if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) continue;
    char actual_mtime[32];
    if (!S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_uid != euid ||
        dev_to_u64(st.st_dev) != items[i].expected_dev ||
        (uint64_t)st.st_ino != items[i].expected_ino ||
        !format_timespec_ns(st.st_mtimespec, actual_mtime, sizeof actual_mtime) ||
        strcmp(actual_mtime, items[i].mtime_str) != 0)
      continue;
    if (unlinkat(dirfd, name, 0) == 0) removed += 1;
  }

  close(take_fd(&dirfd));
  free(items);
  free(names_buf);
  napi_value result;
  REQUIRE(napi_create_uint32(env, removed, &result));
  return result;
}

typedef struct {
  size_t name_offset;
  size_t name_len;
  double mtime_ms;
} MtimeFileEntry;

typedef struct {
  MtimeFileEntry *entries;
  size_t count;
  size_t cap;
  char *names;
  size_t names_used;
  size_t names_cap;
} MtimeFileList;

static void mtime_file_list_free(MtimeFileList *list) {
  free(list->entries);
  free(list->names);
  list->entries = NULL;
  list->names = NULL;
  list->count = 0;
  list->cap = 0;
  list->names_used = 0;
  list->names_cap = 0;
}

static bool mtime_file_list_append(
    MtimeFileList *list, const char *name, size_t name_len, double mtime_ms) {
  if (list->count == list->cap) {
    size_t next_cap = list->cap == 0 ? 64 : list->cap * 2;
    if (next_cap < list->cap || next_cap > SIZE_MAX / sizeof(MtimeFileEntry)) return false;
    MtimeFileEntry *grown = realloc(list->entries, next_cap * sizeof(MtimeFileEntry));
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
  list->entries[list->count].name_offset = offset;
  list->entries[list->count].name_len = name_len;
  list->entries[list->count].mtime_ms = mtime_ms;
  list->count += 1;
  return true;
}

napi_value list_regular_files_mtime(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2)
    return reject(env, "Directory path and suffix are required");
  char directory[PATH_MAX];
  char suffix[PATH_MAX];
  size_t suffix_len = 0;
  napi_value failure;
  if (!read_string(env, argv[0], directory, &failure) ||
      !read_string_len(env, argv[1], suffix, &suffix_len, &failure))
    return failure;

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  void *bulk_buf = ensure_bulk_buf(env, state);
  if (bulk_buf == NULL) return NULL;

  SCOPED_FD dirfd = open_nofollow(directory, O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) return fail(env, "open", errno);

  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME;

  MtimeFileList list = {NULL, 0, 0, NULL, 0, 0};
  int bulk_err = 0;
  for (;;) {
    int count = getattrlistbulk(dirfd, &al, bulk_buf, COW_BULK_BUF_SIZE, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      bulk_err = errno;
      break;
    }
    if (count == 0) break;
    size_t offset = 0;
    for (int i = 0; i < count; i += 1) {
      if (offset > COW_BULK_BUF_SIZE - sizeof(uint32_t)) {
        bulk_err = EIO;
        break;
      }
      uint32_t entry_len = 0;
      memcpy(&entry_len, (const char *)bulk_buf + offset, sizeof entry_len);
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          entry_len > COW_BULK_BUF_SIZE - offset) {
        bulk_err = EIO;
        break;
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
          bulk_err = EIO;
          break;
        }
        attrreference_t ref;
        memcpy(&ref, cur, sizeof ref);
        if (ref.attr_dataoffset < 0 || (size_t)ref.attr_dataoffset > (size_t)(entry_end - cur) ||
            ref.attr_length == 0 ||
            (size_t)ref.attr_length > (size_t)(entry_end - cur) - (size_t)ref.attr_dataoffset) {
          bulk_err = EIO;
          break;
        }
        name = cur + ref.attr_dataoffset;
        name_len = strnlen(name, (size_t)ref.attr_length);
        cur += sizeof ref;
      }

      uint32_t objtype = VNON;
      bool has_objtype = false;
      if ((ret.commonattr & ATTR_CMN_OBJTYPE) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(fsobj_type_t)) {
          bulk_err = EIO;
          break;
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
          bulk_err = EIO;
          break;
        }
        memcpy(&mtime, cur, sizeof mtime);
        has_mtime = true;
      }

      offset += entry_len;
      if (name == NULL || name_len == 0 || name_len < suffix_len) continue;
      if ((name_len == 1 && name[0] == '.') || (name_len == 2 && name[0] == '.' && name[1] == '.'))
        continue;
      if (suffix_len > 0 && memcmp(name + name_len - suffix_len, suffix, suffix_len) != 0) continue;
      if (!has_objtype || !has_mtime) {
        if (name_len >= PATH_MAX) continue;
        char cname[PATH_MAX];
        memcpy(cname, name, name_len);
        cname[name_len] = '\0';
        struct stat st;
        if (fstatat(dirfd, cname, &st, AT_SYMLINK_NOFOLLOW) != 0) continue;
        if (!S_ISREG(st.st_mode)) continue;
        mtime = st.st_mtimespec;
      } else if (objtype != VREG) {
        continue;
      }
      double mtime_ms = (double)mtime.tv_sec * 1000.0 + (double)mtime.tv_nsec / 1000000.0;
      if (!mtime_file_list_append(&list, name, name_len, mtime_ms)) {
        bulk_err = ENOMEM;
        break;
      }
    }
    if (bulk_err != 0) break;
  }

  close(take_fd(&dirfd));
  if (bulk_err != 0) {
    mtime_file_list_free(&list);
    return fail(env, "getattrlistbulk", bulk_err);
  }

  napi_value result = NULL;
  napi_value names_array = NULL;
  napi_value mtimes_buf = NULL;
  napi_value mtimes_array = NULL;
  double *mtimes_out = NULL;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_array_with_length(env, list.count, &names_array) != napi_ok ||
      napi_create_arraybuffer(
          env, list.count * sizeof(double), (void **)&mtimes_out, &mtimes_buf) != napi_ok ||
      napi_create_typedarray(env, napi_float64_array, list.count, mtimes_buf, 0, &mtimes_array) !=
          napi_ok) {
    mtime_file_list_free(&list);
    return reject(env, "Node-API call failed while building regular file list");
  }
  for (size_t i = 0; i < list.count; i += 1) {
    napi_value name_val = NULL;
    if (napi_create_string_utf8(
            env, list.names + list.entries[i].name_offset, list.entries[i].name_len, &name_val) !=
            napi_ok ||
        napi_set_element(env, names_array, (uint32_t)i, name_val) != napi_ok) {
      mtime_file_list_free(&list);
      return reject(env, "Node-API call failed while populating regular file list");
    }
    mtimes_out[i] = list.entries[i].mtime_ms;
  }
  mtime_file_list_free(&list);
  REQUIRE(napi_set_named_property(env, result, "names", names_array));
  REQUIRE(napi_set_named_property(env, result, "mtimesMs", mtimes_array));
  return result;
}
