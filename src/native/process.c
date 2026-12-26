#include "common.h"

static bool proc_buffer_target(size_t base, size_t *out) {
  size_t slack = base / 4;
  size_t pad = sizeof(struct kinfo_proc) * 32;
  if (base > SIZE_MAX - slack) return false;
  size_t grown = base + slack;
  if (grown > SIZE_MAX - pad) return false;
  *out = grown + pad;
  return true;
}

static bool ensure_proc_buffer(napi_env env, NativeState *state, size_t needed) {
  if (needed < sizeof(struct kinfo_proc)) needed = sizeof(struct kinfo_proc);
  if (needed <= state->capacity && state->procs != NULL) return true;
  struct kinfo_proc *grown = realloc(state->procs, needed);
  if (grown == NULL) {
    fail(env, "realloc", ENOMEM);
    return false;
  }
  state->procs = grown;
  state->capacity = needed;
  return true;
}

static bool read_proc_table(
    napi_env env, NativeState *state, const struct kinfo_proc **out_procs, size_t *out_count) {
  int mib[3] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
  if (state->capacity == 0 || state->procs == NULL) {
    size_t initial = 0;
    if (sysctl(mib, 3, NULL, &initial, NULL, 0) != 0) {
      fail(env, "sysctl size", errno);
      return false;
    }
    size_t target = 0;
    if (!proc_buffer_target(initial, &target)) {
      fail(env, "sysctl size", ENOMEM);
      return false;
    }
    if (!ensure_proc_buffer(env, state, target)) return false;
  }
  for (int attempt = 0; attempt < PROCESS_READ_ATTEMPTS; attempt += 1) {
    size_t size = state->capacity;
    if (sysctl(mib, 3, state->procs, &size, NULL, 0) == 0) {
      *out_procs = state->procs;
      *out_count = size / sizeof(struct kinfo_proc);
      return true;
    }
    if (errno != ENOMEM) {
      fail(env, "sysctl", errno);
      return false;
    }
    size_t needed = 0;
    if (sysctl(mib, 3, NULL, &needed, NULL, 0) != 0) {
      fail(env, "sysctl size", errno);
      return false;
    }
    size_t target = 0;
    if (!proc_buffer_target(needed, &target)) {
      fail(env, "sysctl size", ENOMEM);
      return false;
    }
    if (target <= state->capacity) {
      if (state->capacity > SIZE_MAX / 2) {
        fail(env, "sysctl size", ENOMEM);
        return false;
      }
      target = state->capacity * 2;
    }
    if (!ensure_proc_buffer(env, state, target)) return false;
  }
  fail(env, "sysctl", ENOMEM);
  return false;
}

napi_value process_info(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1)
    return reject(env, "A process ID is required");
  int32_t pid = 0;
  if (!read_int32_exact(env, argv[0], &pid, "A positive process ID is required")) return NULL;
  if (pid <= 0) return reject(env, "A positive process ID is required");
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  struct kinfo_proc proc;
  size_t size = sizeof proc;
  if (sysctl(mib, 4, &proc, &size, NULL, 0) != 0) {
    if (errno == ESRCH) {
      napi_value null_value;
      REQUIRE(napi_get_null(env, &null_value));
      return null_value;
    }
    return fail(env, "sysctl", errno);
  }
  if (size < sizeof proc || proc.kp_proc.p_stat == SZOMB) {
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }
  napi_value buffer;
  napi_value array;
  double *out = NULL;
  if (napi_create_arraybuffer(env, PROCESS_COLUMNS * sizeof(double), (void **)&out, &buffer) !=
      napi_ok)
    return reject(env, "Node-API call failed: napi_create_arraybuffer");
  out[0] = proc.kp_proc.p_pid;
  out[1] = proc.kp_eproc.e_ppid;
  out[2] = proc.kp_eproc.e_pgid;
  out[3] = (double)proc.kp_proc.p_starttime.tv_sec;
  out[4] = proc.kp_proc.p_starttime.tv_usec;
  REQUIRE(napi_create_typedarray(env, napi_float64_array, PROCESS_COLUMNS, buffer, 0, &array));
  return array;
}

napi_value process_table(napi_env env, napi_callback_info info) {
  (void)info;
  NativeState *state = get_state(env);
  if (state == NULL) return NULL;
  const struct kinfo_proc *procs = NULL;
  size_t count = 0;
  if (!read_proc_table(env, state, &procs, &count)) return NULL;
  size_t live = 0;
  for (size_t index = 0; index < count; index += 1)
    if (procs[index].kp_proc.p_stat != SZOMB) live += 1;
  napi_value buffer;
  napi_value array;
  double *rows = NULL;
  if (napi_create_arraybuffer(
          env, live * PROCESS_COLUMNS * sizeof(double), (void **)&rows, &buffer) != napi_ok)
    return reject(env, "Node-API call failed: napi_create_arraybuffer");
  size_t row = 0;
  for (size_t index = 0; index < count; index += 1) {
    const struct kinfo_proc *item = &procs[index];
    if (item->kp_proc.p_stat == SZOMB) continue;
    double *out = rows + row * PROCESS_COLUMNS;
    out[0] = item->kp_proc.p_pid;
    out[1] = item->kp_eproc.e_ppid;
    out[2] = item->kp_eproc.e_pgid;
    out[3] = (double)item->kp_proc.p_starttime.tv_sec;
    out[4] = item->kp_proc.p_starttime.tv_usec;
    row += 1;
  }
  REQUIRE(napi_create_typedarray(
      env, napi_float64_array, live * PROCESS_COLUMNS, buffer, 0, &array));
  return array;
}

__attribute__((no_sanitize("unsigned-integer-overflow"))) static size_t pid_hash(int32_t pid) {
  uint32_t x = (uint32_t)pid;
  x = ((x >> 16) ^ x) * 0x45d9f3bu;
  x = ((x >> 16) ^ x) * 0x45d9f3bu;
  x = (x >> 16) ^ x;
  return (size_t)x;
}

static bool pid_map_find(const PidSlot *slots, size_t mask, int32_t pid, size_t *out_index) {
  size_t slot = pid_hash(pid) & mask;
  while (slots[slot].occupied) {
    if (slots[slot].pid == pid) {
      *out_index = slots[slot].index;
      return true;
    }
    slot = (slot + 1) & mask;
  }
  return false;
}

static bool pid_map_insert_if_absent(PidSlot *slots, size_t mask, int32_t pid, size_t index) {
  size_t slot = pid_hash(pid) & mask;
  while (slots[slot].occupied) {
    if (slots[slot].pid == pid) return false;
    slot = (slot + 1) & mask;
  }
  slots[slot].occupied = true;
  slots[slot].pid = pid;
  slots[slot].index = index;
  return true;
}

typedef struct {
  bool reused;
  size_t *indices;
  size_t count;
} OwnedFamilySelection;

bool format_sec_nsec_ns(int64_t sec, int64_t nsec, char *buf, size_t buf_size) {
  if (nsec < 0 || nsec >= 1000000000LL) return false;
  if (sec >= 0) {
    if ((uint64_t)sec > (UINT64_MAX - (uint64_t)nsec) / 1000000000ULL) return false;
    uint64_t ns = (uint64_t)sec * 1000000000ULL + (uint64_t)nsec;
    int written = snprintf(buf, buf_size, "%llu", (unsigned long long)ns);
    return written > 0 && (size_t)written < buf_size;
  }
  if (sec < INT64_MIN / 1000000000LL) return false;
  int64_t ns = sec * 1000000000LL + nsec;
  int written = snprintf(buf, buf_size, "%lld", (long long)ns);
  return written > 0 && (size_t)written < buf_size;
}

static bool find_owned_family(
    napi_env env,
    napi_callback_info info,
    NativeState **state_out,
    const struct kinfo_proc **procs_out,
    OwnedFamilySelection *selection_out) {
  selection_out->reused = false;
  selection_out->indices = NULL;
  selection_out->count = 0;

  size_t argc = 4;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 4) {
    reject(env, "Process family arguments are required");
    return false;
  }

  int32_t target_pid = 0;
  if (!read_int32_exact(env, argv[0], &target_pid, "A numeric process ID is required"))
    return false;

  bool has_root = false;
  int32_t root_pid = 0;
  int32_t root_group = 0;
  int64_t root_sec = 0;
  int64_t root_usec = 0;
  bool root_has_birth = false;
  napi_valuetype root_type = napi_undefined;
  if (napi_typeof(env, argv[1], &root_type) != napi_ok) {
    reject(env, "Node-API call failed: napi_typeof");
    return false;
  }
  if (root_type != napi_null && root_type != napi_undefined) {
    napi_typedarray_type array_type;
    size_t root_len = 0;
    void *root_ptr = NULL;
    if (napi_get_typedarray_info(env, argv[1], &array_type, &root_len, &root_ptr, NULL, NULL) !=
            napi_ok ||
        array_type != napi_float64_array || root_len < KNOWN_COLUMNS) {
      reject(env, "Root process description must be a 5-element Float64Array");
      return false;
    }
    const double *root_vals = (const double *)root_ptr;
    if (!double_to_int32_exact(root_vals[0], &root_pid) ||
        !double_to_int32_exact(root_vals[1], &root_group)) {
      reject(env, "Root process ID and group must be valid 32-bit integers");
      return false;
    }
    has_root = true;
    root_has_birth = root_vals[4] > 0.5 || root_vals[4] < -0.5;
    if (root_has_birth && (!double_to_int64_exact(root_vals[2], &root_sec) ||
                           !double_to_int64_exact(root_vals[3], &root_usec))) {
      reject(env, "Root process birth time must be valid integers");
      return false;
    }
  }

  bool root_exited = false;
  if (napi_get_value_bool(env, argv[2], &root_exited) != napi_ok) {
    reject(env, "A boolean rootExited flag is required");
    return false;
  }

  napi_typedarray_type known_type;
  size_t known_len = 0;
  void *known_ptr = NULL;
  if (napi_get_typedarray_info(env, argv[3], &known_type, &known_len, &known_ptr, NULL, NULL) !=
          napi_ok ||
      known_type != napi_float64_array || (known_len % KNOWN_COLUMNS) != 0) {
    reject(env, "Known processes must be a Float64Array of 5-element rows");
    return false;
  }
  const double *known = (const double *)known_ptr;
  size_t known_count = known_len / KNOWN_COLUMNS;
  for (size_t k = 0; k < known_count; k += 1) {
    const double *row = known + k * KNOWN_COLUMNS;
    int32_t checked_pid = 0;
    int32_t checked_group = 0;
    if (!double_to_int32_exact(row[0], &checked_pid) ||
        !double_to_int32_exact(row[1], &checked_group)) {
      reject(env, "Known process IDs and groups must be valid 32-bit integers");
      return false;
    }
    if (row[4] > 0.5 || row[4] < -0.5) {
      int64_t checked_sec = 0;
      int64_t checked_usec = 0;
      if (!double_to_int64_exact(row[2], &checked_sec) ||
          !double_to_int64_exact(row[3], &checked_usec)) {
        reject(env, "Known process birth times must be valid integers");
        return false;
      }
    }
  }

  NativeState *state = get_state(env);
  if (state == NULL) return false;

  if (has_root && root_exited && root_has_birth && target_pid == root_pid && known_count <= 4) {
    struct kinfo_proc root_proc;
    size_t root_size = sizeof root_proc;
    int root_mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, root_pid};
    if (sysctl(root_mib, 4, &root_proc, &root_size, NULL, 0) == 0) {
      bool root_live = root_size == sizeof root_proc && root_proc.kp_proc.p_stat != SZOMB;
      if (root_live) {
        bool reused = (int64_t)root_proc.kp_proc.p_starttime.tv_sec != root_sec ||
                      (int64_t)root_proc.kp_proc.p_starttime.tv_usec != root_usec;
        if (reused) {
          selection_out->reused = true;
          *state_out = state;
          *procs_out = NULL;
          return true;
        }
      } else {
        bool any_known_live = false;
        for (size_t k = 0; k < known_count; k += 1) {
          const double *row = known + k * KNOWN_COLUMNS;
          int32_t k_pid = (int32_t)row[0];
          if (k_pid == root_pid) continue;
          bool k_has_birth = row[4] > 0.5 || row[4] < -0.5;
          if (!k_has_birth) continue;
          struct kinfo_proc k_proc;
          size_t k_size = sizeof k_proc;
          int k_mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, k_pid};
          if (sysctl(k_mib, 4, &k_proc, &k_size, NULL, 0) != 0) {
            any_known_live = true;
            break;
          }
          if (k_size == sizeof k_proc && k_proc.kp_proc.p_stat != SZOMB &&
              (int64_t)k_proc.kp_proc.p_starttime.tv_sec == (int64_t)row[2] &&
              (int64_t)k_proc.kp_proc.p_starttime.tv_usec == (int64_t)row[3]) {
            any_known_live = true;
            break;
          }
        }
        if (!any_known_live) {
          struct kinfo_proc pgrp_procs[8];
          size_t pgrp_size = sizeof pgrp_procs;
          int pgrp_mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PGRP, root_group};
          if (sysctl(pgrp_mib, 4, pgrp_procs, &pgrp_size, NULL, 0) == 0) {
            size_t pgrp_count = pgrp_size / sizeof(struct kinfo_proc);
            bool any_group_live = false;
            for (size_t i = 0; i < pgrp_count; i += 1) {
              if (pgrp_procs[i].kp_proc.p_stat != SZOMB) {
                any_group_live = true;
                break;
              }
            }
            if (!any_group_live) {
              selection_out->count = 0;
              selection_out->reused = false;
              *state_out = state;
              *procs_out = NULL;
              return true;
            }
          }
        }
      }
    }
  }

  const struct kinfo_proc *procs = NULL;
  size_t raw_count = 0;
  if (!read_proc_table(env, state, &procs, &raw_count)) return false;

  if (raw_count > SIZE_MAX / 4 - 1) {
    fail(env, "malloc", ENOMEM);
    return false;
  }
  size_t table_size = 64;
  while (table_size < (raw_count + 1) * 2) table_size *= 2;
  size_t mask = table_size - 1;

  size_t need_live = raw_count > 0 ? raw_count : 1;
  if (need_live > state->fam_live_cap) {
    size_t *grown = realloc(state->fam_live_indices, need_live * sizeof(size_t));
    if (grown == NULL) {
      fail(env, "realloc", ENOMEM);
      return false;
    }
    state->fam_live_indices = grown;
    state->fam_live_cap = need_live;
  }
  if (table_size > state->fam_pid_map_cap) {
    PidSlot *grown = realloc(state->fam_pid_map, table_size * sizeof(PidSlot));
    if (grown == NULL) {
      fail(env, "realloc", ENOMEM);
      return false;
    }
    state->fam_pid_map = grown;
    state->fam_pid_map_cap = table_size;
  }
  size_t *live_indices = state->fam_live_indices;
  PidSlot *pid_map = state->fam_pid_map;
  memset(pid_map, 0, table_size * sizeof(PidSlot));

  size_t live_count = 0;
  for (size_t i = 0; i < raw_count; i += 1) {
    if (procs[i].kp_proc.p_stat == SZOMB) continue;
    int32_t pid = procs[i].kp_proc.p_pid;
    if (pid_map_insert_if_absent(pid_map, mask, pid, live_count)) {
      live_indices[live_count] = i;
      live_count += 1;
    }
  }

  if (has_root) {
    size_t root_live_idx = 0;
    if (pid_map_find(pid_map, mask, root_pid, &root_live_idx)) {
      const struct kinfo_proc *cur = &procs[live_indices[root_live_idx]];
      bool reused = !root_has_birth
                        ? root_exited
                        : ((int64_t)cur->kp_proc.p_starttime.tv_sec != root_sec ||
                           (int64_t)cur->kp_proc.p_starttime.tv_usec != root_usec);
      if (reused) {
        selection_out->reused = true;
        *state_out = state;
        *procs_out = procs;
        return true;
      }
    }
  }

  size_t need_nodes = live_count > 0 ? live_count : 1;
  if (need_nodes > state->fam_node_cap) {
    ProcessMark *m = realloc(state->fam_marks, need_nodes * sizeof(ProcessMark));
    if (m != NULL) state->fam_marks = m;
    size_t *q = realloc(state->fam_queue, need_nodes * sizeof(size_t));
    if (q != NULL) state->fam_queue = q;
    size_t *ch = realloc(state->fam_child_head, need_nodes * sizeof(size_t));
    if (ch != NULL) state->fam_child_head = ch;
    size_t *cn = realloc(state->fam_child_next, need_nodes * sizeof(size_t));
    if (cn != NULL) state->fam_child_next = cn;
    if (m == NULL || q == NULL || ch == NULL || cn == NULL) {
      fail(env, "realloc", ENOMEM);
      return false;
    }
    state->fam_node_cap = need_nodes;
  }
  ProcessMark *marks = state->fam_marks;
  size_t *queue = state->fam_queue;
  size_t *child_head = state->fam_child_head;
  size_t *child_next = state->fam_child_next;
  memset(marks, 0, need_nodes * sizeof(ProcessMark));

  bool has_remembered = has_root;
  int32_t rem_pid = root_pid;
  int32_t rem_group = root_group;
  int64_t rem_sec = root_sec;
  int64_t rem_usec = root_usec;
  bool rem_has_birth = root_has_birth;

  for (size_t k = 0; k < known_count; k += 1) {
    const double *row = known + k * KNOWN_COLUMNS;
    int32_t k_pid = (int32_t)row[0];
    int32_t k_group = (int32_t)row[1];
    bool k_has_birth = row[4] > 0.5 || row[4] < -0.5;
    int64_t k_sec = k_has_birth ? (int64_t)row[2] : 0;
    int64_t k_usec = k_has_birth ? (int64_t)row[3] : 0;
    if (!has_remembered && k_pid == target_pid) {
      has_remembered = true;
      rem_pid = k_pid;
      rem_group = k_group;
      rem_sec = k_sec;
      rem_usec = k_usec;
      rem_has_birth = k_has_birth;
    }
    size_t idx = 0;
    if (pid_map_find(pid_map, mask, k_pid, &idx)) {
      const struct kinfo_proc *cur = &procs[live_indices[idx]];
      if (k_has_birth && (int64_t)cur->kp_proc.p_starttime.tv_sec == k_sec &&
          (int64_t)cur->kp_proc.p_starttime.tv_usec == k_usec) {
        marks[idx] = PROCESS_MARK_OWNED;
      } else {
        marks[idx] = PROCESS_MARK_FOREIGN;
      }
    }
  }

  size_t current_root_idx = 0;
  bool has_current_root = pid_map_find(pid_map, mask, target_pid, &current_root_idx);
  bool root_matches = false;
  if (has_current_root) {
    const struct kinfo_proc *cur = &procs[live_indices[current_root_idx]];
    root_matches = !has_remembered || !rem_has_birth ||
                   (rem_pid == target_pid &&
                    (int64_t)cur->kp_proc.p_starttime.tv_sec == rem_sec &&
                    (int64_t)cur->kp_proc.p_starttime.tv_usec == rem_usec);
  }

  bool has_group = false;
  int32_t group_id = 0;
  if (root_matches) {
    if (marks[current_root_idx] != PROCESS_MARK_FOREIGN)
      marks[current_root_idx] = PROCESS_MARK_OWNED;
    has_group = true;
    group_id = procs[live_indices[current_root_idx]].kp_eproc.e_pgid;
  } else if (!has_current_root && has_remembered && rem_has_birth) {
    has_group = true;
    group_id = rem_group;
  }

  if (has_group) {
    for (size_t i = 0; i < live_count; i += 1) {
      if (marks[i] == PROCESS_MARK_UNVISITED &&
          procs[live_indices[i]].kp_eproc.e_pgid == group_id)
        marks[i] = PROCESS_MARK_OWNED;
    }
  }

  size_t q_head = 0;
  size_t q_tail = 0;
  for (size_t i = 0; i < live_count; i += 1) {
    if (marks[i] == PROCESS_MARK_OWNED) queue[q_tail++] = i;
  }

  if (q_tail >= 8) {
    for (size_t i = 0; i < live_count; i += 1) child_head[i] = SIZE_MAX;
    for (size_t i = 0; i < live_count; i += 1) {
      if (marks[i] != PROCESS_MARK_UNVISITED) continue;
      int32_t ppid = procs[live_indices[i]].kp_eproc.e_ppid;
      size_t parent_idx = 0;
      if (pid_map_find(pid_map, mask, ppid, &parent_idx) && parent_idx != i) {
        child_next[i] = child_head[parent_idx];
        child_head[parent_idx] = i;
      }
    }
    while (q_head < q_tail) {
      size_t parent_idx = queue[q_head++];
      for (size_t c = child_head[parent_idx]; c != SIZE_MAX; c = child_next[c]) {
        if (marks[c] == PROCESS_MARK_UNVISITED) {
          marks[c] = PROCESS_MARK_OWNED;
          queue[q_tail++] = c;
        }
      }
    }
  } else {
    while (q_head < q_tail) {
      size_t parent_idx = queue[q_head++];
      int32_t parent_pid = procs[live_indices[parent_idx]].kp_proc.p_pid;
      for (size_t i = 0; i < live_count; i += 1) {
        if (marks[i] == PROCESS_MARK_UNVISITED &&
            procs[live_indices[i]].kp_eproc.e_ppid == parent_pid) {
          marks[i] = PROCESS_MARK_OWNED;
          queue[q_tail++] = i;
        }
      }
    }
  }

  size_t selected_count = 0;
  for (size_t i = 0; i < live_count; i += 1) {
    if (marks[i] == PROCESS_MARK_OWNED) {
      live_indices[selected_count] = live_indices[i];
      selected_count += 1;
    }
  }

  selection_out->indices = live_indices;
  selection_out->count = selected_count;
  *state_out = state;
  *procs_out = procs;
  return true;
}

napi_value owned_process_family(napi_env env, napi_callback_info info) {
  NativeState *state = NULL;
  const struct kinfo_proc *procs = NULL;
  OwnedFamilySelection selection;
  if (!find_owned_family(env, info, &state, &procs, &selection)) return NULL;
  if (selection.reused) {
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }

  napi_value buffer;
  napi_value array;
  double *out_rows = NULL;
  REQUIRE(napi_create_arraybuffer(
      env, selection.count * PROCESS_COLUMNS * sizeof(double), (void **)&out_rows, &buffer));

  for (size_t i = 0; i < selection.count; i += 1) {
    const struct kinfo_proc *item = &procs[selection.indices[i]];
    double *out = out_rows + i * PROCESS_COLUMNS;
    out[0] = item->kp_proc.p_pid;
    out[1] = item->kp_eproc.e_ppid;
    out[2] = item->kp_eproc.e_pgid;
    out[3] = (double)item->kp_proc.p_starttime.tv_sec;
    out[4] = item->kp_proc.p_starttime.tv_usec;
  }

  REQUIRE(napi_create_typedarray(
      env, napi_float64_array, selection.count * PROCESS_COLUMNS, buffer, 0, &array));
  return array;
}

typedef struct {
  int32_t pid;
  int32_t parent;
  int32_t group;
  int64_t birth_sec;
  int32_t birth_usec;
  char name[MAXCOMLEN + 1];
  double cpu_ns;
  double read_bytes;
  double write_bytes;
  uint32_t network_sockets;
} InspectedProcess;

static mach_timebase_info_data_t ensure_timebase(NativeState *state) {
  if (!state->timebase_ready) {
    mach_timebase_info(&state->timebase);
    if (state->timebase.denom == 0) {
      state->timebase.numer = 1;
      state->timebase.denom = 1;
    }
    state->timebase_ready = true;
  }
  return state->timebase;
}

static bool record_output_file(
    InspectedOutputFile *files,
    size_t *file_count,
    const struct vnode_fdinfowithpath *vinfo) {
  if ((vinfo->pfi.fi_openflags & FWRITE) == 0) return false;
  if (!S_ISREG(vinfo->pvip.vip_vi.vi_stat.vst_mode)) return false;
  if (vinfo->pvip.vip_path[0] != '/') return false;
  uint64_t dev = (uint64_t)vinfo->pvip.vip_vi.vi_stat.vst_dev;
  uint64_t ino = (uint64_t)vinfo->pvip.vip_vi.vi_stat.vst_ino;
  int64_t size = (int64_t)vinfo->pvip.vip_vi.vi_stat.vst_size;
  int64_t mtime_sec = vinfo->pvip.vip_vi.vi_stat.vst_mtime;
  int64_t mtime_nsec = vinfo->pvip.vip_vi.vi_stat.vst_mtimensec;
  for (size_t i = 0; i < *file_count; i += 1) {
    if (files[i].dev == dev && files[i].ino == ino) {
      if (mtime_sec > files[i].mtime_sec ||
          (mtime_sec == files[i].mtime_sec && mtime_nsec > files[i].mtime_nsec) ||
          size > files[i].size) {
        files[i].size = size;
        files[i].mtime_sec = mtime_sec;
        files[i].mtime_nsec = mtime_nsec;
      }
      return true;
    }
  }
  if (*file_count >= MAX_INSPECTED_OUTPUT_FILES) return false;
  InspectedOutputFile *entry = &files[*file_count];
  entry->dev = dev;
  entry->ino = ino;
  entry->size = size;
  entry->mtime_sec = mtime_sec;
  entry->mtime_nsec = mtime_nsec;
  size_t path_len = strnlen(vinfo->pvip.vip_path, sizeof vinfo->pvip.vip_path);
  if (path_len >= sizeof entry->path) path_len = sizeof entry->path - 1;
  memcpy(entry->path, vinfo->pvip.vip_path, path_len);
  entry->path[path_len] = '\0';
  *file_count += 1;
  return true;
}

napi_value inspect_process_family(napi_env env, napi_callback_info info) {
  NativeState *state = NULL;
  const struct kinfo_proc *procs = NULL;
  OwnedFamilySelection selection;
  if (!find_owned_family(env, info, &state, &procs, &selection)) return NULL;
  if (selection.reused) {
    napi_value null_value;
    REQUIRE(napi_get_null(env, &null_value));
    return null_value;
  }

  mach_timebase_info_data_t tb = ensure_timebase(state);
  InspectedProcess items_stack[16];
  InspectedProcess *items_heap =
      selection.count > 16 ? calloc(selection.count, sizeof(InspectedProcess)) : NULL;
  if (selection.count > 16 && items_heap == NULL) return fail(env, "calloc", ENOMEM);
  InspectedProcess *items = items_heap != NULL ? items_heap : items_stack;
  if (items_heap == NULL && selection.count > 0)
    memset(items, 0, selection.count * sizeof(InspectedProcess));

  if (state->fd_buf == NULL && selection.count > 0) {
    state->fd_buf = malloc(INITIAL_PID_FD_BUFFER_BYTES);
    if (state->fd_buf != NULL) state->fd_buf_cap = INITIAL_PID_FD_BUFFER_BYTES;
  }

  size_t file_count = 0;

  for (size_t i = 0; i < selection.count; i += 1) {
    const struct kinfo_proc *item = &procs[selection.indices[i]];
    InspectedProcess *out = &items[i];
    int32_t pid = item->kp_proc.p_pid;
    out->pid = pid;
    out->parent = item->kp_eproc.e_ppid;
    out->group = item->kp_eproc.e_pgid;
    out->birth_sec = (int64_t)item->kp_proc.p_starttime.tv_sec;
    out->birth_usec = item->kp_proc.p_starttime.tv_usec;
    size_t name_len = strnlen(item->kp_proc.p_comm, sizeof item->kp_proc.p_comm);
    if (name_len >= sizeof out->name) name_len = sizeof out->name - 1;
    memcpy(out->name, item->kp_proc.p_comm, name_len);
    out->name[name_len] = '\0';

    struct rusage_info_v4 ru;
    memset(&ru, 0, sizeof ru);
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)(void *)&ru) == 0) {
      double ticks = (double)ru.ri_user_time + (double)ru.ri_system_time +
                     (double)ru.ri_child_user_time + (double)ru.ri_child_system_time;
      out->cpu_ns = (ticks * (double)tb.numer) / (double)tb.denom;
      out->read_bytes = (double)ru.ri_diskio_bytesread;
      uint64_t writes = ru.ri_logical_writes > ru.ri_diskio_byteswritten
                            ? ru.ri_logical_writes
                            : ru.ri_diskio_byteswritten;
      out->write_bytes = (double)writes;
    }

    if (state->fd_buf == NULL) continue;
    int actual = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, state->fd_buf, (int)state->fd_buf_cap);
    if (actual > 0 && (size_t)actual + sizeof(struct proc_fdinfo) >= state->fd_buf_cap &&
        state->fd_buf_cap < MAX_PID_FD_BUFFER_BYTES) {
      int needed = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
      if (needed <= 0) continue;
      size_t raw_bytes = (size_t)needed;
      if (raw_bytes > MAX_PID_FD_BUFFER_BYTES) continue;
      size_t target_bytes = raw_bytes + 16U * sizeof(struct proc_fdinfo);
      if (target_bytes > MAX_PID_FD_BUFFER_BYTES) target_bytes = MAX_PID_FD_BUFFER_BYTES;
      if (target_bytes > state->fd_buf_cap) {
        struct proc_fdinfo *grown = realloc(state->fd_buf, target_bytes);
        if (grown == NULL) continue;
        state->fd_buf = grown;
        state->fd_buf_cap = target_bytes;
      }
      actual = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, state->fd_buf, (int)state->fd_buf_cap);
    }
    if (actual <= 0) continue;
    size_t fd_count = (size_t)actual / sizeof(struct proc_fdinfo);
    for (size_t j = 0; j < fd_count; j += 1) {
      if (state->fd_buf[j].proc_fdtype == PROX_FDTYPE_SOCKET) {
        struct socket_fdinfo sinfo;
        int sret = proc_pidfdinfo(
            pid, state->fd_buf[j].proc_fd, PROC_PIDFDSOCKETINFO, &sinfo, (int)sizeof sinfo);
        if (sret == (int)sizeof sinfo &&
            (sinfo.psi.soi_family == AF_INET || sinfo.psi.soi_family == AF_INET6)) {
          out->network_sockets += 1;
        }
      } else if (
          (state->fd_buf[j].proc_fd == 1 || state->fd_buf[j].proc_fd == 2) &&
          state->fd_buf[j].proc_fdtype == PROX_FDTYPE_VNODE) {
        struct vnode_fdinfowithpath vinfo;
        int vret = proc_pidfdinfo(
            pid, state->fd_buf[j].proc_fd, PROC_PIDFDVNODEPATHINFO, &vinfo, (int)sizeof vinfo);
        if (vret == (int)sizeof vinfo) {
          if (state->output_files == NULL) {
            state->output_files = malloc(MAX_INSPECTED_OUTPUT_FILES * sizeof(InspectedOutputFile));
          }
          if (state->output_files != NULL) {
            record_output_file(state->output_files, &file_count, &vinfo);
          }
        }
      }
    }
  }

  napi_value result = NULL;
  napi_value processes_array = NULL;
  napi_value files_array = NULL;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_array_with_length(env, selection.count, &processes_array) != napi_ok ||
      napi_create_array_with_length(env, file_count, &files_array) != napi_ok) {
    free(items_heap);
    return reject(env, "Node-API call failed while creating process family inspection");
  }

  for (size_t i = 0; i < selection.count; i += 1) {
    const InspectedProcess *item = &items[i];
    char birth[48];
    snprintf(birth, sizeof birth, "%lld.%06d", (long long)item->birth_sec, item->birth_usec);
    napi_value obj = NULL;
    napi_value v_pid = NULL;
    napi_value v_parent = NULL;
    napi_value v_group = NULL;
    napi_value v_birth = NULL;
    napi_value v_name = NULL;
    napi_value v_cpu = NULL;
    napi_value v_read = NULL;
    napi_value v_write = NULL;
    napi_value v_sockets = NULL;
    if (napi_create_object(env, &obj) != napi_ok ||
        napi_create_int32(env, item->pid, &v_pid) != napi_ok ||
        napi_create_int32(env, item->parent, &v_parent) != napi_ok ||
        napi_create_int32(env, item->group, &v_group) != napi_ok ||
        napi_create_string_utf8(env, birth, NAPI_AUTO_LENGTH, &v_birth) != napi_ok ||
        napi_create_string_utf8(env, item->name, NAPI_AUTO_LENGTH, &v_name) != napi_ok ||
        napi_create_double(env, item->cpu_ns, &v_cpu) != napi_ok ||
        napi_create_double(env, item->read_bytes, &v_read) != napi_ok ||
        napi_create_double(env, item->write_bytes, &v_write) != napi_ok ||
        napi_create_uint32(env, item->network_sockets, &v_sockets) != napi_ok ||
        napi_set_named_property(env, obj, "pid", v_pid) != napi_ok ||
        napi_set_named_property(env, obj, "parent", v_parent) != napi_ok ||
        napi_set_named_property(env, obj, "group", v_group) != napi_ok ||
        napi_set_named_property(env, obj, "birth", v_birth) != napi_ok ||
        napi_set_named_property(env, obj, "name", v_name) != napi_ok ||
        napi_set_named_property(env, obj, "cpuNs", v_cpu) != napi_ok ||
        napi_set_named_property(env, obj, "readBytes", v_read) != napi_ok ||
        napi_set_named_property(env, obj, "writeBytes", v_write) != napi_ok ||
        napi_set_named_property(env, obj, "networkSockets", v_sockets) != napi_ok ||
        napi_set_element(env, processes_array, (uint32_t)i, obj) != napi_ok) {
      free(items_heap);
      return reject(env, "Node-API call failed while populating process family inspection");
    }
  }

  for (size_t i = 0; i < file_count; i += 1) {
    const InspectedOutputFile *file = &state->output_files[i];
    char dev_str[32];
    char ino_str[32];
    char mtime_str[32];
    snprintf(dev_str, sizeof dev_str, "%llu", (unsigned long long)file->dev);
    snprintf(ino_str, sizeof ino_str, "%llu", (unsigned long long)file->ino);
    if (!format_sec_nsec_ns(file->mtime_sec, file->mtime_nsec, mtime_str, sizeof mtime_str)) {
      snprintf(mtime_str, sizeof mtime_str, "0");
    }
    napi_value obj = NULL;
    napi_value v_path = NULL;
    napi_value v_dev = NULL;
    napi_value v_ino = NULL;
    napi_value v_size = NULL;
    napi_value v_mtime = NULL;
    if (napi_create_object(env, &obj) != napi_ok ||
        napi_create_string_utf8(env, file->path, NAPI_AUTO_LENGTH, &v_path) != napi_ok ||
        napi_create_string_utf8(env, dev_str, NAPI_AUTO_LENGTH, &v_dev) != napi_ok ||
        napi_create_string_utf8(env, ino_str, NAPI_AUTO_LENGTH, &v_ino) != napi_ok ||
        napi_create_double(env, (double)file->size, &v_size) != napi_ok ||
        napi_create_string_utf8(env, mtime_str, NAPI_AUTO_LENGTH, &v_mtime) != napi_ok ||
        napi_set_named_property(env, obj, "path", v_path) != napi_ok ||
        napi_set_named_property(env, obj, "dev", v_dev) != napi_ok ||
        napi_set_named_property(env, obj, "ino", v_ino) != napi_ok ||
        napi_set_named_property(env, obj, "size", v_size) != napi_ok ||
        napi_set_named_property(env, obj, "mtimeNs", v_mtime) != napi_ok ||
        napi_set_element(env, files_array, (uint32_t)i, obj) != napi_ok) {
      free(items_heap);
      return reject(env, "Node-API call failed while populating output file inspection");
    }
  }

  free(items_heap);

  REQUIRE(napi_set_named_property(env, result, "processes", processes_array));
  REQUIRE(napi_set_named_property(env, result, "outputFiles", files_array));
  return result;
}
