#include "common.h"

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wmissing-prototypes"
NAPI_MODULE_INIT() {
#pragma clang diagnostic pop
  NativeState *state = calloc(1, sizeof(NativeState));
  if (state == NULL) return fail(env, "calloc", ENOMEM);
  if (napi_set_instance_data(env, state, finalize_native_state, NULL) != napi_ok) {
    free(state);
    return reject(env, "Node-API call failed: napi_set_instance_data");
  }
  static const struct {
    const char *name;
    napi_callback fn;
  } EXPORTS[] = {
      {"verifySqliteFiles", verify_sqlite_files},
      {"verifySqliteSidecars", verify_sqlite_sidecars},
      {"filesystem", filesystem},
      {"processInfo", process_info},
      {"processTable", process_table},
      {"ownedProcessFamily", owned_process_family},
      {"inspectProcessFamily", inspect_process_family},
      {"renameExclusive", rename_exclusive},
      {"inspectWorktreeFiles", inspect_worktree_files},
      {"flockAcquire", flock_acquire},
      {"flockRelease", flock_release},
      {"flockProbe", flock_probe},
      {"vnodeWatcherCreate", vnode_watcher_create},
      {"vnodeWatcherWatch", vnode_watcher_watch},
      {"vnodeWatcherUnwatch", vnode_watcher_unwatch},
      {"vnodeWatcherPoll", vnode_watcher_poll},
      {"vnodeWatcherClose", vnode_watcher_close},
      {"verifyGitWorkspaceLinks", verify_git_workspace_links},
      {"syncFileCoW", sync_file_cow},
      {"syncDirectoryCoW", sync_directory_cow},
      {"removePathRecursive", remove_path_recursive_js},
      {"inspectWorkStoreLayout", inspect_work_store_layout},
      {"inspectWriteDestination", inspect_write_destination},
      {"scanSessionDirectory", scan_session_directory},
      {"unlinkVerifiedFile", unlink_verified_file},
      {"unlinkVerifiedFiles", unlink_verified_files},
      {"listRegularFilesMtime", list_regular_files_mtime},
      {"readGitIndexPaths", read_git_index_paths},
  };
  for (size_t i = 0; i < sizeof(EXPORTS) / sizeof(EXPORTS[0]); i += 1) {
    napi_value function;
    REQUIRE(
        napi_create_function(env, EXPORTS[i].name, NAPI_AUTO_LENGTH, EXPORTS[i].fn, NULL, &function));
    REQUIRE(napi_set_named_property(env, exports, EXPORTS[i].name, function));
  }
  return exports;
}
