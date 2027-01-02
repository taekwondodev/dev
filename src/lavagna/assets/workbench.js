(() => {
  "use strict";

  // Note tags: ids are the JSON contract; labels are UI copy.
  const TAGS = [
    { id: "fix", label: "Fix" },
    { id: "question", label: "Question" },
    { id: "remove", label: "Remove" },
    { id: "drift", label: "Off scope" },
  ];

  const SEND_LABEL = {
    approve: "Approve & send",
    changes: "Request changes & send",
    comment: "Send comments",
  };

  const RISK_LABEL = {
    "critical-path": "Critical path",
    dependency: "Dependencies",
    security: "Security",
    persistence: "Data / schema",
    contract: "Public API",
  };

  const RISK_TITLE = {
    "critical-path": "Listed under critical_paths in docs/agents/review-rules.json",
  };
  const RISK_TITLE_BUILTIN = "Flagged by a built-in check on the file path";

  const STATUS_LABEL = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed" };

  const SEVERITY_LABEL = {
    hard: "Must fix",
    spec: "Spec gap",
    high: "High",
    error: "Error",
    act_on: "Should fix",
    consider: "Consider",
    smell: "Smell",
  };

  const FINDING_ACTIONS = [
    ["fix", "Fix", "Ask the agent to fix this"],
    ["waive", "Waive", "Accept it as it is"],
    ["defer", "Defer", "Handle it later"],
    ["dismiss", "Dismiss", "Not a real problem"],
  ];

  const state = {
    token: "",
    payload: null,
    activeTab: "diff",
    diffMode: "unified", // unified | split
    sidebarOpen: true,
    fileFilter: "",
    fileFacet: "all", // all | critical | commented | findings
    activeFileIdx: 0,
    activeDocIdx: 0,
    activeVisualIdx: 0,
    activeVisualGroupIdx: 0,
    visualGroupActiveIdx: {}, // groupId -> active index within that group
    visualMode: "single", // single | side-by-side | slider
    visualBg: "checker", // checker | light | dark
    visualViewport: "auto", // auto | 390 | 768 | 1280
    htmlPinMode: false,
    sliderPos: 50,
    collapsedFiles: new Set(),
    verdict: "approve",
    verdictTouched: false,
    diffComments: [], // {id, path, side, startLine, endLine, tag, comment}
    diffCommentsVersion: 0,
    docComments: [], // {id, file, startLine, endLine, quote, tag, comment}
    choices: {},
    visualPins: [], // {id, target, x, y, tag, comment, crop}
    benchComments: [], // {id, metric, case, run, tag, comment}
    pick: "",
    picks: {}, // groupId -> visual.path (used when visuals have 2+ groups)
    findingDecisions: {}, // id -> {decision, note}
    acStatus: {}, // id -> pass|fail|na
    diffFilesByPath: new Map(), // path -> DiffFile
    checklistFindings: [], // findings Changes cannot show inline
    composer: null, // {path, side, startLine, endLine, tag, text}
    docComposer: null, // {file, startLine, endLine, quote, tag, text}
    pinComposer: null, // {target, visualID, x, y, tag, text, imgSrc}
    benchComposer: null, // {metric, case, run, tag, text}
    benchMetricIdx: 0,
    benchBaseline: "",
    benchCompare: "",
    benchCaseFilter: "", // flipped | failed | all
    selPopover: null,
    cancelArmed: false,
    acInitial: {}, // AC statuses that came with the review
    pendingCrops: [],
    submitting: false,
    done: false,
    nextID: 1,
  };

  const $ = (id) => document.getElementById(id);

  function plural(n, one, many) {
    return n + " " + (n === 1 ? one : many);
  }

  // Default dark Rex palette used when opened outside Rex without window.__lavagnaRexTheme.
  const DEFAULT_REX_THEME = {
    fg: "#e6edf3",
    bg: "#14161c",
    isDark: true,
    ansi: {
      red: "#f7768e",
      green: "#9ece6a",
      yellow: "#e0af68",
      blue: "#7aa2f7",
      magenta: "#bb9af7",
      cyan: "#7dcfff",
    },
  };

  function parseHexColor(raw) {
    if (typeof raw !== "string") return null;
    const s = raw.trim();
    const short = /^#([0-9a-f]{3})$/i.exec(s);
    if (short) {
      const h = short[1];
      return [
        parseInt(h[0] + h[0], 16),
        parseInt(h[1] + h[1], 16),
        parseInt(h[2] + h[2], 16),
      ];
    }
    const full = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
    if (full) {
      const h = full[1];
      return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
      ];
    }
    return null;
  }

  function clampByte(n) {
    return Math.max(0, Math.min(255, Math.round(n)));
  }

  function rgbToHex(rgb) {
    return (
      "#" +
      clampByte(rgb[0]).toString(16).padStart(2, "0") +
      clampByte(rgb[1]).toString(16).padStart(2, "0") +
      clampByte(rgb[2]).toString(16).padStart(2, "0")
    );
  }

  function normalizeHex(raw, fallback) {
    const parsed = parseHexColor(raw);
    if (parsed) return rgbToHex(parsed);
    const fb = parseHexColor(fallback);
    return fb ? rgbToHex(fb) : "#000000";
  }

  function srgbToLinear(channel) {
    const c = Math.max(0, Math.min(1, channel / 255));
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function linearToSrgb(channel) {
    const c = Math.max(0, Math.min(1, channel));
    const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return clampByte(s * 255);
  }

  function relativeLuminance(hex) {
    const rgb = parseHexColor(hex) || [0, 0, 0];
    return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
  }

  function contrastRatio(fgHex, bgHex) {
    const l1 = relativeLuminance(fgHex);
    const l2 = relativeLuminance(bgHex);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function mixLinear(hexA, hexB, t) {
    const a = parseHexColor(hexA) || [0, 0, 0];
    const b = parseHexColor(hexB) || [0, 0, 0];
    const k = Math.max(0, Math.min(1, t));
    return rgbToHex([
      linearToSrgb(srgbToLinear(a[0]) * (1 - k) + srgbToLinear(b[0]) * k),
      linearToSrgb(srgbToLinear(a[1]) * (1 - k) + srgbToLinear(b[1]) * k),
      linearToSrgb(srgbToLinear(a[2]) * (1 - k) + srgbToLinear(b[2]) * k),
    ]);
  }

  function minContrast(fgHex, backgrounds) {
    let best = Infinity;
    for (let i = 0; i < backgrounds.length; i++) {
      const r = contrastRatio(fgHex, backgrounds[i]);
      if (r < best) best = r;
    }
    return best;
  }

  function ensureContrast(colorHex, backgrounds, minRatio, towardHex) {
    if (minContrast(colorHex, backgrounds) >= minRatio) return colorHex;
    const prefMin = minContrast(towardHex, backgrounds);
    const blackMin = minContrast("#000000", backgrounds);
    const whiteMin = minContrast("#ffffff", backgrounds);
    const target = prefMin >= 4.5 ? towardHex : (whiteMin >= blackMin ? "#ffffff" : "#000000");
    if (minContrast(target, backgrounds) < minRatio) {
      return whiteMin >= blackMin ? "#ffffff" : "#000000";
    }
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 16; i++) {
      const mid = (lo + hi) / 2;
      if (minContrast(mixLinear(colorHex, target, mid), backgrounds) >= minRatio) hi = mid;
      else lo = mid;
    }
    return mixLinear(colorHex, target, hi);
  }

  function pickOnColor(bgHex, darkCandidate, lightCandidate) {
    const darkRatio = contrastRatio(darkCandidate, bgHex);
    const lightRatio = contrastRatio(lightCandidate, bgHex);
    const chosen = lightRatio >= darkRatio ? lightCandidate : darkCandidate;
    if (contrastRatio(chosen, bgHex) >= 4.5) return chosen;
    const extreme = contrastRatio("#ffffff", bgHex) >= contrastRatio("#000000", bgHex) ? "#ffffff" : "#000000";
    return ensureContrast(chosen, [bgHex], 4.5, extreme);
  }

  function deriveLavagnaTokens(theme) {
    const bg = normalizeHex(theme.bg, DEFAULT_REX_THEME.bg);
    const rawFg = normalizeHex(theme.fg, DEFAULT_REX_THEME.fg);
    const isDark = Boolean(theme.isDark);
    const ansi = theme.ansi || {};
    const red = normalizeHex(ansi.red, DEFAULT_REX_THEME.ansi.red);
    const green = normalizeHex(ansi.green, DEFAULT_REX_THEME.ansi.green);
    const yellow = normalizeHex(ansi.yellow, DEFAULT_REX_THEME.ansi.yellow);
    const blue = normalizeHex(ansi.blue, DEFAULT_REX_THEME.ansi.blue);
    const magenta = normalizeHex(ansi.magenta, DEFAULT_REX_THEME.ansi.magenta);
    const cyan = normalizeHex(ansi.cyan, DEFAULT_REX_THEME.ansi.cyan);

    const extremeInk = isDark ? "#ffffff" : "#000000";
    const bgLum = relativeLuminance(bg);

    const surface = isDark
      ? mixLinear(bg, rawFg, 0.035)
      : (bgLum > 0.9 ? mixLinear(bg, rawFg, 0.02) : mixLinear(bg, "#ffffff", 0.45));
    const surface2 = isDark
      ? mixLinear(bg, rawFg, 0.06)
      : (bgLum > 0.9 ? mixLinear(bg, rawFg, 0.04) : mixLinear(bg, rawFg, 0.035));
    const surfaceHover = isDark
      ? mixLinear(bg, rawFg, 0.095)
      : (bgLum > 0.9 ? mixLinear(bg, rawFg, 0.075) : mixLinear(bg, rawFg, 0.07));

    const line = mixLinear(bg, rawFg, isDark ? 0.14 : 0.12);
    const lineSoft = mixLinear(bg, rawFg, isDark ? 0.085 : 0.075);
    const lineStrong = mixLinear(bg, rawFg, isDark ? 0.3 : 0.28);

    const baseBgs = [bg, surface, surface2];
    const ink = ensureContrast(rawFg, baseBgs, 4.5, extremeInk);
    const muted = ensureContrast(mixLinear(bg, rawFg, isDark ? 0.62 : 0.58), baseBgs, 4.5, extremeInk);

    const accentSoft = mixLinear(surface, blue, isDark ? 0.14 : 0.1);
    const accent = ensureContrast(blue, [bg, surface, surface2, accentSoft], 4.5, extremeInk);
    const accentHover = mixLinear(accent, isDark ? "#ffffff" : "#000000", 0.16);
    const onAccent = pickOnColor(accent, bg, rawFg);

    const warnSoft = mixLinear(surface, yellow, isDark ? 0.12 : 0.1);
    const warn = ensureContrast(yellow, [bg, surface, surface2, warnSoft], 4.5, extremeInk);
    const warnLine = mixLinear(surface, yellow, isDark ? 0.58 : 0.52);
    const warnFill = isDark ? yellow : ensureContrast(yellow, [surface, "#ffffff"], 2.4, "#000000");
    const onWarn = pickOnColor(warnFill, isDark ? bg : "#171717", "#ffffff");

    const dangerSoft = mixLinear(surface, red, isDark ? 0.14 : 0.1);
    const danger = ensureContrast(red, [bg, surface, surface2, dangerSoft], 4.5, extremeInk);
    const onDanger = pickOnColor(danger, isDark ? bg : "#171717", "#ffffff");

    const addBg = mixLinear(surface, green, isDark ? 0.11 : 0.1);
    const addGutter = mixLinear(surface, green, isDark ? 0.18 : 0.17);
    const addInk = ensureContrast(green, [bg, surface, addBg, addGutter], 4.5, extremeInk);

    const delBg = mixLinear(surface, red, isDark ? 0.11 : 0.1);
    const delGutter = mixLinear(surface, red, isDark ? 0.18 : 0.17);
    const delInk = ensureContrast(red, [bg, surface, delBg, delGutter], 4.5, extremeInk);

    const hunkBg = mixLinear(surface, rawFg, isDark ? 0.045 : 0.04);
    const hunkInk = ensureContrast(muted, [hunkBg], 4.5, extremeInk);

    const selectBg = mixLinear(surface, blue, isDark ? 0.18 : 0.13);

    const codeBgs = [bg, surface, surface2, addBg, delBg];
    const hlK = ensureContrast(magenta, codeBgs, 4.5, extremeInk);
    const hlS = ensureContrast(cyan, codeBgs, 4.5, extremeInk);
    const hlC = ensureContrast(muted, codeBgs, 4.5, extremeInk);
    const hlN = ensureContrast(yellow, codeBgs, 4.5, extremeInk);
    const hlL = ensureContrast(mixLinear(magenta, blue, 0.4), codeBgs, 4.5, extremeInk);
    const hlF = ensureContrast(blue, codeBgs, 4.5, extremeInk);

    const toastBg = isDark ? mixLinear(bg, rawFg, 0.9) : mixLinear(bg, rawFg, 0.88);
    const toastInk = pickOnColor(toastBg, bg, rawFg);
    const toastAction = ensureContrast(accent, [toastBg], 4.5, isDark ? "#000000" : "#ffffff");

    return {
      "--bg": bg,
      "--surface": surface,
      "--surface-2": surface2,
      "--surface-hover": surfaceHover,
      "--ink": ink,
      "--muted": muted,
      "--line": line,
      "--line-soft": lineSoft,
      "--line-strong": lineStrong,
      "--accent": accent,
      "--accent-hover": accentHover,
      "--accent-soft": accentSoft,
      "--on-accent": onAccent,
      "--warn": warn,
      "--warn-soft": warnSoft,
      "--warn-line": warnLine,
      "--warn-fill": warnFill,
      "--on-warn": onWarn,
      "--danger": danger,
      "--danger-soft": dangerSoft,
      "--on-danger": onDanger,
      "--add-bg": addBg,
      "--add-gutter": addGutter,
      "--add-ink": addInk,
      "--del-bg": delBg,
      "--del-gutter": delGutter,
      "--del-ink": delInk,
      "--hunk-bg": hunkBg,
      "--hunk-ink": hunkInk,
      "--select-bg": selectBg,
      "--hl-k": hlK,
      "--hl-s": hlS,
      "--hl-c": hlC,
      "--hl-n": hlN,
      "--hl-l": hlL,
      "--hl-f": hlF,
      "--toast-bg": toastBg,
      "--toast-ink": toastInk,
      "--toast-action": toastAction,
    };
  }

  function resolveRexTheme() {
    const injected = window.__lavagnaRexTheme;
    if (injected && typeof injected === "object" && parseHexColor(injected.bg) && parseHexColor(injected.fg)) {
      const bg = normalizeHex(injected.bg, DEFAULT_REX_THEME.bg);
      const isDark = typeof injected.isDark === "boolean" ? injected.isDark : relativeLuminance(bg) < 0.5;
      return {
        fg: normalizeHex(injected.fg, DEFAULT_REX_THEME.fg),
        bg,
        isDark,
        ansi: { ...DEFAULT_REX_THEME.ansi, ...(injected.ansi || {}) },
      };
    }
    const cs = getComputedStyle(document.documentElement);
    const readVar = (name, fb) => {
      const val = cs.getPropertyValue(name).trim();
      return parseHexColor(val) ? normalizeHex(val, fb) : fb;
    };
    const bg = readVar("--rex-bg", DEFAULT_REX_THEME.bg);
    const fg = readVar("--rex-fg", DEFAULT_REX_THEME.fg);
    return {
      fg,
      bg,
      isDark: relativeLuminance(bg) < 0.5,
      ansi: {
        red: readVar("--rex-red", DEFAULT_REX_THEME.ansi.red),
        green: readVar("--rex-green", DEFAULT_REX_THEME.ansi.green),
        yellow: readVar("--rex-yellow", DEFAULT_REX_THEME.ansi.yellow),
        blue: readVar("--rex-blue", DEFAULT_REX_THEME.ansi.blue),
        magenta: readVar("--rex-magenta", DEFAULT_REX_THEME.ansi.magenta),
        cyan: readVar("--rex-cyan", DEFAULT_REX_THEME.ansi.cyan),
      },
    };
  }

  // Theme tracks the live Rex terminal palette injected at document_start.
  function initTheme() {
    const theme = resolveRexTheme();
    const tokens = deriveLavagnaTokens(theme);
    const root = document.documentElement;
    root.dataset.theme = theme.isDark ? "dark" : "light";
    root.style.colorScheme = theme.isDark ? "dark" : "light";
    for (const [key, value] of Object.entries(tokens)) {
      root.style.setProperty(key, value);
    }
  }

  let toastTimer = null;
  // Pending Undo actions, newest last. An informational toast never drops
  // them: Undo stays available until the toast times out.
  const undoStack = [];
  // Feedback for keyboard actions appears without motion.
  let lastInput = "pointer";

  function showToast(msg, undo) {
    if (typeof undo === "function") undoStack.push({ msg, undo });
    const toast = $("toast");
    $("toast-text").textContent = msg;
    $("toast-action").hidden = undoStack.length === 0;
    if (toast.hidden) toast.classList.toggle("instant", lastInput === "key");
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, undoStack.length ? 5000 : 2400);
  }

  function hideToast() {
    clearTimeout(toastTimer);
    $("toast").hidden = true;
    undoStack.length = 0;
  }

  function undoLast() {
    const entry = undoStack.pop();
    if (!entry) { hideToast(); return; }
    entry.undo();
    const next = undoStack[undoStack.length - 1];
    if (next) showToast(next.msg);
    else hideToast();
  }

  function escHTML(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "html") node.innerHTML = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(node.dataset, v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of Array.isArray(children) ? children : [children]) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  function kbd(...keys) {
    return el("span", { class: "kbd", "aria-hidden": "true" }, keys.map((k) => el("kbd", { text: k })));
  }

  function emptyState(title, detail, extra) {
    return el("div", { class: "empty-state" }, [
      el("strong", { text: title }),
      detail && el("span", { text: detail }),
      extra || null,
    ]);
  }

  async function boot() {
    initTheme();
    bindGlobalUI();
    try {
      const resp = await fetch("data", { credentials: "same-origin" });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const data = await resp.json();
      state.token = data.token;
      state.payload = data.payload;
      if (state.payload.title) document.title = state.payload.title + " — lavagna";

      for (const ac of state.payload.acs || []) {
        if (ac.status) state.acStatus[ac.id] = ac.status;
      }
      // Statuses loaded with the review are not the reader's work yet.
      state.acInitial = { ...state.acStatus };
      state.diffFilesByPath = new Map();
      for (const f of state.payload.diff?.files || []) state.diffFilesByPath.set(f.path, f);
      state.checklistFindings = (state.payload.findings || []).filter((f) => !findingAnchored(f));
      if (state.payload.bench) {
        const b = state.payload.bench;
        const runs = b.runs || [];
        state.benchBaseline = b.baseline || (runs[0]?.id || "");
        state.benchCompare = b.compare || (runs.length > 1 ? runs[runs.length - 1].id : (runs[0]?.id || ""));
        const hasFlipped = (b.cases || []).some((c) => {
          const st = c.status || {};
          return (st[state.benchBaseline] || "") !== (st[state.benchCompare] || "");
        });
        state.benchCaseFilter = hasFlipped ? "flipped" : "all";
      }

      const tabs = availableTabs();
      state.activeTab = tabs[0]?.id || "diff";
      if (activeVisuals().length >= 2 || visualGroups().some((g) => g.items.length >= 2)) {
        state.visualMode = "side-by-side";
      }
      if (window.innerWidth <= 820) state.sidebarOpen = false;

      renderChrome();
      renderChecklist();
      renderWorkspace();
      $("footer").hidden = false;
      updateFooter();
      $("app").dataset.state = "ready";
    } catch (err) {
      $("loading-card").textContent = "Couldn't load the review: " + err.message;
    }
  }

  function availableTabs() {
    const p = state.payload;
    const out = [];
    if (p.diff) out.push({ id: "diff", label: "Changes", count: (p.diff.files || []).length });
    if (p.docs && p.docs.length) out.push({ id: "docs", label: p.docs.length === 1 ? "Document" : "Documents", count: p.docs.length });
    if (p.visuals && p.visuals.length) out.push({ id: "visuals", label: "Visuals", count: p.visuals.length });
    if (p.bench && (p.bench.metrics || []).length) out.push({ id: "bench", label: "Benchmarks", count: p.bench.metrics.length });
    return out;
  }

  function renderChrome() {
    const p = state.payload;
    const titleEl = $("brand-title");
    if (p.titleExplicit && p.title) {
      titleEl.textContent = p.title;
      titleEl.title = p.title;
      titleEl.hidden = false;
    } else {
      titleEl.textContent = "";
      titleEl.hidden = true;
    }

    const meta = [];
    if (p.repo) meta.push(p.repo);
    if (p.branch) meta.push(p.branch);
    const metaEl = $("brand-meta");
    metaEl.textContent = meta.join(" · ");
    if (p.range) metaEl.title = p.range;
    else metaEl.removeAttribute("title");

    const tabs = availableTabs();
    const nav = $("tabs");
    nav.innerHTML = "";
    if (tabs.length > 1) {
      nav.hidden = false;
      tabs.forEach((t, idx) => {
        const on = state.activeTab === t.id;
        nav.appendChild(el("button", {
          type: "button",
          class: on ? "on" : "",
          "aria-pressed": String(on),
          dataset: { tab: t.id },
          onclick: () => switchTab(t.id),
          title: t.label + " (" + (idx + 1) + ")",
        }, [
          t.label,
          el("span", { class: "count", text: String(t.count) }),
          kbd(String(idx + 1)),
        ]));
      });
    } else {
      nav.hidden = true;
    }
  }

  function switchTab(id) {
    if (state.activeTab === id) return;
    state.activeTab = id;
    const nav = $("tabs");
    if (nav && nav.children.length) {
      nav.querySelectorAll("button[data-tab]").forEach((b) => {
        const on = b.dataset.tab === id;
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", String(on));
      });
    } else {
      renderChrome();
    }
    renderWorkspace();
    updateFooter();
  }

  // ---------- Checklist ----------

  function diffFileByPath(path) {
    const clean = String(path || "").replace(/^\.\//, "");
    return state.diffFilesByPath.get(clean) || null;
  }

  // A finding is anchored when Changes shows it inline: its file renders hunks
  // and, for a line finding, that line is one of the new-side rows.
  function findingAnchored(f) {
    const file = f.path ? diffFileByPath(f.path) : null;
    if (!file || file.binary || file.truncated || !(file.hunks || []).length) return false;
    if (!f.line) return true;
    const hunks = file.hunks;
    let lo = 0;
    let hi = hunks.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((hunks[mid].newStart || 0) <= f.line) {
        hit = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (hit < 0) return false;
    const lines = hunks[hit].lines || [];
    for (let i = 0; i < lines.length; i++) {
      const nl = lines[i].newLine;
      if (nl === f.line) return true;
      if (nl > f.line) return false;
    }
    return false;
  }

  function checklistHasContent() {
    return Boolean(
      (state.payload.acs || []).length ||
      state.checklistFindings.length
    );
  }

  // Criteria and findings still waiting for the reader's decision.
  function checklistRemaining() {
    const acs = (state.payload.acs || []).filter((ac) => !state.acStatus[ac.id]).length;
    const findings = state.checklistFindings.filter((f) => !state.findingDecisions[f.id]?.decision).length;
    return acs + findings;
  }

  function updateChecklistLabel() {
    if ($("checklist-toggle").hidden) return;
    const n = checklistRemaining();
    const text = n > 0 ? "Checklist · " + n + " to check" : "Checklist";
    const label = $("checklist-toggle-label");
    if (label.textContent !== text) label.textContent = text;
  }

  function renderChecklist() {
    const has = checklistHasContent();
    $("checklist-toggle").hidden = !has;
    if (!has) {
      $("checklist-drawer").hidden = true;
      return;
    }
    updateChecklistLabel();
    renderChecklistDrawer();
  }

  function toggleDrawer(instant) {
    const drawer = $("checklist-drawer");
    if ($("checklist-toggle").hidden) return;
    const open = drawer.hidden;
    drawer.classList.toggle("instant", Boolean(instant));
    drawer.hidden = !open;
    $("checklist-toggle").setAttribute("aria-expanded", String(open));
  }

  // The Checklist holds only what the reader must check: criteria and findings
  // that Changes cannot show inline.
  function renderChecklistDrawer() {
    const p = state.payload;
    const drawer = $("checklist-drawer");
    drawer.innerHTML = "";

    if (p.acs && p.acs.length) {
      const acList = el("div", { class: "ac-list" });
      p.acs.forEach((ac) => {
        const cur = state.acStatus[ac.id] || "";
        const seg = el("div", { class: "mini-seg" }, [["pass", "Pass"], ["fail", "Fail"], ["na", "N/A"]].map(([val, lbl]) =>
          el("button", {
            type: "button",
            class: "mini-pill" + (cur === val ? " on" : ""),
            "aria-pressed": String(cur === val),
            dataset: { value: val },
            text: lbl,
            onclick: () => {
              if (state.acStatus[ac.id] === val) delete state.acStatus[ac.id];
              else state.acStatus[ac.id] = val;
              const next = state.acStatus[ac.id] || "";
              if (next === "fail") autoSuggestChanges();
              seg.querySelectorAll(".mini-pill").forEach((b) => {
                const on = b.dataset.value === next;
                b.classList.toggle("on", on);
                b.setAttribute("aria-pressed", String(on));
              });
              updateFooter();
            },
          })
        ));
        acList.appendChild(el("div", { class: "ac-row", dataset: { ac: ac.id } }, [
          el("div", {}, [el("span", { class: "ac-id", text: ac.id }), ac.text]),
          seg,
        ]));
      });
      drawer.appendChild(el("div", { class: "drawer-card" }, [
        el("h3", { text: "Acceptance criteria (" + p.acs.length + ")" }),
        el("p", { class: "card-sub", text: "Mark each criterion the change meets or misses." }),
        acList,
      ]));
    }

    if (state.checklistFindings.length) {
      const deck = el("div", { class: "finding-deck" });
      state.checklistFindings.forEach((f) => deck.appendChild(renderFindingCard(f, true)));
      drawer.appendChild(el("div", { class: "drawer-card" }, [
        el("h3", { text: "Findings (" + state.checklistFindings.length + ")" }),
        el("p", { class: "card-sub", text: "Issues an automated review raised outside the changed lines. Decide what the agent should do with each." }),
        deck,
      ]));
    }
  }

  function renderFindingCard(f, compact) {
    const dec = state.findingDecisions[f.id] || { decision: "", note: "" };
    const sev = f.severity || "act_on";
    const card = el("div", { class: "finding-card sev-" + sev, dataset: { finding: f.id } });
    const head = el("div", { class: "finding-head" }, [
      el("span", { class: "sev-pill", text: SEVERITY_LABEL[sev] || sev.replace(/_/g, " ") }),
      el("strong", { text: f.id }),
      el("span", { text: f.title }),
    ]);
    if (compact && f.path) {
      const loc = f.path + (f.line ? ":" + f.line : "");
      head.appendChild(diffFileByPath(f.path)
        ? el("button", { type: "button", class: "mini-pill", title: "Show in Changes", text: loc, onclick: () => jumpToFile(f.path) })
        : el("span", { class: "finding-loc", title: "This file is not in the diff", text: loc }));
    }
    card.appendChild(head);
    if (f.detail) card.appendChild(el("p", { class: "finding-detail", text: f.detail }));

    const actions = el("div", { class: "finding-actions" });
    FINDING_ACTIONS.forEach(([val, lbl, tip]) => {
      actions.appendChild(el("button", {
        type: "button",
        class: "mini-pill" + (dec.decision === val ? " on" : ""),
        "aria-pressed": String(dec.decision === val),
        dataset: { value: val },
        title: tip,
        text: lbl,
        onclick: () => {
          const latest = state.findingDecisions[f.id] || { decision: "", note: "" };
          if (latest.decision === val) {
            delete state.findingDecisions[f.id];
          } else {
            state.findingDecisions[f.id] = { decision: val, note: latest.note || "" };
            if (val === "fix") autoSuggestChanges();
          }
          syncFindingDecisionUI(f.id);
          updateFooter();
        },
      }));
    });
    actions.appendChild(el("input", {
      type: "text",
      class: "finding-note",
      placeholder: "Note (optional)",
      "aria-label": "Note on " + f.id,
      value: dec.note || "",
      oninput: (e) => {
        const cur = state.findingDecisions[f.id] || { decision: "fix", note: "" };
        cur.note = e.target.value;
        state.findingDecisions[f.id] = cur;
        syncFindingNoteUI(f.id, cur.note, e.target);
        updateFooter();
      },
    }));
    card.appendChild(actions);
    return card;
  }

  function syncFindingDecisionUI(id) {
    const dec = state.findingDecisions[id] || { decision: "", note: "" };
    document.querySelectorAll('.finding-card[data-finding="' + CSS.escape(id) + '"]').forEach((card) => {
      card.querySelectorAll(".finding-actions .mini-pill").forEach((btn) => {
        const on = btn.dataset.value === dec.decision;
        btn.classList.toggle("on", on);
        btn.setAttribute("aria-pressed", String(on));
      });
    });
    syncFindingNoteUI(id, dec.note || "", null);
  }

  function syncFindingNoteUI(id, note, source) {
    document.querySelectorAll('.finding-card[data-finding="' + CSS.escape(id) + '"] .finding-note').forEach((inp) => {
      if (inp !== source && inp.value !== note) inp.value = note;
    });
  }

  // ---------- Workspace ----------

  const tabPanes = new Map();
  let diffView = null;
  let docsView = null;
  let visualsView = null;
  let benchView = null;

  function activeTabKey() {
    if (state.activeTab === "diff" && state.payload.diff) return "diff";
    if (state.activeTab === "docs" && state.payload.docs && state.payload.docs.length) return "docs";
    if (state.activeTab === "visuals" && state.payload.visuals && state.payload.visuals.length) return "visuals";
    if (state.activeTab === "bench" && state.payload.bench && (state.payload.bench.metrics || []).length) return "bench";
    return "empty";
  }

  function syncSidebarDOM(sidebar, btn, label) {
    if (sidebar) sidebar.classList.toggle("collapsed", !state.sidebarOpen);
    if (btn) {
      btn.title = (state.sidebarOpen ? "Hide " : "Show ") + label + " (f)";
      const textNode = btn.firstChild;
      if (textNode && textNode.nodeType === 3) textNode.nodeValue = (state.sidebarOpen ? "Hide " : "Show ") + label;
    }
  }

  function renderWorkspace() {
    hideSelectionPopover();
    const ws = $("workspace");
    const loading = $("loading-card");
    if (loading) loading.remove();

    const key = activeTabKey();
    tabPanes.forEach((pane, k) => {
      const inactive = k !== key;
      pane.classList.toggle("tab-inactive", inactive);
      pane.inert = inactive;
      if (inactive) pane.setAttribute("aria-hidden", "true");
      else pane.removeAttribute("aria-hidden");
    });

    let pane = tabPanes.get(key);
    if (!pane) {
      pane = el("div", { class: "tab-pane", dataset: { tabPane: key } });
      tabPanes.set(key, pane);
      ws.appendChild(pane);
      if (key === "diff") renderDiffView(pane);
      else if (key === "docs") renderDocsView(pane);
      else if (key === "visuals") renderVisualsView(pane);
      else if (key === "bench") renderBenchView(pane);
      else pane.appendChild(emptyState("Nothing to show here", "This review has no content in this view. You can still send or cancel it."));
    } else {
      pane.classList.remove("tab-inactive");
      pane.inert = false;
      pane.removeAttribute("aria-hidden");
      if (key === "diff" && diffView) {
        syncSidebarDOM($("diff-sidebar"), diffView.sideToggleBtn, "files");
        syncDiffAnnotations();
        if (state.composer) {
          const rec = diffView.cards.get(state.composer.path);
          if (rec) focusComposer(rec.composerRow || rec.body);
        }
      } else if (key === "docs") {
        if (!docsView) {
          renderDocsView(pane);
        } else {
          syncSidebarDOM(docsView.sidebar, docsView.sideToggleBtn, "contents");
          if (docsView.docIdx !== state.activeDocIdx) activateDoc(state.activeDocIdx);
          else syncDocAnnotations();
          if (state.docComposer) focusComposer(docsView.body);
        }
      } else if (key === "visuals" && visualsView) {
        syncSidebarDOM(visualsView.sidebar, visualsView.sideToggleBtn, "list");
        syncVisualsStageIfNeeded();
        syncVisualsAnnotations();
        focusVisualComposer();
      } else if (key === "bench" && benchView) {
        syncBenchView();
        focusBenchComposer();
      }
    }
    // Any view change (mode, document, sidebar) can change the next step.
    updateHint();
  }

  function syncTabByKind(kind) {
    if (kind === "composer" && diffView) {
      syncDiffAnnotations();
      if (state.fileFacet === "commented") {
        const files = filteredFiles();
        renderFileTree(files);
        syncDiffFilter(files);
      } else {
        syncSidebarNoteCounts();
      }
    } else if (kind === "docComposer" && docsView) {
      syncDocAnnotations();
    } else if (kind === "pinComposer" && visualsView) {
      syncVisualsAnnotations();
    } else if (kind === "benchComposer" && benchView) {
      syncBenchAnnotations();
    }
  }

  // Re-render the current view without losing the reader's scroll position.
  function refreshView() {
    if (state.activeTab === "diff" && diffView) {
      syncDiffAnnotations();
      if (state.fileFacet === "commented") {
        const files = filteredFiles();
        renderFileTree(files);
        syncDiffFilter(files);
      } else {
        syncSidebarNoteCounts();
      }
      if (state.composer) {
        const rec = diffView.cards.get(state.composer.path);
        if (rec) focusComposer(rec.composerRow || rec.body);
      }
    } else if (state.activeTab === "docs" && docsView) {
      if (docsView.docIdx !== state.activeDocIdx) {
        activateDoc(state.activeDocIdx);
      } else {
        syncDocAnnotations();
      }
      if (state.docComposer) focusComposer(docsView.body);
    } else if (state.activeTab === "visuals" && visualsView) {
      syncVisualsStageIfNeeded();
      syncVisualsAnnotations();
      focusVisualComposer();
    } else if (state.activeTab === "bench" && benchView) {
      syncBenchView();
      focusBenchComposer();
    } else {
      renderWorkspace();
    }
    updateFooter();
  }

  function setSidebarOpen(open) {
    state.sidebarOpen = open;
    if (state.activeTab === "diff" && diffView) {
      syncSidebarDOM($("diff-sidebar"), diffView.sideToggleBtn, "files");
      updateHint();
      return;
    }
    if (state.activeTab === "docs" && docsView) {
      syncSidebarDOM(docsView.sidebar, docsView.sideToggleBtn, "contents");
      updateHint();
      return;
    }
    if (state.activeTab === "visuals" && visualsView) {
      syncSidebarDOM(visualsView.sidebar, visualsView.sideToggleBtn, "list");
      visualsView.hintGen++;
      updateHint();
      return;
    }
    renderWorkspace();
  }

  function sideToggle(label) {
    return el("button", {
      type: "button",
      class: "ghost-btn compact",
      title: (state.sidebarOpen ? "Hide " : "Show ") + label + " (f)",
      onclick: () => setSidebarOpen(!state.sidebarOpen),
    }, [(state.sidebarOpen ? "Hide " : "Show ") + label, kbd("f")]);
  }

  function segButtons(current, items, onPick, extraClass) {
    return el("div", { class: "seg" + (extraClass ? " " + extraClass : "") }, items.filter(Boolean).map(([id, label, title]) =>
      el("button", {
        type: "button",
        class: current === id ? "on" : "",
        "aria-pressed": String(current === id),
        dataset: { value: id },
        title: title || label,
        text: label,
        onclick: () => onPick(id),
      })
    ));
  }

  function tagRow(current, onPick) {
    const row = el("div", { class: "tag-row" }, [el("span", { class: "tag-row-label", text: "Type:" })]);
    TAGS.forEach((t) => {
      row.appendChild(el("button", {
        type: "button",
        class: "tag-chip" + (current === t.id ? " on" : ""),
        "aria-pressed": String(current === t.id),
        dataset: { tag: t.id },
        text: t.label,
        onclick: () => onPick(t.id),
      }));
    });
    return row;
  }

  function composerBox({ title, subtitle, quote, tag, text, placeholder, onTag, onInput, onSave, onDiscard }) {
    const box = el("div", { class: "composer-box" });
    box.appendChild(el("div", { class: "composer-head" }, [
      el("strong", { text: title }),
      subtitle ? el("span", { text: subtitle }) : null,
    ]));
    if (quote) box.appendChild(el("div", { class: "quote-pill", text: "“" + quote + "”" }));
    box.appendChild(tagRow(tag, onTag));
    const ta = el("textarea", {
      placeholder,
      "aria-label": title,
      oninput: (ev) => onInput(ev.target.value),
      onkeydown: (ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          onDiscard();
        } else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
          ev.preventDefault();
          ev.stopPropagation();
          onSave();
        }
      },
    });
    ta.value = text || "";
    box.appendChild(ta);
    box.appendChild(el("div", { class: "composer-actions" }, [
      el("span", { class: "composer-tip", text: "Ctrl/⌘+Enter to add · Esc to cancel" }),
      el("div", { class: "composer-buttons" }, [
        el("button", { type: "button", class: "ghost-btn compact", text: "Cancel", onclick: onDiscard }),
        el("button", { type: "button", class: "secondary-btn add-note-btn", text: "Add note", onclick: onSave }),
      ]),
    ]));
    return box;
  }

  function noteCard(note, rangeText, onRemove) {
    const tagObj = TAGS.find((t) => t.id === note.tag) || TAGS[0];
    return el("div", { class: "comment-card", dataset: { tag: note.tag } }, [
      el("div", { class: "comment-meta" }, [
        el("span", { class: "comment-tag", text: tagObj.label }),
        rangeText ? el("span", { text: rangeText }) : null,
        el("button", { type: "button", class: "comment-del", text: "Remove", title: "Remove this note (you can undo)", onclick: onRemove }),
      ]),
      note.quote ? el("div", { class: "quote-pill", text: "“" + note.quote + "”" }) : null,
      el("div", { class: "comment-body", text: note.comment }),
    ]);
  }

  const LIST_TO_COMPOSER = { diffComments: "composer", docComments: "docComposer", visualPins: "pinComposer", benchComments: "benchComposer" };

  // Remove a staged note and offer Undo that restores it at the same position.
  function removeWithUndo(listName, item) {
    const list = state[listName];
    const idx = list.indexOf(item);
    if (idx < 0) return;
    list.splice(idx, 1);
    if (listName === "diffComments") state.diffCommentsVersion++;
    const ownerKind = LIST_TO_COMPOSER[listName];
    if (ownerKind) syncTabByKind(ownerKind);
    refreshView();
    showToast("Note removed", () => {
      state[listName].splice(Math.min(idx, state[listName].length), 0, item);
      if (listName === "diffComments") state.diffCommentsVersion++;
      if (ownerKind) syncTabByKind(ownerKind);
      refreshView();
    });
  }

  const COMPOSER_TAB = { composer: "diff", docComposer: "docs", pinComposer: "visuals", benchComposer: "bench" };

  // The open note draft on the current tab, if any.
  function activeComposerKind() {
    return Object.keys(COMPOSER_TAB).find((k) => state[k] && COMPOSER_TAB[k] === state.activeTab) || null;
  }

  // Only one note draft is open at a time. Opening another closes the current
  // one, wherever it is; if it held text, a toast offers Undo.
  function openComposer(kind, draft) {
    let replaced = null;
    const cleared = [];
    for (const k of Object.keys(COMPOSER_TAB)) {
      if (state[k]) {
        if ((state[k].text || "").trim()) replaced = { kind: k, draft: state[k] };
        if (k !== kind) cleared.push(k);
      }
      state[k] = null;
    }
    state[kind] = draft;
    cleared.forEach(syncTabByKind);
    if (replaced) offerDraftUndo(replaced);
  }

  // Undo brings the draft back on its own tab and document, closing (with its
  // own Undo) whatever draft is open by then.
  function offerDraftUndo({ kind, draft }) {
    showToast("Draft discarded", () => {
      if (kind === "docComposer") {
        const idx = (state.payload.docs || []).findIndex((d) => d.path === draft.file);
        if (idx >= 0) state.activeDocIdx = idx;
      } else if (kind === "pinComposer") {
        if (state.visualMode === "slider") state.visualMode = "side-by-side";
        const all = state.payload.visuals || [];
        const hit = all.find((v) => v.path === draft.target);
        if (hit && isGroupedVisuals()) {
          const groups = visualGroups();
          const gIdx = groups.findIndex((g) => g.id === hit.group);
          if (gIdx >= 0) {
            state.activeVisualGroupIdx = gIdx;
            const iIdx = groups[gIdx].items.findIndex((v) => v.path === draft.target);
            if (iIdx >= 0) {
              state.activeVisualIdx = iIdx;
              state.visualGroupActiveIdx[groups[gIdx].id] = iIdx;
            }
          }
        } else {
          const idx = all.findIndex((v) => v.path === draft.target);
          if (idx >= 0) state.activeVisualIdx = idx;
        }
      }
      openComposer(kind, draft);
      const tab = COMPOSER_TAB[kind];
      if (state.activeTab !== tab) switchTab(tab);
      else refreshView();
    });
  }

  // Close an open composer; offer Undo when it held text.
  function discardComposer(kind) {
    const draft = state[kind];
    if (!draft) return;
    state[kind] = null;
    refreshView();
    if ((draft.text || "").trim()) offerDraftUndo({ kind, draft });
  }

  function focusComposer(root) {
    const ta = (root || document).querySelector(".composer-box textarea");
    if (ta && document.activeElement !== ta) {
      ta.focus({ preventScroll: true });
      const n = ta.value.length;
      ta.setSelectionRange(n, n);
    }
    // Keep the draft on screen: a line near the bottom edge would otherwise
    // open its composer below the fold.
    if (ta) ta.closest(".composer-box").scrollIntoView({ block: "nearest" });
  }

  // ---------- Visuals ----------

  function visualGroups() {
    const visuals = state.payload?.visuals || [];
    const groups = [];
    const byId = new Map();
    for (const v of visuals) {
      if (!v.group) continue;
      let g = byId.get(v.group);
      if (!g) {
        g = { id: v.group, items: [] };
        byId.set(v.group, g);
        groups.push(g);
      }
      g.items.push(v);
    }
    return groups.length >= 2 ? groups : [];
  }

  function isGroupedVisuals() {
    return visualGroups().length >= 2;
  }

  function activeVisualGroup() {
    const groups = visualGroups();
    if (!groups.length) return null;
    const idx = Math.max(0, Math.min(groups.length - 1, state.activeVisualGroupIdx));
    return groups[idx];
  }

  function activeVisuals() {
    const g = activeVisualGroup();
    return g ? g.items : (state.payload?.visuals || []);
  }

  function groupSiblings(v) {
    if (!isGroupedVisuals()) return state.payload?.visuals || [];
    const g = visualGroups().find((x) => x.id === v.group);
    return g ? g.items : [v];
  }

  function isVisualPicked(v) {
    return isGroupedVisuals() ? state.picks[v.group] === v.path : state.pick === v.path;
  }

  function renderVisualsView(pane) {
    pane.innerHTML = "";
    const visuals = state.payload.visuals || [];
    const groups = visualGroups();
    const grouped = groups.length >= 2;
    if (grouped && (state.activeVisualGroupIdx < 0 || state.activeVisualGroupIdx >= groups.length)) {
      state.activeVisualGroupIdx = 0;
    }
    const layout = el("div", { class: "split-layout" });

    const sidebar = el("aside", { class: "side-panel padded" + (state.sidebarOpen ? "" : " collapsed"), id: "vis-sidebar" });
    const vListTitle = el("div", { class: "doc-section-title", text: "Visuals (" + activeVisuals().length + ")" });
    const vList = el("div", { class: "stack" });
    const pinList = el("div", { class: "stack" });
    const pinCountTitle = el("div", { class: "doc-section-title", text: "Pinned notes (" + state.visualPins.length + ")" });

    sidebar.appendChild(el("div", {}, [vListTitle, vList]));
    sidebar.appendChild(el("div", {}, [pinCountTitle, pinList]));
    layout.appendChild(sidebar);

    const main = el("div", { class: "main-pane" });

    let forkBar = null;
    let forkTabs = null;
    let forkProgress = null;
    let nextForkBtn = null;
    if (grouped) {
      forkTabs = el("div", { class: "seg vis-fork-tabs", role: "tablist", "aria-label": "Forks" });
      forkProgress = el("span", { class: "vis-fork-progress" });
      nextForkBtn = el("button", {
        type: "button",
        class: "secondary-btn compact vis-next-fork-btn",
        onclick: jumpNextUnpickedFork,
      });
      forkBar = el("div", { class: "vis-fork-bar", id: "vis-fork-bar", role: "region", "aria-label": "Visual forks" }, [
        forkTabs,
        el("div", { class: "vis-fork-right" }, [forkProgress, nextForkBtn]),
      ]);
      main.appendChild(forkBar);
    }

    const sideToggleBtn = sideToggle("list");

    const modeSeg = segButtons(state.visualMode, [
      ["side-by-side", "Side by side", "Show all variants next to each other"],
      ["single", "Single", "Show one variant at a time (← / → or Space)"],
      ["slider", "Slider", "Wipe between the first two images"],
    ], (id) => setVisualMode(id), "vis-modes");

    const viewportSeg = segButtons(state.visualViewport, [
      ["auto", "Auto", "Fit the page to the available width"],
      ["390", "390px", "Phone width"],
      ["768", "768px", "Tablet width"],
      ["1280", "1280px", "Desktop width"],
    ], (id) => setVisualViewport(id), "vis-widths");

    const pinModeBtn = el("button", {
      type: "button",
      class: "mini-pill pin-mode" + (state.htmlPinMode ? " on" : ""),
      "aria-pressed": String(state.htmlPinMode),
      title: "When on, clicking the page pins a note instead of using the page",
      text: "Pin on page",
      onclick: () => setHtmlPinMode(!state.htmlPinMode),
    });

    const bgSeg = segButtons(state.visualBg, [
      ["checker", "Checkerboard", "Checkerboard backdrop (shows transparency)"],
      ["light", "Light", "Light backdrop"],
      ["dark", "Dark", "Dark backdrop"],
    ], (id) => setVisualBg(id), "vis-backdrops");

    const toolbar = el("div", { class: "pane-toolbar" }, [
      el("div", { class: "toolbar-left" }, [sideToggleBtn, modeSeg, viewportSeg, pinModeBtn]),
      el("div", { class: "toolbar-right" }, [bgSeg]),
    ]);
    main.appendChild(toolbar);

    const stageWrap = el("div", { class: "vis-stage-wrap bg-" + state.visualBg });
    const stage = el("div", { class: "vis-stage-scroll bg-" + state.visualBg, id: "vis-stage" });
    const grid = el("div", { class: "vis-grid" });
    stage.appendChild(grid);
    stageWrap.appendChild(stage);
    main.appendChild(stageWrap);
    layout.appendChild(main);
    pane.appendChild(layout);

    visualsView = {
      sidebar,
      sideToggleBtn,
      vListTitle,
      vList,
      pinList,
      pinCountTitle,
      forkBar,
      forkTabs,
      forkProgress,
      nextForkBtn,
      modeSeg,
      viewportSeg,
      pinModeBtn,
      bgSeg,
      stageWrap,
      stage,
      grid,
      sliderCard: null,
      sliderPairKey: "",
      hasImagesForSlider: false,
      stageMode: "",
      stageIdx: -1,
      stageGroupIdx: -1,
      hintGen: 0,
      lastScrollAt: 0,
      cards: new Map(),
      cardList: [],
      sidebarItems: new Map(),
      annotatedPaths: new Set(),
    };
    stage.addEventListener("scroll", () => {
      if (!visualsView) return;
      visualsView.hintGen++;
      visualsView.lastScrollAt = performance.now();
    }, { passive: true });

    const gridFrag = document.createDocumentFragment();
    visuals.forEach((v) => {
      const rec = renderVisualCard(v);
      visualsView.cards.set(v.path, rec);
      visualsView.cardList.push(rec);
      gridFrag.appendChild(rec.card);
    });
    grid.appendChild(gridFrag);

    syncVisualForkBar();
    syncVisualToolbarForActiveGroup();
    buildVisualSidebarList();
    syncVisualsStage();
    syncVisualsAnnotations();
    focusVisualComposer();
  }

  function selectVisualGroup(idx) {
    const groups = visualGroups();
    if (!groups.length) return;
    const norm = Math.max(0, Math.min(groups.length - 1, idx));
    if (norm === state.activeVisualGroupIdx) return;

    const draft = state.pinComposer;
    if (draft) {
      state.pinComposer = null;
      syncVisualsAnnotations();
    }

    const prevGroup = groups[state.activeVisualGroupIdx];
    if (prevGroup) state.visualGroupActiveIdx[prevGroup.id] = state.activeVisualIdx;

    state.activeVisualGroupIdx = norm;
    const nextGroup = groups[norm];
    const saved = state.visualGroupActiveIdx[nextGroup.id];
    state.activeVisualIdx = typeof saved === "number" && saved >= 0 && saved < nextGroup.items.length ? saved : 0;

    if (visualsView) {
      syncVisualForkBar();
      syncVisualToolbarForActiveGroup();
      buildVisualSidebarList();
      syncVisualsStage();
      syncVisualsAnnotations();
      visualsView.stage.scrollTop = 0;
    }
    updateFooter();
    if (draft && (draft.text || "").trim()) offerDraftUndo({ kind: "pinComposer", draft });
  }

  function jumpNextUnpickedFork() {
    const groups = visualGroups();
    if (!groups.length) return;
    const n = groups.length;
    for (let step = 1; step <= n; step++) {
      const idx = (state.activeVisualGroupIdx + step) % n;
      if (groups[idx].items.length >= 2 && !state.picks[groups[idx].id]) {
        selectVisualGroup(idx);
        return;
      }
    }
  }

  function syncVisualForkBar() {
    if (!visualsView || !visualsView.forkBar) return;
    const groups = visualGroups();
    visualsView.forkTabs.innerHTML = "";
    groups.forEach((g, idx) => {
      const active = idx === state.activeVisualGroupIdx;
      const picked = Boolean(state.picks[g.id]);
      const children = [];
      if (picked) children.push(el("span", { class: "fork-star", "aria-hidden": "true", text: "★" }));
      children.push(el("span", { class: "fork-name", text: g.id }));
      children.push(el("span", { class: "count", text: String(g.items.length) }));
      visualsView.forkTabs.appendChild(el("button", {
        type: "button",
        role: "tab",
        class: active ? "on" : "",
        "aria-selected": String(active),
        dataset: { group: g.id },
        title: picked ? g.id + " (chosen: " + state.picks[g.id] + ")" : g.id + " (" + plural(g.items.length, "option", "options") + ")",
        onclick: () => selectVisualGroup(idx),
      }, children));
    });

    const pickable = groups.filter((g) => g.items.length >= 2);
    const chosenCount = pickable.filter((g) => Boolean(state.picks[g.id])).length;
    visualsView.forkProgress.hidden = pickable.length === 0;
    visualsView.forkProgress.textContent = chosenCount + " of " + pickable.length + " chosen";

    let nextIdx = -1;
    for (let step = 1; step < groups.length; step++) {
      const i = (state.activeVisualGroupIdx + step) % groups.length;
      if (groups[i].items.length >= 2 && !state.picks[groups[i].id]) { nextIdx = i; break; }
    }
    if (nextIdx >= 0) {
      visualsView.nextForkBtn.hidden = false;
      visualsView.nextForkBtn.textContent = "Next: " + groups[nextIdx].id + " →";
      visualsView.nextForkBtn.title = "Switch to " + groups[nextIdx].id;
    } else {
      visualsView.nextForkBtn.hidden = true;
    }
  }

  function syncVisualToolbarForActiveGroup() {
    if (!visualsView) return;
    const vis = activeVisuals();
    const hasImagesForSlider = vis.length >= 2 && vis[0].kind !== "html" && vis[1].kind !== "html";
    const hasHTML = vis.some((v) => v.kind === "html");
    visualsView.hasImagesForSlider = hasImagesForSlider;

    if (visualsView.modeSeg) {
      visualsView.modeSeg.hidden = vis.length < 2;
      const sliderBtn = visualsView.modeSeg.querySelector('button[data-value="slider"]');
      if (sliderBtn) sliderBtn.hidden = !hasImagesForSlider;
    }
    if (visualsView.viewportSeg) visualsView.viewportSeg.hidden = !hasHTML;
    if (visualsView.pinModeBtn) visualsView.pinModeBtn.hidden = !hasHTML;

    if (state.visualMode === "slider" && !hasImagesForSlider) {
      state.visualMode = vis.length >= 2 ? "side-by-side" : "single";
      updateSegActive(visualsView.modeSeg, state.visualMode);
    }
  }

  function focusVisualComposer() {
    if (!visualsView || !state.pinComposer || visualsView.grid.hidden) return;
    const rec = visualsView.cards.get(state.pinComposer.target);
    if (rec && !rec.card.classList.contains("vis-inactive")) {
      focusComposer(rec.composerSlot);
    }
  }

  function updateSegActive(seg, activeVal) {
    if (!seg) return;
    seg.querySelectorAll("button").forEach((b) => {
      const on = b.dataset.value === activeVal;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
  }

  function setVisualMode(mode) {
    if (state.visualMode === mode) return;
    state.visualMode = mode;
    if (!visualsView) { renderWorkspace(); return; }
    updateSegActive(visualsView.modeSeg, mode);
    syncVisualsStage();
    updateHint();
  }

  function stepVisual(delta) {
    const n = activeVisuals().length;
    if (n < 2) return;
    state.activeVisualIdx = (state.activeVisualIdx + delta + n) % n;
    const g = activeVisualGroup();
    if (g) state.visualGroupActiveIdx[g.id] = state.activeVisualIdx;
    if (visualsView) {
      syncVisualsStage();
    } else {
      renderWorkspace();
    }
  }

  function setVisualViewport(vp) {
    if (state.visualViewport === vp) return;
    state.visualViewport = vp;
    if (!visualsView) { renderWorkspace(); return; }
    updateSegActive(visualsView.viewportSeg, vp);
    visualsView.cards.forEach((rec) => {
      if (rec.frameWrap) rec.frameWrap.style.width = vp === "auto" ? "" : vp + "px";
    });
    visualsView.hintGen++;
  }

  function setVisualBg(bg) {
    if (state.visualBg === bg) return;
    state.visualBg = bg;
    if (!visualsView) { renderWorkspace(); return; }
    updateSegActive(visualsView.bgSeg, bg);
    for (const node of [visualsView.stageWrap, visualsView.stage]) {
      node.classList.remove("bg-checker", "bg-light", "bg-dark");
      node.classList.add("bg-" + bg);
    }
  }

  function setHtmlPinMode(on) {
    if (state.htmlPinMode === on) return;
    state.htmlPinMode = on;
    if (!visualsView) { renderWorkspace(); updateFooter(); return; }
    if (visualsView.pinModeBtn) {
      visualsView.pinModeBtn.classList.toggle("on", on);
      visualsView.pinModeBtn.setAttribute("aria-pressed", String(on));
    }
    visualsView.cards.forEach((rec) => {
      if (!rec.frameWrap) return;
      if (on && !rec.shield) {
        const shield = el("div", { class: "vis-pin-shield" });
        shield.addEventListener("click", (ev) => startPin(rec.visual, shield, ev, null));
        pinHints(shield);
        // Keep shield behind pin-dots so existing pins stay clickable.
        const firstDot = rec.frameWrap.querySelector(".pin-dot");
        if (firstDot) rec.frameWrap.insertBefore(shield, firstDot);
        else rec.frameWrap.appendChild(shield);
        rec.shield = shield;
      } else if (!on && rec.shield) {
        rec.shield.remove();
        rec.shield = null;
      }
    });
    updateFooter();
  }

  function toggleVisualPick(v) {
    if (isGroupedVisuals()) {
      if (state.picks[v.group] === v.path) delete state.picks[v.group];
      else state.picks[v.group] = v.path;
    } else {
      state.pick = state.pick === v.path ? "" : v.path;
    }
    if (visualsView) {
      visualsView.cards.forEach((rec) => {
        const picked = isVisualPicked(rec.visual);
        rec.card.classList.toggle("picked", picked);
        if (rec.pickBtn) {
          rec.pickBtn.classList.toggle("on", picked);
          rec.pickBtn.setAttribute("aria-pressed", String(picked));
          rec.pickBtn.title = picked ? "Click to unchoose" : "Tell the agent this variant is the one to keep";
          rec.pickBtn.textContent = picked ? "★ Chosen" : "☆ Choose this";
        }
      });
      syncVisualForkBar();
      syncVisualSidebarList();
    }
    updateFooter();
  }

  function syncVisualsStageIfNeeded() {
    if (!visualsView) return;
    const needIdx = state.visualMode === "single";
    if (
      visualsView.stageGroupIdx !== state.activeVisualGroupIdx ||
      visualsView.stageMode !== state.visualMode ||
      (needIdx && visualsView.stageIdx !== state.activeVisualIdx)
    ) {
      syncVisualForkBar();
      syncVisualToolbarForActiveGroup();
      if (visualsView.stageGroupIdx !== state.activeVisualGroupIdx) buildVisualSidebarList();
      updateSegActive(visualsView.modeSeg, state.visualMode);
      syncVisualsStage();
    }
  }

  function setVisualCardMediaActive(rec, active) {
    const media = rec.mediaEl;
    if (!media) return;
    if (active) {
      const targetSrc = media.dataset.src || "";
      if (targetSrc && media.getAttribute("src") !== targetSrc) {
        media.setAttribute("src", targetSrc);
      }
      rec.mediaLoaded = true;
    } else if (rec.mediaLoaded || media.hasAttribute("src")) {
      if (rec.mediaKind === "iframe") {
        if (media.getAttribute("src") !== "about:blank") {
          media.setAttribute("src", "about:blank");
        }
      } else {
        media.removeAttribute("src");
      }
      rec.mediaLoaded = false;
    }
  }

  function syncVisualsStage() {
    if (!visualsView) return;
    const visuals = activeVisuals();
    const activeGroup = activeVisualGroup();
    const stage = visualsView.stage;
    visualsView.stageMode = state.visualMode;
    visualsView.stageIdx = state.activeVisualIdx;
    visualsView.stageGroupIdx = state.activeVisualGroupIdx;

    if (state.visualMode === "slider" && visualsView.hasImagesForSlider && visuals.length >= 2) {
      visualsView.grid.hidden = true;
      visualsView.cardList.forEach((rec) => setVisualCardMediaActive(rec, false));
      const pairKey = visuals[0].path + "\0" + visuals[1].path;
      if (!visualsView.sliderCard || visualsView.sliderPairKey !== pairKey) {
        if (visualsView.sliderCard && visualsView.sliderCard.isConnected) visualsView.sliderCard.remove();
        visualsView.sliderCard = renderSliderCard(visuals[0], visuals[1]);
        visualsView.sliderPairKey = pairKey;
      }
      if (!visualsView.sliderCard.isConnected) {
        stage.appendChild(visualsView.sliderCard);
      }
    } else {
      if (visualsView.sliderCard) {
        visualsView.sliderCard.querySelectorAll("img").forEach((im) => im.removeAttribute("src"));
        if (visualsView.sliderCard.isConnected) visualsView.sliderCard.remove();
        visualsView.sliderCard = null;
        visualsView.sliderPairKey = "";
      }
      visualsView.grid.hidden = false;
      const isSingle = state.visualMode !== "side-by-side" || visuals.length < 2;
      const showNav = state.visualMode === "single" && visuals.length >= 2;
      const activeIdx = visuals.length ? ((state.activeVisualIdx % visuals.length) + visuals.length) % visuals.length : 0;
      const activePath = visuals[activeIdx]?.path || "";
      visualsView.grid.classList.toggle("single", isSingle);
      visualsView.cardList.forEach((rec) => {
        const inGroup = !activeGroup || rec.visual.group === activeGroup.id;
        const active = inGroup && (!isSingle || rec.visual.path === activePath);
        rec.card.classList.toggle("vis-inactive", !active);
        rec.card.inert = !active;
        if (active) rec.card.removeAttribute("aria-hidden");
        else rec.card.setAttribute("aria-hidden", "true");
        setVisualCardMediaActive(rec, active);
        if (rec.navGroup) {
          rec.navGroup.hidden = !(inGroup && showNav);
          if (inGroup && showNav && rec.navPos) {
            rec.navPos.textContent = (activeIdx + 1) + " / " + visuals.length;
          }
        }
      });
    }
    visualsView.hintGen++;
    syncVisualSidebarList();
  }

  function buildVisualSidebarList() {
    if (!visualsView) return;
    const visuals = activeVisuals();
    const activeGroup = activeVisualGroup();
    visualsView.vListTitle.textContent = (activeGroup ? activeGroup.id : "Visuals") + " (" + visuals.length + ")";
    visualsView.vList.innerHTML = "";
    visualsView.sidebarItems.clear();
    const frag = document.createDocumentFragment();
    visuals.forEach((v, idx) => {
      const dirEl = el("div", { class: "file-dir", text: v.path });
      const btn = el("button", {
        type: "button",
        class: "file-item" + (idx === state.activeVisualIdx ? " active" : ""),
        onclick: () => {
          state.activeVisualIdx = idx;
          if (activeGroup) state.visualGroupActiveIdx[activeGroup.id] = idx;
          if (state.visualMode === "side-by-side") state.visualMode = "single";
          updateSegActive(visualsView.modeSeg, state.visualMode);
          syncVisualsStage();
          updateHint();
        },
      }, [
        el("span", { class: "st-badge", text: v.kind === "html" ? "UI" : "IMG" }),
        el("div", { class: "file-path-col" }, [
          el("div", { class: "file-base", text: v.name }),
          dirEl,
        ]),
      ]);
      visualsView.sidebarItems.set(v.path, { btn, dirEl, cntTag: null, idx, path: v.path, visual: v });
      frag.appendChild(btn);
    });
    visualsView.vList.appendChild(frag);
    syncVisualSidebarList();
  }

  function syncVisualSidebarList() {
    if (!visualsView) return;
    const visuals = activeVisuals();
    const activeIdx = visuals.length ? ((state.activeVisualIdx % visuals.length) + visuals.length) % visuals.length : 0;
    const pinCounts = new Map();
    for (const p of state.visualPins) pinCounts.set(p.target, (pinCounts.get(p.target) || 0) + 1);
    visualsView.sidebarItems.forEach((entry) => {
      entry.btn.classList.toggle("active", entry.idx === activeIdx);
      const wantDir = isVisualPicked(entry.visual) ? "★ Chosen" : entry.path;
      if (entry.dirEl.textContent !== wantDir) entry.dirEl.textContent = wantDir;
      const pins = pinCounts.get(entry.path) || 0;
      if (pins > 0) {
        const text = String(pins);
        const title = plural(pins, "pinned note", "pinned notes");
        if (entry.cntTag) {
          if (entry.cntTag.textContent !== text) entry.cntTag.textContent = text;
          if (entry.cntTag.title !== title) entry.cntTag.title = title;
        } else {
          entry.cntTag = el("span", { class: "cnt-tag", title, text });
          entry.btn.appendChild(entry.cntTag);
        }
      } else if (entry.cntTag) {
        entry.cntTag.remove();
        entry.cntTag = null;
      }
    });
  }

  function renderVisualPinSidebar() {
    if (!visualsView) return;
    visualsView.pinCountTitle.textContent = "Pinned notes (" + state.visualPins.length + ")";
    visualsView.pinList.innerHTML = "";
    if (state.visualPins.length === 0) {
      visualsView.pinList.appendChild(el("div", { class: "side-empty", text: "Click an image to pin a note to a spot. A cropped screenshot is attached automatically." }));
      return;
    }
    const frag = document.createDocumentFragment();
    state.visualPins.forEach((pin, idx) => {
      const tagObj = TAGS.find((t) => t.id === pin.tag) || TAGS[0];
      frag.appendChild(el("div", { class: "ann-item" }, [
        el("div", { class: "ann-item-head" }, [
          el("span", { text: "#" + (idx + 1) + " · " + tagObj.label }),
          el("button", { type: "button", class: "comment-del", text: "Remove", onclick: () => removeWithUndo("visualPins", pin) }),
        ]),
        el("div", { class: "ann-quote", text: pin.target + " (" + Math.round(pin.x * 100) + "%, " + Math.round(pin.y * 100) + "%)" }),
        el("div", { text: pin.comment }),
      ]));
    });
    visualsView.pinList.appendChild(frag);
  }

  function syncVisualsAnnotations() {
    if (!visualsView) return;
    syncVisualSidebarList();
    renderVisualPinSidebar();

    const pinsByTarget = new Map();
    const dirty = new Set(visualsView.annotatedPaths);
    for (let i = 0; i < state.visualPins.length; i++) {
      const p = state.visualPins[i];
      dirty.add(p.target);
      let list = pinsByTarget.get(p.target);
      if (!list) { list = []; pinsByTarget.set(p.target, list); }
      list.push({ ...p, num: i + 1 });
    }
    if (state.pinComposer) dirty.add(state.pinComposer.target);

    for (const path of dirty) {
      const rec = visualsView.cards.get(path);
      if (!rec) continue;
      const v = rec.visual;
      const pinsForCard = pinsByTarget.get(path) || [];
      const hasComp = Boolean(state.pinComposer && state.pinComposer.target === path);

      rec.pinHost.querySelectorAll(".pin-dot").forEach((d) => d.remove());
      if (pinsForCard.length || hasComp) appendPinDots(rec.pinHost, pinsForCard, path);

      rec.composerSlot.innerHTML = "";
      if (hasComp) {
        const pc = state.pinComposer;
        rec.composerSlot.hidden = false;
        rec.composerSlot.appendChild(composerBox({
          title: "Pin on " + v.name + " (" + Math.round(pc.x * 100) + "%, " + Math.round(pc.y * 100) + "%)",
          subtitle: v.kind !== "html" ? "A cropped screenshot of this spot is attached" : "",
          tag: pc.tag,
          text: pc.text,
          placeholder: "What should change at this spot?",
          onTag: (t) => {
            pc.tag = t;
            const box = rec.composerSlot.querySelector(".composer-box");
            if (box) {
              box.querySelectorAll(".tag-chip").forEach((b) => {
                const on = b.dataset.tag === t;
                b.classList.toggle("on", on);
                b.setAttribute("aria-pressed", String(on));
              });
            }
            focusComposer(rec.composerSlot);
          },
          onInput: (val) => { pc.text = val; },
          onSave: savePinComposer,
          onDiscard: () => discardComposer("pinComposer"),
        }));
      } else {
        rec.composerSlot.hidden = true;
      }

      if (pinsForCard.length || hasComp) visualsView.annotatedPaths.add(path);
      else visualsView.annotatedPaths.delete(path);
    }
  }

  function renderSliderCard(a, b) {
    const card = el("article", { class: "vis-card narrow" });
    const pos = el("span", { class: "side-hint", text: state.sliderPos + "%" });
    card.appendChild(el("div", { class: "vis-card-head" }, [
      el("span", { class: "vis-card-name", text: a.name + "  ⟷  " + b.name }),
      pos,
    ]));
    const surface = el("div", { class: "vis-surface column" });
    const wrap = el("div", { class: "slider-wrap" });
    const imgB = el("img", { src: b.url, alt: b.name });
    const overlay = el("div", { class: "slider-overlay" });
    overlay.style.clipPath = "inset(0 " + (100 - state.sliderPos) + "% 0 0)";
    overlay.appendChild(el("img", { src: a.url, alt: a.name }));
    const handle = el("div", { class: "slider-handle" });
    handle.style.left = state.sliderPos + "%";
    wrap.append(imgB, overlay, handle);

    const slider = el("input", {
      type: "range",
      class: "slider-range",
      min: "0",
      max: "100",
      "aria-label": "Wipe position between " + a.name + " and " + b.name,
      value: String(state.sliderPos),
      oninput: (e) => {
        state.sliderPos = Number(e.target.value);
        overlay.style.clipPath = "inset(0 " + (100 - state.sliderPos) + "% 0 0)";
        handle.style.left = state.sliderPos + "%";
        pos.textContent = state.sliderPos + "%";
      },
    });
    surface.append(wrap, slider);
    card.appendChild(surface);
    return card;
  }

  function pinHints(host) {
    const follow = el("span", { class: "pin-hint", "aria-hidden": "true", text: "Click to pin a comment" });
    const fixed = el("span", { class: "pin-hint static", "aria-hidden": "true", text: "Tap to pin a comment" });
    let cachedRect = null;
    let cachedGen = -1;
    let followW = 0;
    let followH = 0;
    let rafId = 0;
    let lastX = 0;
    let lastY = 0;
    const isScrolling = () => Boolean(visualsView && visualsView.lastScrollAt && performance.now() - visualsView.lastScrollAt < 120);
    const measure = () => {
      cachedRect = host.getBoundingClientRect();
      cachedGen = visualsView ? visualsView.hintGen : 0;
      if (!followW) {
        followW = follow.offsetWidth;
        followH = follow.offsetHeight;
      }
    };
    const place = () => {
      rafId = 0;
      if (isScrolling()) return;
      const gen = visualsView ? visualsView.hintGen : 0;
      if (!cachedRect || cachedGen !== gen) measure();
      const x = lastX - cachedRect.left + 14;
      const y = lastY - cachedRect.top + 14;
      const cx = Math.min(x, Math.max(0, cachedRect.width - followW - 4));
      const cy = Math.min(y, Math.max(0, cachedRect.height - followH - 4));
      follow.style.transform = "translate3d(" + cx + "px, " + cy + "px, 0)";
    };
    host.addEventListener("pointerenter", (ev) => {
      lastX = ev.clientX;
      lastY = ev.clientY;
      if (isScrolling()) return;
      measure();
      place();
    });
    host.addEventListener("pointerleave", () => {
      cachedRect = null;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    });
    host.addEventListener("pointermove", (ev) => {
      lastX = ev.clientX;
      lastY = ev.clientY;
      if (isScrolling()) return;
      if (!rafId) rafId = requestAnimationFrame(place);
    });
    host.append(follow, fixed);
  }

  function startPin(v, host, ev, imgEl) {
    const rect = host.getBoundingClientRect();
    const x = round3((ev.clientX - rect.left) / Math.max(1, rect.width));
    const y = round3((ev.clientY - rect.top) / Math.max(1, rect.height));
    openComposer("pinComposer", { target: v.path, visualID: v.id, x, y, tag: "fix", text: "", imgSrc: v.kind === "html" ? "" : v.url, imgEl: imgEl || null });
    refreshView();
  }

  function renderVisualCard(v) {
    const siblings = groupSiblings(v);
    const picked = isVisualPicked(v);
    const card = el("article", { class: "vis-card" + (picked ? " picked" : ""), dataset: { visual: v.path, group: v.group || "" } });

    const actions = el("div", { class: "vis-card-actions" });
    let navGroup = null;
    let navPos = null;
    if (siblings.length >= 2) {
      const prevBtn = el("button", {
        type: "button",
        class: "ghost-btn compact vis-nav-btn",
        title: "Previous variant (←)",
        "aria-label": "Previous variant",
        onclick: () => stepVisual(-1),
      }, ["←", "Prev"]);
      navPos = el("span", { class: "vis-nav-pos", text: "1 / " + siblings.length });
      const nextBtn = el("button", {
        type: "button",
        class: "ghost-btn compact vis-nav-btn",
        title: "Next variant (→ or Space)",
        "aria-label": "Next variant",
        onclick: () => stepVisual(1),
      }, ["Next", "→"]);
      navGroup = el("div", {
        class: "vis-nav-group",
        hidden: state.visualMode !== "single",
      }, [prevBtn, navPos, nextBtn]);
      actions.appendChild(navGroup);
    }
    let pickBtn = null;
    if (siblings.length >= 2) {
      pickBtn = el("button", {
        type: "button",
        class: "secondary-btn compact pick-btn" + (picked ? " on" : ""),
        "aria-pressed": String(picked),
        title: picked ? "Click to unchoose" : "Tell the agent this variant is the one to keep",
        text: picked ? "★ Chosen" : "☆ Choose this",
        onclick: () => toggleVisualPick(v),
      });
      actions.appendChild(pickBtn);
    }

    card.appendChild(el("div", { class: "vis-card-head" }, [
      el("span", { class: "vis-card-name", text: v.name, title: v.path }),
      actions,
    ]));

    const surface = el("div", { class: "vis-surface" });
    let frameWrap = null;
    let shield = null;
    let pinHost = null;
    let mediaEl = null;
    let mediaKind = "img";

    if (v.kind === "html") {
      mediaKind = "iframe";
      frameWrap = el("div", { class: "vis-frame-wrap" });
      if (state.visualViewport !== "auto") frameWrap.style.width = state.visualViewport + "px";
      mediaEl = el("iframe", {
        class: "vis-frame",
        dataset: { src: v.frameUrl },
        sandbox: "allow-scripts",
        title: v.name,
      });
      frameWrap.appendChild(mediaEl);
      if (state.htmlPinMode) {
        shield = el("div", { class: "vis-pin-shield" });
        shield.addEventListener("click", (ev) => startPin(v, shield, ev, null));
        pinHints(shield);
        frameWrap.appendChild(shield);
      }
      pinHost = frameWrap;
      surface.appendChild(frameWrap);
    } else {
      const host = el("div", { class: "vis-pin-host" });
      const img = el("img", {
        dataset: { src: v.url },
        alt: v.name,
        draggable: "false",
        decoding: "async",
        onclick: (ev) => startPin(v, img, ev, img),
      });
      mediaEl = img;
      host.appendChild(img);
      pinHints(host);
      pinHost = host;
      surface.appendChild(host);
    }
    card.appendChild(surface);

    const composerSlot = el("div", { class: "vis-composer-slot" });
    composerSlot.hidden = true;
    card.appendChild(composerSlot);

    return { visual: v, card, frameWrap, shield, pinHost, mediaEl, mediaKind, mediaLoaded: false, navGroup, navPos, pickBtn, composerSlot };
  }

  function appendPinDots(container, pins, targetPath) {
    pins.forEach((p) => {
      const dot = el("button", {
        type: "button",
        class: "pin-dot",
        dataset: { tag: p.tag },
        text: String(p.num),
        title: "#" + p.num + ": " + p.comment,
        onclick: (ev) => {
          ev.stopPropagation();
          showToast("Pin #" + p.num + ": " + p.comment);
        },
      });
      dot.style.left = (p.x * 100) + "%";
      dot.style.top = (p.y * 100) + "%";
      container.appendChild(dot);
    });

    if (state.pinComposer && state.pinComposer.target === targetPath) {
      const draft = el("div", { class: "pin-dot draft", text: "+" });
      draft.style.left = (state.pinComposer.x * 100) + "%";
      draft.style.top = (state.pinComposer.y * 100) + "%";
      container.appendChild(draft);
    }
  }

  function round3(n) {
    return Math.round(Math.max(0, Math.min(1, n)) * 1000) / 1000;
  }

  async function capturePinCrop(imgSrc, x, y, imgEl) {
    if (!imgSrc) return "";
    try {
      let img = imgEl && imgEl.complete && imgEl.naturalWidth > 0 ? imgEl : null;
      if (!img) {
        img = new Image();
        img.crossOrigin = "anonymous";
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = imgSrc;
        });
      }
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) return "";

      const size = Math.min(260, Math.max(96, Math.round(Math.min(w, h) * 0.45)));
      const cx = Math.round(x * w);
      const cy = Math.round(y * h);
      const sx = Math.max(0, Math.min(w - size, cx - Math.floor(size / 2)));
      const sy = Math.max(0, Math.min(h - size, cy - Math.floor(size / 2)));
      const sw = Math.min(size, w - sx);
      const sh = Math.min(size, h - sy);

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, sw);
      canvas.height = Math.max(1, sh);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);

      // Mark the exact target coordinate inside the crop.
      ctx.strokeStyle = "#be123c";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cx - sx, cy - sy, 10, 0, Math.PI * 2);
      ctx.stroke();

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) return "";
      const resp = await fetch("crop", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "image/png", "Lavagna-Token": state.token },
        body: blob,
      });
      if (!resp.ok) return "";
      const data = await resp.json();
      return data.id || "";
    } catch {
      return "";
    }
  }

  async function savePinComposer() {
    const pc = state.pinComposer;
    if (!pc) return;
    const text = (pc.text || "").trim();
    if (!text) {
      showToast("Write a note before adding it");
      return;
    }
    const pin = {
      id: state.nextID++,
      target: pc.target,
      x: pc.x,
      y: pc.y,
      tag: pc.tag || "fix",
      comment: text,
      crop: "",
    };
    state.visualPins.push(pin);
    state.pinComposer = null;
    autoSuggestChanges();
    refreshView();
    // The note shows at once; its crop uploads in the background and submit waits for it.
    state.pendingCrops.push(capturePinCrop(pc.imgSrc, pc.x, pc.y, pc.imgEl).then((id) => { pin.crop = id; }));
  }

  // ---------- Horizontal scrolling ----------

  const hscrollRegistry = new WeakMap();
  const hscrollRO = typeof ResizeObserver === "function"
    ? new ResizeObserver((entries) => {
        const seen = new Set();
        for (let i = 0; i < entries.length; i++) {
          const sync = hscrollRegistry.get(entries[i].target);
          if (sync && !seen.has(sync)) {
            seen.add(sync);
            sync();
          }
        }
      })
    : null;

  const pendingHScrollSyncs = new Set();
  let pendingHScrollRaf = 0;
  let delegatedHScrollWheelBound = false;

  function scheduleHScrollSync(sync) {
    pendingHScrollSyncs.add(sync);
    if (!pendingHScrollRaf) {
      pendingHScrollRaf = requestAnimationFrame(() => {
        pendingHScrollRaf = 0;
        const list = Array.from(pendingHScrollSyncs);
        pendingHScrollSyncs.clear();
        for (let i = 0; i < list.length; i++) list[i]();
      });
    }
  }

  function ensureDelegatedHScrollWheel() {
    if (delegatedHScrollWheelBound) return;
    delegatedHScrollWheelBound = true;
    document.addEventListener("wheel", (e) => {
      if (!e.shiftKey || e.deltaX !== 0 || e.deltaY === 0) return;
      const view = e.target && e.target.closest ? e.target.closest(".hscroll-enhanced") : null;
      if (!view || view.scrollWidth <= view.clientWidth + 1) return;
      view.scrollLeft += e.deltaY;
      e.preventDefault();
    }, { passive: false });
  }

  function enhanceHScroll(frame, view, opts = {}) {
    if (!frame || !view || frame.dataset.hscrollBound === "1") return;
    frame.dataset.hscrollBound = "1";
    view.classList.add("hscroll-enhanced");
    ensureDelegatedHScrollWheel();

    const thumb = el("div", { class: "hscroll-thumb" });
    const track = el("div", { class: "hscroll-track" }, [thumb]);
    const bar = el("div", { class: "hscroll-bar", hidden: true, "aria-hidden": "true" }, [track]);
    frame.appendChild(bar);

    let lastOverflow = false;
    let lastCanLeft = false;
    let lastCanRight = false;
    let lastThumbW = -1;
    let lastThumbX = -1;
    let scrollRaf = 0;

    const sync = () => {
      scrollRaf = 0;
      const clientW = view.clientWidth;
      const scrollW = view.scrollWidth;
      const maxScroll = Math.max(0, scrollW - clientW);
      const overflowing = clientW > 0 && maxScroll > 1;

      if (overflowing !== lastOverflow) {
        lastOverflow = overflowing;
        bar.hidden = !overflowing;
        frame.classList.toggle("is-overflowing", overflowing);
      }

      if (!overflowing) {
        if (lastCanLeft) { lastCanLeft = false; frame.classList.remove("can-left"); }
        if (lastCanRight) { lastCanRight = false; frame.classList.remove("can-right"); }
        return;
      }

      const sl = view.scrollLeft;
      const canLeft = sl > 1;
      const canRight = sl < maxScroll - 1;
      if (canLeft !== lastCanLeft) { lastCanLeft = canLeft; frame.classList.toggle("can-left", canLeft); }
      if (canRight !== lastCanRight) { lastCanRight = canRight; frame.classList.toggle("can-right", canRight); }

      const trackW = track.clientWidth;
      if (trackW > 0) {
        const thumbW = Math.min(trackW, Math.max(32, Math.round(trackW * (clientW / scrollW))));
        const travel = Math.max(0, trackW - thumbW);
        const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, sl / maxScroll)) : 0;
        const thumbX = Math.round(travel * ratio);
        if (thumbW !== lastThumbW) {
          lastThumbW = thumbW;
          thumb.style.width = thumbW + "px";
        }
        if (thumbX !== lastThumbX) {
          lastThumbX = thumbX;
          thumb.style.transform = "translate3d(" + thumbX + "px, 0, 0)";
        }
      }
    };

    view.addEventListener("scroll", () => {
      if (!scrollRaf) scrollRaf = requestAnimationFrame(sync);
    }, { passive: true });

    let dragStartX = 0;
    let dragStartScroll = 0;
    let dragActive = false;
    thumb.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const maxScroll = view.scrollWidth - view.clientWidth;
      const travel = track.clientWidth - thumb.offsetWidth;
      if (maxScroll <= 0 || travel <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      dragActive = true;
      dragStartX = e.clientX;
      dragStartScroll = view.scrollLeft;
      frame.classList.add("is-thumb-dragging");
      try { thumb.setPointerCapture(e.pointerId); } catch {}
    });
    thumb.addEventListener("pointermove", (e) => {
      if (!dragActive) return;
      const maxScroll = view.scrollWidth - view.clientWidth;
      const travel = track.clientWidth - thumb.offsetWidth;
      if (maxScroll <= 0 || travel <= 0) return;
      const dx = e.clientX - dragStartX;
      view.scrollLeft = dragStartScroll + (dx / travel) * maxScroll;
    });
    const endThumbDrag = (e) => {
      if (!dragActive) return;
      dragActive = false;
      frame.classList.remove("is-thumb-dragging");
      try { thumb.releasePointerCapture(e.pointerId); } catch {}
    };
    thumb.addEventListener("pointerup", endThumbDrag);
    thumb.addEventListener("pointercancel", endThumbDrag);

    track.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target === thumb) return;
      const maxScroll = view.scrollWidth - view.clientWidth;
      const rect = track.getBoundingClientRect();
      const thumbW = thumb.offsetWidth;
      const travel = rect.width - thumbW;
      if (maxScroll <= 0 || travel <= 0) return;
      e.preventDefault();
      const clickX = e.clientX - rect.left - thumbW / 2;
      const ratio = Math.min(1, Math.max(0, clickX / travel));
      view.scrollLeft = ratio * maxScroll;
      sync();
    });

    if (opts.dragPan) {
      let panActive = false;
      let panStartX = 0;
      let panStartScroll = 0;
      view.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest("button, a, input, textarea")) return;
        if (view.scrollWidth <= view.clientWidth + 1) return;
        panActive = true;
        panStartX = e.clientX;
        panStartScroll = view.scrollLeft;
        frame.classList.add("is-dragging");
        try { view.setPointerCapture(e.pointerId); } catch {}
      });
      view.addEventListener("pointermove", (e) => {
        if (!panActive) return;
        view.scrollLeft = panStartScroll - (e.clientX - panStartX);
      });
      const endPan = (e) => {
        if (!panActive) return;
        panActive = false;
        frame.classList.remove("is-dragging");
        try { view.releasePointerCapture(e.pointerId); } catch {}
      };
      view.addEventListener("pointerup", endPan);
      view.addEventListener("pointercancel", endPan);
    }

    if (hscrollRO) {
      hscrollRegistry.set(view, sync);
      hscrollRO.observe(view);
      if (view.firstElementChild) {
        hscrollRegistry.set(view.firstElementChild, sync);
        hscrollRO.observe(view.firstElementChild);
      }
    }
    if (opts.deferSync) scheduleHScrollSync(sync);
    else sync();
  }

  function enhanceHScrollIn(root) {
    if (!root) return;
    root.querySelectorAll(".hscroll-frame").forEach((frame) => {
      const view = frame.querySelector(":scope > .hscroll-view");
      if (view) enhanceHScroll(frame, view, { dragPan: frame.classList.contains("diagram-frame") });
    });
  }

  function syncHScrollIn(root) {
    if (!root) return;
    root.querySelectorAll(".hscroll-view").forEach((view) => {
      const sync = hscrollRegistry.get(view);
      if (sync) sync();
    });
  }

  function cleanupHScrollIn(root) {
    if (!root || !hscrollRO) return;
    root.querySelectorAll(".hscroll-view").forEach((view) => {
      hscrollRO.unobserve(view);
      hscrollRegistry.delete(view);
      if (view.firstElementChild) {
        hscrollRO.unobserve(view.firstElementChild);
        hscrollRegistry.delete(view.firstElementChild);
      }
    });
  }

  // ---------- Document ----------

  const DOC_CHUNK_BLOCKS = 25;
  const SYNC_SCROLL_MIN_DELTA_PX = 120;

  function renderDocsView(pane) {
    hideSelectionPopover();
    pane.innerHTML = "";
    const docs = state.payload.docs || [];
    if (!docs.length) { docsView = null; return; }
    if (state.activeDocIdx < 0 || state.activeDocIdx >= docs.length) state.activeDocIdx = 0;

    const layout = el("div", { class: "split-layout" });
    const sidebar = el("aside", { class: "side-panel padded" + (state.sidebarOpen ? "" : " collapsed"), id: "doc-sidebar" });
    let docSwitcher = null;

    if (docs.length > 1) {
      docSwitcher = el("div", { class: "stack" });
      sidebar.appendChild(el("div", {}, [
        el("div", { class: "doc-section-title", text: "Documents (" + docs.length + ")" }),
        docSwitcher,
      ]));
    }

    const tocList = el("div", { class: "stack" });
    const tocSection = el("div", { hidden: true }, [
      el("div", { class: "doc-section-title", text: "Contents" }),
      tocList,
    ]);
    sidebar.appendChild(tocSection);

    const annTitle = el("div", { class: "doc-section-title" });
    const annList = el("div", { class: "stack" });
    sidebar.appendChild(el("div", {}, [annTitle, annList]));
    layout.appendChild(sidebar);

    const main = el("div", { class: "main-pane" });
    const sideToggleBtn = sideToggle("contents");
    const lineCountHint = el("span", { class: "side-hint" });
    main.appendChild(el("div", { class: "pane-toolbar" }, [
      el("div", { class: "toolbar-left" }, [
        sideToggleBtn,
        el("span", { class: "side-hint", text: "Select text to comment on it" }),
      ]),
      el("div", { class: "toolbar-right" }, [lineCountHint]),
    ]));
    layout.appendChild(main);
    pane.appendChild(layout);

    docsView = {
      pane,
      doc: null,
      docIdx: -1,
      active: null,
      sidebar,
      sideToggleBtn,
      docSwitcher,
      switcherItems: new Map(),
      tocSection,
      tocList,
      annTitle,
      annList,
      main,
      lineCountHint,
      scroll: null,
      body: null,
      blocksByStart: null,
      annotatedLines: null,
      docCache: new Map(),
    };

    buildDocSwitcher();
    activateDoc(state.activeDocIdx);
    if (state.docComposer) focusComposer(docsView.body);
  }

  function createDocRecord(doc, idx) {
    const scroll = el("div", { class: "doc-scroll", id: "doc-scroll" });
    const sheet = el("article", { class: "doc-sheet", dataset: { docPath: doc.path } });
    const body = el("div", { class: "md-body", id: "md-body" });
    sheet.appendChild(body);
    scroll.appendChild(sheet);

    const rec = {
      doc,
      idx,
      scroll,
      body,
      blocksByStart: new Map(),
      decisionsById: new Map(),
      annotatedLines: new Set(),
      scrollTop: 0,
      virtualized: false,
      chunks: [],
      lineToChunk: new Map(),
      idToChunk: new Map(),
      vRafId: 0,
      lastVirtScrollTop: 0,
    };

    scroll.addEventListener("scroll", () => {
      if (state.selPopover) hideSelectionPopover();
      if (!rec.virtualized) return;
      if (window.__lavagnaRexPane) {
        const top = scroll.scrollTop;
        if (Math.abs(top - rec.lastVirtScrollTop) < SYNC_SCROLL_MIN_DELTA_PX) return;
        rec.lastVirtScrollTop = top;
        if (rec.vRafId) { cancelAnimationFrame(rec.vRafId); rec.vRafId = 0; }
        updateDocVirtualChunks(rec);
        return;
      }
      if (!rec.vRafId) {
        rec.vRafId = requestAnimationFrame(() => {
          rec.vRafId = 0;
          updateDocVirtualChunks(rec);
        });
      }
    }, { passive: true });

    const tmp = el("div", { html: doc.html });
    const children = [...tmp.children];
    const shouldChunk = children.length > 40;
    const chunkCount = shouldChunk ? Math.ceil(children.length / DOC_CHUNK_BLOCKS) : 1;
    const shouldVirtualize = shouldChunk && (chunkCount > 4 || Boolean(window.__lavagnaRexPane && chunkCount > 1));

    if (shouldVirtualize) {
      rec.virtualized = true;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < children.length; i += DOC_CHUNK_BLOCKS) {
        const slice = children.slice(i, i + DOC_CHUNK_BLOCKS);
        let estH = 0;
        const slot = el("div", { class: "md-chunk" });
        const lines = new Set();
        const ids = new Set();
        const chunkHtmlParts = [];
        for (let k = 0; k < slice.length; k++) {
          const node = slice[k];
          estH += estimateDocNodeH(node);
          if (node.id) ids.add(node.id);
          node.querySelectorAll?.("[id]").forEach((n) => { if (n.id) ids.add(n.id); });
          if (node.classList?.contains("md-block")) {
            const s = Number(node.dataset.lineStart || 0);
            if (s) lines.add(s);
          }
          node.querySelectorAll?.(".md-block").forEach((b) => {
            const s = Number(b.dataset.lineStart || 0);
            if (s) lines.add(s);
          });
          chunkHtmlParts.push(node.outerHTML);
        }
        const safeEstH = Math.max(120, Math.round(estH));
        slot.style.minHeight = safeEstH + "px";
        slot.style.containIntrinsicBlockSize = "auto " + safeEstH + "px";
        const chRec = {
          slot,
          html: chunkHtmlParts.join(""),
          mounted: false,
          estH: safeEstH,
          exactH: 0,
          hasNotes: false,
          lines,
          ids,
        };
        lines.forEach((s) => rec.lineToChunk.set(s, chRec));
        ids.forEach((id) => rec.idToChunk.set(id, chRec));
        rec.chunks.push(chRec);
        frag.appendChild(slot);
      }
      body.appendChild(frag);
      attachDocBodyDelegation(rec);
      updateDocVirtualChunks(rec);
    } else {
      body.innerHTML = doc.html;
      enhanceDocBody(rec);
    }
    return rec;
  }

  function activateDoc(idx) {
    if (!docsView) return;
    const docs = state.payload.docs || [];
    const doc = docs[idx] || docs[0];
    if (!doc) return;
    const normIdx = docs[idx] ? idx : 0;
    hideSelectionPopover();

    if (docsView.active && docsView.active.idx !== normIdx) {
      docsView.active.scrollTop = docsView.active.scroll.scrollTop;
      if (!docsView.active.virtualized) {
        const chunks = docsView.active.body.querySelectorAll(".md-chunk");
        if (chunks.length) {
          const padTop = parseFloat(getComputedStyle(chunks[0]).paddingTop) || 0;
          const heights = Array.from(chunks, (ch) => Math.round(ch.offsetHeight - padTop));
          for (let i = 0; i < chunks.length; i++) {
            if (heights[i] > 0) {
              const val = "auto " + heights[i] + "px";
              if (chunks[i].style.containIntrinsicBlockSize !== val) {
                chunks[i].style.containIntrinsicBlockSize = val;
              }
            }
          }
        }
      }
      docsView.active.scroll.remove();
    }

    let rec = docsView.docCache.get(normIdx);
    if (!rec) {
      rec = createDocRecord(doc, normIdx);
      docsView.docCache.set(normIdx, rec);
    }
    if (!rec.scroll.isConnected) {
      docsView.main.appendChild(rec.scroll);
    }
    rec.scroll.scrollTop = rec.scrollTop;
    if (rec.virtualized) updateDocVirtualChunks(rec);
    syncHScrollIn(rec.body);

    docsView.active = rec;
    docsView.doc = rec.doc;
    docsView.docIdx = normIdx;
    docsView.scroll = rec.scroll;
    docsView.body = rec.body;
    docsView.blocksByStart = rec.blocksByStart;
    docsView.annotatedLines = rec.annotatedLines;
    docsView.lineCountHint.textContent = plural(doc.lines, "line", "lines");

    renderDocTOC(rec);
    syncDocAnnotations();
  }

  function renderDocTOC(rec) {
    if (!docsView) return;
    const toc = rec.doc.toc || [];
    docsView.tocList.innerHTML = "";
    docsView.tocSection.hidden = toc.length === 0;
    if (!toc.length) return;
    const frag = document.createDocumentFragment();
    toc.forEach((entry) => {
      frag.appendChild(el("button", {
        type: "button",
        class: "toc-item lvl-" + entry.level,
        text: entry.text,
        title: entry.text + " (line " + entry.line + ")",
        onclick: () => {
          if (rec.virtualized) {
            const ch = rec.idToChunk.get(entry.id);
            if (ch && !ch.mounted) mountDocChunk(rec, ch);
          }
          const target = rec.body.querySelector("#" + CSS.escape(entry.id));
          if (target) target.scrollIntoView({ block: "start" });
        },
      }));
    });
    docsView.tocList.appendChild(frag);
  }

  function formatLines(s, e) {
    if (!s) return "";
    return s === e || !e ? "L" + s : "L" + s + "–" + e;
  }

  function buildDocSwitcher() {
    if (!docsView || !docsView.docSwitcher) return;
    const docs = state.payload.docs || [];
    docsView.docSwitcher.innerHTML = "";
    docsView.switcherItems.clear();
    const frag = document.createDocumentFragment();
    docs.forEach((d, idx) => {
      const btn = el("button", {
        type: "button",
        class: "file-item" + (idx === state.activeDocIdx ? " active" : ""),
        title: d.path,
        onclick: () => {
          if (idx === state.activeDocIdx) return;
          const draft = state.docComposer;
          state.docComposer = null;
          if (draft) syncDocAnnotations();
          state.activeDocIdx = idx;
          activateDoc(idx);
          updateFooter();
          if (draft && (draft.text || "").trim()) offerDraftUndo({ kind: "docComposer", draft });
        },
      }, [
        el("span", { class: "st-badge", text: "MD" }),
        el("div", { class: "file-path-col" }, [
          el("div", { class: "file-base", text: d.title }),
          el("div", { class: "file-dir", text: d.path }),
        ]),
      ]);
      docsView.switcherItems.set(d.path, { btn, cntTag: null, idx, path: d.path });
      frag.appendChild(btn);
    });
    docsView.docSwitcher.appendChild(frag);
    syncDocSwitcher();
  }

  function syncDocSwitcher() {
    if (!docsView || !docsView.docSwitcher) return;
    const counts = new Map();
    for (const c of state.docComments) counts.set(c.file, (counts.get(c.file) || 0) + 1);
    docsView.switcherItems.forEach((entry) => {
      entry.btn.classList.toggle("active", entry.idx === state.activeDocIdx);
      const cnt = counts.get(entry.path) || 0;
      if (cnt > 0) {
        const text = String(cnt);
        const title = plural(cnt, "note", "notes");
        if (entry.cntTag) {
          if (entry.cntTag.textContent !== text) entry.cntTag.textContent = text;
          if (entry.cntTag.title !== title) entry.cntTag.title = title;
        } else {
          entry.cntTag = el("span", { class: "cnt-tag", title, text });
          entry.btn.appendChild(entry.cntTag);
        }
      } else if (entry.cntTag) {
        entry.cntTag.remove();
        entry.cntTag = null;
      }
    });
  }

  function renderDocSidebarMeta() {
    if (!docsView || !docsView.doc) return;
    const doc = docsView.doc;
    const docAnns = state.docComments.filter((c) => c.file === doc.path);

    const titleText = "Your notes (" + docAnns.length + ")";
    if (docsView.annTitle.textContent !== titleText) docsView.annTitle.textContent = titleText;
    docsView.annList.innerHTML = "";
    if (docAnns.length === 0) {
      docsView.annList.appendChild(el("div", { class: "side-empty", text: "Select text, or hover a paragraph and click +, to add a note." }));
      return;
    }
    const frag = document.createDocumentFragment();
    docAnns.forEach((a) => {
      const tagObj = TAGS.find((t) => t.id === a.tag) || TAGS[0];
      frag.appendChild(el("button", {
        type: "button",
        class: "ann-item",
        onclick: () => {
          if (docsView.active && docsView.active.virtualized) {
            const ch = docsView.active.lineToChunk.get(a.startLine);
            if (ch && !ch.mounted) mountDocChunk(docsView.active, ch);
          }
          const blks = docsView.blocksByStart.get(a.startLine);
          const blk = blks && blks[0];
          if (blk) blk.scrollIntoView({ block: "center" });
        },
      }, [
        el("div", { class: "ann-item-head" }, [
          el("span", { text: tagObj.label }),
          el("span", { class: "muted", text: formatLines(a.startLine, a.endLine) }),
        ]),
        a.quote && el("div", { class: "ann-quote", text: "“" + a.quote + "”" }),
        el("div", { text: a.comment }),
      ]));
    });
    docsView.annList.appendChild(frag);
  }

  function estimateDocNodeH(node) {
    const tag = node.tagName;
    if (tag === "H1") return 48;
    if (tag === "H2") return 64;
    if (tag === "H3" || tag === "H4" || tag === "H5" || tag === "H6") return 48;
    if (tag === "HR") return 49;
    if (node.classList.contains("md-decision")) {
      return 62 + node.getElementsByClassName("md-opt-btn").length * 68;
    }
    if (node.classList.contains("diagram")) {
      const svg = node.querySelector("svg");
      const h = svg ? Number(svg.getAttribute("height") || 0) : 0;
      return (h > 0 ? h : 160) + 40;
    }
    if (node.classList.contains("md-code")) {
      const pre = node.querySelector("pre");
      const lines = pre ? (pre.textContent || "").split("\n").length : 3;
      return 52 + lines * 20;
    }
    if (node.classList.contains("md-table")) {
      return 36 + node.getElementsByTagName("tr").length * 38;
    }
    if (tag === "UL" || tag === "OL") {
      return 16 + node.getElementsByTagName("li").length * 30;
    }
    if (node.classList.contains("md-callout") || tag === "BLOCKQUOTE") {
      const len = (node.textContent || "").length;
      return 44 + Math.max(1, Math.ceil(len / 75)) * 25;
    }
    const len = (node.textContent || "").length;
    return 14 + Math.max(1, Math.ceil(len / 84)) * 26;
  }

  function attachDocBodyDelegation(rec) {
    const { body, doc, decisionsById } = rec;
    body.addEventListener("click", (ev) => {
      const addBtn = ev.target && ev.target.closest ? ev.target.closest(".block-add-btn") : null;
      if (addBtn && body.contains(addBtn)) {
        ev.stopPropagation();
        const blk = addBtn.closest(".md-block");
        if (!blk) return;
        const sLine = Number(blk.dataset.lineStart || 0);
        const eLine = Number(blk.dataset.lineEnd || sLine);
        if (!sLine) return;
        const preview = (blk.textContent || "").replace(/^\+/, "").trim().slice(0, 110);
        openDocComposer(doc.path, sLine, eLine, preview, "fix");
        return;
      }

      const btn = ev.target && ev.target.closest ? ev.target.closest(".md-opt-btn") : null;
      if (!btn || !body.contains(btn)) return;
      const decID = btn.dataset.decision;
      const optID = btn.dataset.option;
      if (state.choices[decID] === optID) delete state.choices[decID];
      else state.choices[decID] = optID;
      const group = rec.virtualized
        ? body.querySelectorAll('.md-opt-btn[data-decision="' + CSS.escape(decID) + '"]')
        : (decisionsById.get(decID) || []);
      for (let i = 0; i < group.length; i++) {
        const b = group[i];
        const on = state.choices[decID] === b.dataset.option;
        if (b.classList.contains("on") !== on) b.classList.toggle("on", on);
        const pressed = String(on);
        if (b.getAttribute("aria-pressed") !== pressed) b.setAttribute("aria-pressed", pressed);
      }
      updateFooter();
    });

    body.addEventListener("mouseup", (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest(".md-decision, button, .composer-box, .comment-card, .hscroll-bar, .diagram-frame")) {
        if (state.selPopover) hideSelectionPopover();
        return;
      }
      setTimeout(() => inspectDocSelection(body, doc), 10);
    });
  }

  function enhanceDocBlocksIn(root, rec) {
    const { blocksByStart, decisionsById } = rec;
    root.querySelectorAll(".md-opt-btn").forEach((btn) => {
      const decID = btn.dataset.decision;
      const optID = btn.dataset.option;
      const on = state.choices[decID] === optID;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
      if (!rec.virtualized) {
        let group = decisionsById.get(decID);
        if (!group) { group = []; decisionsById.set(decID, group); }
        group.push(btn);
      }
    });

    root.querySelectorAll(".md-block").forEach((blk) => {
      const sLine = Number(blk.dataset.lineStart || 0);
      const eLine = Number(blk.dataset.lineEnd || sLine);
      if (!sLine) return;
      let list = blocksByStart.get(sLine);
      if (!list) { list = []; blocksByStart.set(sLine, list); }
      list.push(blk);

      if (!blk.querySelector(":scope > .block-add-btn")) {
        blk.prepend(el("button", {
          type: "button",
          class: "block-add-btn",
          title: "Comment on this paragraph (" + formatLines(sLine, eLine) + ")",
          "aria-label": "Comment on " + formatLines(sLine, eLine),
          text: "+",
        }));
      }
    });
  }

  function enhanceDocDiagramsIn(root) {
    root.querySelectorAll(".diagram-frame").forEach((frame) => {
      if (frame.querySelector(".diagram-zoom-btn")) return;
      const svg = frame.querySelector(".diagram-svg");
      if (!svg) return;
      frame.prepend(el("div", { class: "diagram-toolbar" }, [
        el("button", {
          type: "button",
          class: "diagram-zoom-btn",
          title: "Zoom diagram",
          "aria-label": "Zoom diagram",
          text: "Zoom",
          onclick: (ev) => {
            ev.stopPropagation();
            openDiagramModal(frame);
          },
        }),
      ]));
      let downX = 0;
      let downY = 0;
      svg.addEventListener("pointerdown", (ev) => {
        downX = ev.clientX;
        downY = ev.clientY;
      });
      svg.addEventListener("click", (ev) => {
        if (ev.target && ev.target.closest && ev.target.closest("button, a")) return;
        if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 5) return;
        const sel = window.getSelection ? window.getSelection() : null;
        if (sel && !sel.isCollapsed && String(sel).trim().length > 0) return;
        ev.stopPropagation();
        openDiagramModal(frame);
      });
    });
  }

  function mountDocChunk(rec, chRec) {
    if (!chRec || chRec.mounted) return;
    chRec.slot.style.minHeight = "";
    chRec.slot.innerHTML = chRec.html;
    chRec.mounted = true;
    enhanceDocBlocksIn(chRec.slot, rec);
    enhanceHScrollIn(chRec.slot);
    enhanceDocDiagramsIn(chRec.slot);
    if (chRec.hasNotes && docsView && docsView.active === rec) {
      syncDocAnnotationsForChunk(rec, chRec);
    }
  }

  function unmountDocChunk(rec, chRec, measuredH) {
    if (!chRec || !chRec.mounted || chRec.hasNotes) return;
    const h = measuredH > 0 ? measuredH : chRec.slot.offsetHeight;
    if (h > 0) {
      chRec.exactH = h;
      chRec.slot.style.minHeight = h + "px";
      chRec.slot.style.containIntrinsicBlockSize = "auto " + h + "px";
    }
    chRec.lines.forEach((sLine) => {
      const list = rec.blocksByStart.get(sLine);
      if (!list) return;
      const kept = list.filter((b) => !chRec.slot.contains(b));
      if (kept.length) rec.blocksByStart.set(sLine, kept);
      else rec.blocksByStart.delete(sLine);
    });
    cleanupHScrollIn(chRec.slot);
    chRec.slot.innerHTML = "";
    chRec.mounted = false;
  }

  function updateDocVirtualChunks(rec) {
    if (!rec || !rec.virtualized || !rec.chunks.length) return;
    const connected = rec.scroll.isConnected;
    const viewTop = connected ? rec.scroll.scrollTop : rec.scrollTop;
    rec.lastVirtScrollTop = viewTop;
    const viewH = (connected ? rec.scroll.clientHeight : 0) || window.innerHeight || 800;
    const mountTop = viewTop - 1000;
    const mountBottom = viewTop + viewH + 1400;
    const keepTop = viewTop - 2800;
    const keepBottom = viewTop + viewH + 2800;

    // Phase 1: measure all chunks before mutating DOM.
    const toMount = [];
    const toUnmount = [];
    let hasAbove = false;
    let runningY = 0;
    for (let i = 0; i < rec.chunks.length; i++) {
      const ch = rec.chunks[i];
      const top = connected ? ch.slot.offsetTop : runningY;
      const h = (ch.mounted && connected) ? (ch.slot.offsetHeight || ch.exactH || ch.estH) : (ch.exactH || ch.estH);
      runningY = top + h;
      const bottom = top + h;

      if (!ch.mounted) {
        if (ch.hasNotes || (bottom >= mountTop && top <= mountBottom)) {
          const above = connected && viewTop > 0 && bottom <= viewTop;
          if (above) hasAbove = true;
          toMount.push({ ch, above, beforeH: connected ? ch.slot.offsetHeight : h });
        }
      } else if (!ch.hasNotes && (bottom < keepTop || top > keepBottom)) {
        toUnmount.push({ ch, h });
      }
    }

    // Phase 2: apply unmounts then mounts.
    for (let i = 0; i < toUnmount.length; i++) {
      unmountDocChunk(rec, toUnmount[i].ch, toUnmount[i].h);
    }
    for (let i = 0; i < toMount.length; i++) {
      mountDocChunk(rec, toMount[i].ch);
    }

    // Compensate scrollTop when chunks mounted above the viewport changed height.
    if (hasAbove && rec.scroll.isConnected) {
      let delta = 0;
      for (let i = 0; i < toMount.length; i++) {
        if (toMount[i].above) {
          delta += toMount[i].ch.slot.offsetHeight - toMount[i].beforeH;
        }
      }
      if (delta) {
        rec.scroll.scrollTop += delta;
        rec.lastVirtScrollTop = rec.scroll.scrollTop;
      }
    }
  }

  function syncDocAnnotationsForChunk(rec, chRec) {
    if (!chRec || !chRec.mounted) return;
    const doc = rec.doc;
    const comp = state.docComposer && state.docComposer.file === doc.path ? state.docComposer : null;
    const commentsByLine = new Map();
    for (const c of state.docComments) {
      if (c.file !== doc.path || !chRec.lines.has(c.startLine)) continue;
      let arr = commentsByLine.get(c.startLine);
      if (!arr) { arr = []; commentsByLine.set(c.startLine, arr); }
      arr.push(c);
    }
    let hasInline = false;
    chRec.lines.forEach((sLine) => {
      const anns = commentsByLine.get(sLine) || [];
      const hasComp = Boolean(comp && comp.startLine === sLine);
      if (!anns.length && !hasComp) return;
      hasInline = true;
      const blks = rec.blocksByStart.get(sLine) || [];
      blks.forEach((blk) => {
        const next = blk.nextElementSibling;
        if (next && next.classList.contains("doc-inline-slot")) next.remove();
        blk.classList.toggle("has-comment", anns.length > 0);
        const slot = el("div", { class: "doc-inline-slot" });
        anns.forEach((a) => slot.appendChild(noteCard(a, formatLines(a.startLine, a.endLine), () => removeWithUndo("docComments", a))));
        if (hasComp) {
          slot.appendChild(composerBox({
            title: "Note on " + formatLines(comp.startLine, comp.endLine),
            quote: comp.quote,
            tag: comp.tag,
            text: comp.text,
            placeholder: "What should change in this passage?",
            onTag: (t) => {
              comp.tag = t;
              const box = slot.querySelector(".composer-box");
              if (box) {
                box.querySelectorAll(".tag-chip").forEach((b) => {
                  const on = b.dataset.tag === t;
                  b.classList.toggle("on", on);
                  b.setAttribute("aria-pressed", String(on));
                });
              }
              focusComposer(slot);
            },
            onInput: (val) => { comp.text = val; },
            onSave: saveDocComposer,
            onDiscard: () => discardComposer("docComposer"),
          }));
        }
        blk.insertAdjacentElement("afterend", slot);
      });
      rec.annotatedLines.add(sLine);
    });
    chRec.slot.classList.toggle("has-inline", hasInline);
  }

  function enhanceDocBody(rec) {
    const { body } = rec;
    attachDocBodyDelegation(rec);
    enhanceDocBlocksIn(body, rec);

    // Chunk long specs so off-screen sections skip layout and paint during scroll.
    const children = [...body.children];
    if (children.length > 40) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < children.length; i += DOC_CHUNK_BLOCKS) {
        const slice = children.slice(i, i + DOC_CHUNK_BLOCKS);
        let estH = 0;
        for (let k = 0; k < slice.length; k++) estH += estimateDocNodeH(slice[k]);
        const chunk = el("div", { class: "md-chunk" });
        chunk.style.containIntrinsicBlockSize = "auto " + Math.max(120, Math.round(estH)) + "px";
        slice.forEach((node) => chunk.appendChild(node));
        frag.appendChild(chunk);
      }
      body.appendChild(frag);
    }

    enhanceHScrollIn(body);
    enhanceDocDiagramsIn(body);
  }

  function syncDocAnnotations() {
    if (!docsView || !docsView.doc) return;
    const doc = docsView.doc;
    syncDocSwitcher();
    renderDocSidebarMeta();

    const dirty = new Set(docsView.annotatedLines);
    const commentsByLine = new Map();
    for (const c of state.docComments) {
      if (c.file !== doc.path) continue;
      dirty.add(c.startLine);
      let arr = commentsByLine.get(c.startLine);
      if (!arr) { arr = []; commentsByLine.set(c.startLine, arr); }
      arr.push(c);
    }
    const comp = state.docComposer && state.docComposer.file === doc.path ? state.docComposer : null;
    if (comp) dirty.add(comp.startLine);

    if (docsView.active && docsView.active.virtualized) {
      const rec = docsView.active;
      for (let i = 0; i < rec.chunks.length; i++) {
        const ch = rec.chunks[i];
        let hasNotes = false;
        if (comp && ch.lines.has(comp.startLine)) hasNotes = true;
        else {
          for (const sLine of commentsByLine.keys()) {
            if (ch.lines.has(sLine)) { hasNotes = true; break; }
          }
        }
        ch.hasNotes = hasNotes;
        if (hasNotes && !ch.mounted) mountDocChunk(rec, ch);
      }
    }

    const touchedChunks = new Set();
    for (const sLine of dirty) {
      const blks = docsView.blocksByStart.get(sLine) || [];
      const anns = commentsByLine.get(sLine) || [];
      const hasComp = Boolean(comp && comp.startLine === sLine);

      blks.forEach((blk) => {
        const next = blk.nextElementSibling;
        if (next && next.classList.contains("doc-inline-slot")) next.remove();
        blk.classList.toggle("has-comment", anns.length > 0);
        const chunk = blk.closest(".md-chunk");
        if (chunk) touchedChunks.add(chunk);

        if (anns.length > 0 || hasComp) {
          const slot = el("div", { class: "doc-inline-slot" });
          anns.forEach((a) => slot.appendChild(noteCard(a, formatLines(a.startLine, a.endLine), () => removeWithUndo("docComments", a))));
          if (hasComp) {
            slot.appendChild(composerBox({
              title: "Note on " + formatLines(comp.startLine, comp.endLine),
              quote: comp.quote,
              tag: comp.tag,
              text: comp.text,
              placeholder: "What should change in this passage?",
              onTag: (t) => {
                comp.tag = t;
                const box = slot.querySelector(".composer-box");
                if (box) {
                  box.querySelectorAll(".tag-chip").forEach((b) => {
                    const on = b.dataset.tag === t;
                    b.classList.toggle("on", on);
                    b.setAttribute("aria-pressed", String(on));
                  });
                }
                focusComposer(slot);
              },
              onInput: (val) => { comp.text = val; },
              onSave: saveDocComposer,
              onDiscard: () => discardComposer("docComposer"),
            }));
          }
          blk.insertAdjacentElement("afterend", slot);
        }
      });

      if (anns.length > 0 || hasComp) docsView.annotatedLines.add(sLine);
      else docsView.annotatedLines.delete(sLine);
    }

    touchedChunks.forEach((ch) => {
      ch.classList.toggle("has-inline", ch.querySelector(".doc-inline-slot") !== null);
    });
  }

  function inspectDocSelection(body, doc) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hideSelectionPopover();
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      hideSelectionPopover();
      return;
    }
    const range = sel.getRangeAt(0);
    const startNode = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    const endNode = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement;
    if (!startNode || !body.contains(startNode)) {
      hideSelectionPopover();
      return;
    }
    const startBlock = startNode.closest(".md-block");
    const endBlock = endNode?.closest?.(".md-block") || startBlock;
    if (!startBlock) {
      hideSelectionPopover();
      return;
    }
    const sLine = Number(startBlock.dataset.lineStart || 1);
    const eLine = Number(endBlock?.dataset.lineEnd || startBlock.dataset.lineEnd || sLine);
    const quote = text.replace(/\s+/g, " ").slice(0, 180);
    showSelectionPopover(range.getBoundingClientRect(), doc.path, sLine, eLine, quote);
  }

  function showSelectionPopover(rect, file, startLine, endLine, quote) {
    hideSelectionPopover();
    const btn = (label, tag, cls) => el("button", {
      type: "button",
      class: cls || "",
      dataset: { tag },
      text: label,
      onclick: () => openDocComposer(file, startLine, endLine, quote, tag),
    });
    const pop = el("div", { class: "sel-popover", id: "sel-popover", role: "toolbar", "aria-label": "Comment on selection" }, [
      btn("Comment", "fix", "lead"),
      btn("Off scope", "drift"),
      btn("Question", "question"),
    ]);
    document.body.appendChild(pop);
    const top = Math.max(8, rect.top - pop.offsetHeight - 8);
    const left = Math.min(window.innerWidth - pop.offsetWidth - 8, Math.max(8, rect.left + rect.width / 2 - pop.offsetWidth / 2));
    pop.style.top = top + "px";
    pop.style.left = left + "px";
    state.selPopover = pop;
    updateHint();
  }

  function hideSelectionPopover() {
    if (state.selPopover) {
      state.selPopover.remove();
      state.selPopover = null;
      updateHint();
    }
  }

  function openDocComposer(file, startLine, endLine, quote, tag) {
    hideSelectionPopover();
    try { window.getSelection()?.removeAllRanges(); } catch {}
    openComposer("docComposer", { file, startLine, endLine, quote, tag: tag || "fix", text: "" });
    refreshView();
  }

  function saveDocComposer() {
    const c = state.docComposer;
    if (!c) return;
    const text = (c.text || "").trim();
    if (!text) {
      showToast("Write a note before adding it");
      return;
    }
    state.docComments.push({
      id: state.nextID++,
      file: c.file,
      startLine: c.startLine,
      endLine: c.endLine,
      quote: c.quote || "",
      tag: c.tag || "fix",
      comment: text,
    });
    state.docComposer = null;
    autoSuggestChanges();
    refreshView();
  }

  // ---------- Changes (diff) ----------

  const DIFF_CHUNK_ROWS = 80;
  const DIFF_VCHUNK_THRESHOLD = 240;
  const DIFF_VCHUNK_ROWS = 120;
  const DIFF_ROW_H = 20;
  const DIFF_HUNK_H = 28;
  const DIFF_SYNC_ROW_BUDGET = 2000;
  const DIFF_FRAME_MOUNT_BUDGET_MS = 6;
  const DIFF_FRAME_MAX_CARDS = 4;

  function filteredFiles() {
    const files = state.payload.diff?.files || [];
    const q = state.fileFilter.trim().toLowerCase();
    let commentedPaths = null;
    if (state.fileFacet === "commented") {
      commentedPaths = new Set();
      for (const c of state.diffComments) commentedPaths.add(c.path);
    }
    return files.filter((f) => {
      if (q && !f.path.toLowerCase().includes(q)) return false;
      if (state.fileFacet === "critical" && !f.critical) return false;
      if (commentedPaths && !commentedPaths.has(f.path)) return false;
      if (state.fileFacet === "findings" && !(f.findingCount > 0)) return false;
      return true;
    });
  }

  function renderDiffView(ws) {
    ws.innerHTML = "";
    const layout = el("div", { class: "split-layout" });

    const sidebar = el("aside", { class: "side-panel" + (state.sidebarOpen ? "" : " collapsed"), id: "diff-sidebar" });
    const search = el("input", {
      type: "search",
      class: "filter-input",
      id: "file-filter-input",
      placeholder: "Filter files (/)",
      "aria-label": "Filter files",
      value: state.fileFilter,
      oninput: (e) => {
        state.fileFilter = e.target.value;
        const vis = filteredFiles();
        renderFileTree(vis);
        syncDiffFilter(vis);
      },
    });

    const files = state.payload.diff.files || [];
    const critCount = files.filter((f) => f.critical).length;
    const findCount = files.filter((f) => f.findingCount > 0).length;
    const pills = el("div", { class: "filter-pills" }, [
      facetBtn("all", "All (" + files.length + ")"),
      critCount > 0 && facetBtn("critical", "Critical (" + critCount + ")"),
      findCount > 0 && facetBtn("findings", "With findings (" + findCount + ")"),
      facetBtn("commented", "With notes"),
    ]);
    sidebar.appendChild(el("div", { class: "sidebar-head" }, [search, pills]));
    sidebar.appendChild(el("div", { class: "file-list", id: "file-list" }));
    layout.appendChild(sidebar);

    const main = el("div", { class: "main-pane" });
    const sideToggleBtn = sideToggle("files");
    const diffModeSeg = segButtons(state.diffMode, [
      ["unified", "Unified", "Old and new lines in one column (s)"],
      ["split", "Side by side", "Old version left, new version right (s)"],
    ], (id) => setDiffMode(id), "diff-modes");
    const collapseAllBtn = files.length > 0 ? el("button", {
      type: "button",
      class: "ghost-btn compact",
      text: state.collapsedFiles.size === files.length ? "Expand all" : "Collapse all",
      onclick: toggleCollapseAll,
    }) : null;

    main.appendChild(el("div", { class: "pane-toolbar" }, [
      el("div", { class: "toolbar-left" }, [
        sideToggleBtn,
        el("div", { class: "toolbar-left view-toggle" }, [diffModeSeg, kbd("s")]),
      ]),
      el("div", { class: "toolbar-right" }, [
        critCount > 0 && el("button", {
          type: "button",
          class: "ghost-btn compact",
          id: "next-critical-btn",
          title: "Jump to the next critical file (n). Each file says why it is critical.",
          onclick: () => jumpNext((f) => f.critical, false),
        }, ["Next critical file", el("span", { class: "jump-pos", id: "next-critical-pos" }), kbd("n")]),
        collapseAllBtn,
      ]),
    ]));
    const scroll = el("div", { class: "diff-scroll", id: "diff-scroll" });
    main.appendChild(scroll);
    layout.appendChild(main);

    ws.appendChild(layout);

    const findingsByPath = {};
    for (const f of state.payload.findings || []) {
      if (!f.path) continue;
      const clean = f.path.replace(/^\.\//, "");
      (findingsByPath[clean] ||= []).push(f);
    }

    diffView = {
      scroll,
      cards: new Map(),
      visibleCards: [],
      sidebarItems: new Map(),
      activeSidebarPath: "",
      annotatedPaths: new Set(),
      findingsByPath,
      sideToggleBtn,
      collapseAllBtn,
      diffModeSeg,
      pills,
      emptyNode: null,
      mountQueue: [],
      mountTimer: 0,
      mountTimerKind: "",
      scrollRaf: 0,
      lastScrollAt: 0,
      lastVirtScrollTop: 0,
      hasVirtualizedCards: false,
    };

    // One delegated click handler for all diff lines instead of per-cell closures.
    scroll.addEventListener("click", (e) => {
      const td = e.target.closest("td.ln.clickable, td.code-cell.clickable");
      if (!td || !scroll.contains(td)) return;
      if (td.classList.contains("code-cell")) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
      }
      const card = td.closest(".diff-card");
      if (!card) return;
      const path = card.dataset.file;
      const tr = td.parentElement;
      const side = td.dataset.side || tr?.dataset.side;
      const lineNum = Number(td.dataset.line || tr?.dataset.line || 0);
      if (path && side && lineNum) onLineClick(e, path, side, lineNum);
    });

    // While off-screen cards are still queued or recycling/chunk virtualization is active,
    // coalesce scroll handling to one animation frame and pause background draining.
    scroll.addEventListener("scroll", () => {
      if (!diffView) return;
      diffView.lastScrollAt = performance.now();
      if (!window.__lavagnaRexPane && !diffView.mountQueue.length && !diffView.hasVirtualizedCards) return;
      if (window.__lavagnaRexPane) {
        const top = scroll.scrollTop;
        if (Math.abs(top - diffView.lastVirtScrollTop) < SYNC_SCROLL_MIN_DELTA_PX) return;
        diffView.lastVirtScrollTop = top;
        if (diffView.scrollRaf) { cancelAnimationFrame(diffView.scrollRaf); diffView.scrollRaf = 0; }
        mountQueuedNearViewport(true);
        return;
      }
      if (diffView.scrollRaf) return;
      diffView.scrollRaf = requestAnimationFrame(() => {
        if (!diffView) return;
        diffView.scrollRaf = 0;
        mountQueuedNearViewport(true);
      });
    }, { passive: true });

    const frag = document.createDocumentFragment();
    files.forEach((file) => {
      const rec = createDiffCard(file);
      diffView.cards.set(file.path, rec);
      frag.appendChild(rec.card);
    });
    scroll.appendChild(frag);

    const vis = filteredFiles();
    renderFileTree(vis);
    syncDiffFilter(vis, true);
    if (state.composer) {
      const rec = diffView.cards.get(state.composer.path);
      if (rec) focusComposer(rec.composerRow || rec.body);
    }
  }

  function facetBtn(id, label) {
    return el("button", {
      type: "button",
      class: "mini-pill" + (state.fileFacet === id ? " on" : ""),
      "aria-pressed": String(state.fileFacet === id),
      dataset: { facet: id },
      text: label,
      onclick: () => {
        state.fileFacet = id;
        state.activeFileIdx = 0;
        if (diffView) {
          diffView.pills.querySelectorAll(".mini-pill").forEach((b) => {
            const on = b.dataset.facet === id;
            b.classList.toggle("on", on);
            b.setAttribute("aria-pressed", String(on));
          });
          const vis = filteredFiles();
          renderFileTree(vis);
          syncDiffFilter(vis);
        } else {
          renderWorkspace();
        }
      },
    });
  }

  function cancelMountQueue() {
    if (!diffView) return;
    if (diffView.mountTimer) {
      if (diffView.mountTimerKind === "idle" && typeof cancelIdleCallback === "function") {
        cancelIdleCallback(diffView.mountTimer);
      } else {
        clearTimeout(diffView.mountTimer);
      }
      diffView.mountTimer = 0;
      diffView.mountTimerKind = "";
    }
    if (diffView.scrollRaf) {
      cancelAnimationFrame(diffView.scrollRaf);
      diffView.scrollRaf = 0;
    }
    diffView.mountQueue.length = 0;
  }

  function unmountCardBody(rec, keepPlaceholder) {
    if (rec.rendered) {
      cleanupHScrollIn(rec.body);
      rec.body.innerHTML = "";
      rec.rendered = false;
      rec.renderedMode = "";
      rec.rowIndex = null;
      rec.vchunks = null;
      rec.findingsMounted = false;
      rec.commentVersion = -1;
      rec.commentRows = [];
      rec.composerRow = null;
      rec.selectedEls = [];
      rec.inlineChunks.clear();
    }
    rec.body.style.minHeight = keepPlaceholder ? estimateCardBodyH(rec, state.diffMode) + "px" : "";
  }

  function ensureCardMounted(rec) {
    if (!diffView || !rec || rec.card.hidden || state.collapsedFiles.has(rec.file.path)) return false;
    if (rec.rendered && rec.renderedMode === state.diffMode) return true;
    const idx = diffView.mountQueue.indexOf(rec);
    if (idx >= 0) diffView.mountQueue.splice(idx, 1);
    mountCardBody(rec);
    return true;
  }

  function mountCardPreservingScroll(rec) {
    const sc = diffView && diffView.scroll;
    const above = sc && sc.scrollTop > 0 && (rec.card.offsetTop + rec.card.offsetHeight) <= sc.scrollTop;
    const beforeH = above ? rec.card.offsetHeight : 0;
    mountCardBody(rec);
    if (above) {
      const delta = rec.card.offsetHeight - beforeH;
      if (delta) {
        sc.scrollTop += delta;
        diffView.lastVirtScrollTop = sc.scrollTop;
      }
    }
  }

  function chunkCoversLine(chunk, side, line) {
    if (!line) return false;
    if (side === "old") return chunk.oldMax >= chunk.oldMin && line >= chunk.oldMin && line <= chunk.oldMax;
    return chunk.newMax >= chunk.newMin && line >= chunk.newMin && line <= chunk.newMax;
  }

  function chunkHasActiveAnnotation(rec, chunk) {
    if (rec.inlineChunks.get(chunk.el) > 0) return true;
    const comp = state.composer && state.composer.path === rec.file.path ? state.composer : null;
    if (comp) {
      const s = Math.min(comp.startLine, comp.endLine);
      const e = Math.max(comp.startLine, comp.endLine);
      if (comp.side === "old") {
        if (chunk.oldMax >= chunk.oldMin && e >= chunk.oldMin && s <= chunk.oldMax) return true;
      } else if (chunk.newMax >= chunk.newMin && e >= chunk.newMin && s <= chunk.newMax) {
        return true;
      }
    }
    return false;
  }

  function mountVChunk(rec, chunk, mode) {
    if (chunk.mounted) return;
    chunk.el.innerHTML = buildVChunkHTML(chunk, mode);
    chunk.el.style.minHeight = "";
    chunk.mounted = true;
    rec.rowIndex = null;
  }

  function unmountVChunk(rec, chunk, exactH) {
    if (!chunk.mounted) return;
    chunk.el.innerHTML = "";
    chunk.el.style.minHeight = (exactH > 0 ? exactH : chunk.estH) + "px";
    chunk.mounted = false;
    rec.rowIndex = null;
  }

  function ensureChunksForAnnotations(rec, fileFindings, fileComments, comp) {
    if (!rec.vchunks || !rec.vchunks.length) return;
    const mode = rec.renderedMode || state.diffMode;
    let mountedAny = false;
    const mountMatching = (side, line) => {
      for (let i = 0; i < rec.vchunks.length; i++) {
        const ch = rec.vchunks[i];
        if (!ch.mounted && chunkCoversLine(ch, side, line)) {
          mountVChunk(rec, ch, mode);
          mountedAny = true;
        }
      }
    };
    if (fileFindings) {
      for (let i = 0; i < fileFindings.length; i++) mountMatching("new", fileFindings[i].line);
    }
    if (fileComments) {
      for (let i = 0; i < fileComments.length; i++) mountMatching(fileComments[i].side, fileComments[i].endLine);
    }
    if (comp) {
      const s = Math.min(comp.startLine, comp.endLine);
      const e = Math.max(comp.startLine, comp.endLine);
      for (let i = 0; i < rec.vchunks.length; i++) {
        const ch = rec.vchunks[i];
        if (ch.mounted) continue;
        const hit = comp.side === "old"
          ? (ch.oldMax >= ch.oldMin && e >= ch.oldMin && s <= ch.oldMax)
          : (ch.newMax >= ch.newMin && e >= ch.newMin && s <= ch.newMax);
        if (hit) {
          mountVChunk(rec, ch, mode);
          mountedAny = true;
        }
      }
    }
    if (mountedAny) rec.rowIndex = null;
  }

  function scheduleFollowupScrollMount() {
    if (!diffView || diffView.scrollRaf) return;
    diffView.scrollRaf = requestAnimationFrame(() => {
      if (!diffView) return;
      diffView.scrollRaf = 0;
      mountQueuedNearViewport(true);
      if (typeof window.__dlvpPing === "function") window.__dlvpPing();
    });
  }

  function mountQueuedNearViewport(fromScroll) {
    if (!diffView) return;
    const sc = diffView.scroll;
    const scrollTop = sc.scrollTop;
    diffView.lastVirtScrollTop = scrollTop;
    const viewH = sc.clientHeight || 900;
    const mountTop = scrollTop - 900;
    const mountBottom = scrollTop + viewH + 1400;
    const keepTop = scrollTop - 3600;
    const keepBottom = scrollTop + viewH + 3600;
    const scRect = sc.getBoundingClientRect();

    // PASS 1 (reads only): inspect rendered cards and virtualized chunks with zero DOM writes.
    const cardsToUnmount = [];
    const chunksToUnmount = [];
    const chunksToMount = [];
    const isRex = Boolean(window.__lavagnaRexPane);
    const vis = diffView.visibleCards;
    let hasVirtualized = false;

    for (let i = 0; i < vis.length; i++) {
      const rec = vis[i];
      if (!rec.rendered || state.collapsedFiles.has(rec.file.path)) continue;
      const cardRect = rec.card.getBoundingClientRect();
      const cTop = cardRect.top - scRect.top + scrollTop;
      const cBottom = cardRect.bottom - scRect.top + scrollTop;

      if (isRex && !diffView.annotatedPaths.has(rec.file.path) && (cBottom < keepTop || cTop > keepBottom)) {
        cardsToUnmount.push({ rec, exactH: rec.body.offsetHeight });
        continue;
      }

      if (rec.vchunks && rec.vchunks.length) {
        hasVirtualized = true;
        const nearCard = cBottom >= mountTop && cTop <= mountBottom;
        for (let j = 0; j < rec.vchunks.length; j++) {
          const ch = rec.vchunks[j];
          if (!ch.mounted && !nearCard) continue;
          const r = ch.el.getBoundingClientRect();
          const vTop = r.top - scRect.top;
          const vBottom = r.bottom - scRect.top;
          if (ch.mounted) {
            if ((vBottom < -900 || vTop > viewH + 1400) && !chunkHasActiveAnnotation(rec, ch)) {
              chunksToUnmount.push({ rec, chunk: ch, exactH: r.height });
            }
          } else if (vBottom >= -900 && vTop <= viewH + 1400) {
            chunksToMount.push({ rec, chunk: ch, above: scrollTop > 0 && vBottom <= 0, beforeH: r.height });
          }
        }
      }
    }
    diffView.hasVirtualizedCards = hasVirtualized;

    // Also measure queued cards (reads only) before performing any DOM writes.
    const cardsToMount = [];
    const remaining = [];
    if (diffView.mountQueue.length) {
      for (let i = 0; i < diffView.mountQueue.length; i++) {
        const rec = diffView.mountQueue[i];
        if (rec.card.hidden || state.collapsedFiles.has(rec.file.path) || (rec.rendered && rec.renderedMode === state.diffMode)) {
          continue;
        }
        const cardRect = rec.card.getBoundingClientRect();
        const cTop = cardRect.top - scRect.top + scrollTop;
        const cH = cardRect.height;
        const cBottom = cTop + cH;
        if (cBottom >= mountTop && cTop <= mountBottom) {
          cardsToMount.push({ rec, above: scrollTop > 0 && cBottom <= scrollTop, beforeH: cH });
        } else {
          remaining.push(rec);
        }
      }
    }

    // PASS 2 (writes only): unmount distant cards and distant virtualized chunks.
    for (let i = 0; i < cardsToUnmount.length; i++) {
      const item = cardsToUnmount[i];
      unmountCardBody(item.rec, false);
      if (item.exactH > 0) item.rec.body.style.minHeight = item.exactH + "px";
      remaining.push(item.rec);
    }
    for (let i = 0; i < chunksToUnmount.length; i++) {
      const item = chunksToUnmount[i];
      unmountVChunk(item.rec, item.chunk, item.exactH);
    }

    // PASS 3 (writes with per-frame budget): mount near chunks and near cards.
    const t0 = fromScroll ? performance.now() : 0;
    let budgetExceeded = false;
    const mountedChunks = [];
    const mountedCards = [];
    let hasAbove = false;

    for (let i = 0; i < chunksToMount.length; i++) {
      if (fromScroll && i > 0 && performance.now() - t0 >= DIFF_FRAME_MOUNT_BUDGET_MS) {
        budgetExceeded = true;
        break;
      }
      const item = chunksToMount[i];
      mountVChunk(item.rec, item.chunk, item.rec.renderedMode || state.diffMode);
      mountedChunks.push(item);
      if (item.above) hasAbove = true;
    }

    let cardsMountedCount = 0;
    for (let i = 0; i < cardsToMount.length; i++) {
      if (fromScroll && (cardsMountedCount >= DIFF_FRAME_MAX_CARDS || (cardsMountedCount > 0 && performance.now() - t0 >= DIFF_FRAME_MOUNT_BUDGET_MS) || budgetExceeded)) {
        budgetExceeded = true;
        remaining.push(cardsToMount[i].rec);
        continue;
      }
      const item = cardsToMount[i];
      mountCardBody(item.rec);
      mountedCards.push(item);
      cardsMountedCount++;
      if (item.above) hasAbove = true;
    }

    diffView.mountQueue = remaining;

    // PASS 4 (reads only, if needed): preserve scroll position when elements above the viewport changed height.
    if (hasAbove) {
      let delta = 0;
      for (let i = 0; i < mountedChunks.length; i++) {
        if (mountedChunks[i].above) delta += mountedChunks[i].chunk.el.getBoundingClientRect().height - mountedChunks[i].beforeH;
      }
      for (let i = 0; i < mountedCards.length; i++) {
        if (mountedCards[i].above) delta += mountedCards[i].rec.card.getBoundingClientRect().height - mountedCards[i].beforeH;
      }
      if (delta) {
        sc.scrollTop += delta;
        diffView.lastVirtScrollTop = sc.scrollTop;
      }
    }

    if (budgetExceeded) scheduleFollowupScrollMount();
    if (!remaining.length && !budgetExceeded) cancelMountQueue();
  }

  function kickMountQueue(delayMs) {
    // In the Rex pane, keep off-screen diff cards unmounted until scrolled near
    // or jumped to; this avoids 30+ off-screen MutationObserver snapshots and keeps
    // tab switches and 80-file scrolling at 60fps.
    if (window.__lavagnaRexPane) return;
    if (!diffView || !diffView.mountQueue.length || diffView.mountTimer) return;
    if (delayMs > 0 || typeof requestIdleCallback !== "function") {
      diffView.mountTimerKind = "timeout";
      diffView.mountTimer = setTimeout(() => drainMountQueue(null), delayMs > 0 ? delayMs : 16);
    } else {
      diffView.mountTimerKind = "idle";
      diffView.mountTimer = requestIdleCallback(drainMountQueue, { timeout: 120 });
    }
  }

  function drainMountQueue(deadline) {
    if (!diffView) return;
    diffView.mountTimer = 0;
    diffView.mountTimerKind = "";
    const sinceScroll = performance.now() - diffView.lastScrollAt;
    if (diffView.lastScrollAt && sinceScroll < 180) {
      kickMountQueue(Math.ceil(180 - sinceScroll));
      return;
    }
    const t0 = performance.now();
    while (diffView.mountQueue.length) {
      const rec = diffView.mountQueue.pop();
      if (rec.card.hidden || state.collapsedFiles.has(rec.file.path)) continue;
      if (rec.rendered && rec.renderedMode === state.diffMode) continue;
      mountCardPreservingScroll(rec);
      const elapsed = performance.now() - t0;
      if (elapsed >= 8 || (deadline && !deadline.didTimeout && deadline.timeRemaining() < 2)) break;
    }
    if (diffView.mountQueue.length) kickMountQueue(0);
  }

  function scheduleDiffMount(initialLayout) {
    if (!diffView) return;
    cancelMountQueue();
    const pending = [];
    let totalPendingRows = 0;
    diffView.cards.forEach((rec) => {
      if (rec.card.hidden || state.collapsedFiles.has(rec.file.path)) return;
      if (rec.rendered && rec.renderedMode === state.diffMode) return;
      rec.body.style.minHeight = estimateCardBodyH(rec, state.diffMode) + "px";
      pending.push(rec);
      totalPendingRows += rec.rowEstimate;
    });
    if (!pending.length) return;

    // Small and medium diffs mount in full immediately.
    if (totalPendingRows <= DIFF_SYNC_ROW_BUDGET) {
      for (const rec of pending) mountCardBody(rec);
      return;
    }

    const sc = diffView.scroll;
    const viewTop = initialLayout ? 0 : sc.scrollTop;
    const viewH = (initialLayout ? window.innerHeight : sc.clientHeight) || 900;
    const nearTop = viewTop - 400;
    const nearBottom = viewTop + viewH + 800;

    const immediate = [];
    const deferred = [];
    let estY = 14;

    for (const rec of pending) {
      let cTop, cBottom;
      if (initialLayout) {
        cTop = estY;
        cBottom = cTop + 46 + estimateCardBodyH(rec, state.diffMode);
        estY = cBottom + 14;
      } else {
        cTop = rec.card.offsetTop;
        cBottom = cTop + rec.card.offsetHeight;
      }
      const inView = cBottom >= nearTop && cTop <= nearBottom;
      const isComposer = state.composer && state.composer.path === rec.file.path;
      if (inView || isComposer) {
        immediate.push(rec);
      } else {
        const dist = cTop < viewTop ? viewTop - cBottom : cTop - (viewTop + viewH);
        deferred.push({ rec, dist: Math.max(0, dist) });
      }
    }

    for (const rec of immediate) mountCardBody(rec);
    if (deferred.length) {
      // Sort descending by distance so pop() yields the nearest off-screen card in O(1).
      deferred.sort((a, b) => b.dist - a.dist);
      diffView.mountQueue = deferred.map((d) => d.rec);
      kickMountQueue();
    }
  }

  function findViewportAnchorCard() {
    if (!diffView || !diffView.visibleCards.length) return null;
    const top = diffView.scroll.scrollTop;
    const vis = diffView.visibleCards;
    let lo = 0;
    let hi = vis.length - 1;
    let hit = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (vis[mid].card.offsetTop <= top + 24) {
        hit = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const best = vis[hit];
    return { rec: best, offset: top - best.card.offsetTop };
  }

  function setDiffMode(mode) {
    if (state.diffMode === mode) return;
    state.diffMode = mode;
    if (!diffView) { renderWorkspace(); return; }
    diffView.diffModeSeg.querySelectorAll("button").forEach((b) => {
      const on = b.dataset.value === mode;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
    cancelMountQueue();
    const anchor = findViewportAnchorCard();
    diffView.cards.forEach((rec) => {
      const keepPlaceholder = !rec.card.hidden && !state.collapsedFiles.has(rec.file.path);
      if (rec.rendered || keepPlaceholder) unmountCardBody(rec, keepPlaceholder);
    });
    if (anchor) {
      ensureCardMounted(anchor.rec);
      const clampedOffset = Math.min(anchor.offset, Math.max(0, anchor.rec.card.offsetHeight - 120));
      diffView.scroll.scrollTop = Math.max(0, anchor.rec.card.offsetTop + clampedOffset);
    }
    scheduleDiffMount(false);
    if (anchor) {
      const clampedOffset = Math.min(anchor.offset, Math.max(0, anchor.rec.card.offsetHeight - 120));
      diffView.scroll.scrollTop = Math.max(0, anchor.rec.card.offsetTop + clampedOffset);
    }
    mountQueuedNearViewport();
    if (state.composer) {
      const rec = diffView.cards.get(state.composer.path);
      if (rec) {
        ensureCardMounted(rec);
        focusComposer(rec.composerRow || rec.body);
      }
    }
  }

  function updateCollapseAllBtn() {
    if (!diffView || !diffView.collapseAllBtn) return;
    const files = state.payload.diff?.files || [];
    const allCollapsed = files.length > 0 && state.collapsedFiles.size === files.length;
    diffView.collapseAllBtn.textContent = allCollapsed ? "Expand all" : "Collapse all";
  }

  function toggleCollapseAll() {
    const files = state.payload.diff?.files || [];
    const allCollapsed = files.length > 0 && state.collapsedFiles.size === files.length;
    if (allCollapsed) state.collapsedFiles.clear();
    else files.forEach((f) => state.collapsedFiles.add(f.path));
    if (!diffView) { renderWorkspace(); return; }
    cancelMountQueue();
    if (!allCollapsed) {
      diffView.cards.forEach((rec) => applyCardCollapsed(rec, true));
    } else {
      diffView.cards.forEach((rec) => {
        rec.collapseBtn.setAttribute("aria-expanded", "true");
        rec.collapseBtn.textContent = "Collapse";
        rec.body.hidden = false;
      });
      scheduleDiffMount(false);
    }
    updateCollapseAllBtn();
  }

  function setCardCollapsed(path, collapsed) {
    if (collapsed) state.collapsedFiles.add(path);
    else state.collapsedFiles.delete(path);
    if (!diffView) { renderDiffContent(); return; }
    const rec = diffView.cards.get(path);
    if (rec) applyCardCollapsed(rec, collapsed);
    if (collapsed) mountQueuedNearViewport();
    updateCollapseAllBtn();
  }

  function applyCardCollapsed(rec, collapsed) {
    rec.collapseBtn.setAttribute("aria-expanded", String(!collapsed));
    rec.collapseBtn.textContent = collapsed ? "Expand" : "Collapse";
    if (collapsed) {
      unmountCardBody(rec, false);
      rec.body.hidden = true;
    } else {
      rec.body.hidden = false;
      if (!rec.card.hidden && (!rec.rendered || rec.renderedMode !== state.diffMode)) {
        ensureCardMounted(rec);
      }
    }
  }

  function createDiffCard(file) {
    const collapsed = state.collapsedFiles.has(file.path);
    const card = el("article", {
      class: "diff-card" + (file.critical ? " is-critical" : ""),
      dataset: { file: file.path },
    });

    const titleChildren = [
      el("span", { class: "st-badge st-" + file.status, title: STATUS_LABEL[file.status] || file.status, text: file.status }),
      el("span", {
        class: "diff-card-path",
        text: file.oldPath ? file.oldPath + " → " + file.path : file.path,
        title: file.path,
      }),
    ];
    (file.risks || []).forEach((r) => {
      titleChildren.push(el("span", {
        class: "risk-pill",
        title: RISK_TITLE[r.tag] || RISK_TITLE_BUILTIN,
        text: (RISK_LABEL[r.tag] || r.tag) + " · " + r.why,
      }));
    });

    const collapseBtn = el("button", {
      type: "button",
      class: "ghost-btn compact",
      "aria-expanded": String(!collapsed),
      text: collapsed ? "Expand" : "Collapse",
      onclick: () => setCardCollapsed(file.path, !state.collapsedFiles.has(file.path)),
    });

    card.appendChild(el("div", { class: "diff-card-head" }, [
      el("div", { class: "diff-card-title" }, titleChildren),
      el("div", { class: "diff-stats" }, [
        file.adds > 0 && el("span", { class: "stat-add", title: plural(file.adds, "line added", "lines added"), text: "+" + file.adds }),
        file.dels > 0 && el("span", { class: "stat-del", title: plural(file.dels, "line removed", "lines removed"), text: "−" + file.dels }),
        collapseBtn,
      ]),
    ]));

    const body = el("div", { class: "diff-card-body" });
    body.hidden = collapsed;
    card.appendChild(body);
    let rowEstimate = 0;
    for (const h of file.hunks || []) rowEstimate += (h.lines || []).length;
    return {
      file,
      card,
      body,
      collapseBtn,
      rendered: false,
      renderedMode: "",
      rowIndex: null,
      vchunks: null,
      rowEstimate,
      metrics: null,
      findingsMounted: false,
      commentVersion: -1,
      commentRows: [],
      composerRow: null,
      selectedEls: [],
      inlineChunks: new Map(),
    };
  }

  function ensureFileMetrics(rec) {
    if (rec.metrics) return rec.metrics;
    const file = rec.file;
    let maxLine = 0;
    let maxCols = 0;
    let unifiedRows = 0;
    let splitRows = 0;
    const hunks = file.hunks || [];
    for (const h of hunks) {
      const lines = h.lines || [];
      unifiedRows += lines.length;
      let i = 0;
      while (i < lines.length) {
        const l = lines[i];
        if (l.kind === "ctx") {
          if (l.oldLine > maxLine) maxLine = l.oldLine;
          if (l.newLine > maxLine) maxLine = l.newLine;
          const cols = (l.raw ?? "").length;
          if (cols > maxCols) maxCols = cols;
          splitRows++;
          i++;
          continue;
        }
        let dels = 0;
        let adds = 0;
        while (i < lines.length && lines[i].kind === "del") {
          const d = lines[i];
          if (d.oldLine > maxLine) maxLine = d.oldLine;
          const c = (d.raw ?? "").length;
          if (c > maxCols) maxCols = c;
          dels++;
          i++;
        }
        while (i < lines.length && lines[i].kind === "add") {
          const a = lines[i];
          if (a.newLine > maxLine) maxLine = a.newLine;
          const c = (a.raw ?? "").length;
          if (c > maxCols) maxCols = c;
          adds++;
          i++;
        }
        splitRows += dels > adds ? dels : adds;
      }
    }
    rec.metrics = {
      maxLine,
      maxCols,
      unifiedRows,
      splitRows,
      estUnifiedH: hunks.length ? hunks.length * DIFF_HUNK_H + unifiedRows * DIFF_ROW_H : 58,
      estSplitH: hunks.length ? hunks.length * DIFF_HUNK_H + splitRows * DIFF_ROW_H : 58,
    };
    return rec.metrics;
  }

  function estimateCardBodyH(rec, mode) {
    const file = rec.file;
    if (file.binary || file.truncated || !file.hunks || !file.hunks.length) return 58;
    if (rec.metrics) return mode === "split" ? rec.metrics.estSplitH : rec.metrics.estUnifiedH;
    const rows = mode === "split" ? Math.ceil(rec.rowEstimate * 0.75) : rec.rowEstimate;
    return file.hunks.length * DIFF_HUNK_H + rows * DIFF_ROW_H;
  }

  function mountCardBody(rec) {
    const file = rec.file;
    rec.body.innerHTML = "";
    rec.body.style.minHeight = "";
    rec.rendered = true;
    rec.renderedMode = state.diffMode;
    rec.rowIndex = null;
    rec.findingsMounted = false;
    rec.commentVersion = -1;
    rec.commentRows = [];
    rec.composerRow = null;
    rec.selectedEls = [];
    rec.inlineChunks.clear();

    if (file.binary) {
      rec.body.appendChild(el("div", { class: "empty-state inline" }, [
        el("strong", { text: "Binary file" }),
        el("span", { text: "Its contents can't be shown here. Open it locally to check it." }),
      ]));
      return;
    }
    if (file.truncated) {
      rec.body.appendChild(el("div", { class: "empty-state inline" }, [
        el("strong", { text: "Too large to show here" }),
        el("span", { text: "Open this file locally to read it. You can still leave notes on the other files." }),
      ]));
      return;
    }
    if (!file.hunks || file.hunks.length === 0) {
      rec.body.appendChild(el("div", { class: "empty-state inline" }, [
        el("strong", { text: "No line changes" }),
        el("span", { text: "Only the file's name or mode changed, so there are no lines to review." }),
      ]));
      return;
    }

    const fileFindings = diffView.findingsByPath[file.path] || [];
    const fileTopFindings = fileFindings.filter((f) => !f.line);
    if (fileTopFindings.length) {
      rec.body.appendChild(el("div", { class: "doc-inline-slot file-findings" }, fileTopFindings.map((f) => renderFindingCard(f, false))));
    }

    const m = ensureFileMetrics(rec);
    const frame = el("div", { class: "hscroll-frame diff-hscroll-frame" });
    const wrap = el("div", { class: "diff-table-wrap hscroll-view" });
    const digits = String(m.maxLine || 1).length;
    wrap.style.setProperty("--ln-w", Math.max(48, 32 + digits * 8) + "px");
    if (state.diffMode !== "split") {
      wrap.style.setProperty("--max-cols", String(m.maxCols));
    }

    const totalRows = state.diffMode === "split" ? m.splitRows : m.unifiedRows;
    if (totalRows > DIFF_VCHUNK_THRESHOLD) {
      const container = el("div", { class: "diff-chunks" + (state.diffMode === "split" ? " split-chunks" : "") });
      const vchunks = buildVChunkSpecs(file, state.diffMode);
      const sc = diffView.scroll;
      const scrollTop = sc ? sc.scrollTop : 0;
      const viewH = (sc && sc.clientHeight) || 900;
      const cardTop = rec.card.offsetTop || 0;
      let y = cardTop + 44;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < vchunks.length; i++) {
        const ch = vchunks[i];
        const div = document.createElement("div");
        div.className = "diff-chunk diff-vchunk";
        div.style.minHeight = ch.estH + "px";
        ch.el = div;
        ch.mounted = false;
        frag.appendChild(div);
        const inView = (y + ch.estH) >= (scrollTop - 900) && y <= (scrollTop + viewH + 1400);
        if (inView || i === 0) {
          mountVChunk(rec, ch, state.diffMode);
        }
        y += ch.estH;
      }
      container.appendChild(frag);
      wrap.appendChild(container);
      rec.vchunks = vchunks;
      diffView.hasVirtualizedCards = true;
    } else {
      rec.vchunks = null;
      wrap.innerHTML = state.diffMode === "split" ? buildSplitChunksHTML(file) : buildUnifiedChunksHTML(file);
    }
    frame.appendChild(wrap);
    rec.body.appendChild(frame);
    enhanceHScroll(frame, wrap, { dragPan: false, deferSync: true });

    const hasInlineFindings = fileFindings.length > fileTopFindings.length;
    const hasComments = state.diffComments.some((c) => c.path === file.path);
    const hasComposer = state.composer && state.composer.path === file.path;
    if (hasInlineFindings || hasComments || hasComposer) {
      syncCardAnnotations(file.path);
    } else {
      rec.findingsMounted = true;
      rec.commentVersion = state.diffCommentsVersion;
    }
  }

  function syncDiffFilter(filesArg, initialLayout) {
    if (!diffView) return;
    const files = filesArg || filteredFiles();
    const visible = new Set(files.map((f) => f.path));

    if (diffView.emptyNode) {
      diffView.emptyNode.remove();
      diffView.emptyNode = null;
    }

    const visibleCards = [];
    diffView.cards.forEach((rec, path) => {
      const show = visible.has(path);
      rec.card.hidden = !show;
      if (show) visibleCards.push(rec);
    });
    diffView.visibleCards = visibleCards;
    diffView.hasVirtualizedCards = visibleCards.some((rec) => rec.rendered && rec.vchunks && rec.vchunks.length > 0);

    if (files.length) {
      scheduleDiffMount(Boolean(initialLayout));
      if (diffView.hasVirtualizedCards) mountQueuedNearViewport(false);
    } else {
      cancelMountQueue();
      const node = (state.payload.diff.files || []).length === 0
        ? emptyState("No changes in this range", "There is nothing to read here. You can still approve and send, or cancel the review.")
        : emptyState("No files match this filter", "Clear the filter to see every changed file.", el("button", {
            type: "button",
            class: "ghost-btn compact",
            text: "Clear filter",
            onclick: () => {
              state.fileFilter = "";
              state.fileFacet = "all";
              const inp = $("file-filter-input");
              if (inp) inp.value = "";
              diffView.pills.querySelectorAll(".mini-pill").forEach((b) => {
                const on = b.dataset.facet === "all";
                b.classList.toggle("on", on);
                b.setAttribute("aria-pressed", String(on));
              });
              const vis = filteredFiles();
              renderFileTree(vis);
              syncDiffFilter(vis);
            },
          }));
      diffView.emptyNode = node;
      diffView.scroll.appendChild(node);
    }
    updateHint();
  }

  function renderFileTree(filesArg) {
    const list = $("file-list");
    if (!list) return;
    list.innerHTML = "";
    if (diffView) {
      diffView.sidebarItems.clear();
      diffView.activeSidebarPath = "";
    }
    const files = filesArg || filteredFiles();
    updateCriticalPos(files);
    if (!files.length) {
      list.appendChild(el("div", { class: "side-empty", text: "No files match this filter." }));
      return;
    }
    const commentCounts = new Map();
    for (const c of state.diffComments) {
      commentCounts.set(c.path, (commentCounts.get(c.path) || 0) + 1);
    }
    const frag = document.createDocumentFragment();
    files.forEach((f, idx) => {
      const slash = f.path.lastIndexOf("/");
      const base = slash >= 0 ? f.path.slice(slash + 1) : f.path;
      const dir = slash >= 0 ? f.path.slice(0, slash) : "";
      const cCount = commentCounts.get(f.path) || 0;
      const cntTag = cCount > 0 ? el("span", { class: "cnt-tag", title: plural(cCount, "note", "notes"), text: String(cCount) }) : null;
      const badges = el("div", { class: "file-badges" }, [
        f.critical && el("span", { class: "critical-tag", title: "Critical: " + riskSummary(f), text: "Critical" }),
        f.findingCount > 0 && el("span", { class: "find-tag", title: plural(f.findingCount, "finding", "findings"), text: String(f.findingCount) }),
        cntTag,
      ]);

      const btn = el("button", {
        type: "button",
        class: "file-item" + (idx === state.activeFileIdx ? " active" : ""),
        title: f.path,
        onclick: () => {
          state.activeFileIdx = idx;
          setActiveSidebarFile(f.path);
          if (state.collapsedFiles.has(f.path)) setCardCollapsed(f.path, false);
          if (window.innerWidth <= 820) setSidebarOpen(false);
          scrollToFile(f.path);
        },
      }, [
        el("span", { class: "st-badge st-" + f.status, title: STATUS_LABEL[f.status] || f.status, text: f.status }),
        el("div", { class: "file-path-col" }, [
          el("div", { class: "file-base", text: base }),
          dir && el("div", { class: "file-dir", text: dir }),
        ]),
        badges,
      ]);
      if (diffView) {
        diffView.sidebarItems.set(f.path, { btn, badges, cntTag });
        if (idx === state.activeFileIdx) diffView.activeSidebarPath = f.path;
      }
      frag.appendChild(btn);
    });
    list.appendChild(frag);
  }

  function syncSidebarNoteCounts() {
    if (!diffView) return;
    const commentCounts = new Map();
    for (const c of state.diffComments) {
      commentCounts.set(c.path, (commentCounts.get(c.path) || 0) + 1);
    }
    diffView.sidebarItems.forEach((entry, path) => {
      const n = commentCounts.get(path) || 0;
      if (n > 0) {
        const text = String(n);
        const title = plural(n, "note", "notes");
        if (entry.cntTag) {
          if (entry.cntTag.textContent !== text) entry.cntTag.textContent = text;
          if (entry.cntTag.title !== title) entry.cntTag.title = title;
        } else {
          entry.cntTag = el("span", { class: "cnt-tag", title, text });
          entry.badges.appendChild(entry.cntTag);
        }
      } else if (entry.cntTag) {
        entry.cntTag.remove();
        entry.cntTag = null;
      }
    });
  }

  function setActiveSidebarFile(path, filesArg) {
    if (!diffView) return;
    if (diffView.activeSidebarPath && diffView.activeSidebarPath !== path) {
      const prev = diffView.sidebarItems.get(diffView.activeSidebarPath);
      if (prev) prev.btn.classList.remove("active");
    }
    const next = diffView.sidebarItems.get(path);
    if (next) next.btn.classList.add("active");
    diffView.activeSidebarPath = path;
    updateCriticalPos(filesArg);
  }

  function riskSummary(file) {
    return (file.risks || []).map((r) => (RISK_LABEL[r.tag] || r.tag) + " (" + r.why + ")").join(", ");
  }

  // Where the reader is among the critical files the filter leaves visible.
  function updateCriticalPos(filesArg) {
    const pos = $("next-critical-pos");
    if (!pos) return;
    const files = filesArg || filteredFiles();
    const critical = files.filter((f) => f.critical);
    const active = files[state.activeFileIdx];
    const at = active && active.critical ? critical.indexOf(active) : -1;
    let text = "";
    if (critical.length) text = " · " + (at >= 0 ? (at + 1) + " of " + critical.length : plural(critical.length, "file", "files"));
    if (pos.textContent !== text) pos.textContent = text;
  }

  function renderDiffContent() {
    if (!diffView) return;
    syncDiffFilter();
    syncDiffAnnotations();
  }

  function onLineClick(e, path, side, lineNum) {
    if (!lineNum) return;
    if (e.shiftKey && state.composer && state.composer.path === path && state.composer.side === side) {
      state.composer.endLine = lineNum;
    } else {
      openComposer("composer", { path, side, startLine: lineNum, endLine: lineNum, tag: "fix", text: "" });
    }
    syncDiffAnnotations();
    if (diffView) {
      const rec = diffView.cards.get(path);
      if (rec) focusComposer(rec.composerRow || rec.body);
    }
    updateFooter();
  }

  // Lazy client-side diff highlighter (runs only when a file card or vchunk is mounted).
  const _wset = (s) => new Set(s.split(" "));
  const _C_LIT = _wset("true false null");
  const _JS_KW = _wset("async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield");
  const _TS_KW = _wset("async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield abstract any as asserts boolean declare enum implements infer interface is keyof namespace never number private protected public readonly satisfies string symbol type unknown");
  const _LEX_JS = { cmt: "//", blk: "/*", blkEnd: "*/", q: "\"'`", kw: _JS_KW, lit: _wset("true false null undefined NaN Infinity") };
  const _LEX_TS = { cmt: "//", blk: "/*", blkEnd: "*/", q: "\"'`", kw: _TS_KW, lit: _LEX_JS.lit };
  const _LEX_GO = { cmt: "//", blk: "/*", blkEnd: "*/", q: "\"'`", kw: _wset("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var any bool byte error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr"), lit: _wset("true false nil iota"), rawTick: true };
  const _LEX_PY = { cmt: "#", q: "\"'", kw: _wset("and as assert async await break class continue def del elif else except finally for from global if import in is lambda match case nonlocal not or pass raise return try while with yield self"), lit: _wset("True False None") };
  const _LEX_RS = { cmt: "//", blk: "/*", blkEnd: "*/", q: "\"", kw: _wset("as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64 String Vec Option Result Box"), lit: _wset("true false None Some Ok Err") };
  const _LEX_C = { cmt: "//", blk: "/*", blkEnd: "*/", q: "\"'", kw: _wset("auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while class namespace template typename public private protected virtual override new delete this using try catch throw nullptr constexpr bool @interface @implementation @end @property @synthesize @protocol id BOOL self super nil YES NO"), lit: _wset("true false NULL nullptr nil YES NO") };
  const _LEX_JSON = { q: "\"", lit: _C_LIT };
  const _LEX_CSS = { blk: "/*", blkEnd: "*/", q: "\"'", lit: _wset("important inherit initial unset none auto") };
  const _LEX_HTML = { blk: "<!--", blkEnd: "-->", q: "\"", kw: _wset("doctype html head body div span main section article header footer nav button input form table thead tbody tr th td pre code script style link meta svg path rect circle text g"), fold: true };
  const _LEX_YAML = { cmt: "#", q: "\"'", lit: _wset("true false null yes no on off"), yamlQ: true };
  const _LEX_SH = { cmt: "#", q: "\"'", kw: _wset("if then else elif fi case esac for while until do done in function return local export readonly set unset shift exit break continue source alias and or not end begin switch"), lit: _wset("true false"), noEscSingle: true };
  const _LEX_MD = { q: "`", kw: null, lit: null, md: true };
  const _DIFF_LEX = Object.assign(Object.create(null), {
    ".js": _LEX_JS, ".mjs": _LEX_JS, ".cjs": _LEX_JS, ".jsx": _LEX_JS,
    ".ts": _LEX_TS, ".mts": _LEX_TS, ".cts": _LEX_TS, ".tsx": _LEX_TS,
    ".go": _LEX_GO, ".py": _LEX_PY, ".rs": _LEX_RS,
    ".c": _LEX_C, ".h": _LEX_C, ".cc": _LEX_C, ".cpp": _LEX_C, ".cxx": _LEX_C, ".hpp": _LEX_C, ".m": _LEX_C, ".mm": _LEX_C,
    ".json": _LEX_JSON, ".css": _LEX_CSS,
    ".html": _LEX_HTML, ".htm": _LEX_HTML, ".xml": _LEX_HTML, ".svg": _LEX_HTML,
    ".yaml": _LEX_YAML, ".yml": _LEX_YAML,
    ".sh": _LEX_SH, ".bash": _LEX_SH, ".zsh": _LEX_SH, ".fish": _LEX_SH, "makefile": _LEX_SH,
    ".md": _LEX_MD, ".markdown": _LEX_MD, ".mdx": _LEX_MD,
  });

  function diffLexiconFor(filePath) {
    if (!filePath) return null;
    const s = filePath.lastIndexOf("/");
    const base = (s >= 0 ? filePath.slice(s + 1) : filePath).toLowerCase();
    const d = base.lastIndexOf(".");
    if (d >= 0) {
      const lx = _DIFF_LEX[base.slice(d)];
      if (lx) return lx;
    }
    return _DIFF_LEX[base] || null;
  }

  function _isWord(c) {
    return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c === 64;
  }

  function highlightRawLine(text, lx) {
    const n = text.length;
    if (n === 0) return "";
    if (lx.md && text.charCodeAt(0) === 35) return '<span class="hl-k">' + escHTML(text) + "</span>";
    let out = "";
    let plain = 0;
    const cmt = lx.cmt;
    const blk = lx.blk;
    const q = lx.q || "";
    const kw = lx.kw;
    const lit = lx.lit;
    for (let i = 0; i < n;) {
      const c = text.charCodeAt(i);
      if (cmt && text.startsWith(cmt, i)) {
        if (plain < i) out += escHTML(text.slice(plain, i));
        return out + '<span class="hl-c">' + escHTML(text.slice(i)) + "</span>";
      }
      if (blk && text.startsWith(blk, i)) {
        if (plain < i) out += escHTML(text.slice(plain, i));
        const end = text.indexOf(lx.blkEnd, i + blk.length);
        const stop = end < 0 ? n : end + lx.blkEnd.length;
        out += '<span class="hl-c">' + escHTML(text.slice(i, stop)) + "</span>";
        i = plain = stop;
        continue;
      }
      const ch = text[i];
      if (q && q.includes(ch)) {
        if (!lx.yamlQ || i === 0 || " \t:,[{".includes(text[i - 1])) {
          let end = i + 1;
          const esc = !((lx.noEscSingle && ch === "'") || (lx.rawTick && ch === "`"));
          while (end < n && text[end] !== ch) {
            if (esc && text[end] === "\\" && end + 1 < n) end++;
            end++;
          }
          if (end < n) end++;
          if (plain < i) out += escHTML(text.slice(plain, i));
          out += '<span class="hl-s">' + escHTML(text.slice(i, end)) + "</span>";
          i = plain = end;
          continue;
        }
      }
      if (c >= 48 && c <= 57) {
        let end = i + 1;
        while (end < n) {
          const nc = text.charCodeAt(end);
          if (nc === 46 && end + 1 < n && text.charCodeAt(end + 1) >= 48 && text.charCodeAt(end + 1) <= 57) { end++; continue; }
          if (!_isWord(nc)) break;
          end++;
        }
        if (plain < i) out += escHTML(text.slice(plain, i));
        out += '<span class="hl-n">' + escHTML(text.slice(i, end)) + "</span>";
        i = plain = end;
        continue;
      }
      if (_isWord(c)) {
        let end = i + 1;
        while (end < n && _isWord(text.charCodeAt(end))) end++;
        const word = text.slice(i, end);
        const key = lx.fold ? word.toLowerCase() : word;
        let cls = "";
        if (kw && kw.has(key)) cls = "k";
        else if (lit && lit.has(key)) cls = "l";
        else if (end < n && text.charCodeAt(end) === 40 && !lx.md) cls = "f";
        if (cls) {
          if (plain < i) out += escHTML(text.slice(plain, i));
          out += '<span class="hl-' + cls + '">' + escHTML(word) + "</span>";
          plain = end;
        }
        i = end;
        continue;
      }
      i++;
    }
    return plain === 0 ? escHTML(text) : (plain < n ? out + escHTML(text.slice(plain)) : out);
  }

  function renderDiffLineHTML(line, lex) {
    const raw = line.raw ?? "";
    if (raw === "") return "";
    return lex ? highlightRawLine(raw, lex) : escHTML(raw);
  }

  function buildUnifiedRowHTML(line, lex) {
    const side = line.kind === "del" ? "old" : "new";
    const anchorLine = side === "old" ? line.oldLine : line.newLine;
    const sigil = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
    const oldTd = line.oldLine ? '<td class="ln clickable">' + line.oldLine + "</td>" : '<td class="ln"></td>';
    const newTd = line.newLine ? '<td class="ln clickable">' + line.newLine + "</td>" : '<td class="ln"></td>';
    return (
      '<tr class="dline ' + line.kind + '" data-side="' + side + '" data-line="' + (anchorLine || "") + '">' +
      oldTd + newTd +
      '<td class="code-cell clickable"><span class="sigil">' + sigil + "</span><span>" + renderDiffLineHTML(line, lex) + "</span></td></tr>"
    );
  }

  function buildSplitRowHTML(left, right, lex) {
    let lHtml;
    if (left) {
      const lSide = left.kind === "del" ? "old" : "new";
      const lNum = left.kind === "del" ? left.oldLine : left.newLine;
      const cls = left.kind === "del" ? "del" : "ctx";
      const attrs = ' data-side="' + lSide + '" data-line="' + (lNum || "") + '"';
      const lnTd = left.oldLine
        ? '<td class="ln clickable ' + cls + '"' + attrs + ">" + left.oldLine + "</td>"
        : '<td class="ln ' + cls + '"></td>';
      lHtml = lnTd + '<td class="code-cell clickable ' + cls + '"' + attrs + "><span>" + renderDiffLineHTML(left, lex) + "</span></td>";
    } else {
      lHtml = '<td class="ln empty-cell"></td><td class="code-cell empty-cell"></td>';
    }

    let rHtml;
    if (right) {
      const cls = right.kind === "add" ? "add" : "ctx";
      const attrs = ' data-side="new" data-line="' + (right.newLine || "") + '"';
      const lnTd = right.newLine
        ? '<td class="ln clickable ' + cls + ' split-sep"' + attrs + ">" + right.newLine + "</td>"
        : '<td class="ln ' + cls + ' split-sep"></td>';
      rHtml = lnTd + '<td class="code-cell clickable ' + cls + '"' + attrs + "><span>" + renderDiffLineHTML(right, lex) + "</span></td>";
    } else {
      rHtml = '<td class="ln empty-cell split-sep"></td><td class="code-cell empty-cell"></td>';
    }

    return '<tr class="dline">' + lHtml + rHtml + "</tr>";
  }

  function buildVChunkSpecs(file, mode) {
    const lex = diffLexiconFor(file.path);
    const specs = [];
    let items = [];
    let rowCount = 0;
    let estH = 0;
    let oldMin = Infinity, oldMax = -1, newMin = Infinity, newMax = -1;

    const trackLine = (oldL, newL) => {
      if (oldL) {
        if (oldL < oldMin) oldMin = oldL;
        if (oldL > oldMax) oldMax = oldL;
      }
      if (newL) {
        if (newL < newMin) newMin = newL;
        if (newL > newMax) newMax = newL;
      }
    };

    const flush = () => {
      if (!items.length) return;
      specs.push({ items, estH, oldMin, oldMax, newMin, newMax, lex, el: null, mounted: false });
      items = [];
      rowCount = 0;
      estH = 0;
      oldMin = Infinity; oldMax = -1; newMin = Infinity; newMax = -1;
    };

    for (const hunk of file.hunks) {
      if (rowCount >= DIFF_VCHUNK_ROWS) flush();
      items.push({ kind: "hunk", header: hunk.header });
      rowCount++;
      estH += DIFF_HUNK_H;

      if (mode === "split") {
        for (const [left, right] of pairHunkLines(hunk.lines)) {
          if (rowCount >= DIFF_VCHUNK_ROWS) flush();
          items.push({ kind: "pair", left, right });
          if (left) trackLine(left.oldLine, left.kind === "del" ? 0 : left.newLine);
          if (right) trackLine(0, right.newLine);
          rowCount++;
          estH += DIFF_ROW_H;
        }
      } else {
        for (const line of hunk.lines) {
          if (rowCount >= DIFF_VCHUNK_ROWS) flush();
          items.push({ kind: "line", line });
          trackLine(line.oldLine, line.newLine);
          rowCount++;
          estH += DIFF_ROW_H;
        }
      }
    }
    flush();
    return specs;
  }

  function buildVChunkHTML(chunk, mode) {
    const isSplit = mode === "split";
    const lex = chunk.lex;
    const colspan = isSplit ? 4 : 3;
    const rows = new Array(chunk.items.length);
    for (let i = 0; i < chunk.items.length; i++) {
      const it = chunk.items[i];
      if (it.kind === "hunk") {
        rows[i] = '<tr class="hunk-row"><td colspan="' + colspan + '">' + escHTML(it.header) + "</td></tr>";
      } else if (isSplit) {
        rows[i] = buildSplitRowHTML(it.left, it.right, lex);
      } else {
        rows[i] = buildUnifiedRowHTML(it.line, lex);
      }
    }
    const cols = isSplit
      ? '<col class="col-ln"><col class="col-code"><col class="col-ln"><col class="col-code">'
      : '<col class="col-ln"><col class="col-ln"><col>';
    return '<table class="diff-table ' + (isSplit ? "split" : "unified") + '"><colgroup>' + cols + "</colgroup><tbody>" + rows.join("") + "</tbody></table>";
  }

  function buildUnifiedChunksHTML(file) {
    const lex = diffLexiconFor(file.path);
    const chunks = [];
    let rows = [];
    let rowCount = 0;
    let estH = 0;

    const flush = () => {
      if (!rows.length) return;
      chunks.push(
        '<div class="diff-chunk" style="contain-intrinsic-block-size: auto ' + estH + 'px">' +
        '<table class="diff-table unified"><colgroup><col class="col-ln"><col class="col-ln"><col></colgroup><tbody>' + rows.join("") + "</tbody></table></div>"
      );
      rows = [];
      rowCount = 0;
      estH = 0;
    };

    for (const hunk of file.hunks) {
      if (rowCount >= DIFF_CHUNK_ROWS) flush();
      rows.push('<tr class="hunk-row"><td colspan="3">' + escHTML(hunk.header) + "</td></tr>");
      rowCount++;
      estH += DIFF_HUNK_H;

      for (const line of hunk.lines) {
        if (rowCount >= DIFF_CHUNK_ROWS) flush();
        rows.push(buildUnifiedRowHTML(line, lex));
        rowCount++;
        estH += DIFF_ROW_H;
      }
    }
    flush();
    return '<div class="diff-chunks">' + chunks.join("") + "</div>";
  }

  function buildSplitChunksHTML(file) {
    const lex = diffLexiconFor(file.path);
    const chunks = [];
    let rows = [];
    let rowCount = 0;
    let estH = 0;

    const flush = () => {
      if (!rows.length) return;
      chunks.push(
        '<div class="diff-chunk" style="contain-intrinsic-block-size: auto ' + estH + 'px">' +
        '<table class="diff-table split"><colgroup><col class="col-ln"><col class="col-code"><col class="col-ln"><col class="col-code"></colgroup><tbody>' + rows.join("") + "</tbody></table></div>"
      );
      rows = [];
      rowCount = 0;
      estH = 0;
    };

    for (const hunk of file.hunks) {
      if (rowCount >= DIFF_CHUNK_ROWS) flush();
      rows.push('<tr class="hunk-row"><td colspan="4">' + escHTML(hunk.header) + "</td></tr>");
      rowCount++;
      estH += DIFF_HUNK_H;

      for (const [left, right] of pairHunkLines(hunk.lines)) {
        if (rowCount >= DIFF_CHUNK_ROWS) flush();
        rows.push(buildSplitRowHTML(left, right, lex));
        rowCount++;
        estH += DIFF_ROW_H;
      }
    }
    flush();
    return '<div class="diff-chunks split-chunks">' + chunks.join("") + "</div>";
  }

  function pairHunkLines(lines) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      if (lines[i].kind === "ctx") {
        out.push([lines[i], lines[i]]);
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].kind === "del") { dels.push(lines[i]); i++; }
      while (i < lines.length && lines[i].kind === "add") { adds.push(lines[i]); i++; }
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) out.push([dels[k] || null, adds[k] || null]);
    }
    return out;
  }

  function sideName(side) {
    return side === "old" ? "old version" : "new version";
  }

  function syncDiffAnnotations() {
    if (!diffView) return;
    const dirty = new Set(diffView.annotatedPaths);
    const commentsByPath = new Map();
    for (const c of state.diffComments) {
      dirty.add(c.path);
      let list = commentsByPath.get(c.path);
      if (!list) { list = []; commentsByPath.set(c.path, list); }
      list.push(c);
    }
    if (state.composer) {
      dirty.add(state.composer.path);
      if (state.collapsedFiles.has(state.composer.path)) {
        setCardCollapsed(state.composer.path, false);
      } else {
        ensureCardMounted(diffView.cards.get(state.composer.path));
      }
    }
    for (const path of dirty) syncCardAnnotations(path, commentsByPath);
  }

  function ensureRowIndex(rec) {
    if (rec.rowIndex) return rec.rowIndex;
    const rows = new Map();
    const cells = new Map();
    if (rec.renderedMode === "split") {
      const tds = rec.body.querySelectorAll("td[data-side][data-line]");
      for (let i = 0; i < tds.length; i++) {
        const td = tds[i];
        const key = td.dataset.side + ":" + td.dataset.line;
        let list = cells.get(key);
        if (!list) { list = []; cells.set(key, list); }
        list.push(td);
        if (td.classList.contains("code-cell") && !rows.has(key)) rows.set(key, td.parentElement);
      }
    } else {
      const trs = rec.body.getElementsByClassName("dline");
      for (let i = 0; i < trs.length; i++) {
        const tr = trs[i];
        const side = tr.dataset.side;
        const line = tr.dataset.line;
        if (!side || !line) continue;
        const key = side + ":" + line;
        if (!rows.has(key)) rows.set(key, tr);
      }
    }
    rec.rowIndex = { rows, cells };
    return rec.rowIndex;
  }

  function insertInlineRow(rec, anchorTr, node, extraClass) {
    const colspan = rec.renderedMode === "split" ? 4 : 3;
    const row = el("tr", { class: "inline-row " + extraClass }, [el("td", { colspan }, [node])]);
    let after = anchorTr;
    while (after.nextElementSibling && after.nextElementSibling.classList.contains("inline-row")) {
      after = after.nextElementSibling;
    }
    after.after(row);
    const chunk = anchorTr.closest(".diff-chunk");
    if (chunk) {
      const n = (rec.inlineChunks.get(chunk) || 0) + 1;
      rec.inlineChunks.set(chunk, n);
      if (n === 1) chunk.classList.add("has-inline");
    }
    return row;
  }

  function removeInlineRow(rec, row) {
    if (!row) return;
    const chunk = row.closest(".diff-chunk");
    row.remove();
    if (chunk) {
      const n = (rec.inlineChunks.get(chunk) || 1) - 1;
      if (n <= 0) {
        rec.inlineChunks.delete(chunk);
        chunk.classList.remove("has-inline");
      } else {
        rec.inlineChunks.set(chunk, n);
      }
    }
  }

  function syncCardAnnotations(path, commentsByPath) {
    if (!diffView) return;
    const rec = diffView.cards.get(path);
    if (!rec || !rec.rendered) return;

    const fileFindings = !rec.findingsMounted
      ? (diffView.findingsByPath[path] || []).filter((f) => f.line > 0)
      : [];
    const commentsStale = rec.commentVersion !== state.diffCommentsVersion;
    const fileComments = commentsStale
      ? (commentsByPath ? (commentsByPath.get(path) || []) : state.diffComments.filter((c) => c.path === path))
      : null;
    const comp = state.composer && state.composer.path === path ? state.composer : null;

    // Clear previous composer selection and box in O(1) without scanning the card.
    if (rec.selectedEls.length) {
      for (let i = 0; i < rec.selectedEls.length; i++) rec.selectedEls[i].classList.remove("selected");
      rec.selectedEls.length = 0;
    }
    if (rec.composerRow) {
      removeInlineRow(rec, rec.composerRow);
      rec.composerRow = null;
    }

    const needFindings = !rec.findingsMounted && fileFindings.length > 0;
    const needComments = commentsStale && (rec.commentRows.length > 0 || fileComments.length > 0);
    if (!needFindings && !needComments && !comp) {
      rec.findingsMounted = true;
      if (commentsStale) rec.commentVersion = state.diffCommentsVersion;
      if (!rec.commentRows.length) diffView.annotatedPaths.delete(path);
      return;
    }

    ensureChunksForAnnotations(rec, needFindings ? fileFindings : null, needComments ? fileComments : null, comp);
    const idx = ensureRowIndex(rec);

    if (needFindings) {
      for (const f of fileFindings) {
        const tr = idx.rows.get("new:" + f.line);
        if (tr) insertInlineRow(rec, tr, renderFindingCard(f, false), "finding-row");
      }
    }
    rec.findingsMounted = true;

    if (commentsStale) {
      for (let i = 0; i < rec.commentRows.length; i++) removeInlineRow(rec, rec.commentRows[i]);
      rec.commentRows.length = 0;
      for (const c of fileComments) {
        const tr = idx.rows.get(c.side + ":" + c.endLine);
        if (!tr) continue;
        const range = (c.startLine === c.endLine ? "L" + c.startLine : "L" + c.startLine + "–" + c.endLine) + " (" + sideName(c.side) + ")";
        rec.commentRows.push(insertInlineRow(rec, tr, noteCard(c, range, () => removeWithUndo("diffComments", c)), "comment-row"));
      }
      rec.commentVersion = state.diffCommentsVersion;
    }

    if (comp) {
      const s = Math.min(comp.startLine, comp.endLine);
      const e = Math.max(comp.startLine, comp.endLine);
      for (let ln = s; ln <= e; ln++) {
        const key = comp.side + ":" + ln;
        if (rec.renderedMode === "split") {
          const tds = idx.cells.get(key);
          if (tds) {
            for (let i = 0; i < tds.length; i++) {
              tds[i].classList.add("selected");
              rec.selectedEls.push(tds[i]);
            }
          }
        } else {
          const tr = idx.rows.get(key);
          if (tr) {
            tr.classList.add("selected");
            rec.selectedEls.push(tr);
          }
        }
      }
      const anchorTr = idx.rows.get(comp.side + ":" + e);
      if (anchorTr) {
        rec.composerRow = insertInlineRow(rec, anchorTr, composerBox({
          title: (s === e ? "Note on line " + s : "Note on lines " + s + "–" + e) + " (" + sideName(comp.side) + ")",
          subtitle: "Shift+click another line to cover a range",
          tag: comp.tag,
          text: comp.text,
          placeholder: "What should the agent change or answer here?",
          onTag: (t) => {
            comp.tag = t;
            const box = rec.composerRow && rec.composerRow.querySelector(".composer-box");
            if (box) {
              box.querySelectorAll(".tag-chip").forEach((b) => {
                const on = b.dataset.tag === t;
                b.classList.toggle("on", on);
                b.setAttribute("aria-pressed", String(on));
              });
            }
            focusComposer(rec.composerRow || rec.body);
          },
          onInput: (val) => { comp.text = val; },
          onSave: saveComposer,
          onDiscard: () => discardComposer("composer"),
        }), "composer-row");
      }
    }

    if (rec.commentRows.length || comp) diffView.annotatedPaths.add(path);
    else diffView.annotatedPaths.delete(path);
  }

  function saveComposer() {
    const c = state.composer;
    if (!c) return;
    const text = (c.text || "").trim();
    if (!text) {
      showToast("Write a note before adding it");
      return;
    }
    state.diffComments.push({
      id: state.nextID++,
      path: c.path,
      side: c.side,
      startLine: Math.min(c.startLine, c.endLine),
      endLine: Math.max(c.startLine, c.endLine),
      tag: c.tag || "fix",
      comment: text,
    });
    state.diffCommentsVersion++;
    state.composer = null;
    autoSuggestChanges();
    refreshView();
  }

  function scrollToFile(path, instant) {
    const rec = diffView?.cards.get(path);
    const card = rec?.card || document.querySelector('.diff-card[data-file="' + CSS.escape(path) + '"]');
    if (!card) return;
    if (rec) ensureCardMounted(rec);
    let still = instant || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!still && diffView) {
      const dist = Math.abs(card.offsetTop - diffView.scroll.scrollTop);
      if (dist > (diffView.scroll.clientHeight || 800) * 2) still = true;
    }
    card.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "start" });
    mountQueuedNearViewport();
  }

  function jumpToFile(path) {
    const clean = path.replace(/^\.\//, "");
    const switched = state.activeTab !== "diff";
    state.fileFacet = "all";
    state.fileFilter = "";
    state.collapsedFiles.delete(clean);
    if (switched) switchTab("diff");
    if (diffView) {
      const inp = $("file-filter-input");
      if (inp) inp.value = "";
      diffView.pills.querySelectorAll(".mini-pill").forEach((b) => {
        const on = b.dataset.facet === "all";
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", String(on));
      });
      setCardCollapsed(clean, false);
      const vis = filteredFiles();
      const idx = vis.findIndex((f) => f.path === clean);
      if (idx >= 0) state.activeFileIdx = idx;
      renderFileTree(vis);
      syncDiffFilter(vis);
      setActiveSidebarFile(clean, vis);
    }
    if (switched) requestAnimationFrame(() => scrollToFile(clean));
    else scrollToFile(clean);
  }

  function jumpNext(pred, instant) {
    const files = filteredFiles();
    if (!files.length) return;
    const start = state.activeFileIdx;
    for (let step = 1; step <= files.length; step++) {
      const idx = (start + step) % files.length;
      if (pred(files[idx])) {
        state.activeFileIdx = idx;
        setActiveSidebarFile(files[idx].path, files);
        if (state.collapsedFiles.has(files[idx].path)) setCardCollapsed(files[idx].path, false);
        scrollToFile(files[idx].path, instant);
        return;
      }
    }
  }

  // ---------- Verdict and footer ----------

  function autoSuggestChanges() {
    if (!state.verdictTouched && state.verdict !== "changes") {
      state.verdict = "changes";
    }
  }

  function stagedCounts() {
    const notes = state.diffComments.length + state.docComments.length + state.visualPins.length + state.benchComments.length;
    const choices = Object.keys(state.choices).length + (state.pick ? 1 : 0) + Object.keys(state.picks).length;
    const findings = Object.keys(state.findingDecisions).length;
    const initial = state.acInitial || {};
    const acs = new Set([...Object.keys(state.acStatus), ...Object.keys(initial)].filter((id) => state.acStatus[id] !== initial[id])).size;
    return { notes, choices, findings, acs, total: notes + choices + findings + acs };
  }

  function stagedNoun(c) {
    return c.total === c.notes ? plural(c.total, "note", "notes") : plural(c.total, "item", "items");
  }

  function stagedBreakdown(c) {
    const parts = [];
    if (c.notes) parts.push(plural(c.notes, "note", "notes"));
    if (c.choices) parts.push(plural(c.choices, "choice", "choices"));
    if (c.findings) parts.push(plural(c.findings, "finding decision", "finding decisions"));
    if (c.acs) parts.push(plural(c.acs, "criterion", "criteria"));
    return parts.join(" · ");
  }

  function nextHint(counts) {
    if (activeComposerKind()) {
      return "Type your note · Ctrl/⌘+Enter to add · Esc to cancel";
    }
    if (state.selPopover) return "Click Comment to annotate the selected text";
    const c = counts || stagedCounts();
    if (c.total > 0) {
      const breakdown = c.total === c.notes ? "" : " (" + stagedBreakdown(c) + ")";
      return stagedNoun(c) + " ready" + breakdown + ". Check the verdict, then send.";
    }
    if (state.activeTab === "docs") {
      const doc = (state.payload.docs || [])[state.activeDocIdx];
      return (doc && (doc.decisions || []).length)
        ? "Select text or hover a paragraph to comment. Pick an option in any decision card."
        : "Select text or hover a paragraph to comment, or approve and send.";
    }
    if (state.activeTab === "visuals") {
      const visuals = activeVisuals();
      if (visuals.length && visuals.every((v) => v.kind === "html") && !state.htmlPinMode) {
        return isGroupedVisuals()
          ? "Pick an option in each fork with Choose this, or turn on Pin on page to comment."
          : "Turn on Pin on page, then click the page to pin a comment, or approve and send.";
      }
      if (state.visualMode === "slider") {
        return "Slider compares the first two images. Switch to Side by side or Single to pin a comment.";
      }
      if (state.visualMode === "single" && visuals.length >= 2) {
        return "Use ← / → or Space to switch variants. Click the image to pin a comment, or Choose this to pick.";
      }
      return isGroupedVisuals()
        ? "Pick an option in each fork with Choose this, or click an image to pin a comment."
        : "Click the image to pin a comment, or approve and send.";
    }
    if (state.activeTab === "bench") {
      return "Inspect the results. Click + on a metric or case to comment, or approve and send.";
    }
    if (state.payload.diff && (state.payload.diff.files || []).length === 0) {
      return "Nothing changed in this range. Approve and send, or cancel the review.";
    }
    return "Read the changes. Click a line to comment, or approve and send.";
  }

  function updateHint(counts) {
    const h = $("next-hint");
    if (!h || !state.payload) return;
    const text = nextHint(counts);
    if (h.textContent !== text) h.textContent = text;
  }

  function updateFooter() {
    if (!state.payload) return;
    document.querySelectorAll(".verdict-group > button").forEach((b) => {
      const on = b.dataset.verdict === state.verdict;
      if (b.classList.contains("on") !== on) b.classList.toggle("on", on);
      const pressed = String(on);
      if (b.getAttribute("aria-pressed") !== pressed) b.setAttribute("aria-pressed", pressed);
    });
    const c = stagedCounts();
    const labelText = SEND_LABEL[state.verdict] || SEND_LABEL.approve;
    const sendLabel = $("send-label");
    if (sendLabel.textContent !== labelText) sendLabel.textContent = labelText;
    const badge = $("send-badge");
    const hideBadge = c.total === 0;
    if (badge.hidden !== hideBadge) badge.hidden = hideBadge;
    const badgeText = String(c.total);
    if (badge.textContent !== badgeText) badge.textContent = badgeText;
    const aria = (SEND_LABEL[state.verdict] || "") + (c.total ? " (" + stagedNoun(c) + ")" : "");
    const sendBtn = $("send-btn");
    if (sendBtn.getAttribute("aria-label") !== aria) sendBtn.setAttribute("aria-label", aria);
    if (state.cancelArmed) {
      if (c.total === 0) disarmCancel();
      else {
        const cancelText = "Discard " + stagedNoun(c) + "?";
        const cancelLbl = $("cancel-btn-label") || $("cancel-btn");
        if (cancelLbl.textContent !== cancelText) cancelLbl.textContent = cancelText;
      }
    }
    updateChecklistLabel();
    updateHint(c);
  }

  // ---------- Send and cancel ----------

  async function submitReview() {
    if (state.submitting || state.done) return;
    state.submitting = true;
    const btn = $("send-btn");
    btn.disabled = true;

    try {
      await Promise.all(state.pendingCrops);
      const noteEl = $("overall-note");
      const payload = {
        verdict: state.verdict,
        note: noteEl && typeof noteEl.value === "string" ? noteEl.value.trim() : "",
        diff: state.diffComments.map((c) => ({
          path: c.path,
          side: c.side,
          lines: c.startLine === c.endLine ? String(c.startLine) : c.startLine + "-" + c.endLine,
          tag: c.tag,
          comment: c.comment,
        })),
        doc: state.docComments.map((c) => ({
          file: c.file,
          lines: c.startLine === c.endLine ? String(c.startLine) : c.startLine + "-" + c.endLine,
          quote: c.quote,
          tag: c.tag,
          comment: c.comment,
        })),
        choices: state.choices,
        visual: state.visualPins.map((p) => ({
          target: p.target,
          x: p.x,
          y: p.y,
          tag: p.tag,
          comment: p.comment,
          crop: p.crop || "",
        })),
        bench: state.benchComments.map((c) => ({
          metric: c.metric || "",
          case: c.case || "",
          run: c.run || "",
          tag: c.tag,
          comment: c.comment,
        })),
        pick: state.pick,
        picks: state.picks,
        findings: state.findingDecisions,
        acs: state.acStatus,
      };

      const resp = await fetch("submit", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "Lavagna-Token": state.token },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || "HTTP " + resp.status);
      }
      state.done = true;
      showDoneScreen("Review sent", "The agent has your review. You can go back to the terminal.", false);
    } catch (err) {
      state.submitting = false;
      btn.disabled = false;
      showToast("Couldn't send: " + err.message);
    }
  }

  function onCancelClick() {
    if (state.submitting || state.done) return;
    const c = stagedCounts();
    if (c.total === 0 || state.cancelArmed) {
      cancelReview();
      return;
    }
    state.cancelArmed = true;
    const btn = $("cancel-btn");
    btn.classList.add("danger");
    ($("cancel-btn-label") || btn).textContent = "Discard " + stagedNoun(c) + "?";
    btn.title = "Press q or click again to discard everything and close. Esc keeps your work.";
  }

  function disarmCancel() {
    if (!state.cancelArmed) return;
    state.cancelArmed = false;
    const btn = $("cancel-btn");
    btn.classList.remove("danger");
    ($("cancel-btn-label") || btn).textContent = "Cancel review";
    btn.title = "Close without sending anything to the agent (q)";
  }

  async function cancelReview() {
    if (state.submitting || state.done) return;
    state.submitting = true;
    try {
      await fetch("cancel", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Lavagna-Token": state.token },
      });
    } catch {}
    state.done = true;
    showDoneScreen("Review cancelled", "Nothing was sent. You can go back to the terminal.", true);
  }

  function showDoneScreen(title, subtitle, cancelled) {
    hideToast();
    hideSelectionPopover();
    $("checklist-toggle").hidden = true;
    $("checklist-drawer").hidden = true;
    $("footer").hidden = true;
    $("tabs").hidden = true;
    $("cancel-btn").hidden = true;
    cancelMountQueue();
    if (docsView && docsView.docCache) {
      docsView.docCache.forEach((rec) => cleanupHScrollIn(rec.body));
    }
    if (benchView && benchView.ro) benchView.ro.disconnect();
    tabPanes.clear();
    diffView = null;
    docsView = null;
    visualsView = null;
    benchView = null;
    const ws = $("workspace");
    cleanupHScrollIn(ws);
    ws.innerHTML = "";
    ws.appendChild(el("div", { class: "done-card" + (cancelled ? " cancelled" : "") }, [
      el("div", { class: "done-icon", "aria-hidden": "true", text: cancelled ? "✕" : "✓" }),
      el("h2", { text: title }),
      el("p", { text: subtitle }),
    ]));
  }

  // ---------- Global bindings ----------

  function openHelp(instant) {
    const m = $("help-modal");
    m.classList.toggle("instant", Boolean(instant));
    m.hidden = false;
    $("help-close").focus();
  }

  function closeHelp() {
    $("help-modal").hidden = true;
  }

  let diagramModalState = { baseW: 0, baseH: 0, zoom: 0 };

  function diagramNaturalSize(svg) {
    const vb = svg.getAttribute("viewBox");
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        return { w: parts[2], h: parts[3] };
      }
    }
    const w = Number(svg.getAttribute("width")) || svg.clientWidth || 640;
    const h = Number(svg.getAttribute("height")) || svg.clientHeight || 360;
    return { w, h };
  }

  function applyDiagramModalZoom(zoomPct) {
    const body = $("diagram-modal-body");
    const stage = $("diagram-modal-stage");
    const label = $("diagram-zoom-label");
    const svg = stage ? stage.querySelector("svg") : null;
    if (!body || !stage || !label || !svg) return;
    diagramModalState.zoom = zoomPct;
    const { baseW, baseH } = diagramModalState;
    if (zoomPct <= 0) {
      const availW = Math.max(120, body.clientWidth - 36);
      const availH = Math.max(120, body.clientHeight - 36);
      const scale = Math.min(availW / baseW, availH / baseH, 3);
      svg.style.width = Math.round(baseW * scale) + "px";
      svg.style.height = Math.round(baseH * scale) + "px";
      body.classList.remove("is-zoomed");
      label.textContent = "Fit";
    } else {
      const scale = zoomPct / 100;
      svg.style.width = Math.round(baseW * scale) + "px";
      svg.style.height = Math.round(baseH * scale) + "px";
      body.classList.add("is-zoomed");
      label.textContent = zoomPct + "%";
    }
  }

  function stepDiagramModalZoom(delta) {
    if ($("diagram-modal").hidden) return;
    let cur = diagramModalState.zoom;
    if (cur <= 0) {
      const body = $("diagram-modal-body");
      const availW = Math.max(120, body.clientWidth - 36);
      const availH = Math.max(120, body.clientHeight - 36);
      const fitPct = Math.round(Math.min(availW / diagramModalState.baseW, availH / diagramModalState.baseH, 3) * 100);
      cur = Math.max(50, Math.min(300, Math.round(fitPct / 25) * 25));
    }
    const next = Math.max(50, Math.min(300, cur + delta));
    applyDiagramModalZoom(next);
  }

  function openDiagramModal(frame) {
    const srcSvg = frame.querySelector(".diagram-svg");
    if (!srcSvg) return;
    if (state.selPopover) hideSelectionPopover();
    const m = $("diagram-modal");
    const stage = $("diagram-modal-stage");
    const body = $("diagram-modal-body");
    const fig = frame.closest(".diagram");
    const cap = fig ? fig.querySelector(".diagram-caption") : null;
    const title = (cap && cap.textContent && cap.textContent.trim()) || srcSvg.getAttribute("aria-label") || "Diagram";
    $("diagram-modal-title").textContent = title;
    const clone = srcSvg.cloneNode(true);
    clone.style.minWidth = "";
    clone.removeAttribute("width");
    clone.removeAttribute("height");
    stage.innerHTML = "";
    stage.appendChild(clone);
    const sz = diagramNaturalSize(srcSvg);
    diagramModalState = { baseW: sz.w, baseH: sz.h, zoom: 0 };
    m.classList.toggle("instant", lastInput === "key");
    m.hidden = false;
    body.scrollLeft = 0;
    body.scrollTop = 0;
    applyDiagramModalZoom(0);
    $("diagram-modal-close").focus();
  }

  function closeDiagramModal() {
    $("diagram-modal").hidden = true;
    $("diagram-modal-stage").innerHTML = "";
  }

  function bindGlobalUI() {
    window.addEventListener("resize", () => {
      if (visualsView) visualsView.hintGen++;
      if (!$("diagram-modal").hidden && diagramModalState.zoom <= 0) applyDiagramModalZoom(0);
    }, { passive: true });
    // A click with detail 0 comes from Enter or Space on the focused button.
    $("help-toggle").addEventListener("click", (e) => openHelp(e.detail === 0));
    $("help-close").addEventListener("click", closeHelp);
    $("help-modal").addEventListener("click", (e) => {
      if (e.target === $("help-modal")) closeHelp();
    });
    $("diagram-modal-close").addEventListener("click", closeDiagramModal);
    $("diagram-modal").addEventListener("click", (e) => {
      if (e.target === $("diagram-modal")) closeDiagramModal();
    });
    $("diagram-zoom-in").addEventListener("click", () => stepDiagramModalZoom(25));
    $("diagram-zoom-out").addEventListener("click", () => stepDiagramModalZoom(-25));
    $("diagram-zoom-fit").addEventListener("click", () => applyDiagramModalZoom(0));
    const dmBody = $("diagram-modal-body");
    let dmPan = false;
    let dmStartX = 0;
    let dmStartY = 0;
    let dmScrollL = 0;
    let dmScrollT = 0;
    dmBody.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || diagramModalState.zoom <= 0) return;
      dmPan = true;
      dmStartX = e.clientX;
      dmStartY = e.clientY;
      dmScrollL = dmBody.scrollLeft;
      dmScrollT = dmBody.scrollTop;
      dmBody.classList.add("is-panning");
      try { dmBody.setPointerCapture(e.pointerId); } catch {}
    });
    dmBody.addEventListener("pointermove", (e) => {
      if (!dmPan) return;
      dmBody.scrollLeft = dmScrollL - (e.clientX - dmStartX);
      dmBody.scrollTop = dmScrollT - (e.clientY - dmStartY);
    });
    const endDmPan = (e) => {
      if (!dmPan) return;
      dmPan = false;
      dmBody.classList.remove("is-panning");
      try { dmBody.releasePointerCapture(e.pointerId); } catch {}
    };
    dmBody.addEventListener("pointerup", endDmPan);
    dmBody.addEventListener("pointercancel", endDmPan);
    $("cancel-btn").addEventListener("click", onCancelClick);
    $("cancel-btn").addEventListener("blur", disarmCancel);
    $("send-btn").addEventListener("click", submitReview);
    $("checklist-toggle").addEventListener("click", (e) => toggleDrawer(e.detail === 0));
    $("toast-action").addEventListener("click", undoLast);
    document.addEventListener("keydown", () => { lastInput = "key"; }, true);
    document.addEventListener("pointerdown", (e) => {
      lastInput = "pointer";
      // Safari does not focus buttons on click, so blur alone cannot disarm.
      if (state.cancelArmed && !$("cancel-btn").contains(e.target)) disarmCancel();
    }, true);
    $("note-toggle").addEventListener("click", () => {
      const footer = $("footer");
      const open = !footer.classList.contains("note-open");
      footer.classList.toggle("note-open", open);
      $("note-toggle").setAttribute("aria-expanded", String(open));
      if (open) $("overall-note").focus();
    });

    document.querySelectorAll(".verdict-group > button").forEach((b) => {
      b.addEventListener("click", () => {
        state.verdict = b.dataset.verdict;
        state.verdictTouched = true;
        updateFooter();
      });
    });

    document.addEventListener("keydown", (e) => {
      if (state.done || !state.payload) return;
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        if (e.target && e.target.closest && e.target.closest(".composer-box")) return;
        e.preventDefault();
        submitReview();
        return;
      }
      const typing = e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT" || e.target.isContentEditable);
      if (!$("diagram-modal").hidden) {
        if (e.key === "Escape") { e.preventDefault(); closeDiagramModal(); return; }
        if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
          if (e.key === "+" || e.key === "=") { e.preventDefault(); stepDiagramModalZoom(25); return; }
          if (e.key === "-") { e.preventDefault(); stepDiagramModalZoom(-25); return; }
          if (e.key === "0") { e.preventDefault(); applyDiagramModalZoom(0); return; }
        }
        return;
      }
      if (e.key === "Escape") {
        if (state.cancelArmed) { e.preventDefault(); disarmCancel(); return; }
        if (!$("help-modal").hidden) { e.preventDefault(); closeHelp(); return; }
        const open = activeComposerKind();
        if (open) { e.preventDefault(); discardComposer(open); return; }
        if (state.selPopover || !typing) e.preventDefault();
        hideSelectionPopover();
        return;
      }
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === "?") {
        e.preventDefault();
        if ($("help-modal").hidden) openHelp(true);
        else closeHelp();
        return;
      }
      if (!$("help-modal").hidden) return;
      if (e.key === "q") {
        e.preventDefault();
        onCancelClick();
      } else if (e.key === "c") {
        e.preventDefault();
        toggleDrawer(true);
      } else if (e.key === "f") {
        e.preventDefault();
        setSidebarOpen(!state.sidebarOpen);
        updateFooter();
      } else if (state.activeTab === "visuals" && state.visualMode === "single" && (e.key === " " || e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        stepVisual(e.key === "ArrowLeft" ? -1 : 1);
      } else if (e.key === "s" && state.activeTab === "diff") {
        e.preventDefault();
        setDiffMode(state.diffMode === "unified" ? "split" : "unified");
      } else if (e.key === "/" && state.activeTab === "diff") {
        e.preventDefault();
        if (!state.sidebarOpen) setSidebarOpen(true);
        const inp = $("file-filter-input");
        if (inp) inp.focus();
      } else if (e.key === "n" && state.activeTab === "diff") {
        e.preventDefault();
        jumpNext((f) => f.critical, true);
      } else if ((e.key === "j" || e.key === "k") && state.activeTab === "diff") {
        e.preventDefault();
        const files = filteredFiles();
        if (!files.length) return;
        const delta = e.key === "j" ? 1 : -1;
        state.activeFileIdx = (state.activeFileIdx + delta + files.length) % files.length;
        setActiveSidebarFile(files[state.activeFileIdx].path, files);
        if (state.collapsedFiles.has(files[state.activeFileIdx].path)) {
          setCardCollapsed(files[state.activeFileIdx].path, false);
        }
        scrollToFile(files[state.activeFileIdx].path, true);
      } else if ((e.key === "ArrowUp" || e.key === "k") && state.activeTab === "bench") {
        e.preventDefault();
        stepBenchMetric(-1);
      } else if ((e.key === "ArrowDown" || e.key === "j") && state.activeTab === "bench") {
        e.preventDefault();
        stepBenchMetric(1);
      } else if (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4") {
        const t = availableTabs()[Number(e.key) - 1];
        if (t) { e.preventDefault(); switchTab(t.id); }
      }
    });
  }

  // ---------- Benchmarks ----------

  const SVG_NS = ["http", "www.w3.org/2000/svg"].join("://");

  function svgEl(tag, attrs = {}, children = []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      node.setAttribute(k, String(v));
    }
    for (const c of Array.isArray(children) ? children : [children]) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  function formatBenchVal(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) return "—";
    if (Number.isInteger(v)) return String(v);
    const abs = Math.abs(v);
    if (abs >= 100) return v.toFixed(1).replace(/\.0$/, "");
    if (abs >= 10) return v.toFixed(2).replace(/\.?0+$/, "");
    return v.toFixed(3).replace(/\.?0+$/, "");
  }

  function benchRunLabel(id) {
    const runs = state.payload.bench?.runs || [];
    const hit = runs.find((r) => r.id === id);
    return hit ? (hit.label || hit.id) : id;
  }

  function computeBenchDelta(metric, baseId, cmpId) {
    const base = metric.values ? metric.values[baseId] : undefined;
    const cmp = metric.values ? metric.values[cmpId] : undefined;
    if (typeof base !== "number" || typeof cmp !== "number" || !Number.isFinite(base) || !Number.isFinite(cmp) || base === 0) {
      return { text: "—", cls: "delta-neutral" };
    }
    if (cmp === base) return { text: "0%", cls: "delta-neutral" };
    const pct = ((cmp - base) / Math.abs(base)) * 100;
    const rounded = Math.round(pct);
    const text = Math.abs(rounded) >= 1
      ? (rounded > 0 ? "+" : "") + rounded + "%"
      : (pct > 0 ? "+" : "") + pct.toFixed(1) + "%";
    let cls = "delta-neutral";
    if (metric.better === "lower") cls = pct < 0 ? "delta-good" : "delta-bad";
    else if (metric.better === "higher") cls = pct > 0 ? "delta-good" : "delta-bad";
    return { text, cls };
  }

  function truncateLabel(s, maxChars) {
    const str = String(s || "");
    if (str.length <= maxChars) return str;
    return str.slice(0, Math.max(1, maxChars - 1)) + "…";
  }

  function roundedTopBarPath(x, y, w, h, r) {
    if (h <= 0) return "";
    const rad = Math.min(r, w / 2, h);
    return (
      "M" + x + "," + (y + h) +
      "L" + x + "," + (y + rad) +
      "Q" + x + "," + y + " " + (x + rad) + "," + y +
      "L" + (x + w - rad) + "," + y +
      "Q" + (x + w) + "," + y + " " + (x + w) + "," + (y + rad) +
      "L" + (x + w) + "," + (y + h) +
      "Z"
    );
  }

  function isMixedBenchPick() {
    return Boolean((state.payload.visuals || []).length > 0);
  }

  function focusBenchComposer() {
    if (!benchView || !state.benchComposer) return;
    const comp = state.benchComposer;
    if (comp.metric) {
      const rec = benchView.metricRows.get(comp.metric);
      if (rec && rec.composerSlot && !rec.composerSlot.hidden) focusComposer(rec.composerSlot);
    } else if (comp.case && benchView.casesSection) {
      const slot = benchView.casesSection.list.querySelector(".bench-row-composer");
      if (slot) focusComposer(slot);
    }
  }

  function buildBenchHeroSVG(bench, metric, widthPx) {
    const runs = bench.runs || [];
    const hasTarget = typeof metric.target === "number" && Number.isFinite(metric.target);
    const W = Math.max(300, Math.min(780, Math.round(widthPx || 760)));
    const H = 184;
    const padTop = hasTarget ? 42 : 28;
    const padBottom = 34;
    const padLeft = 10;
    const padRight = 10;
    const plotW = W - padLeft - padRight;
    const plotH = H - padTop - padBottom;
    const baselineY = padTop + plotH;

    const allVals = [0];
    for (const r of runs) {
      const v = metric.values ? metric.values[r.id] : undefined;
      if (typeof v === "number" && Number.isFinite(v)) allVals.push(v);
    }
    if (hasTarget) allVals.push(metric.target);
    const minVal = Math.min(...allVals);
    const maxVal = Math.max(...allVals);
    const span = maxVal - minVal;
    const padLo = minVal < 0 ? Math.max(Math.abs(minVal) * 0.18, span * 0.08) : 0;
    const padHi = maxVal > 0 ? Math.max(maxVal * 0.18, span * 0.08) : (minVal < 0 ? 0 : 1);
    const scaleMin = minVal - padLo;
    const scaleMax = maxVal + padHi;
    const scaleRange = Math.max(1e-9, scaleMax - scaleMin);

    const mapY = (val) => {
      const clamped = Math.max(scaleMin, Math.min(scaleMax, val));
      return baselineY - ((clamped - scaleMin) / scaleRange) * plotH;
    };
    const zeroY = mapY(0);

    const cmpVal = metric.values ? metric.values[state.benchCompare] : undefined;
    const aria = metric.label + (typeof cmpVal === "number" ? ": " + formatBenchVal(cmpVal) + (metric.unit ? " " + metric.unit : "") + " on " + benchRunLabel(state.benchCompare) : "");
    const svg = svgEl("svg", {
      class: "bench-hero-svg",
      viewBox: "0 0 " + W + " " + H,
      width: "100%",
      role: "img",
      "aria-label": aria,
    });

    const n = Math.max(1, runs.length);
    const slotW = plotW / n;
    const barW = Math.min(72, Math.max(2, slotW * 0.6));
    const maxChars = Math.max(4, Math.floor((slotW - 6) / 7.2));

    if (minVal < 0) {
      svg.appendChild(svgEl("line", {
        class: "bench-zero-line",
        x1: padLeft,
        y1: zeroY.toFixed(1),
        x2: W - padRight,
        y2: zeroY.toFixed(1),
        stroke: "var(--line)",
        "stroke-width": "1",
      }));
    }

    // Layer 1: interactive bars + labels.
    // Layer 2: dashed target line (above bars).
    // Layer 3: bar value labels (above dashed line so lines never slice through text).
    // Layer 4: target label (shifted clear of nearby bar values).
    const valLayer = svgEl("g", { class: "bench-val-layer", "pointer-events": "none" });
    const barValPositions = [];

    runs.forEach((run, i) => {
      const cx = padLeft + slotW * (i + 0.5);
      const rawV = metric.values ? metric.values[run.id] : undefined;
      const hasV = typeof rawV === "number" && Number.isFinite(rawV);
      const isNeg = hasV && rawV < 0;
      const y = hasV ? mapY(rawV) : zeroY;
      const barH = hasV ? Math.max(2, Math.abs(zeroY - y)) : 0;
      const barTop = isNeg ? zeroY : zeroY - barH;
      const isCmp = run.id === state.benchCompare;
      const isBase = run.id === state.benchBaseline && run.id !== state.benchCompare;
      const valText = hasV ? formatBenchVal(rawV) : "—";
      const valY = isNeg
        ? Math.min(baselineY - 4, barTop + barH + 13)
        : Math.max(14, barTop - 7);

      const g = svgEl("g", {
        class: "bench-bar" + (isCmp ? " active" : ""),
        "data-run-id": run.id,
        role: "button",
        tabindex: "0",
        "aria-label": "Compare " + (run.label || run.id) + (hasV ? ": " + valText + (metric.unit ? " " + metric.unit : "") : ""),
      });
      g.appendChild(svgEl("title", {}, (run.label || run.id) + (hasV ? ": " + valText + (metric.unit ? " " + metric.unit : "") : ": —")));
      // Transparent hit area covering the full column for effortless clicks.
      g.appendChild(svgEl("rect", {
        x: (cx - slotW / 2).toFixed(1),
        y: padTop - 20,
        width: slotW.toFixed(1),
        height: plotH + 52,
        fill: "transparent",
      }));

      if (hasV) {
        if (isNeg) {
          g.appendChild(svgEl("rect", {
            class: "bench-bar-rect",
            x: (cx - barW / 2).toFixed(1),
            y: barTop.toFixed(1),
            width: barW.toFixed(1),
            height: barH.toFixed(1),
          }));
        } else {
          g.appendChild(svgEl("path", {
            class: "bench-bar-rect",
            d: roundedTopBarPath(cx - barW / 2, barTop, barW, barH, 6),
          }));
        }
      }

      g.appendChild(svgEl("text", {
        class: "bench-bar-label",
        x: cx.toFixed(1),
        y: (baselineY + 18).toFixed(1),
        "text-anchor": "middle",
      }, truncateLabel(run.label || run.id, maxChars)));

      if (isBase) {
        g.appendChild(svgEl("circle", {
          class: "bench-base-dot",
          cx: cx.toFixed(1),
          cy: (baselineY + 27).toFixed(1),
          r: "2.5",
        }));
      }

      const pick = () => {
        if (state.benchCompare === run.id) return;
        state.benchCompare = run.id;
        syncBenchView();
      };
      g.addEventListener("click", pick);
      g.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          pick();
        }
      });
      svg.appendChild(g);

      valLayer.appendChild(svgEl("text", {
        class: "bench-bar-val" + (isCmp ? " active" : ""),
        x: cx.toFixed(1),
        y: valY.toFixed(1),
        "text-anchor": "middle",
      }, valText));
      const valHalfW = Math.max(12, valText.length * 3.8 + 4);
      barValPositions.push({ left: cx - valHalfW, right: cx + valHalfW, y: valY });
    });

    let targetLabelEl = null;
    if (hasTarget) {
      const ty = mapY(metric.target);
      svg.appendChild(svgEl("line", {
        class: "bench-target-line",
        x1: padLeft,
        y1: ty.toFixed(1),
        x2: W - padRight,
        y2: ty.toFixed(1),
      }));
      const tLabel = metric.targetLabel || (formatBenchVal(metric.target) + (metric.unit ? " " + metric.unit : ""));
      const estW = tLabel.length * 7.2;
      const tLeft = W - padRight - estW - 14;
      const tRight = W - padRight;
      let tLabelY = Math.max(13, ty - 6);
      let changed = true;
      for (let iter = 0; changed && iter < 8; iter++) {
        changed = false;
        for (const pos of barValPositions) {
          if (tRight > pos.left && tLeft < pos.right && Math.abs(pos.y - tLabelY) < 17) {
            const nextY = Math.max(13, pos.y - 17);
            if (nextY < tLabelY) {
              tLabelY = nextY;
              changed = true;
            }
          }
        }
      }
      targetLabelEl = svgEl("text", {
        class: "bench-target-label",
        x: (W - padRight).toFixed(1),
        y: tLabelY.toFixed(1),
        "text-anchor": "end",
      }, tLabel);
    }

    svg.appendChild(valLayer);
    if (targetLabelEl) svg.appendChild(targetLabelEl);

    return svg;
  }

  function buildBenchSparkSVG(bench, metric) {
    const runs = bench.runs || [];
    const W = 140;
    const H = 24;
    const padX = 6;
    const padY = 4;
    const svg = svgEl("svg", {
      class: "bench-spark",
      viewBox: "0 0 " + W + " " + H,
      "aria-hidden": "true",
    });
    const pts = [];
    let min = Infinity;
    let max = -Infinity;
    runs.forEach((r, idx) => {
      const v = metric.values ? metric.values[r.id] : undefined;
      if (typeof v === "number" && Number.isFinite(v)) {
        if (v < min) min = v;
        if (v > max) max = v;
        pts.push({ idx, id: r.id, val: v });
      }
    });
    if (!pts.length) return svg;
    const spanX = Math.max(1, runs.length - 1);
    const spanY = max - min;
    const mapX = (idx) => runs.length <= 1 ? W / 2 : padX + (idx / spanX) * (W - padX * 2);
    const mapY = (v) => spanY <= 0 ? H / 2 : H - padY - ((v - min) / spanY) * (H - padY * 2);

    if (pts.length > 1) {
      svg.appendChild(svgEl("polyline", {
        class: "bench-spark-line",
        points: pts.map((p) => mapX(p.idx).toFixed(1) + "," + mapY(p.val).toFixed(1)).join(" "),
      }));
    }
    const cmpPt = pts.find((p) => p.id === state.benchCompare) || pts[pts.length - 1];
    svg.appendChild(svgEl("circle", {
      class: "bench-spark-dot",
      cx: mapX(cmpPt.idx).toFixed(1),
      cy: mapY(cmpPt.val).toFixed(1),
      r: "3",
    }));
    return svg;
  }

  function stepBenchMetric(delta) {
    const metrics = state.payload.bench?.metrics || [];
    if (!metrics.length) return;
    state.benchMetricIdx = (state.benchMetricIdx + delta + metrics.length) % metrics.length;
    syncBenchSelection();
  }

  function caseStatusClass(st) {
    const s = String(st || "").toLowerCase();
    if (s === "pass" || s === "passed" || s === "ok") return "status-pass";
    if (s === "fail" || s === "failed" || s === "error") return "status-fail";
    return "status-other";
  }

  function saveBenchComposer() {
    const c = state.benchComposer;
    if (!c) return;
    const text = (c.text || "").trim();
    if (!text) {
      showToast("Write a note before adding it");
      return;
    }
    state.benchComments.push({
      id: state.nextID++,
      metric: c.metric || "",
      case: c.case || "",
      run: c.run || "",
      tag: c.tag || "fix",
      comment: text,
    });
    state.benchComposer = null;
    autoSuggestChanges();
    syncBenchAnnotations();
    updateFooter();
  }

  function renderBenchComposerInto(slot, targetLabel, comp) {
    slot.innerHTML = "";
    slot.appendChild(composerBox({
      title: "Note on " + targetLabel,
      subtitle: comp.run ? "Run: " + benchRunLabel(comp.run) : "",
      tag: comp.tag,
      text: comp.text,
      placeholder: "What should the agent inspect or change?",
      onTag: (t) => {
        comp.tag = t;
        slot.querySelectorAll(".tag-chip").forEach((b) => {
          const on = b.dataset.tag === t;
          b.classList.toggle("on", on);
          b.setAttribute("aria-pressed", String(on));
        });
        focusComposer(slot);
      },
      onInput: (val) => { comp.text = val; },
      onSave: saveBenchComposer,
      onDiscard: () => discardComposer("benchComposer"),
    }));
  }

  function renderBenchView(pane) {
    const bench = state.payload.bench;
    if (!bench || !(bench.metrics || []).length) {
      pane.appendChild(emptyState("No benchmark metrics", "This review has no metrics to display."));
      return;
    }
    const scroller = el("div", { class: "bench-pane" });
    const container = el("div", { class: "bench-container" });
    scroller.appendChild(container);
    pane.appendChild(scroller);

    // Main card
    const card = el("section", { class: "bench-card", "aria-label": bench.title || "Benchmarks" });
    const winnerPill = bench.winner
      ? el("span", { class: "bench-winner", text: "Winner: " + benchRunLabel(bench.winner) })
      : null;
    const metricSub = el("div", { class: "bench-metric-sub" });
    card.appendChild(el("div", { class: "bench-head" }, [
      el("div", { class: "bench-title-group" }, [
        el("h2", { class: "bench-title", text: bench.title || "Benchmarks" }),
        winnerPill,
      ]),
      metricSub,
    ]));
    if (bench.summary) card.appendChild(el("p", { class: "bench-summary", text: bench.summary }));
    card.appendChild(el("div", { class: "bench-rule" }));

    const hero = el("div", { class: "bench-hero" });
    card.appendChild(hero);

    const metricsList = el("div", { class: "bench-metrics", role: "listbox", "aria-label": "Metrics" });
    const metricRows = new Map();
    (bench.metrics || []).forEach((m, idx) => {
      const group = el("div", { class: "bench-metric-group", dataset: { metric: m.id } });
      const valNum = el("span", { class: "bench-val-num" });
      const valUnit = el("span", { class: "bench-val-unit", text: m.unit || "" });
      const sparkCell = el("div", { class: "bench-spark-cell" });
      const deltaEl = el("span", { class: "bench-delta delta-neutral" });
      const noteBadge = el("span", { class: "bench-note-count", hidden: true });
      const addBtn = el("button", {
        type: "button",
        class: "bench-note-btn",
        "aria-label": "Add note on " + m.label,
        title: "Add note",
        text: "+",
        onclick: (ev) => {
          ev.stopPropagation();
          state.benchMetricIdx = idx;
          openComposer("benchComposer", { metric: m.id, case: "", run: state.benchCompare, tag: "fix", text: "" });
          syncBenchView();
          focusBenchComposer();
          updateFooter();
        },
      });
      const row = el("div", {
        class: "bench-metric-row",
        role: "option",
        "aria-selected": "false",
        dataset: { metric: m.id },
        onclick: () => {
          if (state.benchMetricIdx === idx) return;
          state.benchMetricIdx = idx;
          syncBenchSelection();
        },
      }, [
        el("div", { class: "bench-metric-name-col" }, [
          el("span", { class: "bench-metric-name", text: m.label }),
          noteBadge,
        ]),
        el("div", { class: "bench-metric-val" }, [valNum, valUnit]),
        sparkCell,
        deltaEl,
        addBtn,
      ]);
      const notesSlot = el("div", { class: "bench-row-notes", hidden: true });
      const composerSlot = el("div", { class: "bench-row-composer", hidden: true });
      group.appendChild(row);
      group.appendChild(notesSlot);
      group.appendChild(composerSlot);
      metricsList.appendChild(group);
      metricRows.set(m.id, { metric: m, idx, row, valNum, sparkCell, deltaEl, noteBadge, notesSlot, composerSlot });
    });
    card.appendChild(metricsList);

    // Footer
    const pickBtn = el("button", {
      type: "button",
      class: "secondary-btn compact pick-btn",
      onclick: () => {
        if (isMixedBenchPick()) {
          if (state.picks.bench === state.benchCompare) delete state.picks.bench;
          else state.picks.bench = state.benchCompare;
        } else {
          state.pick = state.pick === state.benchCompare ? "" : state.benchCompare;
        }
        syncBenchFooter();
        updateFooter();
      },
    });
    const cmpNameEl = el("span", { class: "bench-cmp-name" });
    const baseSelect = el("select", {
      class: "bench-base-select",
      "aria-label": "Baseline run",
      onchange: (ev) => {
        state.benchBaseline = ev.target.value;
        syncBenchView();
      },
    });
    (bench.runs || []).forEach((r) => {
      baseSelect.appendChild(el("option", { value: r.id, text: r.label || r.id }));
    });
    card.appendChild(el("div", { class: "bench-card-foot" }, [
      el("div", { class: "bench-foot-left" }, [
        el("span", { class: "bench-foot-hints kbd" }, [
          kbd("↑"), " previous",
          kbd("↓"), " next",
        ]),
        pickBtn,
      ]),
      el("div", { class: "bench-foot-right" }, [
        cmpNameEl,
        " against ",
        baseSelect,
      ]),
    ]));
    container.appendChild(card);

    // Optional cases drill-down card
    let casesSection = null;
    if (bench.cases && bench.cases.length) {
      const casesStats = el("span", { class: "bench-cases-stats" });
      const filterBar = el("div", { class: "seg bench-case-filters", role: "group", "aria-label": "Filter cases" });
      [["flipped", "Flipped"], ["failed", "Failed"], ["all", "All"]].forEach(([fid, lbl]) => {
        filterBar.appendChild(el("button", {
          type: "button",
          dataset: { filter: fid },
          text: lbl,
          onclick: () => {
            state.benchCaseFilter = fid;
            syncBenchCases();
          },
        }));
      });
      const topSpacer = el("div", { class: "bench-cases-spacer", "aria-hidden": "true" });
      const rowsWrap = el("div", { class: "bench-cases-rows" });
      const bottomSpacer = el("div", { class: "bench-cases-spacer", "aria-hidden": "true" });
      const casesList = el("div", { class: "bench-cases-list", id: "bench-cases-list" }, [topSpacer, rowsWrap, bottomSpacer]);
      const casesCard = el("section", { class: "bench-cases-card", "aria-label": "Cases" }, [
        el("div", { class: "bench-cases-head" }, [
          el("div", { class: "bench-cases-title-group" }, [
            el("h3", { class: "bench-cases-title", text: "Cases" }),
            casesStats,
          ]),
          filterBar,
        ]),
        casesList,
      ]);
      container.appendChild(casesCard);
      casesSection = {
        stats: casesStats,
        filterBar,
        list: casesList,
        scroller,
        topSpacer,
        rowsWrap,
        bottomSpacer,
        filtered: [],
        rowH: 52,
        overscan: 25,
        lastStart: -1,
        lastEnd: -1,
        dirty: true,
        rafId: 0,
        lastVirtScrollTop: 0,
      };
      scroller.addEventListener("scroll", () => {
        if (!benchView || !benchView.casesSection) return;
        const cs = benchView.casesSection;
        if (window.__lavagnaRexPane) {
          const top = scroller.scrollTop;
          if (Math.abs(top - cs.lastVirtScrollTop) < SYNC_SCROLL_MIN_DELTA_PX) return;
          cs.lastVirtScrollTop = top;
          if (cs.rafId) { cancelAnimationFrame(cs.rafId); cs.rafId = 0; }
          renderBenchCasesWindow(false);
          return;
        }
        if (!cs.rafId) {
          cs.rafId = requestAnimationFrame(() => {
            cs.rafId = 0;
            renderBenchCasesWindow(false);
          });
        }
      }, { passive: true });
    }

    benchView = {
      hero,
      heroWidth: 0,
      metricSub,
      metricRows,
      pickBtn,
      cmpNameEl,
      baseSelect,
      casesSection,
      sparkKey: "",
      ro: null,
    };

    syncBenchView();

    if (typeof ResizeObserver === "function") {
      benchView.ro = new ResizeObserver((entries) => {
        if (!benchView || state.activeTab !== "bench") return;
        const w = Math.round(entries[0]?.contentRect?.width || 0);
        if (w > 0 && Math.abs(w - benchView.heroWidth) >= 2) {
          benchView.heroWidth = w;
          syncBenchHero();
        }
      });
      benchView.ro.observe(hero);
    }
  }

  function syncBenchHero() {
    if (!benchView) return;
    const bench = state.payload.bench;
    const metrics = bench.metrics || [];
    const metric = metrics[Math.max(0, Math.min(metrics.length - 1, state.benchMetricIdx))];
    if (!metric) return;
    benchView.metricSub.textContent = metric.unit ? metric.label + ", " + metric.unit : metric.label;
    const w = benchView.hero.clientWidth || benchView.heroWidth || 760;
    benchView.heroWidth = w;
    benchView.hero.innerHTML = "";
    benchView.hero.appendChild(buildBenchHeroSVG(bench, metric, w));
  }

  function syncBenchFooter() {
    if (!benchView) return;
    const cmpLabel = benchRunLabel(state.benchCompare);
    const curPick = isMixedBenchPick() ? state.picks.bench : state.pick;
    const picked = curPick === state.benchCompare && Boolean(state.benchCompare);
    benchView.pickBtn.textContent = picked ? "Chosen: " + cmpLabel : "Choose " + cmpLabel;
    benchView.pickBtn.classList.toggle("on", picked);
    benchView.pickBtn.setAttribute("aria-pressed", String(picked));
    benchView.cmpNameEl.textContent = cmpLabel;
    if (benchView.baseSelect.value !== state.benchBaseline) {
      benchView.baseSelect.value = state.benchBaseline;
    }
  }

  function syncBenchAnnotations() {
    if (!benchView) return;
    const comp = state.benchComposer;
    benchView.metricRows.forEach((rec, mId) => {
      const notes = state.benchComments.filter((c) => c.metric && c.metric === mId);
      rec.noteBadge.hidden = notes.length === 0;
      rec.noteBadge.textContent = String(notes.length);
      rec.notesSlot.innerHTML = "";
      rec.notesSlot.hidden = notes.length === 0;
      notes.forEach((n) => {
        rec.notesSlot.appendChild(noteCard(n, n.run ? benchRunLabel(n.run) : "", () => removeWithUndo("benchComments", n)));
      });
      if (comp && comp.metric && comp.metric === mId) {
        rec.composerSlot.hidden = false;
        renderBenchComposerInto(rec.composerSlot, rec.metric.label, comp);
      } else {
        rec.composerSlot.hidden = true;
        rec.composerSlot.innerHTML = "";
      }
    });
    syncBenchCases();
  }

  function renderBenchCasesWindow(force) {
    if (!benchView || !benchView.casesSection) return;
    const cs = benchView.casesSection;
    const visible = cs.filtered;
    const total = visible.length;
    if (!total) {
      if (force || cs.lastStart !== -2) {
        cs.topSpacer.style.height = "0px";
        cs.bottomSpacer.style.height = "0px";
        cs.rowsWrap.innerHTML = "";
        cs.rowsWrap.appendChild(el("div", { class: "bench-cases-empty", text: "No cases match this filter." }));
        cs.lastStart = -2;
        cs.lastEnd = -2;
        cs.dirty = false;
      }
      return;
    }

    const rowH = cs.rowH;
    const overscan = cs.overscan;
    let start = 0;
    let end = total;
    if (cs.list.isConnected && cs.scroller.isConnected) {
      cs.lastVirtScrollTop = cs.scroller.scrollTop;
      const listRect = cs.list.getBoundingClientRect();
      const scrollerRect = cs.scroller.getBoundingClientRect();
      const relTop = listRect.top - scrollerRect.top;
      const viewH = cs.scroller.clientHeight || window.innerHeight || 800;
      const visStartPx = Math.max(0, -relTop);
      const visEndPx = Math.max(0, viewH - relTop);
      start = total <= overscan
        ? 0
        : Math.min(Math.max(0, total - 1), Math.max(0, Math.floor(visStartPx / rowH) - overscan));
      end = Math.min(total, Math.max(start + 1, Math.ceil(visEndPx / rowH) + overscan));
    } else {
      const viewH = window.innerHeight || 800;
      end = Math.min(total, Math.ceil(viewH / rowH) + overscan);
    }

    if (!force && !cs.dirty && start === cs.lastStart && end === cs.lastEnd) return;

    const activeEl = document.activeElement;
    const activeInRows = Boolean(activeEl && cs.rowsWrap.contains(activeEl));
    let savedFocus = null;
    if (activeInRows) {
      const activeGroup = activeEl.closest ? activeEl.closest(".bench-case-group") : null;
      const activeCaseId = activeGroup ? (activeGroup.dataset.caseId || "") : "";
      if (!force && !cs.dirty && activeCaseId) {
        let activeInWindow = false;
        for (let i = start; i < end; i++) {
          if (visible[i].id === activeCaseId) {
            activeInWindow = true;
            break;
          }
        }
        if (activeInWindow) return;
      }
      if (activeCaseId && (activeEl.tagName === "TEXTAREA" || activeEl.tagName === "INPUT") && activeEl.closest(".bench-row-composer")) {
        savedFocus = {
          caseId: activeCaseId,
          selStart: activeEl.selectionStart,
          selEnd: activeEl.selectionEnd,
          value: activeEl.value,
        };
      }
    }

    cs.lastStart = start;
    cs.lastEnd = end;
    cs.dirty = false;

    const baseId = state.benchBaseline;
    const cmpId = state.benchCompare;
    const comp = state.benchComposer;
    const commentsByCase = new Map();
    for (let i = 0; i < state.benchComments.length; i++) {
      const n = state.benchComments[i];
      if (!n.case) continue;
      let arr = commentsByCase.get(n.case);
      if (!arr) { arr = []; commentsByCase.set(n.case, arr); }
      arr.push(n);
    }

    cs.topSpacer.style.height = (start * rowH) + "px";
    cs.bottomSpacer.style.height = ((total - end) * rowH) + "px";

    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const c = visible[i];
      const st = c.status || {};
      const bs = st[baseId] || "—";
      const cmpStatus = st[cmpId] || "—";
      const noteText = (c.note && (c.note[cmpId] || c.note[baseId] || c.note[""])) || "";
      const group = el("div", { class: "bench-case-group", dataset: { caseId: c.id } });
      const addBtn = el("button", {
        type: "button",
        class: "bench-note-btn",
        "aria-label": "Add note on " + c.label,
        title: "Add note",
        text: "+",
        onclick: () => {
          openComposer("benchComposer", { metric: "", case: c.id, run: state.benchCompare, tag: "fix", text: "" });
          syncBenchAnnotations();
          focusBenchComposer();
          updateFooter();
        },
      });
      group.appendChild(el("div", { class: "bench-case-row" }, [
        el("div", { class: "bench-case-main" }, [
          el("span", { class: "bench-case-label", text: c.label }),
          noteText ? el("span", { class: "bench-case-note", text: noteText }) : null,
        ]),
        el("div", { class: "bench-case-right" }, [
          el("span", { class: "bench-status " + caseStatusClass(bs), text: bs }),
          el("span", { class: "bench-case-arrow", "aria-hidden": "true", text: "→" }),
          el("span", { class: "bench-status " + caseStatusClass(cmpStatus), text: cmpStatus }),
          addBtn,
        ]),
      ]));

      const notes = commentsByCase.get(c.id);
      if (notes && notes.length) {
        const notesSlot = el("div", { class: "bench-row-notes" });
        notes.forEach((n) => {
          notesSlot.appendChild(noteCard(n, n.run ? benchRunLabel(n.run) : "", () => removeWithUndo("benchComments", n)));
        });
        group.appendChild(notesSlot);
      }

      if (comp && comp.case && comp.case === c.id) {
        const composerSlot = el("div", { class: "bench-row-composer" });
        renderBenchComposerInto(composerSlot, c.label, comp);
        group.appendChild(composerSlot);
      }
      frag.appendChild(group);
    }
    cs.rowsWrap.innerHTML = "";
    cs.rowsWrap.appendChild(frag);
    if (savedFocus) {
      let targetGroup = null;
      const groups = cs.rowsWrap.children;
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        if (g.dataset && g.dataset.caseId === savedFocus.caseId) {
          targetGroup = g;
          break;
        }
      }
      if (!targetGroup && comp && comp.case === savedFocus.caseId) {
        const offscreenCase = visible.find((item) => item.id === savedFocus.caseId);
        if (offscreenCase) {
          const pinned = el("div", {
            class: "bench-case-group bench-composer-pinned",
            dataset: { caseId: offscreenCase.id },
            style: "position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;",
          });
          const composerSlot = el("div", { class: "bench-row-composer" });
          renderBenchComposerInto(composerSlot, offscreenCase.label, comp);
          pinned.appendChild(composerSlot);
          cs.rowsWrap.appendChild(pinned);
          targetGroup = pinned;
        }
      }
      if (targetGroup) {
        const ta = targetGroup.querySelector(".bench-row-composer textarea, .bench-row-composer input");
        if (ta) {
          if (typeof savedFocus.value === "string" && ta.value !== savedFocus.value) {
            ta.value = savedFocus.value;
          }
          ta.focus({ preventScroll: true });
          if (typeof savedFocus.selStart === "number" && typeof savedFocus.selEnd === "number") {
            try { ta.setSelectionRange(savedFocus.selStart, savedFocus.selEnd); } catch (_) {}
          }
        }
      }
    }
  }

  function syncBenchCases() {
    if (!benchView || !benchView.casesSection) return;
    const bench = state.payload.bench;
    const allCases = bench.cases || [];
    const cs = benchView.casesSection;
    const { stats, filterBar } = cs;
    const baseId = state.benchBaseline;
    const cmpId = state.benchCompare;

    let flippedCount = 0;
    let failedCount = 0;
    for (let i = 0; i < allCases.length; i++) {
      const st = allCases[i].status || {};
      const bs = st[baseId] || "";
      const cmpStatus = st[cmpId] || "";
      if (bs !== cmpStatus) flippedCount++;
      const s = String(cmpStatus).toLowerCase();
      if (s === "fail" || s === "failed" || s === "error") failedCount++;
    }
    stats.textContent = allCases.length + " total · " + flippedCount + " flipped · " + failedCount + " failed";

    const filter = state.benchCaseFilter || "all";
    filterBar.querySelectorAll("button[data-filter]").forEach((b) => {
      const on = b.dataset.filter === filter;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });

    cs.filtered = filter === "all" ? allCases : allCases.filter((c) => {
      const st = c.status || {};
      const bs = st[baseId] || "";
      const cmpStatus = st[cmpId] || "";
      if (filter === "flipped") return bs !== cmpStatus;
      if (filter === "failed") {
        const s = String(cmpStatus).toLowerCase();
        return s === "fail" || s === "failed" || s === "error";
      }
      return true;
    });
    if (cs.scroller && cs.list && cs.scroller.isConnected && cs.list.isConnected) {
      const listBottom = cs.list.offsetTop + cs.filtered.length * cs.rowH;
      if (cs.scroller.scrollTop > listBottom) {
        cs.scroller.scrollTop = Math.max(0, cs.list.offsetTop - 16);
        cs.lastVirtScrollTop = cs.scroller.scrollTop;
      }
    }
    cs.dirty = true;
    renderBenchCasesWindow(true);
  }

  function syncBenchSelection() {
    if (!benchView) return;
    syncBenchHero();
    benchView.metricRows.forEach((rec) => {
      const on = rec.idx === state.benchMetricIdx;
      rec.row.classList.toggle("active", on);
      rec.row.setAttribute("aria-selected", String(on));
    });
  }

  function syncBenchView() {
    if (!benchView) return;
    const bench = state.payload.bench;
    syncBenchHero();
    const nextSparkKey = state.benchBaseline + "\0" + state.benchCompare;
    const rebuildSparks = benchView.sparkKey !== nextSparkKey;
    benchView.sparkKey = nextSparkKey;
    benchView.metricRows.forEach((rec) => {
      const on = rec.idx === state.benchMetricIdx;
      rec.row.classList.toggle("active", on);
      rec.row.setAttribute("aria-selected", String(on));
      const v = rec.metric.values ? rec.metric.values[state.benchCompare] : undefined;
      rec.valNum.textContent = formatBenchVal(v);
      if (rebuildSparks) {
        rec.sparkCell.innerHTML = "";
        rec.sparkCell.appendChild(buildBenchSparkSVG(bench, rec.metric));
      }
      const d = computeBenchDelta(rec.metric, state.benchBaseline, state.benchCompare);
      rec.deltaEl.textContent = d.text;
      rec.deltaEl.className = "bench-delta " + d.cls;
    });
    syncBenchFooter();
    syncBenchAnnotations();
  }

  boot();
})();
