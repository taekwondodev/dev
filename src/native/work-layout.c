#include "common.h"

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
  SCOPED_FD fd = parent_fd >= 0 ? openat_nofollow(parent_fd, name, O_RDONLY | O_DIRECTORY)
                                : open_nofollow(full_path->text, O_RDONLY | O_DIRECTORY);
  if (fd < 0) {
    int code = errno;
    if (code == ENOENT) {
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
      fd = parent_fd >= 0 ? openat_nofollow(parent_fd, name, O_RDONLY | O_DIRECTORY)
                          : open_nofollow(full_path->text, O_RDONLY | O_DIRECTORY);
      if (fd < 0) {
        int retry_code = errno;
        if (retry_code == ENOENT || is_unsafe_work_errno(retry_code)) {
          *kind_out = "unsafe-path";
          *err_out = 0;
        } else {
          *kind_out = "error";
          *err_out = retry_code;
        }
        return false;
      }
    } else {
      *kind_out = is_unsafe_work_errno(code) ? "unsafe-path" : "error";
      *err_out = is_unsafe_work_errno(code) ? 0 : code;
      return false;
    }
  }
  struct stat fst;
  if (fstat(fd, &fst) != 0) {
    int code = errno;
    *kind_out = is_unsafe_work_errno(code) ? "unsafe-path" : "error";
    *err_out = code;
    return false;
  }
  if (!S_ISDIR(fst.st_mode)) {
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

static LayoutFault check_attempt_logs(int subfd) {
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_ACCESSMASK;
  char stack_buf[4096];
  for (;;) {
    int count = getattrlistbulk(subfd, &al, stack_buf, sizeof stack_buf, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      return layout_errno(errno);
    }
    if (count == 0) return LAYOUT_OK;
    size_t offset = 0;
    for (int i = 0; i < count; i += 1) {
      if (offset > sizeof stack_buf - sizeof(uint32_t)) return layout_errno(EIO);
      uint32_t entry_len = 0;
      memcpy(&entry_len, stack_buf + offset, sizeof entry_len);
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          entry_len > sizeof stack_buf - offset)
        return layout_errno(EIO);
      const char *entry_start = stack_buf + offset;
      const char *entry_end = entry_start + entry_len;
      const char *cur = entry_start + sizeof(uint32_t);
      attribute_set_t ret;
      memcpy(&ret, cur, sizeof ret);
      cur += sizeof ret;

      const char *name = NULL;
      size_t name_len = 0;
      if ((ret.commonattr & ATTR_CMN_NAME) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(attrreference_t)) return layout_errno(EIO);
        attrreference_t ref;
        memcpy(&ref, cur, sizeof ref);
        if (ref.attr_dataoffset < 0 || (size_t)ref.attr_dataoffset > (size_t)(entry_end - cur) ||
            ref.attr_length == 0 ||
            (size_t)ref.attr_length > (size_t)(entry_end - cur) - (size_t)ref.attr_dataoffset)
          return layout_errno(EIO);
        name = cur + ref.attr_dataoffset;
        name_len = strnlen(name, (size_t)ref.attr_length);
        cur += sizeof ref;
      }

      uint32_t objtype = VNON;
      bool has_objtype = false;
      if ((ret.commonattr & ATTR_CMN_OBJTYPE) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(fsobj_type_t)) return layout_errno(EIO);
        fsobj_type_t raw_type = VNON;
        memcpy(&raw_type, cur, sizeof raw_type);
        objtype = raw_type;
        has_objtype = true;
        cur += sizeof raw_type;
      }

      uint32_t mode = 0;
      bool has_mode = false;
      if ((ret.commonattr & ATTR_CMN_ACCESSMASK) != 0) {
        if ((size_t)(entry_end - cur) < sizeof mode) return layout_errno(EIO);
        memcpy(&mode, cur, sizeof mode);
        has_mode = true;
      }

      offset += entry_len;
      if (name == NULL || name_len == 0) continue;
      if ((name_len == 1 && name[0] == '.') || (name_len == 2 && name[0] == '.' && name[1] == '.'))
        continue;
      if (name_len >= PATH_MAX) return layout_fault("unsupported-format", 0);
      char cname[PATH_MAX];
      memcpy(cname, name, name_len);
      cname[name_len] = '\0';
      if (!has_objtype) {
        struct stat st;
        if (fstatat(subfd, cname, &st, AT_SYMLINK_NOFOLLOW) == 0) {
          if (S_ISREG(st.st_mode)) objtype = VREG;
          else if (S_ISDIR(st.st_mode)) objtype = VDIR;
          else if (S_ISLNK(st.st_mode)) objtype = VLNK;
          mode = (uint32_t)(st.st_mode & 07777);
          has_mode = true;
        }
      }
      if (objtype == VLNK) return layout_fault("unsafe-path", 0);
      if (objtype != VREG || !is_work_log_name(cname, name_len))
        return layout_fault("unsupported-format", 0);
      if (has_mode && (mode & 07777u) == 0600u) continue;
      SCOPED_FD cfd = openat_nofollow(subfd, cname, O_RDONLY);
      if (cfd < 0) return layout_errno(errno);
      struct stat cst;
      if (fstat(cfd, &cst) != 0) return layout_errno(errno);
      if (!S_ISREG(cst.st_mode)) return layout_fault("unsafe-path", 0);
      if ((cst.st_mode & 07777) != 0600 && fchmod_retry(cfd, 0600) != 0) return layout_errno(errno);
    }
  }
}

static LayoutFault check_attempt_entries(int root_fd, const BulkDirList *attempts) {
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
    LayoutFault fault = check_attempt_logs(subfd);
    if (fault.kind != NULL) return fault;
  }
  return LAYOUT_OK;
}

static LayoutFault check_work_attempts(int root_fd, void *bulk_buf) {
  const char *bulk_call = "getattrlistbulk";
  BulkDirList attempts = {NULL, 0, 0, NULL, 0, 0};
  int code = read_dir_bulk(root_fd, bulk_buf, COW_BULK_BUF_SIZE, BULK_MODE_ONLY, &attempts, &bulk_call);
  LayoutFault fault =
      code != 0 ? layout_errno(code) : check_attempt_entries(root_fd, &attempts);
  bulk_dir_list_free(&attempts);
  return fault;
}

static napi_value work_layout_errno(napi_env env, int code) {
  return make_work_layout_error(env, is_unsafe_work_errno(code) ? "unsafe-path" : "error", code);
}

napi_value inspect_work_store_layout(napi_env env, napi_callback_info info) {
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

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  void *bulk_buf = ensure_bulk_buf(env, state);
  if (bulk_buf == NULL) return NULL;
  LayoutFault fault = check_work_attempts(root_fd, bulk_buf);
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
