#include "common.h"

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
  char sidecar[PATH_MAX];
  if (path_len < PATH_MAX) memcpy(sidecar, path, path_len);
  for (size_t i = 0; i < 3; i += 1) {
    size_t suffix_len = strlen(suffixes[i]);
    if (path_len + suffix_len >= PATH_MAX) {
      *error_out = reject(env, "The SQLite companion path is too long");
      return false;
    }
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

napi_value verify_sqlite_sidecars(napi_env env, napi_callback_info info) {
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

napi_value verify_sqlite_files(napi_env env, napi_callback_info info) {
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

napi_value filesystem(napi_env env, napi_callback_info info) {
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

napi_value rename_exclusive(napi_env env, napi_callback_info info) {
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
