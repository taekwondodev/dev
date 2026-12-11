#include "common.h"

#define COW_MAX_DEPTH 64
#define REMOVE_MAX_DEPTH 128

typedef struct {
  size_t index;
  uint32_t hash;
  bool occupied;
} BulkNameSlot;

typedef struct {
  BulkNameSlot *slots;
  size_t cap;
} BulkNameMap;

void bulk_dir_list_free(BulkDirList *list) {
  free(list->entries);
  free(list->names);
  list->entries = NULL;
  list->names = NULL;
  list->count = 0;
  list->cap = 0;
  list->names_used = 0;
  list->names_cap = 0;
}

static bool bulk_dir_list_append(
    BulkDirList *list,
    const char *name,
    size_t name_len,
    uint32_t objtype,
    uint32_t mode,
    dev_t dev,
    uint64_t ino,
    uint32_t nlink,
    int64_t size,
    struct timespec mtime,
    bool has_meta) {
  if (list->count == list->cap) {
    size_t next_cap = list->cap == 0 ? 32 : list->cap * 2;
    if (next_cap < list->cap || next_cap > SIZE_MAX / sizeof(BulkEntry)) return false;
    BulkEntry *grown = realloc(list->entries, next_cap * sizeof(BulkEntry));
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
  BulkEntry *entry = &list->entries[list->count];
  entry->name_offset = offset;
  entry->name_len = name_len;
  entry->objtype = objtype;
  entry->mode = mode;
  entry->dev = dev;
  entry->ino = ino;
  entry->nlink = nlink;
  entry->size = size;
  entry->mtime = mtime;
  entry->has_meta = has_meta;
  list->count += 1;
  return true;
}

static bool bulk_name_map_build(BulkNameMap *map, const BulkDirList *list) {
  size_t cap = 32;
  while (cap < (list->count + 1) * 2) {
    if (cap > SIZE_MAX / (2 * sizeof(BulkNameSlot))) return false;
    cap *= 2;
  }
  map->slots = calloc(cap, sizeof(BulkNameSlot));
  if (map->slots == NULL) {
    map->cap = 0;
    return false;
  }
  map->cap = cap;
  size_t mask = cap - 1;
  for (size_t i = 0; i < list->count; i += 1) {
    const BulkEntry *entry = &list->entries[i];
    const char *name = list->names + entry->name_offset;
    uint32_t hash = fnv1a_bytes(name, entry->name_len);
    size_t slot = (size_t)hash & mask;
    while (map->slots[slot].occupied) {
      const BulkEntry *existing = &list->entries[map->slots[slot].index];
      if (map->slots[slot].hash == hash && existing->name_len == entry->name_len &&
          memcmp(list->names + existing->name_offset, name, entry->name_len) == 0) {
        map->slots[slot].index = i;
        break;
      }
      slot = (slot + 1) & mask;
    }
    if (!map->slots[slot].occupied) {
      map->slots[slot].occupied = true;
      map->slots[slot].hash = hash;
      map->slots[slot].index = i;
    }
  }
  return true;
}

static bool bulk_name_map_find(
    const BulkNameMap *map, const BulkDirList *list, const char *name, size_t len,
    size_t *out_index) {
  if (map->cap == 0 || map->slots == NULL || list->entries == NULL || list->names == NULL)
    return false;
  uint32_t hash = fnv1a_bytes(name, len);
  size_t mask = map->cap - 1;
  size_t slot = (size_t)hash & mask;
  while (map->slots[slot].occupied) {
    const BulkEntry *entry = &list->entries[map->slots[slot].index];
    if (map->slots[slot].hash == hash && entry->name_len == len &&
        memcmp(list->names + entry->name_offset, name, len) == 0) {
      *out_index = map->slots[slot].index;
      return true;
    }
    slot = (slot + 1) & mask;
  }
  return false;
}

int read_dir_bulk(
    int dirfd, void *bulk_buf, size_t bulk_size, BulkReadMode read_mode, BulkDirList *out,
    const char **err_call) {
  struct attrlist al;
  memset(&al, 0, sizeof al);
  al.bitmapcount = ATTR_BIT_MAP_COUNT;
  if (read_mode == BULK_FULL_META) {
    al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_OBJTYPE |
                    ATTR_CMN_MODTIME | ATTR_CMN_ACCESSMASK | ATTR_CMN_FILEID;
    al.fileattr = ATTR_FILE_LINKCOUNT | ATTR_FILE_DATALENGTH;
  } else if (read_mode == BULK_MODE_ONLY) {
    al.commonattr =
        ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_ACCESSMASK;
  } else {
    al.commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE;
  }
  for (;;) {
    int count = getattrlistbulk(dirfd, &al, bulk_buf, bulk_size, 0);
    if (count < 0) {
      if (errno == EINTR) continue;
      *err_call = "getattrlistbulk";
      return errno;
    }
    if (count == 0) return 0;
    size_t offset = 0;
    for (int i = 0; i < count; i += 1) {
      if (offset > bulk_size - sizeof(uint32_t)) {
        *err_call = "getattrlistbulk";
        return EIO;
      }
      uint32_t entry_len = 0;
      memcpy(&entry_len, (const char *)bulk_buf + offset, sizeof entry_len);
      if (entry_len < sizeof(uint32_t) + sizeof(attribute_set_t) ||
          entry_len > bulk_size - offset) {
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

      dev_t dev = 0;
      bool has_dev = false;
      if ((ret.commonattr & ATTR_CMN_DEVID) != 0) {
        if ((size_t)(entry_end - cur) < sizeof dev) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&dev, cur, sizeof dev);
        has_dev = true;
        cur += sizeof dev;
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
        cur += sizeof raw_type;
      }

      struct timespec mtime = {0, 0};
      bool has_mtime = false;
      if ((ret.commonattr & ATTR_CMN_MODTIME) != 0) {
        if ((size_t)(entry_end - cur) < sizeof mtime) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&mtime, cur, sizeof mtime);
        has_mtime = true;
        cur += sizeof mtime;
      }

      uint32_t mode = 0;
      bool has_mode = false;
      if ((ret.commonattr & ATTR_CMN_ACCESSMASK) != 0) {
        if ((size_t)(entry_end - cur) < sizeof mode) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&mode, cur, sizeof mode);
        has_mode = true;
        cur += sizeof mode;
      }

      uint64_t ino = 0;
      bool has_ino = false;
      if ((ret.commonattr & ATTR_CMN_FILEID) != 0) {
        if ((size_t)(entry_end - cur) < sizeof ino) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&ino, cur, sizeof ino);
        has_ino = true;
        cur += sizeof ino;
      }

      uint32_t nlink = 0;
      bool has_nlink = false;
      if ((ret.fileattr & ATTR_FILE_LINKCOUNT) != 0) {
        if ((size_t)(entry_end - cur) < sizeof nlink) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        memcpy(&nlink, cur, sizeof nlink);
        has_nlink = true;
        cur += sizeof nlink;
      }

      int64_t size = 0;
      bool has_size = false;
      if ((ret.fileattr & ATTR_FILE_DATALENGTH) != 0) {
        if ((size_t)(entry_end - cur) < sizeof(off_t)) {
          *err_call = "getattrlistbulk";
          return EIO;
        }
        off_t raw_size = 0;
        memcpy(&raw_size, cur, sizeof raw_size);
        size = (int64_t)raw_size;
        has_size = true;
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
        if (fstatat(dirfd, name_buf, &st, AT_SYMLINK_NOFOLLOW) == 0) {
          if (S_ISREG(st.st_mode)) objtype = VREG;
          else if (S_ISDIR(st.st_mode)) objtype = VDIR;
          else if (S_ISLNK(st.st_mode)) objtype = VLNK;
          dev = st.st_dev;
          ino = (uint64_t)st.st_ino;
          nlink = (uint32_t)st.st_nlink;
          mode = (uint32_t)(st.st_mode & 07777);
          size = (int64_t)st.st_size;
          mtime = st.st_mtimespec;
          has_dev = true;
          has_ino = true;
          has_nlink = true;
          has_mtime = true;
          has_mode = true;
          has_size = true;
        }
      }
      bool has_meta = false;
      if (read_mode == BULK_FULL_META) {
        has_meta = has_dev && has_ino && has_mtime && has_mode &&
                   (objtype != VREG || (has_size && has_nlink));
      } else if (read_mode == BULK_MODE_ONLY) {
        has_meta = has_mode;
      }
      if (!bulk_dir_list_append(
              out, name, name_len, objtype, mode & 07777u, dev, ino, nlink, size, mtime,
              has_meta)) {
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
  BulkDirList list = {NULL, 0, 0, NULL, 0, 0};
  int code = read_dir_bulk(dirfd, bulk_buf, COW_BULK_BUF_SIZE, BULK_NAMES_ONLY, &list, err_call);
  if (code != 0) {
    bulk_dir_list_free(&list);
    return code;
  }
  for (size_t i = 0; i < list.count; i += 1) {
    const BulkEntry *entry = &list.entries[i];
    const char *child_name = list.names + entry->name_offset;
    code = remove_entry_at(
        dirfd, child_name, entry->objtype == VDIR, expected_dev, depth + 1, bulk_buf, err_call);
    if (code != 0) {
      bulk_dir_list_free(&list);
      return code;
    }
  }
  bulk_dir_list_free(&list);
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
  void *owned_buf = NULL;
  if (bulk_buf == NULL) {
    owned_buf = malloc(COW_BULK_BUF_SIZE);
    if (owned_buf == NULL) {
      *err_call = "malloc";
      return ENOMEM;
    }
    bulk_buf = owned_buf;
  }
  int code = remove_dir_contents(fd, opened_st.st_dev, 0, bulk_buf, err_call);
  free(owned_buf);
  close(take_fd(&fd));
  if (code != 0) return code;
  if (rmdir(path) != 0 && errno != ENOENT) {
    *err_call = "rmdir";
    return errno;
  }
  return 0;
}

static int mkdir_p_private(
    const NonrootPath *target, bool *created_leaf, const char **err_call) {
  const char *path = target->text;
  *created_leaf = false;
  if (mkdir(path, 0700) == 0) {
    *created_leaf = true;
    return 0;
  }
  if (errno == EEXIST) return 0;
  if (errno != ENOENT) {
    *err_call = "mkdir";
    return errno;
  }
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof buf) {
    *err_call = "mkdir";
    return EINVAL;
  }
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i < len; i += 1) {
    if (buf[i] != '/') continue;
    buf[i] = '\0';
    if (mkdir(buf, 0700) != 0 && errno != EEXIST) {
      *err_call = "mkdir";
      return errno;
    }
    buf[i] = '/';
  }
  if (mkdir(buf, 0700) == 0) {
    *created_leaf = true;
    return 0;
  }
  if (errno != EEXIST) {
    *err_call = "mkdir";
    return errno;
  }
  return 0;
}

static int copy_regular_file_fd(
    int *sfd_ptr,
    const struct stat *sst,
    int dst_dirfd,
    const char *dst_name,
    bool *can_clone,
    const char **err_call) {
  if (*can_clone) {
    if (clone_private_at(*sfd_ptr, dst_dirfd, dst_name) == 0) {
      close(take_fd(sfd_ptr));
      if ((sst->st_mode & 07777) != 0600 && chmod_nofollow_at(dst_dirfd, dst_name, 0600) != 0) {
        int code = errno;
        unlinkat(dst_dirfd, dst_name, 0);
        *err_call = "fchmodat";
        return code;
      }
      return 0;
    }
    int clone_err = errno;
    if (clone_err == ENOTSUP || clone_err == EOPNOTSUPP || clone_err == EXDEV) {
      *can_clone = false;
    } else if (clone_err != EINVAL) {
      *err_call = "fclonefileat";
      return clone_err;
    }
  }
  SCOPED_FD dfd = openat_nofollow(dst_dirfd, dst_name, O_WRONLY | O_CREAT | O_EXCL);
  if (dfd < 0) {
    *err_call = "openat";
    return errno;
  }
  for (;;) {
    if (fcopyfile(*sfd_ptr, dfd, NULL, COPYFILE_DATA) == 0) break;
    int code = errno;
    if (code == EINTR) {
      int trunc_res = -1;
      if (lseek(*sfd_ptr, 0, SEEK_SET) == 0 && lseek(dfd, 0, SEEK_SET) == 0) {
        do {
          trunc_res = ftruncate(dfd, 0);
        } while (trunc_res != 0 && errno == EINTR);
      }
      if (trunc_res == 0) continue;
      code = errno;
    }
    close(take_fd(&dfd));
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "fcopyfile";
    return code;
  }
  close(take_fd(sfd_ptr));
  if (fchmod_retry(dfd, 0600) != 0) {
    int code = errno;
    close(take_fd(&dfd));
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "fchmod";
    return code;
  }
  struct timespec times[2];
  times[0] = sst->st_atimespec;
  times[1] = sst->st_mtimespec;
  int utime_res;
  do {
    utime_res = futimens(dfd, times);
  } while (utime_res != 0 && errno == EINTR);
  if (utime_res != 0) {
    int code = errno;
    close(take_fd(&dfd));
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "futimens";
    return code;
  }
  if (close(take_fd(&dfd)) != 0 && errno != EINTR) {
    int code = errno;
    unlinkat(dst_dirfd, dst_name, 0);
    *err_call = "close";
    return code;
  }
  return 0;
}

static int copy_regular_file_at(
    int src_dirfd,
    const char *src_name,
    int dst_dirfd,
    const char *dst_name,
    bool *can_clone,
    const char **err_call) {
  SCOPED_FD sfd = openat_nofollow(src_dirfd, src_name, O_RDONLY);
  if (sfd < 0) {
    if (errno == ELOOP || errno == EOPNOTSUPP) return 0;
    *err_call = "openat";
    return errno;
  }
  struct stat sst;
  if (fstat(sfd, &sst) != 0) {
    *err_call = "fstat";
    return errno;
  }
  if (!S_ISREG(sst.st_mode)) return 0;
  return copy_regular_file_fd(&sfd, &sst, dst_dirfd, dst_name, can_clone, err_call);
}

static bool name_is_skipped(
    const char *name, size_t len, const char *const *skip_names, const size_t *skip_lens,
    size_t skip_count) {
  for (size_t i = 0; i < skip_count; i += 1) {
    if (skip_lens[i] == len && memcmp(skip_names[i], name, len) == 0) return true;
  }
  return false;
}

static int sync_dir_fds(
    int src_fd,
    int dst_fd,
    dev_t dst_dev,
    bool allow_reuse,
    bool dst_known_empty,
    bool *can_clone,
    const char *const *skip_names,
    const size_t *skip_lens,
    size_t skip_count,
    int depth,
    void *bulk_buf,
    const char **err_call) {
  if (depth > COW_MAX_DEPTH) {
    *err_call = "syncDirectoryCoW";
    return ELOOP;
  }
  BulkDirList src_list = {NULL, 0, 0, NULL, 0, 0};
  BulkDirList dst_list = {NULL, 0, 0, NULL, 0, 0};
  BulkNameMap kept_map = {NULL, 0};
  BulkNameMap dst_map = {NULL, 0};
  int code = read_dir_bulk(
      src_fd, bulk_buf, COW_BULK_BUF_SIZE, allow_reuse ? BULK_FULL_META : BULK_NAMES_ONLY,
      &src_list, err_call);
  if (code != 0) goto done;
  if (!dst_known_empty) {
    code = read_dir_bulk(
        dst_fd, bulk_buf, COW_BULK_BUF_SIZE, allow_reuse ? BULK_FULL_META : BULK_NAMES_ONLY,
        &dst_list, err_call);
    if (code != 0) goto done;
  }

  size_t kept_count = 0;
  for (size_t i = 0; i < src_list.count; i += 1) {
    const BulkEntry *entry = &src_list.entries[i];
    if (entry->objtype != VREG && entry->objtype != VDIR) continue;
    const char *name = src_list.names + entry->name_offset;
    if (name_is_skipped(name, entry->name_len, skip_names, skip_lens, skip_count)) continue;
    if (kept_count != i) src_list.entries[kept_count] = *entry;
    kept_count += 1;
  }
  src_list.count = kept_count;

  if (dst_list.count > 0) {
    if (!bulk_name_map_build(&kept_map, &src_list) || !bulk_name_map_build(&dst_map, &dst_list)) {
      *err_call = "calloc";
      code = ENOMEM;
      goto done;
    }

    for (size_t i = 0; i < dst_list.count; i += 1) {
      const BulkEntry *entry = &dst_list.entries[i];
      const char *name = dst_list.names + entry->name_offset;
      size_t kept_idx = 0;
      if (!bulk_name_map_find(&kept_map, &src_list, name, entry->name_len, &kept_idx)) {
        code = remove_entry_at(
            dst_fd, name, entry->objtype == VDIR, dst_dev, depth, bulk_buf, err_call);
        if (code != 0) goto done;
      }
    }
  }

  for (size_t i = 0; i < src_list.count; i += 1) {
    BulkEntry *src_entry = &src_list.entries[i];
    if (src_entry->objtype != VREG) continue;
    const char *name = src_list.names + src_entry->name_offset;
    size_t dst_idx = 0;
    bool dst_exists =
        dst_list.count > 0 &&
        bulk_name_map_find(&dst_map, &dst_list, name, src_entry->name_len, &dst_idx);
    if (dst_exists) {
      BulkEntry *dst_entry = &dst_list.entries[dst_idx];
      if (allow_reuse && dst_entry->objtype == VREG) {
        if (!src_entry->has_meta) {
          struct stat st;
          if (fstatat(src_fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            *err_call = "fstatat";
            code = errno;
            goto done;
          }
          if (!S_ISREG(st.st_mode)) continue;
          src_entry->dev = st.st_dev;
          src_entry->ino = (uint64_t)st.st_ino;
          src_entry->nlink = (uint32_t)st.st_nlink;
          src_entry->size = (int64_t)st.st_size;
          src_entry->mtime = st.st_mtimespec;
          src_entry->mode = (uint32_t)(st.st_mode & 07777);
          src_entry->has_meta = true;
        }
        if (!dst_entry->has_meta) {
          struct stat dst_st;
          if (fstatat(dst_fd, name, &dst_st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISREG(dst_st.st_mode)) {
            dst_entry->dev = dst_st.st_dev;
            dst_entry->ino = (uint64_t)dst_st.st_ino;
            dst_entry->nlink = (uint32_t)dst_st.st_nlink;
            dst_entry->size = (int64_t)dst_st.st_size;
            dst_entry->mtime = dst_st.st_mtimespec;
            dst_entry->mode = (uint32_t)(dst_st.st_mode & 07777);
            dst_entry->has_meta = true;
          }
        }
        bool same_file = dst_entry->dev == src_entry->dev && dst_entry->ino == src_entry->ino;
        if (dst_entry->has_meta && !same_file && dst_entry->nlink == 1u &&
            dst_entry->size == src_entry->size &&
            dst_entry->mtime.tv_sec == src_entry->mtime.tv_sec &&
            dst_entry->mtime.tv_nsec == src_entry->mtime.tv_nsec &&
            (dst_entry->mode & 07777u) == 0600u)
          continue;
      }
      code = remove_entry_at(
          dst_fd, name, dst_entry->objtype == VDIR, dst_dev, depth, bulk_buf, err_call);
      if (code != 0) goto done;
    }
    code = copy_regular_file_at(src_fd, name, dst_fd, name, can_clone, err_call);
    if (code != 0) goto done;
  }

  for (size_t i = 0; i < src_list.count; i += 1) {
    const BulkEntry *src_entry = &src_list.entries[i];
    if (src_entry->objtype != VDIR) continue;
    const char *name = src_list.names + src_entry->name_offset;
    size_t dst_idx = 0;
    bool dst_exists =
        dst_list.count > 0 &&
        bulk_name_map_find(&dst_map, &dst_list, name, src_entry->name_len, &dst_idx);
    bool need_mkdir = !dst_exists;
    bool created_empty = false;
    if (dst_exists) {
      const BulkEntry *dst_entry = &dst_list.entries[dst_idx];
      if (dst_entry->objtype != VDIR) {
        code = remove_entry_at(dst_fd, name, false, dst_dev, depth, bulk_buf, err_call);
        if (code != 0) goto done;
        need_mkdir = true;
      } else if (dst_entry->has_meta && dst_entry->dev != dst_dev) {
        *err_call = "syncDirectoryCoW";
        code = EXDEV;
        goto done;
      }
    }
    if (need_mkdir) {
      if (mkdirat(dst_fd, name, 0700) == 0) {
        created_empty = true;
      } else if (errno != EEXIST) {
        *err_call = "mkdirat";
        code = errno;
        goto done;
      }
    }
    SCOPED_FD sub_src = openat_nofollow(src_fd, name, O_RDONLY | O_DIRECTORY);
    if (sub_src < 0) {
      *err_call = "openat";
      code = errno;
      goto done;
    }
    int sub_dst_err = 0;
    SCOPED_FD sub_dst = open_dir_0700_at(dst_fd, name, &sub_dst_err);
    if (sub_dst < 0) {
      code = sub_dst_err;
      *err_call = "openat";
      goto done;
    }
    struct stat sub_src_st;
    struct stat sub_dst_st;
    if (fstat(sub_src, &sub_src_st) != 0 || fstat(sub_dst, &sub_dst_st) != 0) {
      code = errno;
      *err_call = "fstat";
      goto done;
    }
    if (sub_src_st.st_dev == sub_dst_st.st_dev && sub_src_st.st_ino == sub_dst_st.st_ino) {
      *err_call = "syncDirectoryCoW";
      code = EINVAL;
      goto done;
    }
    if (sub_dst_st.st_dev != dst_dev) {
      *err_call = "syncDirectoryCoW";
      code = EXDEV;
      goto done;
    }
    if ((sub_dst_st.st_mode & 07777) != 0700 && fchmod_retry(sub_dst, 0700) != 0) {
      code = errno;
      *err_call = "fchmod";
      goto done;
    }
    code = sync_dir_fds(
        sub_src, sub_dst, dst_dev, allow_reuse, created_empty, can_clone, skip_names, skip_lens,
        skip_count, depth + 1, bulk_buf, err_call);
    if (code != 0) goto done;
  }

done:
  free(kept_map.slots);
  free(dst_map.slots);
  bulk_dir_list_free(&src_list);
  bulk_dir_list_free(&dst_list);
  return code;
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

napi_value sync_file_cow(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3)
    return reject(env, "Source path, destination path and allowReuse flag are required");
  NonrootPath source_path;
  NonrootPath destination_path;
  napi_value failure;
  if (!read_nonroot_path(env, argv[0], &source_path, &failure) ||
      !read_nonroot_path(env, argv[1], &destination_path, &failure))
    return failure;
  if (path_ends_with_dot_segment(destination_path.text))
    return reject(env, "Path must not end with a dot segment");
  const char *source = source_path.text;
  const char *destination = destination_path.text;
  bool allow_reuse = false;
  if (napi_get_value_bool(env, argv[2], &allow_reuse) != napi_ok)
    return reject(env, "A boolean allowReuse flag is required");

  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;

  struct stat src_st;
  if (lstat(source, &src_st) != 0) return fail(env, "lstat", errno);
  if (!S_ISREG(src_st.st_mode)) return undef;

  struct stat dst_st;
  bool dst_exists = false;
  if (lstat(destination, &dst_st) == 0) {
    dst_exists = true;
    if (src_st.st_dev == dst_st.st_dev && src_st.st_ino == dst_st.st_ino)
      return reject(env, "Source and destination refer to the same file");
    if (allow_reuse && S_ISREG(dst_st.st_mode) && dst_st.st_nlink == 1 &&
        dst_st.st_size == src_st.st_size &&
        dst_st.st_mtimespec.tv_sec == src_st.st_mtimespec.tv_sec &&
        dst_st.st_mtimespec.tv_nsec == src_st.st_mtimespec.tv_nsec &&
        (dst_st.st_mode & 07777) == 0600) {
      return undef;
    }
  } else if (errno != ENOENT) {
    return fail(env, "lstat", errno);
  }

  const char *err_call = "syncFileCoW";
  if (dst_exists) {
    if (!S_ISDIR(dst_st.st_mode)) {
      if (unlink(destination) != 0 && errno != ENOENT) {
        if (errno == EISDIR || errno == EPERM) {
          void *bulk_buf = ensure_bulk_buf(env, state);
          if (bulk_buf == NULL) return NULL;
          int rm_code = remove_path_recursive(&destination_path, bulk_buf, &err_call);
          if (rm_code != 0) return fail(env, err_call, rm_code);
        } else {
          return fail(env, "unlink", errno);
        }
      }
    } else {
      void *bulk_buf = ensure_bulk_buf(env, state);
      if (bulk_buf == NULL) return NULL;
      int rm_code = remove_path_recursive(&destination_path, bulk_buf, &err_call);
      if (rm_code != 0) return fail(env, err_call, rm_code);
    }
  }

  bool can_clone = !dst_exists || src_st.st_dev == dst_st.st_dev;
  int copy_code = copy_regular_file_at(AT_FDCWD, source, AT_FDCWD, destination, &can_clone, &err_call);
  if (copy_code != 0) return fail(env, err_call, copy_code);
  return undef;
}

typedef struct {
  char **names;
  size_t *lens;
  size_t count;
  bool heap_arrays;
} SkipNames;

static void skip_names_free(SkipNames *skip) {
  if (skip->names != NULL) {
    for (size_t i = 0; i < skip->count; i += 1) free(skip->names[i]);
  }
  if (skip->heap_arrays) {
    free(skip->names);
    free(skip->lens);
  }
  skip->names = NULL;
  skip->lens = NULL;
  skip->count = 0;
  skip->heap_arrays = false;
}

static napi_value sync_directory_into(
    napi_env env,
    napi_value skip_array,
    const NonrootPath *source_path,
    const NonrootPath *destination_path,
    bool allow_reuse,
    SkipNames *skip,
    void *bulk_buf) {
  const char *source = source_path->text;
  const char *destination = destination_path->text;
  for (uint32_t i = 0; i < (uint32_t)skip->count; i += 1) {
    napi_value item;
    REQUIRE(napi_get_element(env, skip_array, i, &item));
    size_t len = 0;
    if (!utf8_length(env, item, &len) || len >= PATH_MAX)
      return reject(env, "A valid skip name string is required");
    skip->names[i] = malloc(len + 1);
    if (skip->names[i] == NULL) return fail(env, "malloc", ENOMEM);
    if (read_utf8_known(env, item, skip->names[i], len, true) != UTF8_READ)
      return reject(env, "A valid skip name string is required");
    skip->lens[i] = len;
  }

  napi_value undef;
  REQUIRE(napi_get_undefined(env, &undef));
  const char *err_call = "syncDirectoryCoW";

  SCOPED_FD src_fd = open_nofollow(source, O_RDONLY | O_DIRECTORY);
  if (src_fd < 0) {
    int code = errno;
    if (code == ENOENT) {
      int rm_code = remove_path_recursive(destination_path, bulk_buf, &err_call);
      return rm_code != 0 ? fail(env, err_call, rm_code) : undef;
    }
    if (code == ENOTDIR || code == ELOOP) {
      struct stat src_st;
      if (lstat(source, &src_st) != 0) {
        if (errno == ENOENT) {
          int rm_code = remove_path_recursive(destination_path, bulk_buf, &err_call);
          return rm_code != 0 ? fail(env, err_call, rm_code) : undef;
        }
        return fail(env, "lstat", errno);
      }
      struct stat check_dst;
      if (lstat(destination, &check_dst) == 0 && src_st.st_dev == check_dst.st_dev &&
          src_st.st_ino == check_dst.st_ino)
        return reject(env, "Source and destination refer to the same entry");
      int rm_code = remove_path_recursive(destination_path, bulk_buf, &err_call);
      return rm_code != 0 ? fail(env, err_call, rm_code) : undef;
    }
    return fail(env, "open", code);
  }

  bool dst_created_empty = false;
  int dst_open_err = 0;
  SCOPED_FD dst_fd = open_dir_0700_at(AT_FDCWD, destination, &dst_open_err);
  if (dst_fd < 0) {
    if (dst_open_err == ENOENT) {
      int mk_code = mkdir_p_private(destination_path, &dst_created_empty, &err_call);
      if (mk_code != 0) return fail(env, err_call, mk_code);
      dst_fd = open_dir_0700_at(AT_FDCWD, destination, &dst_open_err);
    } else if (dst_open_err == ENOTDIR || dst_open_err == ELOOP) {
      int rm_code = remove_path_recursive(destination_path, bulk_buf, &err_call);
      if (rm_code != 0) return fail(env, err_call, rm_code);
      int mk_code = mkdir_p_private(destination_path, &dst_created_empty, &err_call);
      if (mk_code != 0) return fail(env, err_call, mk_code);
      dst_fd = open_dir_0700_at(AT_FDCWD, destination, &dst_open_err);
    }
    if (dst_fd < 0) return fail(env, "open", dst_open_err);
  }

  struct stat src_open;
  struct stat dst_open;
  if (fstat(src_fd, &src_open) != 0 || fstat(dst_fd, &dst_open) != 0)
    return fail(env, "fstat", errno);
  if (src_open.st_dev == dst_open.st_dev && src_open.st_ino == dst_open.st_ino)
    return reject(env, "Source and destination refer to the same directory");
  if ((dst_open.st_mode & 07777) != 0700 && fchmod_retry(dst_fd, 0700) != 0)
    return fail(env, "fchmod", errno);

  bool can_clone = src_open.st_dev == dst_open.st_dev;
  int sync_code = sync_dir_fds(
      src_fd,
      dst_fd,
      dst_open.st_dev,
      allow_reuse,
      dst_created_empty,
      &can_clone,
      (const char *const *)skip->names,
      skip->lens,
      skip->count,
      0,
      bulk_buf,
      &err_call);
  return sync_code != 0 ? fail(env, err_call, sync_code) : undef;
}

napi_value sync_directory_cow(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4)
    return reject(
        env, "Source path, destination path, allowReuse flag and skipNames array are required");
  NonrootPath source_path;
  NonrootPath destination_path;
  napi_value failure;
  if (!read_nonroot_path(env, argv[0], &source_path, &failure) ||
      !read_nonroot_path(env, argv[1], &destination_path, &failure))
    return failure;
  if (path_ends_with_dot_segment(destination_path.text))
    return reject(env, "Path must not end with a dot segment");
  bool allow_reuse = false;
  if (napi_get_value_bool(env, argv[2], &allow_reuse) != napi_ok)
    return reject(env, "A boolean allowReuse flag is required");
  bool is_array = false;
  REQUIRE(napi_is_array(env, argv[3], &is_array));
  if (!is_array) return reject(env, "A skipNames string array is required");
  uint32_t skip_count_u32 = 0;
  REQUIRE(napi_get_array_length(env, argv[3], &skip_count_u32));
  size_t skip_count = (size_t)skip_count_u32;

  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  void *bulk_buf = ensure_bulk_buf(env, state);
  if (bulk_buf == NULL) return NULL;

  char *stack_names[8];
  size_t stack_lens[8];
  bool heap_skip = skip_count > 8;
  if (!heap_skip && skip_count > 0) {
    memset(stack_names, 0, skip_count * sizeof(char *));
    memset(stack_lens, 0, skip_count * sizeof(size_t));
  }
  SkipNames skip = {
      skip_count == 0 ? NULL : (heap_skip ? calloc(skip_count, sizeof(char *)) : stack_names),
      skip_count == 0 ? NULL : (heap_skip ? calloc(skip_count, sizeof(size_t)) : stack_lens),
      skip_count,
      heap_skip,
  };
  napi_value result = NULL;
  if (skip_count > 0 && (skip.names == NULL || skip.lens == NULL))
    result = fail(env, "calloc", ENOMEM);
  else
    result = sync_directory_into(
        env, argv[3], &source_path, &destination_path, allow_reuse, &skip, bulk_buf);
  skip_names_free(&skip);
  return result;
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
