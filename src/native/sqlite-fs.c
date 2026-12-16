#include "common.h"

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
