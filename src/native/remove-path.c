#include "common.h"

#define REMOVE_MAX_DEPTH 128

typedef struct {
  size_t name_offset;
  size_t name_len;
  bool is_dir;
} DirName;

typedef struct {
  DirName *entries;
  size_t count;
  size_t cap;
  char *names;
  size_t names_used;
  size_t names_cap;
} DirNameList;

static void dir_name_list_free(DirNameList *list) {
  free(list->entries);
  free(list->names);
  list->entries = NULL;
  list->names = NULL;
  list->count = 0;
  list->cap = 0;
  list->names_used = 0;
  list->names_cap = 0;
}

static bool dir_name_list_append(DirNameList *list, const char *name, size_t name_len, bool is_dir) {
  if (list->count == list->cap) {
    size_t next_cap = list->cap == 0 ? 32 : list->cap * 2;
    if (next_cap < list->cap || next_cap > SIZE_MAX / sizeof(DirName)) return false;
    DirName *grown = realloc(list->entries, next_cap * sizeof(DirName));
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
  DirName *entry = &list->entries[list->count];
  entry->name_offset = offset;
  entry->name_len = name_len;
  entry->is_dir = is_dir;
  list->count += 1;
  return true;
}

static int read_dir_names(int dirfd, void *bulk_buf, DirNameList *out, const char **err_call) {
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE;
  for (;;) {
    int count = getattrlistbulk(dirfd, &al, bulk_buf, BULK_BUF_SIZE, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      *err_call = "getattrlistbulk";
      return errno;
    }
    if (count == 0) return 0;
    size_t offset = 0;
    for (int i = 0; i < count; i += 1) {
      if (offset > BULK_BUF_SIZE - sizeof(uint32_t)) {
        *err_call = "getattrlistbulk";
        return EIO;
      }
      uint32_t entry_len = 0;
      memcpy(&entry_len, (const char *)bulk_buf + offset, sizeof entry_len);
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          entry_len > BULK_BUF_SIZE - offset) {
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
        if (fstatat(dirfd, name_buf, &st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISDIR(st.st_mode))
          objtype = VDIR;
      }
      if (!dir_name_list_append(out, name, name_len, objtype == VDIR)) {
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
  DirNameList list = {NULL, 0, 0, NULL, 0, 0};
  int code = read_dir_names(dirfd, bulk_buf, &list, err_call);
  if (code != 0) {
    dir_name_list_free(&list);
    return code;
  }
  for (size_t i = 0; i < list.count; i += 1) {
    const DirName *entry = &list.entries[i];
    const char *child_name = list.names + entry->name_offset;
    code = remove_entry_at(
        dirfd, child_name, entry->is_dir, expected_dev, depth + 1, bulk_buf, err_call);
    if (code != 0) {
      dir_name_list_free(&list);
      return code;
    }
  }
  dir_name_list_free(&list);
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
  SCOPED_FD subfd = openat_nofollow(dirfd, name, O_RDONLY | O_DIRECTORY);
  if (subfd < 0) {
    int code = errno;
    if (code == ENOENT) return 0;
    if (code == ENOTDIR || code == ELOOP) {
      if (unlinkat(dirfd, name, 0) == 0 || errno == ENOENT) return 0;
      *err_call = "unlinkat";
      return errno;
    }
    if (code == EACCES) {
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
      if (chmod_nofollow_at(dirfd, name, 0700) == 0) {
        subfd = openat_nofollow(dirfd, name, O_RDONLY | O_DIRECTORY);
        code = subfd < 0 ? errno : 0;
      }
    }
    if (subfd < 0) {
      if (code == ENOENT) return 0;
      *err_call = "openat";
      return code;
    }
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
  SCOPED_FD fd = open_nofollow(path, O_RDONLY | O_DIRECTORY);
  if (fd < 0) {
    int open_err = errno;
    if (open_err == ENOENT) return 0;
    if (open_err == ENOTDIR || open_err == ELOOP) {
      if (unlink(path) == 0 || errno == ENOENT) return 0;
      *err_call = "unlink";
      return errno;
    }
    if (open_err == EACCES) {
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
      if (chmod_nofollow_at(AT_FDCWD, path, 0700) == 0) {
        fd = open_nofollow(path, O_RDONLY | O_DIRECTORY);
        open_err = fd < 0 ? errno : 0;
      }
    }
    if (fd < 0) {
      if (open_err == ENOENT) return 0;
      *err_call = "open";
      return open_err;
    }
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
  int code = remove_dir_contents(fd, opened_st.st_dev, 0, bulk_buf, err_call);
  close(take_fd(&fd));
  if (code != 0) return code;
  if (rmdir(path) != 0 && errno != ENOENT) {
    *err_call = "rmdir";
    return errno;
  }
  return 0;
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

napi_value remove_path_recursive_js(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "A path string is required");
  NonrootPath target;
  napi_value failure;
  if (!read_nonroot_path(env, argv[0], &target, &failure)) return failure;
  if (path_ends_with_dot_segment(target.text))
    return reject(env, "Path must not end with a dot segment");
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  void *bulk_buf = ensure_bulk_buf(env, state);
  if (bulk_buf == NULL) return NULL;
  const char *err_call = "removePathRecursive";
  int code = remove_path_recursive(&target, bulk_buf, &err_call);
  if (code != 0) return fail(env, err_call, code);
  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  return undef;
}
