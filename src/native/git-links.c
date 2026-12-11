#include "common.h"

static bool read_small_regular_file_at(
    int dirfd, const char *name, char *out, size_t out_size, size_t *out_len) {
  int fd = openat_nofollow(dirfd, name, O_RDONLY);
  if (fd < 0) return false;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 ||
      (uint64_t)st.st_size >= (uint64_t)out_size) {
    close(fd);
    return false;
  }
  size_t total = 0;
  for (;;) {
    if (total == out_size) {
      close(fd);
      return false;
    }
    ssize_t n = read(fd, out + total, out_size - total);
    if (n < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return false;
    }
    if (n == 0) break;
    total += (size_t)n;
  }
  close(fd);
  if (total == 0 || total >= out_size || memchr(out, '\0', total) != NULL) return false;
  out[total] = '\0';
  *out_len = total;
  return true;
}

static bool resolve_git_link_target_equals(
    const char *base_dir, const char *target, const char *expected_canonical) {
  if (target[0] == '/' && strcmp(target, expected_canonical) == 0) return true;
  char joined[PATH_MAX];
  if (target[0] == '/') {
    size_t target_len = strlen(target);
    if (target_len >= sizeof joined) return false;
    memcpy(joined, target, target_len + 1);
  } else {
    int written = snprintf(joined, sizeof joined, "%s/%s", base_dir, target);
    if (written < 0 || (size_t)written >= sizeof joined) return false;
  }
  char canonical[PATH_MAX];
  return realpath(joined, canonical) != NULL && strcmp(canonical, expected_canonical) == 0;
}

static int open_canonical_real_directory(const char *path) {
  int fd = open_nofollow(path, O_RDONLY | O_DIRECTORY);
  if (fd < 0) return -1;
  char resolved[PATH_MAX];
  if (fcntl(fd, F_GETPATH, resolved) != 0 || strcmp(resolved, path) != 0) {
    close(fd);
    return -1;
  }
  return fd;
}

napi_value verify_git_workspace_links(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3)
    return reject(env, "Checkout, common and admin paths are required");
  char checkout[PATH_MAX];
  char common[PATH_MAX];
  char admin[PATH_MAX];
  napi_value failure;
  if (!read_string(env, argv[0], checkout, &failure) ||
      !read_string(env, argv[1], common, &failure) || !read_string(env, argv[2], admin, &failure))
    return failure;

  napi_value null_val;
  REQUIRE(napi_get_null(env, &null_val));

  SCOPED_FD checkout_fd = open_canonical_real_directory(checkout);
  if (checkout_fd < 0) return null_val;
  SCOPED_FD common_fd = open_canonical_real_directory(common);
  if (common_fd < 0) return null_val;
  bool same_admin_common = strcmp(admin, common) == 0;
  SCOPED_FD owned_admin_fd = same_admin_common ? -1 : open_canonical_real_directory(admin);
  if (!same_admin_common && owned_admin_fd < 0) return null_val;
  int admin_fd = same_admin_common ? common_fd : owned_admin_fd;

  char dotgit[PATH_MAX];
  int dotgit_len = snprintf(dotgit, sizeof dotgit, "%s/.git", checkout);
  if (dotgit_len < 0 || (size_t)dotgit_len >= sizeof dotgit) return null_val;
  if (strcmp(dotgit, admin) == 0) {
    struct stat dg;
    struct stat ad;
    if (fstatat(checkout_fd, ".git", &dg, AT_SYMLINK_NOFOLLOW) != 0 || fstat(admin_fd, &ad) != 0 ||
        !S_ISDIR(dg.st_mode) || dg.st_dev != ad.st_dev || dg.st_ino != ad.st_ino)
      return null_val;
  } else {
    char content[PATH_MAX + 64];
    size_t content_len = 0;
    if (!read_small_regular_file_at(checkout_fd, ".git", content, sizeof content, &content_len))
      return null_val;
    if (content_len < 7 || strncmp(content, "gitdir:", 7) != 0) return null_val;
    char *target = content + 7;
    while (*target == ' ' || *target == '\t') target += 1;
    size_t tlen = strlen(target);
    while (tlen > 0 && (target[tlen - 1] == '\n' || target[tlen - 1] == '\r')) {
      target[tlen - 1] = '\0';
      tlen -= 1;
    }
    if (tlen == 0 || strchr(target, '\n') != NULL) return null_val;
    if (!resolve_git_link_target_equals(checkout, target, admin)) return null_val;
  }

  if (same_admin_common) {
    struct stat cd_st;
    if (fstatat(admin_fd, "commondir", &cd_st, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT)
      return null_val;
  } else {
    char content[PATH_MAX + 64];
    size_t content_len = 0;
    if (!read_small_regular_file_at(admin_fd, "commondir", content, sizeof content, &content_len))
      return null_val;
    size_t tlen = content_len;
    while (tlen > 0 && (content[tlen - 1] == '\n' || content[tlen - 1] == '\r')) {
      content[tlen - 1] = '\0';
      tlen -= 1;
    }
    if (tlen == 0 || strchr(content, '\n') != NULL) return null_val;
    if (!resolve_git_link_target_equals(admin, content, common)) return null_val;
  }

  struct stat head_st;
  if (fstatat(admin_fd, "HEAD", &head_st, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(head_st.st_mode))
    return null_val;

  struct stat objects_st;
  if (fstatat(common_fd, "objects", &objects_st, AT_SYMLINK_NOFOLLOW) != 0 ||
      !S_ISDIR(objects_st.st_mode))
    return null_val;

  if (!same_admin_common) {
    char ag_content[PATH_MAX + 64];
    size_t ag_content_len = 0;
    if (!read_small_regular_file_at(
            admin_fd, "gitdir", ag_content, sizeof ag_content, &ag_content_len))
      return null_val;
    size_t ag_tlen = ag_content_len;
    while (ag_tlen > 0 && (ag_content[ag_tlen - 1] == '\n' || ag_content[ag_tlen - 1] == '\r')) {
      ag_content[ag_tlen - 1] = '\0';
      ag_tlen -= 1;
    }
    if (ag_tlen == 0 || strchr(ag_content, '\n') != NULL) return null_val;
    if (!resolve_git_link_target_equals(admin, ag_content, dotgit)) return null_val;
  }

  struct stat cfg_st;
  if (fstatat(common_fd, "config", &cfg_st, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISREG(cfg_st.st_mode))
    return null_val;
  char config_stamp[160];
  snprintf(
      config_stamp,
      sizeof config_stamp,
      "%llu:%llu:%lld:%lld:%ld:%lld:%ld",
      (unsigned long long)dev_to_u64(cfg_st.st_dev),
      (unsigned long long)cfg_st.st_ino,
      (long long)cfg_st.st_size,
      (long long)cfg_st.st_mtimespec.tv_sec,
      cfg_st.st_mtimespec.tv_nsec,
      (long long)cfg_st.st_ctimespec.tv_sec,
      cfg_st.st_ctimespec.tv_nsec);

  return text(env, config_stamp);
}
