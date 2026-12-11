#include "common.h"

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

static bool lstat_child_exists_buf(
    char *buf, size_t dir_len, const char *child, size_t child_len, bool *exists_out,
    int *err_out) {
  bool is_root = dir_len == 1 && buf[0] == '/';
  size_t prefix_len = is_root ? 1 : dir_len + 1;
  if (prefix_len + child_len >= PATH_MAX) {
    *err_out = ENAMETOOLONG;
    return false;
  }
  if (!is_root) buf[dir_len] = '/';
  memcpy(buf + prefix_len, child, child_len + 1);
  struct stat st;
  int res = lstat(buf, &st);
  int saved = res != 0 ? errno : 0;
  buf[dir_len] = '\0';
  if (res == 0) {
    *exists_out = true;
    return true;
  }
  if (saved == ENOENT) {
    *exists_out = false;
    return true;
  }
  *err_out = saved;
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

static bool extract_attr_path(
    const char *buf_base, uint32_t total_len, size_t ref_offset, attrreference_t ref,
    char *out_path) {
  const char *ref_pos = buf_base + ref_offset;
  const char *buf_end = buf_base + total_len;
  if (ref.attr_dataoffset < 0 || (size_t)ref.attr_dataoffset > (size_t)(buf_end - ref_pos) ||
      ref.attr_length == 0 ||
      (size_t)ref.attr_length > (size_t)(buf_end - ref_pos) - (size_t)ref.attr_dataoffset)
    return false;
  const char *src = ref_pos + ref.attr_dataoffset;
  size_t len = strnlen(src, (size_t)ref.attr_length);
  if (len == 0 || len >= PATH_MAX) return false;
  memcpy(out_path, src, len);
  out_path[len] = '\0';
  return true;
}

static bool getattr_canonical_dir(const char *path, char *out_path, dev_t *out_dev) {
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH;
  char raw[sizeof(uint32_t) + sizeof(attribute_set_t) + sizeof(dev_t) + sizeof(fsobj_type_t) +
           sizeof(attrreference_t) + PATH_MAX];
  if (getattrlist(path, &al, raw, sizeof raw, FSOPT_REPORT_FULLSIZE) != 0) return false;
  uint32_t total_len = 0;
  memcpy(&total_len, raw, sizeof total_len);
  size_t header_len = sizeof(uint32_t) + sizeof(attribute_set_t) + sizeof(dev_t) +
                      sizeof(fsobj_type_t) + sizeof(attrreference_t);
  if (total_len < header_len || total_len > sizeof raw) return false;
  size_t off = sizeof(uint32_t);
  attribute_set_t ret;
  memcpy(&ret, raw + off, sizeof ret);
  off += sizeof ret;
  if ((ret.commonattr & (ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH)) !=
      (ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH))
    return false;
  dev_t dev = 0;
  memcpy(&dev, raw + off, sizeof dev);
  off += sizeof dev;
  fsobj_type_t objtype = VNON;
  memcpy(&objtype, raw + off, sizeof objtype);
  off += sizeof objtype;
  if (objtype != VDIR) return false;
  size_t ref_offset = off;
  attrreference_t fullpath;
  memcpy(&fullpath, raw + off, sizeof fullpath);
  if (!extract_attr_path(raw, total_len, ref_offset, fullpath, out_path)) return false;
  if (out_dev != NULL) *out_dev = dev;
  return true;
}

static bool getattr_existing_regular(
    const char *path, char *out_path, dev_t *out_dev, uint32_t *out_nlink, int *out_errno) {
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH;
  al.fileattr = ATTR_FILE_LINKCOUNT;
  char raw[sizeof(uint32_t) + sizeof(attribute_set_t) + sizeof(dev_t) + sizeof(fsobj_type_t) +
           sizeof(attrreference_t) + sizeof(uint32_t) + PATH_MAX];
  if (getattrlist(path, &al, raw, sizeof raw, FSOPT_NOFOLLOW | FSOPT_REPORT_FULLSIZE) != 0) {
    *out_errno = errno;
    return false;
  }
  *out_errno = 0;
  uint32_t total_len = 0;
  memcpy(&total_len, raw, sizeof total_len);
  size_t header_len = sizeof(uint32_t) + sizeof(attribute_set_t) + sizeof(dev_t) +
                      sizeof(fsobj_type_t) + sizeof(attrreference_t) + sizeof(uint32_t);
  if (total_len < header_len || total_len > sizeof raw) return false;
  size_t off = sizeof(uint32_t);
  attribute_set_t ret;
  memcpy(&ret, raw + off, sizeof ret);
  off += sizeof ret;
  if ((ret.commonattr & (ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH)) !=
          (ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE | ATTR_CMN_FULLPATH) ||
      (ret.fileattr & ATTR_FILE_LINKCOUNT) == 0)
    return false;
  dev_t dev = 0;
  memcpy(&dev, raw + off, sizeof dev);
  off += sizeof dev;
  fsobj_type_t objtype = VNON;
  memcpy(&objtype, raw + off, sizeof objtype);
  off += sizeof objtype;
  if (objtype != VREG) return false;
  size_t ref_offset = off;
  attrreference_t fullpath;
  memcpy(&fullpath, raw + off, sizeof fullpath);
  off += sizeof fullpath;
  uint32_t nlink = 0;
  memcpy(&nlink, raw + off, sizeof nlink);
  if (!extract_attr_path(raw, total_len, ref_offset, fullpath, out_path)) return false;
  *out_dev = dev;
  *out_nlink = nlink;
  return true;
}

napi_value inspect_write_destination(napi_env env, napi_callback_info info) {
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
  bool has_anc_dev = false;
  dev_t anc_dev = 0;
  bool fast_resolved = false;

  int existing_err = 0;
  dev_t existing_dev = 0;
  uint32_t existing_nlink = 0;
  if (getattr_existing_regular(
          absolute, canonical_path, &existing_dev, &existing_nlink, &existing_err)) {
    existing_st.st_mode = S_IFREG;
    existing_st.st_dev = existing_dev;
    existing_st.st_nlink = existing_nlink == 1u ? 1 : 2;
    missing_count = 0;
    fast_resolved = true;
  } else if (existing_err == ENOENT) {
    size_t abs_len = strlen(absolute);
    size_t plen = parent_dir_len(absolute, abs_len);
    if (plen < abs_len) {
      char parent_buf[PATH_MAX];
      memcpy(parent_buf, absolute, plen);
      parent_buf[plen] = '\0';
      if (getattr_canonical_dir(parent_buf, canonical_ancestor, &anc_dev)) {
        const char *leaf = absolute + plen;
        while (*leaf == '/') leaf += 1;
        size_t anc_len = strlen(canonical_ancestor);
        size_t leaf_len = strlen(leaf);
        if (anc_len == 1 && canonical_ancestor[0] == '/') {
          if (1 + leaf_len < PATH_MAX) {
            canonical_path[0] = '/';
            memcpy(canonical_path + 1, leaf, leaf_len + 1);
            missing_count = 1;
            has_anc_dev = true;
            fast_resolved = true;
          }
        } else if (anc_len + 1 + leaf_len < PATH_MAX) {
          memcpy(canonical_path, canonical_ancestor, anc_len);
          canonical_path[anc_len] = '/';
          memcpy(canonical_path + anc_len + 1, leaf, leaf_len + 1);
          missing_count = 1;
          has_anc_dev = true;
          fast_resolved = true;
        }
      }
    }
  }

  const char *err_call = "lstat";
  if (!fast_resolved) {
    int canon_err = canonicalize_allowing_missing(
        &absolute_path, canonical_path, canonical_ancestor, &missing_count, &existing_st,
        &err_call);
    if (canon_err != 0) {
      if (strcmp(err_call, "cannot-verify") == 0)
        return make_write_dest_refusal(env, "cannot-verify", absolute);
      if (strcmp(err_call, "not-regular-file") == 0)
        return make_write_dest_refusal(env, "not-regular-file", NULL);
      if (strcmp(err_call, "parent-not-dir") == 0)
        return make_write_dest_refusal(env, "parent-not-dir", canonical_ancestor);
      return make_write_dest_os_error(env, err_call, canon_err);
    }
  }

  int admin_hit = check_admin_path(canonical_path);
  if (admin_hit == 1) return make_write_dest_refusal(env, "git-admin", NULL);
  if (admin_hit == 2) return make_write_dest_refusal(env, "private-storage", NULL);

  if (missing_count > 0) {
    if (!has_anc_dev) {
      struct stat anc_st;
      if (lstat(canonical_ancestor, &anc_st) != 0)
        return make_write_dest_os_error(env, "lstat", errno);
      if (!S_ISDIR(anc_st.st_mode))
        return make_write_dest_refusal(env, "parent-not-dir", canonical_ancestor);
      anc_dev = anc_st.st_dev;
      has_anc_dev = true;
    }
  } else {
    if (!S_ISREG(existing_st.st_mode) || existing_st.st_nlink != 1)
      return make_write_dest_refusal(env, "not-regular-file", NULL);
  }

  char canonical_checkout[PATH_MAX];
  dev_t checkout_dev = 0;
  bool has_checkout_dev = getattr_canonical_dir(checkout_in, canonical_checkout, &checkout_dev);
  if (!has_checkout_dev && realpath(checkout_in, canonical_checkout) == NULL)
    return make_write_dest_os_error(env, "realpath", errno);
  bool workspace = path_is_within(canonical_checkout, canonical_path);

  char canonical_authority[PATH_MAX];
  if (!getattr_canonical_dir(authority_in, canonical_authority, NULL)) {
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

  if (workspace) {
    if (!has_checkout_dev) {
      struct stat co_st;
      if (lstat(canonical_checkout, &co_st) != 0)
        return make_write_dest_os_error(env, "lstat", errno);
      checkout_dev = co_st.st_dev;
    }
    if (missing_count == 0 && existing_st.st_dev != checkout_dev)
      return make_write_dest_refusal(env, "mount-boundary", absolute);
  }

  char dir[PATH_MAX];
  size_t dir_len = 0;
  if (missing_count > 0) {
    dir_len = strlen(canonical_ancestor);
    memcpy(dir, canonical_ancestor, dir_len + 1);
  } else {
    dir_len = parent_dir_len(canonical_path, strlen(canonical_path));
    memcpy(dir, canonical_path, dir_len);
    dir[dir_len] = '\0';
  }
  size_t checkout_len = strlen(canonical_checkout);

  char foreign_checkout[PATH_MAX];
  bool has_foreign = false;
  napi_value git_candidates = NULL;
  uint32_t git_candidate_count = 0;
  bool first_iter = true;

  for (;;) {
    bool is_checkout = dir_len == checkout_len && memcmp(dir, canonical_checkout, dir_len) == 0;
    if (workspace && !is_checkout) {
      if (first_iter && missing_count > 0 && has_anc_dev) {
        if (anc_dev != checkout_dev)
          return make_write_dest_refusal(env, "mount-boundary", absolute);
      } else {
        struct stat dst;
        if (lstat(dir, &dst) != 0) return make_write_dest_os_error(env, "lstat", errno);
        if (dst.st_dev != checkout_dev)
          return make_write_dest_refusal(env, "mount-boundary", absolute);
      }
    }
    first_iter = false;
    bool has_head = false;
    int probe_err = 0;
    if (!lstat_child_exists_buf(dir, dir_len, "HEAD", 4, &has_head, &probe_err))
      return make_write_dest_os_error(env, "lstat", probe_err);
    if (has_head) {
      bool has_objects = false;
      bool has_refs = false;
      bool has_commondir = false;
      if (!lstat_child_exists_buf(dir, dir_len, "objects", 7, &has_objects, &probe_err))
        return make_write_dest_os_error(env, "lstat", probe_err);
      if (has_objects && !lstat_child_exists_buf(dir, dir_len, "refs", 4, &has_refs, &probe_err))
        return make_write_dest_os_error(env, "lstat", probe_err);
      if (!(has_objects && has_refs) &&
          !lstat_child_exists_buf(dir, dir_len, "commondir", 9, &has_commondir, &probe_err))
        return make_write_dest_os_error(env, "lstat", probe_err);
      if ((has_objects && has_refs) || has_commondir) {
        if (git_candidates == NULL) REQUIRE(napi_create_array(env, &git_candidates));
        napi_value cand_val = NULL;
        REQUIRE(napi_create_string_utf8(env, dir, dir_len, &cand_val));
        REQUIRE(napi_set_element(env, git_candidates, git_candidate_count, cand_val));
        git_candidate_count += 1;
      }
    }
    if (is_checkout) break;
    bool has_dotgit = false;
    if (!lstat_child_exists_buf(dir, dir_len, ".git", 4, &has_dotgit, &probe_err))
      return make_write_dest_os_error(env, "lstat", probe_err);
    if (has_dotgit) {
      memcpy(foreign_checkout, dir, dir_len + 1);
      has_foreign = true;
      break;
    }
    size_t next_len = parent_dir_len(dir, dir_len);
    if (next_len == dir_len) break;
    dir[next_len] = '\0';
    dir_len = next_len;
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
