#ifndef DEV_NATIVE_COMMON_H
#define DEV_NATIVE_COMMON_H

#include <copyfile.h>
#include <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach_time.h>
#include <math.h>
#include <node_api.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/event.h>
#include <sys/file.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/proc.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/vnode.h>
#include <time.h>
#include <unistd.h>

#define PROCESS_COLUMNS 5
#define KNOWN_COLUMNS 5
#define PROCESS_READ_ATTEMPTS 8
#define MAX_INSPECTED_OUTPUT_FILES 64
#define MAX_PID_FD_BUFFER_BYTES (16U * 1024U * 1024U)
#define INITIAL_PID_FD_BUFFER_BYTES (64U * 1024U)
#define COW_BULK_BUF_SIZE 65536
#define MAX_JS_SAFE_INTEGER 9007199254740991.0
#define FLOCK_RACE_ATTEMPTS 8

#define REQUIRE(call)                                                          \
  do {                                                                         \
    if ((call) != napi_ok) return reject(env, "Node-API call failed: " #call); \
  } while (0)

typedef struct {
  int32_t pid;
  size_t index;
  bool occupied;
} PidSlot;

typedef enum {
  PROCESS_MARK_UNVISITED = 0,
  PROCESS_MARK_OWNED = 1,
  PROCESS_MARK_FOREIGN = 2,
} ProcessMark;

typedef struct {
  uint64_t dev;
  uint64_t ino;
  int64_t size;
  int64_t mtime_sec;
  int64_t mtime_nsec;
  char path[MAXPATHLEN];
} InspectedOutputFile;

typedef struct {
  int fd;
  int32_t key;
} VnodeEntry;

typedef struct {
  int kq;
  VnodeEntry *entries;
  size_t count;
  size_t capacity;
} VnodeWatcher;

typedef struct {
  struct kinfo_proc *procs;
  size_t capacity;
  int *flock_fds;
  size_t flock_count;
  size_t flock_capacity;
  VnodeWatcher *watchers;
  size_t watcher_count;
  size_t watcher_capacity;
  mach_timebase_info_data_t timebase;
  bool timebase_ready;
  void *bulk_buf;
  struct proc_fdinfo *fd_buf;
  size_t fd_buf_cap;
  InspectedOutputFile *output_files;
  size_t *fam_live_indices;
  size_t fam_live_cap;
  PidSlot *fam_pid_map;
  size_t fam_pid_map_cap;
  ProcessMark *fam_marks;
  size_t *fam_queue;
  size_t *fam_child_head;
  size_t *fam_child_next;
  size_t fam_node_cap;
} NativeState;

typedef enum {
  UTF8_READ,
  UTF8_NOT_STRING,
  UTF8_TOO_LONG,
  UTF8_UNREADABLE,
  UTF8_HAS_NUL,
} Utf8Read;

typedef struct {
  char text[PATH_MAX];
} NonrootPath;

typedef struct {
  char text[PATH_MAX];
} AbsolutePath;

typedef enum {
  BULK_NAMES_ONLY = 0,
  BULK_MODE_ONLY = 1,
  BULK_FULL_META = 2,
} BulkReadMode;

typedef struct {
  size_t name_offset;
  size_t name_len;
  uint32_t objtype;
  uint32_t mode;
  dev_t dev;
  uint64_t ino;
  uint32_t nlink;
  int64_t size;
  struct timespec mtime;
  bool has_meta;
} BulkEntry;

typedef struct {
  BulkEntry *entries;
  size_t count;
  size_t cap;
  char *names;
  size_t names_used;
  size_t names_cap;
} BulkDirList;

uint64_t dev_to_u64(dev_t dev);
bool has_nonroot_trailing_slash(const char *path);
int open_nofollow(const char *path, int flags);
int openat_nofollow(int dirfd, const char *name, int flags);
int chmod_nofollow_at(int dirfd, const char *name, mode_t mode);
int fchmod_retry(int fd, mode_t mode);
int open_dir_0700_at(int dirfd, const char *name, int *out_err);
int clone_private_at(int src_fd, int dst_dirfd, const char *dst_name);
int lock_flock_fd(int fd, int operation);
int release_flock_fd(int fd);
void close_fd_scope(int *fd);
void unlock_flock_scope(int *fd);
int take_fd(int *fd);
void close_vnode_watcher(VnodeWatcher *watcher);
void finalize_native_state(napi_env env, void *data, void *hint);
napi_value fail(napi_env env, const char *call, int code);
napi_value reject(napi_env env, const char *message);
bool double_to_int32_exact(double raw, int32_t *out);
bool double_to_int64_exact(double raw, int64_t *out);
bool read_uint32_exact(napi_env env, napi_value value, uint32_t *out, const char *message);
bool read_int32_exact(napi_env env, napi_value value, int32_t *out, const char *message);
bool utf8_length(napi_env env, napi_value value, size_t *length);
Utf8Read read_utf8_known(
    napi_env env, napi_value value, char *buffer, size_t expected, bool c_string);
Utf8Read read_utf8(
    napi_env env, napi_value value, char *buffer, size_t capacity, size_t *length, bool c_string);
bool read_string_len(
    napi_env env, napi_value value, char *path, size_t *out_len, napi_value *failure);
bool read_string(napi_env env, napi_value value, char *path, napi_value *failure);
bool read_path(napi_env env, napi_callback_info info, char *path, napi_value *failure);
napi_value text(napi_env env, const char *value);
NativeState *get_state(napi_env env);
void *ensure_bulk_buf(napi_env env, NativeState *state);
uint32_t fnv1a_bytes(const char *data, size_t len);
bool read_bounded_string(
    napi_env env, napi_value value, char *buf, size_t cap, const char *message);
bool read_absolute_normalized_path(
    napi_env env, napi_value value, AbsolutePath *target, napi_value *failure);
bool format_sec_nsec_ns(int64_t sec, int64_t nsec, char *buf, size_t buf_size);
void bulk_dir_list_free(BulkDirList *list);
int read_dir_bulk(
    int dirfd, void *bulk_buf, size_t bulk_size, BulkReadMode read_mode, BulkDirList *out,
    const char **err_call);

napi_value verify_sqlite_files(napi_env env, napi_callback_info info);
napi_value verify_sqlite_sidecars(napi_env env, napi_callback_info info);
napi_value filesystem(napi_env env, napi_callback_info info);
napi_value process_info(napi_env env, napi_callback_info info);
napi_value process_table(napi_env env, napi_callback_info info);
napi_value owned_process_family(napi_env env, napi_callback_info info);
napi_value inspect_process_family(napi_env env, napi_callback_info info);
napi_value rename_exclusive(napi_env env, napi_callback_info info);
napi_value inspect_worktree_files(napi_env env, napi_callback_info info);
napi_value flock_acquire(napi_env env, napi_callback_info info);
napi_value flock_release(napi_env env, napi_callback_info info);
napi_value flock_probe(napi_env env, napi_callback_info info);
napi_value vnode_watcher_create(napi_env env, napi_callback_info info);
napi_value vnode_watcher_watch(napi_env env, napi_callback_info info);
napi_value vnode_watcher_unwatch(napi_env env, napi_callback_info info);
napi_value vnode_watcher_poll(napi_env env, napi_callback_info info);
napi_value vnode_watcher_close(napi_env env, napi_callback_info info);
napi_value verify_git_workspace_links(napi_env env, napi_callback_info info);
napi_value sync_file_cow(napi_env env, napi_callback_info info);
napi_value sync_directory_cow(napi_env env, napi_callback_info info);
napi_value remove_path_recursive_js(napi_env env, napi_callback_info info);
napi_value inspect_work_store_layout(napi_env env, napi_callback_info info);
napi_value inspect_write_destination(napi_env env, napi_callback_info info);
napi_value scan_session_directory(napi_env env, napi_callback_info info);
napi_value unlink_verified_file(napi_env env, napi_callback_info info);
napi_value unlink_verified_files(napi_env env, napi_callback_info info);
napi_value list_regular_files_mtime(napi_env env, napi_callback_info info);
napi_value read_git_index_paths(napi_env env, napi_callback_info info);

#define SCOPED_FD __attribute__((cleanup(close_fd_scope))) int
#define SCOPED_FLOCK __attribute__((cleanup(unlock_flock_scope))) int

#ifndef DEV_NATIVE_COMMON_IMPL
#undef strcpy
#undef strcat
#undef sprintf
#undef vsprintf
#pragma GCC poison strcpy strcat sprintf vsprintf gets strerror strtok gmtime localtime asctime ctime readdir rand srand ttyname getpwnam getpwuid getgrnam getgrgid getlogin getenv setenv unsetenv putenv chmod fchmod creat utime utimes clonefile clonefileat fclonefileat open openat fchmodat utimensat flock napi_get_value_string_utf8
#endif

#endif
