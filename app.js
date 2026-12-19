// Polyfill Promise.withResolvers for iOS 17.3 and older (required by Trystero Watch Party)
if (typeof Promise.withResolvers !== "function") {
  Promise.withResolvers = function () {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}

const APP_VERSION = "v0.4.46";

// --- Persistent Crash Log Ring Buffer (survives iOS Jetsam reloads) ---
const CRASH_LOG_KEY = "vanta_crash_log";
const MAX_CRASH_LOG_LINES = 120;
let crashLogLines = [];
let crashLogFlushTimer = null;
try {
  const savedLog = localStorage.getItem(CRASH_LOG_KEY);
  if (savedLog) crashLogLines = savedLog.split("\n").filter(Boolean).slice(-MAX_CRASH_LOG_LINES);
} catch (e) {}

function flushCrashLogNow() {
  if (crashLogFlushTimer) { clearTimeout(crashLogFlushTimer); crashLogFlushTimer = null; }
  try { localStorage.setItem(CRASH_LOG_KEY, crashLogLines.slice(-MAX_CRASH_LOG_LINES).join("\n")); } catch (e) {}
}

function appendCrashLog(level, args) {
  const ts = new Date().toTimeString().slice(0, 8);
  const msg = Array.from(args).map(a => {
    if (a instanceof Error) return `${a.name}: ${a.message}`;
    if (typeof a === "object" && a !== null) {
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }
    return String(a);
  }).join(" ").slice(0, 420);
  crashLogLines.push(`[${ts}] ${level}: ${msg}`);
  if (crashLogLines.length > MAX_CRASH_LOG_LINES) crashLogLines = crashLogLines.slice(-MAX_CRASH_LOG_LINES);
  if (level === "ERR" || level === "WRN" || level === "SYS") {
    flushCrashLogNow();
  } else if (!crashLogFlushTimer) {
    crashLogFlushTimer = setTimeout(flushCrashLogNow, 450);
  }
}

(() => {
  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origErr = console.error.bind(console);
  console.log = (...a) => { appendCrashLog("LOG", a); origLog(...a); };
  console.warn = (...a) => { appendCrashLog("WRN", a); origWarn(...a); };
  console.error = (...a) => { appendCrashLog("ERR", a); origErr(...a); };
  window.addEventListener("error", e => {
    appendCrashLog("ERR", [`Uncaught: ${e.message || e.error || "unknown"} (${e.filename || ""}:${e.lineno || 0})`]);
  });
  window.addEventListener("unhandledrejection", e => {
    appendCrashLog("ERR", [`UnhandledRejection:`, e.reason || "unknown"]);
  });
  window.addEventListener("pagehide", flushCrashLogNow);
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushCrashLogNow(); });
  appendCrashLog("SYS", [`--- Session started (${APP_VERSION}) ---`]);
})();

let erudaScriptLoading = false;
function applyErudaPref(val) {
  const enabled = val === "on";
  if (enabled) {
    if (window.eruda) {
      try { window.eruda.init(); } catch (e) {}
      return;
    }
    if (erudaScriptLoading) return;
    erudaScriptLoading = true;
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/eruda";
    s.onload = () => {
      erudaScriptLoading = false;
      if ((localStorage.getItem("vanta_eruda") || "off") === "on" && window.eruda) {
        try { window.eruda.init(); } catch (e) {}
      }
    };
    s.onerror = () => { erudaScriptLoading = false; };
    document.body.appendChild(s);
  } else if (window.eruda) {
    try { window.eruda.destroy(); } catch (e) {}
  }
}

function toggleErudaSetting(val) {
  localStorage.setItem("vanta_eruda", val);
  applyErudaPref(val);
  updateSettingsSummaries();
  showToast(val === "on" ? "Eruda console enabled" : "Eruda console hidden");
}

let telemetryTimer = null;
let telemetryTickCount = 0;

function isTelemetryEnabled() {
  return (localStorage.getItem("vanta_telemetry") || "off") === "on";
}

function toggleTelemetrySetting(val) {
  localStorage.setItem("vanta_telemetry", val);
  updateSettingsSummaries();
  if (val === "on") {
    if (!playerOverlay.classList.contains("hidden")) startTelemetryLoop();
    showToast("Playback telemetry & 5s crash heartbeat enabled");
  } else {
    stopTelemetryLoop();
    showToast("Playback telemetry disabled");
  }
}

function collectTelemetrySnapshot() {
  const t = Number((video.currentTime || 0).toFixed(1));
  const rs = video.readyState;
  const q = typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
  const drop = q ? `${q.droppedVideoFrames}/${q.totalVideoFrames}` : "-";
  const mkv = activeMkvPlayer?.getStats ? activeMkvPlayer.getStats() : null;
  let bufStr = "empty";
  let aheadSec = 0;
  if (mkv) {
    bufStr = mkv.buf;
    aheadSec = mkv.ahead;
  } else if (video.buffered?.length) {
    const parts = [];
    for (let i = 0; i < video.buffered.length; i++) {
      const s = video.buffered.start(i);
      const e = video.buffered.end(i);
      parts.push(`${s.toFixed(1)}-${e.toFixed(1)}s`);
      if (e > t) aheadSec += e - Math.max(s, t);
    }
    bufStr = parts.join(", ");
    aheadSec = Number(aheadSec.toFixed(1));
  }
  const jsHeapMB = performance?.memory?.usedJSHeapSize
    ? Math.round(performance.memory.usedJSHeapSize / 1048576)
    : null;
  return { t, rs, drop, bufStr, aheadSec, mkv, jsHeapMB };
}

function updateTelemetryTick() {
  const hud = document.getElementById("telemetryHud");
  if (!isTelemetryEnabled() || playerOverlay.classList.contains("hidden")) {
    stopTelemetryLoop();
    return;
  }
  const s = collectTelemetrySnapshot();
  const lines = [
    `t=${s.t}s  rs=${s.rs}  drop=${s.drop}${s.jsHeapMB != null ? `  js=${s.jsHeapMB}MB` : ""}`,
    `buf=${s.bufStr} (ahead ${s.aheadSec}s)`
  ];
  if (s.mkv) {
    const engTag = s.mkv.engine === "libav" ? "LIBAV" : "MB";
    lines.push(`MKV(${engTag}) wasm=${s.mkv.wasmMB || 0}MB ch=${s.mkv.chunks} app=${s.mkv.appendedMB}MB rd=${s.mkv.readMB}MB`);
    lines.push(`evict=${s.mkv.evicts}(${s.mkv.evictSec}s) err=${s.mkv.evictErrs} upd=${s.mkv.sbUpd ? 1 : 0} flt=${s.mkv.inFlight}`);
  } else {
    lines.push(`Native ${currentPlayingStream?._container || (playContext?.isOffline ? "OFFLINE" : "STREAM")}`);
  }
  if (hud) {
    hud.textContent = lines.join("\n");
    hud.classList.remove("hidden");
  }

  telemetryTickCount++;
  if (telemetryTickCount % 5 === 0) {
    const engTag = s.mkv ? (s.mkv.engine === "libav" ? "LIBAV" : "MB") : "";
    const pFlag = video.paused ? 1 : 0;
    const logLine = s.mkv
      ? `[TELEM] t=${s.t}s rs=${s.rs} p=${pFlag} drop=${s.drop} buf=${s.bufStr} ahead=${s.aheadSec}s eng=${engTag} wasm=${s.mkv.wasmMB || 0}MB app=${s.mkv.appendedMB}MB rd=${s.mkv.readMB}MB ch=${s.mkv.chunks} last=${s.mkv.lastKB}KB evict=${s.mkv.evicts}(${s.mkv.evictSec}s) err=${s.mkv.evictErrs} upd=${s.mkv.sbUpd ? 1 : 0} flt=${s.mkv.inFlight}`
      : `[TELEM] t=${s.t}s rs=${s.rs} p=${pFlag} drop=${s.drop} buf=${s.bufStr} ahead=${s.aheadSec}s native`;
    appendCrashLog("SYS", [logLine]);
  }
}

function startTelemetryLoop() {
  stopTelemetryLoop();
  if (!isTelemetryEnabled()) return;
  telemetryTickCount = 0;
  updateTelemetryTick();
  telemetryTimer = setInterval(updateTelemetryTick, 1000);
}

function stopTelemetryLoop() {
  if (telemetryTimer) { clearInterval(telemetryTimer); telemetryTimer = null; }
  const hud = document.getElementById("telemetryHud");
  if (hud) hud.classList.add("hidden");
}

function toggleSettingsSection(btn) {
  const group = btn?.closest(".ios-group");
  if (group) group.classList.toggle("open");
}

function updateSettingsSummaries() {
  const setTxt = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  const acctSummary = authKey
    ? (activeProfile?.name ? `${activeProfile.name}${userEmail ? " · " + userEmail : ""}` : (userEmail || "Signed in"))
    : "Signed out";
  setTxt("sumAccount", acctSummary);

  const resMap = { "2160p": "4K", "1080p": "1080p", "720p": "720p" };
  const sizeMap = { balanced: "Balanced", saver: "Data Saver", max: "Max" };
  const resVal = localStorage.getItem("alder_res") || "1080p";
  const sizeVal = localStorage.getItem("vanta_stream_size") || "balanced";
  const langVal = getPreferredAudioLang();
  const langLabel = langVal === "any" ? "Any" : getLanguageName(langVal);
  const mp4Tag = isPreferMp4Enabled() ? " · MP4" : "";
  setTxt("sumPlayback", `${resMap[resVal] || resVal} · ${sizeMap[sizeVal] || "Balanced"} · ${langLabel}${mp4Tag}`);

  const autoSubPref = localStorage.getItem("vanta_auto_subs") || "off";
  const autoSub = autoSubPref === "on" ? "Auto" : (autoSubPref === "foreign" ? "Foreign" : "Manual");
  const subLangVal = getPreferredSubLang();
  const subLangLabel = subLangVal === "any" ? "Any" : getLanguageName(subLangVal);
  const subSizeMap = { small: "Small", medium: "Medium", large: "Large", xlarge: "XL" };
  const subSize = localStorage.getItem("alder_sub_size") || "large";
  setTxt("sumSubtitles", `${subLangLabel} · ${autoSub} · ${subSizeMap[subSize] || "Large"}`);

  const safeOn = isDebridSafeMode();
  const addonsLocked = !canActiveProfileManageAddons();
  const networkLocked = !isMasterProfileActive();
  const customCount = loadCustomAddonStore().length;
  if (addonsLocked && networkLocked) {
    setTxt("sumNetwork", "Managed by Master");
  } else if (networkLocked) {
    setTxt("sumNetwork", customCount ? `${customCount} custom · Proxy locked` : "Proxy locked");
  } else if (addonsLocked) {
    setTxt("sumNetwork", `Add-ons locked · Safe ${safeOn ? "On" : "Off"}`);
  } else {
    setTxt("sumNetwork", customCount ? `${customCount} custom · Safe ${safeOn ? "On" : "Off"}` : `Safe Mode ${safeOn ? "On" : "Off"}`);
  }

  const iconMap = { vanta: "Default", alder: "Default", classic: "Vanta Classic", neon: "Vanta Neon Edition" };
  const iconVal = localStorage.getItem("alder_icon") || "vanta";
  const iconLabel = iconMap[iconVal] || "Default";
  setTxt("sumApp", partyRoom ? `Party ${partyCode} · ${iconLabel}` : iconLabel);

  const erudaOn = (localStorage.getItem("vanta_eruda") || "off") === "on";
  const telemOn = (localStorage.getItem("vanta_telemetry") || "off") === "on";
  setTxt("sumDev", telemOn ? (erudaOn ? "Eruda · Telemetry" : "Telemetry On") : (erudaOn ? "Eruda On" : "Off"));
}

function getCrashLogText() {
  flushCrashLogNow();
  return crashLogLines.length ? crashLogLines.join("\n") : "No logs recorded yet.";
}

function openCrashLogSheet() {
  const text = getCrashLogText();
  openSheet("Session & Crash Log", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = "";

  const pre = document.createElement("pre");
  pre.style.cssText = "background:#090b12; border:1px solid var(--border); border-radius:12px; padding:12px; font-size:0.72rem; line-height:1.4; color:#cbd5e1; max-height:46vh; overflow:auto; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; touch-action:pan-y; white-space:pre-wrap; word-break:break-word; user-select:text; -webkit-user-select:text; margin:0 0 12px;";
  pre.textContent = text;
  body.appendChild(pre);
  setTimeout(() => { pre.scrollTop = pre.scrollHeight; }, 30);

  const row = document.createElement("div");
  row.style.cssText = "display:flex; gap:10px;";
  const copyBtn = document.createElement("button");
  copyBtn.className = "btn-primary";
  copyBtn.style.flex = "1";
  copyBtn.textContent = "Copy Log";
  copyBtn.onclick = copyCrashLog;
  const clearBtn = document.createElement("button");
  clearBtn.className = "btn-secondary";
  clearBtn.textContent = "Clear";
  clearBtn.onclick = () => { clearCrashLog(); pre.textContent = "Log cleared."; };
  row.appendChild(copyBtn);
  row.appendChild(clearBtn);
  body.appendChild(row);
}

async function copyCrashLog() {
  const text = getCrashLogText();
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast("Crash log copied to clipboard");
      return;
    }
  } catch (e) {}
  openCrashLogSheet();
  showToast("Long-press the log box to copy");
}

function clearCrashLog() {
  crashLogLines = [];
  try { localStorage.removeItem(CRASH_LOG_KEY); } catch (e) {}
  appendCrashLog("SYS", [`--- Log cleared (${APP_VERSION}) ---`]);
  showToast("Crash log cleared");
}

// --- Dedicated Watch Party & Friends Log (200-line ms-timestamped ring buffer) ---
const PARTY_LOG_KEY = "vanta_party_log_v1";
const MAX_PARTY_LOG_LINES = 200;
let partyLogLines = [];
let partyLogFlushTimer = null;
try {
  const savedPLog = localStorage.getItem(PARTY_LOG_KEY);
  if (savedPLog) partyLogLines = savedPLog.split("\n").filter(Boolean).slice(-MAX_PARTY_LOG_LINES);
} catch (e) {}

function flushPartyLogNow() {
  if (partyLogFlushTimer) { clearTimeout(partyLogFlushTimer); partyLogFlushTimer = null; }
  try { localStorage.setItem(PARTY_LOG_KEY, partyLogLines.slice(-MAX_PARTY_LOG_LINES).join("\n")); } catch (e) {}
}

function appendPartyLog(tag, msg) {
  const d = new Date();
  const pad2 = n => String(n).padStart(2, "0");
  const pad3 = n => String(n).padStart(3, "0");
  const ts = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
  const clean = String(msg || "").replace(/\s+/g, " ").trim().slice(0, 320);
  partyLogLines.push(`[${ts}] [${tag}] ${clean}`);
  if (partyLogLines.length > MAX_PARTY_LOG_LINES) partyLogLines = partyLogLines.slice(-MAX_PARTY_LOG_LINES);
  if (!partyLogFlushTimer) partyLogFlushTimer = setTimeout(flushPartyLogNow, 400);
}

window.addEventListener("pagehide", () => {
  try {
    if (typeof partyRoom !== "undefined" && partyRoom && typeof publishPartySelfProfile === "function") {
      publishPartySelfProfile(true);
    }
    if (typeof friendRooms !== "undefined" && friendRooms?.size) {
      for (const [, slot] of friendRooms.entries()) {
        try { slot.sendLeaving?.(); } catch (e) {}
      }
    }
  } catch (e) {}
  flushPartyLogNow();
});

function getPartyLogHeader() {
  const peers = typeof partyActivePeers !== "undefined" ? partyActivePeers.size : 0;
  const grace = typeof partyDisconnectedPeers !== "undefined" ? partyDisconnectedPeers.size : 0;
  const fCount = typeof loadWatchPartyFriends === "function" ? loadWatchPartyFriends().length : 0;
  const fOnline = typeof friendRooms !== "undefined"
    ? Array.from(friendRooms.values()).filter(s => s?.verifiedPeers?.size > 0).length
    : 0;
  const devId = typeof getPartyDeviceId === "function" ? getPartyDeviceId() : "?";
  const fSelf = typeof getFriendSelfId === "function" ? getFriendSelfId() : "?";
  const role = partyRoom ? (partyIsHost ? "HOST" : "GUEST") : "IDLE";
  const vidStr = playContext?.videoId
    ? `${playContext.videoId} t=${Number(video?.currentTime || 0).toFixed(1)}s rs=${video?.readyState ?? "?"} paused=${Boolean(video?.paused)}`
    : "none";
  return [
    `=== Vanta Party Log (${APP_VERSION}) ===`,
    `role=${role} room=${partyCode || "-"} self=${partySelfId || "-"} dev=${devId} fSelf=${fSelf}`,
    `peers=${peers} grace=${grace} friends=${fCount} (online=${fOnline}) epoch=${partyHostEpoch || 0}`,
    `player=${vidStr}`,
    `----------------------------------------`
  ].join("\n");
}

function getPartyLogText() {
  flushPartyLogNow();
  const body = partyLogLines.length ? partyLogLines.join("\n") : "No Watch Party events logged yet.";
  return `${getPartyLogHeader()}\n${body}`;
}

function openPartyLogSheet() {
  const text = getPartyLogText();
  openSheet("Watch Party Log", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = "";

  const pre = document.createElement("pre");
  pre.style.cssText = "background:#090b12; border:1px solid var(--border); border-radius:12px; padding:12px; font-size:0.71rem; line-height:1.4; color:#cbd5e1; max-height:48vh; overflow:auto; overscroll-behavior:contain; -webkit-overflow-scrolling:touch; touch-action:pan-y; white-space:pre-wrap; word-break:break-word; user-select:text; -webkit-user-select:text; margin:0 0 12px;";
  pre.textContent = text;
  body.appendChild(pre);
  setTimeout(() => { pre.scrollTop = pre.scrollHeight; }, 30);

  const row = document.createElement("div");
  row.style.cssText = "display:flex; gap:10px;";
  const copyBtn = document.createElement("button");
  copyBtn.className = "btn-primary";
  copyBtn.style.flex = "1";
  copyBtn.textContent = "Copy Party Log";
  copyBtn.onclick = copyPartyLog;
  const clearBtn = document.createElement("button");
  clearBtn.className = "btn-secondary";
  clearBtn.textContent = "Clear";
  clearBtn.onclick = () => { clearPartyLog(); pre.textContent = getPartyLogText(); };
  row.appendChild(copyBtn);
  row.appendChild(clearBtn);
  body.appendChild(row);
}

async function copyPartyLog() {
  const text = getPartyLogText();
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast("Watch Party log copied to clipboard");
      return;
    }
  } catch (e) {}
  openPartyLogSheet();
  showToast("Long-press the log box to copy");
}

function clearPartyLog() {
  partyLogLines = [];
  try { localStorage.removeItem(PARTY_LOG_KEY); } catch (e) {}
  appendPartyLog("SYS", `Log cleared (${APP_VERSION})`);
  flushPartyLogNow();
  showToast("Watch Party log cleared");
}
const STREMIO_API = "https://api.strem.io/api";
const CINEMETA = "https://v3-cinemeta.strem.io";
const FALLBACK_SUB_ADDON = "https://opensubtitles-v3.strem.io";
const INLINE_PLAY_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" style="flex-shrink:0;"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>`;
const DEFAULT_PROXY = "";
const DEFAULT_TMDB_KEY = "";
const FAILOVER_MS = 12000;
const LIVE_FAILOVER_MS = 18000;
const MANUAL_SOFT_NOTICE_MS = 15000;
const MANUAL_HARD_TIMEOUT_MS = 60000;
const ADDON_SCRAPE_TIMEOUT_MS = 12000;
const EARLY_START_WINDOW_MS = 1500;
const MIN_VALID_DURATION_SEC = 90;
const MIN_VALID_DOWNLOAD_BYTES = 5 * 1024 * 1024;

const MASTER_AUTH_STORAGE_KEY = "stremio_master_authKey";
const ACTIVE_PROFILE_STORAGE_KEY = "stremio_active_profile";
const CACHED_PROFILES_STORAGE_KEY = "stremio_cached_profiles";
const PROFILE_COLORS_STORAGE_KEY = "vanta_profile_colors";
const STARTUP_PICKER_PREF_KEY = "vanta_startup_profile_picker";
const SESSION_PROFILE_PICKED_KEY = "vanta_profile_picked_session";
const PROFILE_PREFS_PREFIX = "vanta_profile_prefs_";
const PROFILE_AVATAR_PALETTE = [
  "#6366f1", "#8b5cf6", "#3b82f6", "#06b6d4",
  "#10b981", "#f59e0b", "#f97316", "#ec4899"
];
const PER_PROFILE_PREF_KEYS = [
  "alder_res", "vanta_stream_size", "alder_lang", "vanta_autonext_sec",
  "vanta_skip_intro", "vanta_prefer_mp4", "alder_extPlayer", "vanta_dl_location", "vanta_force_landscape",
  "vanta_sub_lang", "vanta_auto_subs", "alder_sub_size",
  "alder_sub_color", "alder_sub_bg", "alder_sub_pos", "vanta_party_name"
];

let authKey = localStorage.getItem("stremio_authKey") || "";
let masterAuthKey = localStorage.getItem(MASTER_AUTH_STORAGE_KEY) || authKey || "";
let userEmail = localStorage.getItem("stremio_email") || "";
let activeProfile = (() => {
  try {
    const raw = localStorage.getItem(ACTIVE_PROFILE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return (parsed && typeof parsed === "object" && parsed.id) ? parsed : null;
  } catch (e) { return null; }
})();
let cachedAccountProfiles = (() => {
  try {
    const raw = localStorage.getItem(CACHED_PROFILES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(p => p && p.id) : [];
  } catch (e) { return []; }
})();
let accountProfilesCheckedForKey = "";
let accountSyncGen = 0;
const VANTA_CLOUD_CONFIG_ID = "vanta:config:v1";
const VANTA_CLOUD_CFG_TS_KEY = "vanta_cloud_cfg_ts";
let masterCloudConfigCheckedForKey = "";
let lastKnownMasterCloudCfg = null;
let cloudConfigPushTimer = null;
let streamAddons = [];
let liveStreamAddons = [];
let trailerAddons = [];
let subtitleAddons = [];
let metaAddons = [];
let stremioHomeCatalogDefs = [];
let stremioLiveCatalogDefs = [];
let stremioDiscoverCatalogDefs = [];
let stremioSearchCatalogDefs = [];
let homeCatalogDefs = [];
let liveCatalogDefs = [];
let discoverCatalogDefs = [];
let searchCatalogDefs = [];
let discoverControlsReady = false;
let libraryMap = {};
let libraryTypeFilter = "all";
let librarySortMode = "lastWatched";
let activeTab = "home";
const tabScrollPositions = { home: 0, discover: 0, library: 0, live: 0, downloads: 0, settings: 0 };
let discoverLoaded = false;
let liveLoaded = false;
let liveItemsCache = [];
let activeLiveSource = "all";
let activeSportFilter = "All";
let liveRenderLimit = 80;
let homeCatalogObserver = null;
let homeCatalogBatchToken = 0;

// Detail & Player State
let currentDetailMeta = null;
let currentVideosBySeason = {};
let currentWatchedEpisodeIds = new Set();
let activeSeriesVideos = [];
let allFoundStreams = [];
let autoPlayStreams = [];
let streamIdx = 0;
let currentPlayingStream = null;
let watchdog = null;
let watchdogNoticeTimer = null;
let pendingFrameRevealId = null;
let pendingFrameRevealTimer = null;
function cancelPendingFrameReveal() {
  if (pendingFrameRevealId !== null && typeof video !== "undefined" && typeof video?.cancelVideoFrameCallback === "function") {
    try { video.cancelVideoFrameCallback(pendingFrameRevealId); } catch (e) {}
  }
  pendingFrameRevealId = null;
  if (pendingFrameRevealTimer) {
    clearTimeout(pendingFrameRevealTimer);
    pendingFrameRevealTimer = null;
  }
}
function clearWatchdogs() {
  clearTimeout(watchdog);
  clearTimeout(watchdogNoticeTimer);
  watchdog = null;
  watchdogNoticeTimer = null;
  cancelPendingFrameReveal();
}
let videoCheckTimer = null;
let nativeStallTimer = null;
let nativeStallLastT = -1;
let nativeStallSince = 0;
let nativeStallLastReconnectAt = 0;
let nativeStallLastReconnectT = -1;
let nativeStallToastShownAt = 0;

function resetNativeStallState() {
  nativeStallLastT = -1;
  nativeStallSince = 0;
}

function stopNativeStallWatchdog() {
  if (nativeStallTimer) {
    clearInterval(nativeStallTimer);
    nativeStallTimer = null;
  }
  resetNativeStallState();
  nativeStallLastReconnectAt = 0;
  nativeStallLastReconnectT = -1;
  nativeStallToastShownAt = 0;
}

function startNativeStallWatchdog() {
  stopNativeStallWatchdog();
  nativeStallTimer = setInterval(() => {
    if (!playContext || playContext.isOffline || activeMkvPlayer || !currentPlayingStream?.url) {
      resetNativeStallState();
      return;
    }
    if (!playerOverlay.classList.contains("is-playing") || video.paused || video.ended || isScrubbing || video.seeking || document.hidden || isAirPlaying) {
      resetNativeStallState();
      return;
    }
    const curT = video.currentTime || 0;
    let ahead = 0;
    if (video.buffered?.length) {
      let cursor = curT;
      for (let i = 0; i < video.buffered.length; i++) {
        const bs = video.buffered.start(i);
        const be = video.buffered.end(i);
        if (be <= cursor) continue;
        if (bs > cursor + 0.15) break;
        ahead += be - Math.max(bs, cursor);
        cursor = be;
      }
    }
    if (nativeStallLastT < 0 || Math.abs(curT - nativeStallLastT) >= 0.15 || ahead > 0.5) {
      nativeStallLastT = curT;
      nativeStallSince = Date.now();
      return;
    }
    const stalledMs = Date.now() - nativeStallSince;
    if (stalledMs < 8500) return;

    nativeStallSince = Date.now();
    const now = Date.now();
    const recentlyReconnected =
      (now - nativeStallLastReconnectAt) < 30000 ||
      (nativeStallLastReconnectT >= 0 && Math.abs(curT - nativeStallLastReconnectT) < 3.0 && (now - nativeStallLastReconnectAt) < 90000);

    if (!recentlyReconnected) {
      nativeStallLastReconnectAt = now;
      nativeStallLastReconnectT = curT;
      console.warn(`[Vanta] Native stream stalled for ${Math.round(stalledMs / 1000)}s at ${curT.toFixed(1)}s (rs=${video.readyState}, ahead=${ahead.toFixed(1)}s) — reconnecting...`);
      if (!playContext.isLive && curT > 1) {
        resumeSeconds = Number(curT.toFixed(2));
        pendingResumeSeconds = resumeSeconds;
      }
      const reconUrl = getEffectiveNativeStreamUrl(currentPlayingStream);
      video.pause();
      clearVideoSourcesOnly(video);
      video.src = reconUrl;
      video.load();
      video.play().catch(() => {});
    } else if ((now - nativeStallToastShownAt) > 15000) {
      nativeStallToastShownAt = now;
      console.warn(`[Vanta] Native stream stalled again at ${curT.toFixed(1)}s after reconnect — prompting Next Stream`);
      showToast("Stream stalled — tap Next Stream to switch", 4500);
    }
  }, 2000);
}
let hudTimer = null;
let toastTimer = null;
let isScrubbing = false;
let seekGuardUntil = 0;
let lastKnownMediaDuration = 0;
let subtitleRafId = null;
let aspectMode = 0;
let resumeSeconds = 0;
let pendingResumeSeconds = 0;
let playContext = null;

// --- Expanded Language Catalog & Readable Name Helpers ---
const LANGUAGE_LIST = [
  { code: "eng", name: "English",    re: /^(eng|en)$/i,                 streamRe: /(\beng\b|\benglish\b|🇬🇧|🇺🇸)/i },
  { code: "spa", name: "Spanish",    re: /^(spa|esp|es|lat|latam)$/i,   streamRe: /(\besp\b|\bspa\b|\bspanish\b|\blatino\b|\blatam\b|\bcastellano\b|🇪🇸|🇲🇽)/i },
  { code: "fre", name: "French",     re: /^(fre|fra|fr|vf|vff|vfi)$/i,  streamRe: /(\bfrench\b|\bfre\b|\bfra\b|\bvf\b|\bvff\b|\bvfi\b|\btruefrench\b|\bvostfr\b|🇫🇷)/i },
  { code: "ger", name: "German",     re: /^(ger|deu|de)$/i,             streamRe: /(\bger\b|\bdeu\b|\bgerman\b|🇩🇪)/i },
  { code: "ita", name: "Italian",    re: /^(ita|it)$/i,                 streamRe: /(\bita\b|\bitalian\b|\bsubita\b|🇮🇹)/i },
  { code: "por", name: "Portuguese", re: /^(por|pt|pob|pb|pt-br|pt-pt)$/i, streamRe: /(\bpor\b|\bportuguese\b|\bportugu[eê]s\b|\bpt[\s._-]?br\b|\bptbr\b|\bpt[\s._-]?pt\b|\bdublad[oa]\b|🇧🇷|🇵🇹)/i },
  { code: "jpn", name: "Japanese",   re: /^(jpn|ja|jp)$/i,              streamRe: /(\bjpn\b|\bjapanese\b|🇯🇵)/i },
  { code: "kor", name: "Korean",     re: /^(kor|ko|kr)$/i,              streamRe: /(\bkor\b|\bkorean\b|🇰🇷)/i },
  { code: "zho", name: "Chinese",    re: /^(zho|chi|zh|chs|cht|cmn)$/i, streamRe: /(\bchi\b|\bzho\b|\bchinese\b|\bmandarin\b|🇨🇳|🇹🇼)/i },
  { code: "hin", name: "Hindi",      re: /^(hin|hi)$/i,                 streamRe: /(\bhin\b|\bhindi\b|🇮🇳)/i },
  { code: "rus", name: "Russian",    re: /^(rus|ru)$/i,                 streamRe: /(\brus\b|\brussian\b|🇷🇺)/i },
  { code: "ara", name: "Arabic",     re: /^(ara|ar)$/i,                 streamRe: /(\bara\b|\barabic\b|🇸🇦)/i },
  { code: "dut", name: "Dutch",      re: /^(dut|nld|nl)$/i,             streamRe: /(\bdut\b|\bnld\b|\bdutch\b|🇳🇱)/i },
  { code: "pol", name: "Polish",     re: /^(pol|pl)$/i,                 streamRe: /(\bpol\b|\bpolish\b|🇵🇱)/i },
  { code: "tur", name: "Turkish",    re: /^(tur|tr)$/i,                 streamRe: /(\btur\b|\bturkish\b|🇹🇷)/i },
  { code: "swe", name: "Swedish",    re: /^(swe|sv)$/i,                 streamRe: /(\bswe\b|\bswedish\b|🇸🇪)/i },
  { code: "any", name: "Any / Original", re: /.*/,                      streamRe: null }
];

const VALID_LANG_CODES = new Set(LANGUAGE_LIST.map(l => l.code));

function getPreferredAudioLang() {
  const v = localStorage.getItem("alder_lang") || "eng";
  return VALID_LANG_CODES.has(v) ? v : "eng";
}

function getPreferredSubLang() {
  const saved = localStorage.getItem("vanta_sub_lang");
  if (saved && VALID_LANG_CODES.has(saved)) return saved;
  return getPreferredAudioLang();
}

function normalizeLangCode(raw) {
  const clean = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
  if (!clean || clean === "und" || clean === "unk" || clean === "unknown") return "und";
  const base = clean.split("-")[0];
  for (const l of LANGUAGE_LIST) {
    if (l.code !== "any" && (l.re.test(clean) || l.re.test(base))) return l.code;
  }
  return base;
}

function getLanguageName(raw) {
  const code = normalizeLangCode(raw);
  if (code === "und") return "Unknown";
  const hit = LANGUAGE_LIST.find(l => l.code === code);
  if (hit) return hit.name;
  const extra = {
    ukr: "Ukrainian", uk: "Ukrainian", cze: "Czech", ces: "Czech", cs: "Czech",
    hun: "Hungarian", hu: "Hungarian", nor: "Norwegian", no: "Norwegian", nb: "Norwegian",
    dan: "Danish", da: "Danish", fin: "Finnish", fi: "Finnish", gre: "Greek", ell: "Greek", el: "Greek",
    rom: "Romanian", ron: "Romanian", ro: "Romanian", vie: "Vietnamese", vi: "Vietnamese",
    tha: "Thai", th: "Thai", heb: "Hebrew", he: "Hebrew", ind: "Indonesian", id: "Indonesian",
    bul: "Bulgarian", bg: "Bulgarian", hrv: "Croatian", hr: "Croatian", srp: "Serbian", sr: "Serbian",
    slv: "Slovenian", sl: "Slovenian", slk: "Slovak", sk: "Slovak", tam: "Tamil", tel: "Telugu"
  };
  return extra[code] || String(raw || "Unknown").toUpperCase().slice(0, 8);
}

function getLangRegex(prefCode) {
  const hit = LANGUAGE_LIST.find(l => l.code === prefCode);
  if (!hit || hit.code === "any") return /.*/;
  return hit.re;
}

function formatAudioTrackLabel(track, idx = 0) {
  const rawLang = track?.lang || track?.language || "";
  const langName = rawLang && normalizeLangCode(rawLang) !== "und" ? getLanguageName(rawLang) : "";
  const rawLabel = String(track?.label || "").trim();
  if (!rawLabel) return langName || `Audio Track ${idx + 1}`;
  const replaced = langName
    ? rawLabel.replace(/^[a-z]{2,3}(?:-[a-z]{2,3})?(?=\s|[•·(,-]|$)/i, langName)
    : rawLabel;
  return replaced;
}

let lastSyncMs = 0;
let lastRenderedSubText = "";
let subWindowMinT = Infinity;
let subWindowMaxT = -Infinity;
let subWindowOffset = NaN;
let subWindowCuesRef = null;
let activeSubId = "";
let activeSubLangFilter = "all";
const MAX_LANG_MISMATCH_ATTEMPTS = 5;
let langMismatchCandidate = null;
let langMismatchAttempts = 0;
let langMismatchRejectedSizes = new Set();
let decoderRejectedSizes = new Set();
let allLiveStreamsFailed = false;
let liveQualityCheckedAttempt = 0;
let liveDecoderRescuedAttempt = 0;
let currentSubFetchKey = "";
let currentSubHasHashMatch = false;
let currentSubFetchToken = 0;
let currentSubPendingCount = 0;
let currentSubApplyToken = 0;
let activeSubIsSynced = false;
let activeFriendBannerMeta = null;
let currentStreamIgnoreLang = false;
let sessionIgnoreLangPref = false;
let currentStreamAudioIsForeign = false;
let langFallbackNotifiedSession = 0;
let lastOfflineSaveMs = 0;
let availableSubtitles = [];
let parsedSubCues = [];
let activeEmbeddedTrack = null;
let activeSubLabel = "Off";
let userTouchedSubtitles = false;
let currentStreamSizeText = "";
let nextEpisodeObj = null;
let activeSkipSegments = { intro: null, recap: null, outro: null };
let activeSkipKey = null;
let dismissedSkipTypes = new Set();
let cwPopoverOpenedAt = 0;
let cwScrollCloseHandler = null;
let activeDownloads = {};
let downloadQueue = [];
const expandedDownloadShows = new Set();
let dlToastDismissed = false;
let activeToastDlId = null;
let lastPlayerTapTime = 0;
let singleTapTimer = null;
let subtitleOffsetSec = 0;
let offlineSubtitles = [];
let autoNextTimer = null;
let autoNextRemaining = 0;
let autoNextDismissedForVideoId = "";
let rapidSeekTarget = null;
let rapidSeekTs = 0;
let isOfflineMode = !navigator.onLine;
let isInPiP = false;
let isAirPlaying = false;
let pipSubTrackEl = null;
let pipSubBlobUrl = null;
let playbackSessionId = 0;
let playbackStarted = false;
let streamFetchAbortController = null;
let manualStreamMode = false;
let keepPausedOnSwitch = false;
let activeStreamFilters = { res: "all", size: "all", lang: "all", sort: "best" };
let searchResultsCache = { all: [], movie: [], series: [] };
let searchFilterMode = "all";
let searchCatalogFilter = "all";
let searchLastQuery = "";
let searchReqToken = 0;
let searchFetchedByGroup = new Map();
let activeMkvPlayer = null;
let mkvEngineModule = null;
let mkvLoadAbortController = null;
let streamAttemptId = 0;
let streamQueueHadTimeout = false;
let sessionHadPlayableStream = false;
let sessionPrunedSafeModeMkvs = false;

function isMkvWasmSupported() {
  return Boolean(window.ManagedMediaSource || window.MediaSource);
}

async function getMkvEngine() {
  if (!mkvEngineModule) mkvEngineModule = await import(`./mkv-engine.js?v=${encodeURIComponent(APP_VERSION)}`);
  return mkvEngineModule;
}

function clearVideoSourcesOnly(el = video) {
  if (!el) return;
  try { el.querySelectorAll("source").forEach(node => node.remove()); } catch (e) {}
}

async function destroyMkvPlayer() {
  if (mkvLoadAbortController) {
    const ctrl = mkvLoadAbortController;
    mkvLoadAbortController = null;
    try { ctrl.abort(); } catch (e) {}
  }
  if (activeMkvPlayer) {
    const p = activeMkvPlayer;
    activeMkvPlayer = null;
    try { await p.destroy(); } catch (e) {}
  }
  clearVideoSourcesOnly(video);
  video.disableRemotePlayback = false;
}

async function handleMkvSeekCrash(isOffline, offlineRecord = null) {
  clearWatchdogs();
  clearTimeout(videoCheckTimer);
  await destroyMkvPlayer();
  video.pause();
  playerOverlay.classList.remove("hud-hidden");

  if (isOffline && offlineRecord) {
    clearOfflineProgress(offlineRecord.videoId);
    openSheet("Seeking Not Supported", "");
    const body = document.getElementById("sheetBody");
    body.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 14px;">Seeking isn't supported on this video file. Saved resume progress was cleared so it can play cleanly from the start.</p>`;

    const restartBtn = document.createElement("button");
    restartBtn.className = "btn-primary";
    restartBtn.style.cssText = "width:100%; margin-bottom:10px;";
    restartBtn.textContent = "Restart from 0:00";
    restartBtn.onclick = () => {
      closeSheet();
      playOfflineDownload(offlineRecord);
    };
    body.appendChild(restartBtn);

    const closeBtn = document.createElement("button");
    closeBtn.className = "btn-secondary";
    closeBtn.style.width = "100%";
    closeBtn.textContent = "Close Player";
    closeBtn.onclick = () => {
      closeSheet();
      closePlayer();
    };
    body.appendChild(closeBtn);
    return;
  }

  const extName = { outplayer: "Outplayer", vlc: "VLC", infuse: "Infuse", vidhub: "VidHub" }[localStorage.getItem("alder_extPlayer") || "vlc"];
  openSheet("Seeking Not Supported", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 14px;">Seeking isn't supported on this video file. Restart from 0:00, try another stream, or open in an external player.</p>`;

  if (currentPlayingStream?.url) {
    const extBtn = document.createElement("button");
    extBtn.className = "btn-primary";
    extBtn.style.cssText = "width:100%; margin-bottom:10px;";
    extBtn.textContent = `Open in ${extName}`;
    extBtn.onclick = () => {
      closeSheet();
      openInExternalPlayer(currentPlayingStream.url);
    };
    body.appendChild(extBtn);

    const restartBtn = document.createElement("button");
    restartBtn.className = "btn-secondary";
    restartBtn.style.cssText = "width:100%; margin-bottom:10px;";
    restartBtn.textContent = "Restart from 0:00";
    restartBtn.onclick = () => {
      closeSheet();
      resumeSeconds = 0;
      playSpecificStream(currentPlayingStream, "Loading...", false);
    };
    body.appendChild(restartBtn);
  }

  if (autoPlayStreams.length > 1 || allFoundStreams.length > 1) {
    const nextBtn = document.createElement("button");
    nextBtn.className = "btn-secondary";
    nextBtn.style.cssText = "width:100%; margin-bottom:10px;";
    nextBtn.textContent = "Try Next Stream";
    nextBtn.onclick = () => {
      closeSheet();
      skipToNextStream();
    };
    body.appendChild(nextBtn);
  }

  const closeBtn = document.createElement("button");
  closeBtn.className = "btn-secondary";
  closeBtn.style.width = "100%";
  closeBtn.textContent = "Close Player";
  closeBtn.onclick = () => {
    closeSheet();
    closePlayer();
  };
  body.appendChild(closeBtn);
}

const video = document.getElementById("videoEl");
const playerOverlay = document.getElementById("playerOverlay");
const loaderStatus = document.getElementById("loaderStatus");
function setLoaderStatus(msg = "") {
  if (!loaderStatus) return;
  const text = String(msg || "").trim();
  const suppress = !text || /^loading\.{0,3}$/i.test(text);
  loaderStatus.textContent = suppress ? "" : text;
  loaderStatus.classList.toggle("hidden", suppress);
}
setLoaderStatus("");
const subtitleOverlayEl = document.getElementById("subtitleOverlay");
const subtitleTextEl = document.getElementById("subtitleText");
const scrubSliderEl = document.getElementById("scrubSlider");
const scrubFillEl = document.getElementById("scrubFill");
const curTimeLabelEl = document.getElementById("curTimeLabel");
const remTimeLabelEl = document.getElementById("remTimeLabel");

// --- Register Service Worker for Offline Home Screen Launch & One-Tap Updates ---
let pendingSwWorker = null;
let swReloading = false;

function showSwUpdatePrompt(worker) {
  if (!worker) return;
  pendingSwWorker = worker;
  const pill = document.getElementById("swUpdatePill");
  if (pill) pill.classList.remove("hidden");
}

function applyServiceWorkerUpdate() {
  const pill = document.getElementById("swUpdatePill");
  if (pill) pill.classList.add("hidden");
  if (pendingSwWorker) {
    try { pendingSwWorker.postMessage({ type: "SKIP_WAITING" }); } catch (e) {}
  }
  setTimeout(() => {
    if (!swReloading) {
      swReloading = true;
      location.reload();
    }
  }, 450);
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (swReloading) return;
    swReloading = true;
    location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").then(reg => {
      if (reg.waiting && navigator.serviceWorker.controller) {
        showSwUpdatePrompt(reg.waiting);
      }
      reg.addEventListener("updatefound", () => {
        const newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener("statechange", () => {
          if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
            showSwUpdatePrompt(newWorker);
          }
        });
      });
    }).catch(() => {});
  });
}

// --- Mini Toast Helper ---
function showToast(msg, ms = 2600) {
  const el = document.getElementById("miniToast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
}

// --- App Icon Switcher (Default Geometric V, Vanta Classic, Vanta Neon Edition) ---
function generateAppIcon(style = "vanta") {
  const iconPaths = {
    vanta: "/icon.png",
    classic: "/icon-classic.png",
    neon: "/icon-neon.png"
  };
  const href = iconPaths[style] || "/icon.png";

  let appleLink = document.querySelector("link[rel='apple-touch-icon']");
  if (!appleLink) {
    appleLink = document.createElement("link");
    appleLink.rel = "apple-touch-icon";
    document.head.appendChild(appleLink);
  }
  appleLink.setAttribute("sizes", "180x180");
  appleLink.href = href;

  const favLink = document.querySelector("link[rel='icon']");
  if (favLink) favLink.href = href;
}

// --- IndexedDB & OPFS (1 GB+ Disk-Backed Files) ---
function openDownloadsDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("AlderDownloadsDB", 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("downloads")) db.createObjectStore("downloads", { keyPath: "videoId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveDownloadRecord(record) {
  const db = await openDownloadsDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("downloads", "readwrite");
    tx.objectStore("downloads").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getAllDownloads() {
  const db = await openDownloadsDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("downloads", "readonly");
    const req = tx.objectStore("downloads").getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function getDownloadRecord(videoId) {
  if (!videoId) return null;
  const db = await openDownloadsDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("downloads", "readonly");
    const req = tx.objectStore("downloads").get(videoId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

function makeUniqueOpfsFilename(videoId, isMkv = false) {
  const base = String(videoId || "video").replace(/[^a-zA-Z0-9_-]/g, "_");
  const suffix = Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
  return `${base}_${suffix}${isMkv ? ".mkv" : ".mp4"}`;
}

function getOfflineProgress(videoId) {
  if (!videoId) return null;
  try {
    const raw = localStorage.getItem("vanta_offline_pos_" + videoId);
    if (!raw) return null;
    const p = JSON.parse(raw);
    return (p && Number.isFinite(p.time) && p.time > 0) ? p : null;
  } catch (e) { return null; }
}

function saveOfflineProgress(videoId, time, duration) {
  if (!videoId || !Number.isFinite(duration) || duration < 30) return;
  try {
    if (!Number.isFinite(time) || time < 5 || (time / duration) >= 0.95) {
      localStorage.removeItem("vanta_offline_pos_" + videoId);
      return;
    }
    localStorage.setItem("vanta_offline_pos_" + videoId, JSON.stringify({
      time: Math.floor(time),
      duration: Math.floor(duration),
      updatedAt: Date.now()
    }));
  } catch (e) {}
}

function clearOfflineProgress(videoId) {
  if (!videoId) return;
  try { localStorage.removeItem("vanta_offline_pos_" + videoId); } catch (e) {}
}

const PARTIAL_DL_KEY = "vanta_partial_downloads";

function getPartialDownloadsMap() {
  try {
    const raw = localStorage.getItem(PARTIAL_DL_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === "object") ? parsed : {};
  } catch (e) { return {}; }
}

function savePartialDownloadRecord(rec) {
  if (!rec?.videoId) return;
  try {
    const map = getPartialDownloadsMap();
    map[rec.videoId] = { ...rec, updatedAt: Date.now() };
    localStorage.setItem(PARTIAL_DL_KEY, JSON.stringify(map));
  } catch (e) {}
}

function removePartialDownloadRecord(videoId) {
  if (!videoId) return;
  try {
    const map = getPartialDownloadsMap();
    if (!(videoId in map)) return;
    delete map[videoId];
    localStorage.setItem(PARTIAL_DL_KEY, JSON.stringify(map));
  } catch (e) {}
}

async function discardPartialDownload(videoId) {
  const map = getPartialDownloadsMap();
  const rec = map[videoId];
  removePartialDownloadRecord(videoId);
  if (rec?.opfsFile && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(rec.opfsFile);
    } catch (e) {}
  }
  showToast("Partial download discarded");
  if (activeTab === "downloads") renderDownloadsTab();
}

async function resumePartialDownload(videoId) {
  if (!navigator.onLine) {
    showToast("Offline Mode — Connect to the internet to resume.");
    return;
  }
  if (activeDownloads[videoId]) {
    showToast("Already downloading this title.");
    return;
  }
  const rec = getPartialDownloadsMap()[videoId];
  if (!rec || !rec.url) {
    removePartialDownloadRecord(videoId);
    if (activeTab === "downloads") renderDownloadsTab();
    return;
  }

  let diskBytes = 0;
  if (rec.opfsFile && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(rec.opfsFile);
      const f = await handle.getFile();
      diskBytes = f.size || 0;
    } catch (e) {
      diskBytes = 0;
    }
  }

  const startOffset = diskBytes > 0 ? Math.min(diskBytes, rec.received || diskBytes) : 0;
  startInAppDownload(
    rec.url,
    rec.videoId,
    rec.title,
    rec.poster || "",
    rec.fallbackSizeText || "",
    rec.showTitle || "",
    rec.mediaType || "",
    { resumeFrom: startOffset, knownTotal: rec.total || 0, isMkv: Boolean(rec.isMkv), sourceUrl: rec.sourceUrl || "", opfsFile: rec.opfsFile || "", episodeName: rec.episodeName || "", allowReplace: true }
  );
}

async function cleanupOrphanedOpfsFiles(manual = false) {
  if (!navigator.storage?.getDirectory) {
    if (manual) showToast("Storage cleanup isn't supported on this browser.");
    return { removedCount: 0, freedBytes: 0 };
  }

  const btn = manual ? document.getElementById("storageCleanupBtn") : null;
  if (btn) { btn.disabled = true; btn.textContent = "Cleaning..."; }

  let removedCount = 0;
  let freedBytes = 0;

  try {
    const root = await navigator.storage.getDirectory();
    const savedDownloads = await getAllDownloads();
    const partialMap = getPartialDownloadsMap();

    // Remove stale partial metadata whose OPFS file is missing or empty
    let partialsChanged = false;
    for (const [vid, p] of Object.entries(partialMap)) {
      if (activeDownloads[vid]) continue;
      if (!p?.opfsFile) {
        delete partialMap[vid];
        partialsChanged = true;
        continue;
      }
      try {
        const h = await root.getFileHandle(p.opfsFile);
        const f = await h.getFile();
        if (!f.size) {
          await root.removeEntry(p.opfsFile).catch(() => {});
          delete partialMap[vid];
          partialsChanged = true;
        }
      } catch (e) {
        delete partialMap[vid];
        partialsChanged = true;
      }
    }
    if (partialsChanged) {
      try { localStorage.setItem(PARTIAL_DL_KEY, JSON.stringify(partialMap)); } catch (e) {}
    }

    const validFiles = new Set();
    savedDownloads.forEach(d => { if (d?.opfsFile) validFiles.add(d.opfsFile); });
    Object.values(activeDownloads).forEach(d => { if (d?.opfsFile) validFiles.add(d.opfsFile); });
    Object.values(partialMap).forEach(p => { if (p?.opfsFile) validFiles.add(p.opfsFile); });

    if (typeof root.entries === "function") {
      const toDelete = [];
      for await (const [name, handle] of root.entries()) {
        if (handle.kind === "file" && !validFiles.has(name)) {
          let sz = 0;
          try { sz = (await handle.getFile()).size || 0; } catch (e) {}
          toDelete.push({ name, size: sz });
        }
      }
      for (const entry of toDelete) {
        try {
          await root.removeEntry(entry.name);
          removedCount++;
          freedBytes += entry.size;
        } catch (e) {}
      }
    }

    if (manual) {
      if (removedCount > 0) {
        showToast(`Freed ${formatBytes(freedBytes) || "0 MB"} (${removedCount} leftover file${removedCount === 1 ? "" : "s"})`, 3200);
      } else {
        showToast("Storage is clean — 0 extra files", 2400);
      }
      if (activeTab === "downloads") renderDownloadsTab();
    }
  } catch (e) {
    if (manual) showToast("Could not scan storage.");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Clean Up"; }
  }

  return { removedCount, freedBytes };
}

async function deleteDownloadRecord(record) {
  clearOfflineProgress(record.videoId);
  if (record.opfsFile && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(record.opfsFile);
    } catch (e) {}
  }
  const db = await openDownloadsDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("downloads", "readwrite");
    tx.objectStore("downloads").delete(record.videoId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Inline Web Worker using OPFS FileSystemSyncAccessHandle (zero-RAM disk streaming on iOS 15.2+)
function createOpfsSyncWriter(fileName, resumeOffset = 0) {
  if (typeof Worker === "undefined" || !navigator.storage?.getDirectory) {
    return Promise.reject(new Error("NO_OPFS_WORKER"));
  }
  const workerCode = `
    let handle = null;
    let rootDir = null;
    let currentName = "";
    self.onmessage = async (e) => {
      const { id, cmd, fileName, resumeOffset, buf, offset, removeFile } = e.data;
      try {
        if (cmd === "open") {
          currentName = fileName;
          rootDir = await navigator.storage.getDirectory();
          const fh = await rootDir.getFileHandle(fileName, { create: true });
          if (typeof fh.createSyncAccessHandle !== "function") {
            throw new Error("NO_SYNC_ACCESS_HANDLE");
          }
          handle = await fh.createSyncAccessHandle();
          const existingSize = handle.getSize();
          let startAt = 0;
          if (resumeOffset > 0 && existingSize > 0) {
            startAt = Math.min(resumeOffset, existingSize);
            if (startAt < existingSize) handle.truncate(startAt);
          } else {
            handle.truncate(0);
          }
          handle.flush();
          self.postMessage({ id, ok: true, offset: startAt });
        } else if (cmd === "write") {
          if (!handle) throw new Error("HANDLE_CLOSED");
          const u8 = new Uint8Array(buf);
          const written = handle.write(u8, { at: offset });
          handle.flush();
          self.postMessage({ id, ok: true, written });
        } else if (cmd === "close") {
          if (handle) {
            try { handle.flush(); } catch {}
            try { handle.close(); } catch {}
            handle = null;
          }
          if (removeFile && rootDir && currentName) {
            try { await rootDir.removeEntry(currentName); } catch {}
          }
          self.postMessage({ id, ok: true });
        }
      } catch (err) {
        self.postMessage({ id, ok: false, error: err?.message || String(err) });
      }
    };
  `;

  const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: "application/javascript" }));
  const worker = new Worker(blobUrl);
  let reqId = 0;
  const pending = new Map();

  worker.onmessage = e => {
    const { id, ok, error, ...rest } = e.data || {};
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(rest);
    else entry.reject(new Error(error || "OPFS worker error"));
  };
  worker.onerror = e => {
    const err = new Error(e?.message || "OPFS worker crashed");
    pending.forEach(p => p.reject(err));
    pending.clear();
  };

  const call = (msg, transfer = []) => new Promise((resolve, reject) => {
    const id = ++reqId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, ...msg }, transfer);
  });

  const terminate = () => {
    try { worker.terminate(); } catch {}
    URL.revokeObjectURL(blobUrl);
  };

  return call({ cmd: "open", fileName, resumeOffset }).then(res => ({
    startOffset: res.offset || 0,
    async write(arrayBuf, atOffset) {
      const copyable = arrayBuf instanceof ArrayBuffer
        ? arrayBuf
        : arrayBuf.buffer.slice(arrayBuf.byteOffset, arrayBuf.byteOffset + arrayBuf.byteLength);
      return call({ cmd: "write", buf: copyable, offset: atOffset }, [copyable]);
    },
    async close(removeFile = false) {
      try { await call({ cmd: "close", removeFile }); } finally { terminate(); }
    }
  })).catch(err => {
    terminate();
    throw err;
  });
}

async function streamToOPFS(videoId, res, total, onProgress, signal, isMkv = false, customOpfsName = "") {
  if (!navigator.storage?.getDirectory) throw new Error("NO_OPFS");
  const safeName = customOpfsName || makeUniqueOpfsFilename(videoId, isMkv);
  let syncWriter = null;
  try {
    syncWriter = await createOpfsSyncWriter(safeName, 0);
    console.log("[DL] streamToOPFS using OPFS-Worker");
  } catch (e) {
    syncWriter = null;
  }

  if (syncWriter) {
    const BATCH_BYTES = 2 * 1024 * 1024; // Batch small network packets into 2 MB disk writes
    const reader = res.body.getReader();
    let received = 0;
    let writeOffset = 0;
    let pendingChunks = [];
    let pendingBytes = 0;

    const flushPending = async () => {
      if (!pendingBytes) return;
      const merged = new Uint8Array(pendingBytes);
      let pos = 0;
      for (const part of pendingChunks) {
        merged.set(part, pos);
        pos += part.byteLength;
      }
      pendingChunks = [];
      pendingBytes = 0;
      await syncWriter.write(merged.buffer, writeOffset);
      writeOffset += merged.byteLength;
    };

    try {
      while (true) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const { done, value } = await reader.read();
        if (done) break;
        pendingChunks.push(value);
        pendingBytes += value.byteLength;
        received += value.byteLength;
        if (pendingBytes >= BATCH_BYTES) {
          await flushPending();
        }
        onProgress(received, total);
      }
      await flushPending();
      await syncWriter.close(false);
      return { opfsFile: safeName, sizeBytes: received };
    } catch (err) {
      await syncWriter.close(true).catch(() => {});
      throw err;
    }
  }

  const root = await navigator.storage.getDirectory();
  const fileHandle = await root.getFileHandle(safeName, { create: true });
  if (typeof fileHandle.createWritable !== "function") throw new Error("NO_OPFS_WRITABLE");

  const writable = await fileHandle.createWritable();
  const reader = res.body.getReader();
  let received = 0;
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value);
      received += value.byteLength;
      onProgress(received, total);
    }
    await writable.close();
    return { opfsFile: safeName, sizeBytes: received };
  } catch (err) {
    await writable.abort().catch(() => {});
    await root.removeEntry(safeName).catch(() => {});
    throw err;
  }
}

// --- Helpers (HTML Escaping & Direct-first fetch with optional CORS Proxy fallback) ---
function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function proxiedFetch(url, opts = {}) {
  const proxy = (localStorage.getItem("alder_proxy") || DEFAULT_PROXY || "").trim();
  let directRes = null;
  let directErr = null;
  try {
    directRes = await fetch(url, opts);
    if (directRes.ok || !proxy) return directRes;
  } catch (e) {
    if (e && e.name === "AbortError") throw e;
    directErr = e;
    if (!proxy) throw e;
  }
  try {
    return await fetch(proxy + encodeURIComponent(url), opts);
  } catch (e) {
    if (directRes) return directRes;
    throw directErr || e;
  }
}

// Media-specific fetch: strictly direct from device IP when Safe Mode is On
async function mediaFetch(url, opts = {}) {
  if (isDebridSafeMode()) {
    return fetch(url, opts);
  }
  return proxiedFetch(url, opts);
}

function getLiveStreamProxyUrl(stream) {
  const proxy = (localStorage.getItem("alder_proxy") || DEFAULT_PROXY || "").trim();
  if (!proxy || !stream?.url) return "";
  let out = `${proxy}${encodeURIComponent(stream.url)}&hls=1`;
  const reqHeaders = stream.behaviorHints?.proxyHeaders?.request;
  if (reqHeaders && typeof reqHeaders === "object" && Object.keys(reqHeaders).length) {
    try {
      out += `&headers=${encodeURIComponent(JSON.stringify(reqHeaders))}`;
    } catch (e) {}
  }
  return out;
}

function shouldPreProxyLiveStream(stream) {
  if (!playContext?.isLive || !stream?.url) return false;
  const proxy = (localStorage.getItem("alder_proxy") || DEFAULT_PROXY || "").trim();
  if (!proxy) return false;
  if (/^http:\/\//i.test(stream.url)) return true;
  const reqHeaders = stream.behaviorHints?.proxyHeaders?.request;
  if (reqHeaders && typeof reqHeaders === "object" && Object.keys(reqHeaders).length) return true;
  return false;
}

function getEffectiveNativeStreamUrl(stream) {
  if (!stream?.url) return "";
  if (playContext?.isLive && stream._useLiveProxy) {
    return getLiveStreamProxyUrl(stream) || stream.url;
  }
  return stream.url;
}

function formatBytes(bytes) {
  if (!bytes || isNaN(bytes)) return "";
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + " GB";
  return Math.round(bytes / 1048576) + " MB";
}

function parseSizeFromText(text) {
  const m = (text || "").match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
  return m ? `${m[1]} ${m[2].toUpperCase()}` : "";
}

function isDebridSafeMode() {
  return (localStorage.getItem("vanta_debrid_safe") || "on") === "on";
}

const SAFE_MODE_CORS_CACHE_KEY = "vanta_safe_mode_cors_hosts_v1";
const SAFE_MODE_CORS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function loadSafeModeCorsMap() {
  const now = Date.now();
  const map = new Map();
  let dirty = false;
  try {
    const raw = localStorage.getItem(SAFE_MODE_CORS_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        for (const [host, exp] of Object.entries(parsed)) {
          const cleanHost = String(host || "").trim().toLowerCase();
          const expMs = Number(exp || 0);
          if (cleanHost && expMs > now) {
            map.set(cleanHost, expMs);
          } else if (cleanHost) {
            dirty = true;
          }
        }
      }
    }
  } catch (e) {}
  if (dirty) {
    try {
      const obj = {};
      for (const [k, v] of map.entries()) obj[k] = v;
      localStorage.setItem(SAFE_MODE_CORS_CACHE_KEY, JSON.stringify(obj));
    } catch (e) {}
  }
  return map;
}

function saveSafeModeCorsMap(map) {
  try {
    const obj = {};
    for (const [k, v] of map.entries()) obj[k] = v;
    localStorage.setItem(SAFE_MODE_CORS_CACHE_KEY, JSON.stringify(obj));
  } catch (e) {}
}

const safeModeCorsBlockedHosts = loadSafeModeCorsMap();

function getStreamHostname(urlOrHost) {
  const raw = String(urlOrHost || "").trim();
  if (!raw) return "";
  try {
    if (/^https?:\/\//i.test(raw)) return new URL(raw).hostname.toLowerCase();
  } catch (e) {}
  return raw.replace(/^https?:\/\//i, "").split(/[/?#]/)[0].toLowerCase();
}

function markSafeModeCorsBlockedHost(urlOrHost) {
  const h = getStreamHostname(urlOrHost);
  if (!h) return "";
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    if (!safeModeCorsBlockedHosts.has(h)) safeModeCorsBlockedHosts.set(h, Date.now() + SAFE_MODE_CORS_TTL_MS);
    return h;
  }
  safeModeCorsBlockedHosts.set(h, Date.now() + SAFE_MODE_CORS_TTL_MS);
  saveSafeModeCorsMap(safeModeCorsBlockedHosts);
  return h;
}

function isSafeModeCorsBlockedHost(urlOrHost) {
  if (!safeModeCorsBlockedHosts.size) return false;
  const h = getStreamHostname(urlOrHost);
  if (!h) return false;
  const exp = safeModeCorsBlockedHosts.get(h);
  if (!exp) return false;
  if (exp <= Date.now()) {
    safeModeCorsBlockedHosts.delete(h);
    saveSafeModeCorsMap(safeModeCorsBlockedHosts);
    return false;
  }
  return true;
}

async function probeSafeModeCorsHostsForStreams(streams, parentSignal = null) {
  if (!isDebridSafeMode() || !Array.isArray(streams) || !streams.length) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;

  const sampleByHost = new Map();
  for (const s of streams) {
    if (!s?.url || s._isUncached) continue;
    const h = getStreamHostname(s.url);
    if (!h || isSafeModeCorsBlockedHost(h) || sampleByHost.has(h)) continue;
    sampleByHost.set(h, s.url);
    if (sampleByHost.size >= 5) break;
  }
  if (!sampleByHost.size) return false;

  let learnedAny = false;
  await Promise.all(Array.from(sampleByHost.entries()).map(async ([h, sampleUrl]) => {
    if (parentSignal?.aborted) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1400);
    const onAbort = () => ctrl.abort();
    if (parentSignal) parentSignal.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await fetch(sampleUrl, { method: "HEAD", cache: "no-store", signal: ctrl.signal });
      try { res.body?.cancel?.(); } catch (e) {}
    } catch (e) {
      if (!parentSignal?.aborted && e?.name !== "AbortError") {
        markSafeModeCorsBlockedHost(h);
        learnedAny = true;
      }
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onAbort);
    }
  }));
  return learnedAny;
}

function isAutoPlayMkvEligible(stream) {
  if (!stream?._isConfirmedMkv) return true;
  if (!isMkvWasmSupported()) return false;
  if (isDebridSafeMode() && isSafeModeCorsBlockedHost(stream.url)) return false;
  return true;
}

function pruneSafeModeCorsBlockedMkvs(blockedHost) {
  if (!blockedHost || !Array.isArray(autoPlayStreams) || streamIdx + 1 >= autoPlayStreams.length) return 0;
  const keepEnd = Math.max(0, streamIdx + 1);
  const head = autoPlayStreams.slice(0, keepEnd);
  const tail = autoPlayStreams.slice(keepEnd);
  const filteredTail = tail.filter(s => !(s?._isConfirmedMkv && getStreamHostname(s.url) === blockedHost));
  const removed = tail.length - filteredTail.length;
  if (removed > 0) {
    autoPlayStreams = [...head, ...filteredTail];
    updateNextStreamButtonUI();
  }
  return removed;
}

function isPreferMp4Enabled() {
  return (localStorage.getItem("vanta_prefer_mp4") || "off") === "on";
}

function ensurePreferMp4SettingRow() {
  let el = document.getElementById("preferMp4Pref");
  if (!el) {
    const anchorRow = document.getElementById("streamSizePref")?.closest(".ios-row")
      || document.getElementById("resPref")?.closest(".ios-row")
      || document.getElementById("forceLandPref")?.closest(".ios-row");
    if (anchorRow?.parentElement) {
      const row = document.createElement("div");
      row.className = "ios-row";
      row.id = "preferMp4Row";
      row.innerHTML = `
        <div>
          <div class="ios-row-label">Prefer MP4 (AirPlay)</div>
          <div class="ios-row-sub">Prioritize AirPlay-compatible MP4/HLS streams over MKV</div>
        </div>
        <label class="ios-switch">
          <input id="preferMp4Pref" type="checkbox" />
          <span class="ios-switch-track"></span>
        </label>
      `;
      anchorRow.parentElement.insertBefore(row, anchorRow.nextSibling);
      el = row.querySelector("#preferMp4Pref");
    }
  }
  if (el) {
    el.checked = isPreferMp4Enabled();
    el.onchange = savePrefs;
  }
}

function getDownloadLocation() {
  return localStorage.getItem("vanta_dl_location") || "vanta";
}

function syncForceLandscapeBodyClass() {
  const playerOpen = Boolean(playerOverlay && !playerOverlay.classList.contains("hidden"));
  const forceLand = Boolean(playerOverlay && playerOverlay.classList.contains("force-landscape"));
  const isPortrait = window.innerHeight > window.innerWidth;
  document.body.classList.toggle("vanta-player-force-land", playerOpen && forceLand && isPortrait);
}

function applyForceLandscapePref() {
  const on = (localStorage.getItem("vanta_force_landscape") || "off") === "on";
  if (playerOverlay) playerOverlay.classList.toggle("force-landscape", on);
  syncForceLandscapeBodyClass();
  updateSubtitlePositionForVideoBox();
}

function setThemeColor(hex) {
  const meta = document.querySelector("meta[name='theme-color']");
  if (meta && meta.getAttribute("content") !== hex) {
    meta.setAttribute("content", hex);
  }
}

function syncBodyScrollLock() {
  const playerOpen = !document.getElementById("playerOverlay").classList.contains("hidden");
  const detailEl = document.getElementById("detailView");
  const seeAllEl = document.getElementById("seeAllView");
  const searchEl = document.getElementById("searchView");
  const sheetEl = document.getElementById("bottomSheet");
  const startupEl = document.getElementById("profileStartupOverlay");
  const startupOpen = Boolean(startupEl && !startupEl.classList.contains("hidden"));
  const anyOpen =
    playerOpen ||
    startupOpen ||
    (searchEl && !searchEl.classList.contains("hidden") && searchEl.classList.contains("is-open")) ||
    (!detailEl.classList.contains("hidden") && detailEl.classList.contains("is-open")) ||
    (!seeAllEl.classList.contains("hidden") && seeAllEl.classList.contains("is-open")) ||
    (!sheetEl.classList.contains("hidden") && sheetEl.classList.contains("is-open"));
  document.body.classList.toggle("overlay-open", anyOpen);
  syncForceLandscapeBodyClass();
  setThemeColor(playerOpen ? "#000000" : "#0b0c16");
}

function formatRuntime(raw) {
  if (!raw) return "";
  const str = String(raw).trim();
  if (/^\d+\s*h/i.test(str)) return str;
  const m = str.match(/(\d+)/);
  if (!m) return str;
  let mins = Number(m[1]);
  if (!Number.isFinite(mins) || mins <= 0) return "";
  if (/sec/i.test(str) && mins > 300) mins = Math.round(mins / 60);
  const h = Math.floor(mins / 60);
  const r = mins % 60;
  if (h > 0 && r > 0) return `${h}h ${r}m`;
  if (h > 0) return `${h}h`;
  return `${r}m`;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = n => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function formatEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.ceil(sec);
  if (s < 60) return `~${s}s left`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r > 0 ? `~${m}m ${r}s left` : `~${m}m left`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `~${h}h ${rm}m left` : `~${h}h left`;
}

function decodeHtmlEntities(str) {
  if (!str) return "";
  const txt = document.createElement("textarea");
  txt.innerHTML = str;
  return txt.value;
}

async function stremioPost(endpoint, payload) {
  const res = await fetch(`${STREMIO_API}/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || "Stremio API error");
  return data.result;
}

// --- Subtitle Appearance Preferences ---
function applySubtitleAppearance() {
  const size = localStorage.getItem("alder_sub_size") || "large";
  const color = localStorage.getItem("alder_sub_color") || "white";
  const bg = localStorage.getItem("alder_sub_bg") || "pill";
  const pos = localStorage.getItem("alder_sub_pos") || "bottom";

  const playerSizeMap = {
    small: "clamp(0.92rem, 2.8vmin, 1.55rem)",
    medium: "clamp(1.1rem, 3.5vmin, 1.95rem)",
    large: "clamp(1.28rem, 4.3vmin, 2.45rem)",
    xlarge: "clamp(1.52rem, 5.2vmin, 3.1rem)"
  };
  const previewSizeMap = { small: "0.92rem", medium: "1.1rem", large: "1.28rem", xlarge: "1.52rem" };
  const colorMap = { white: "#ffffff", yellow: "#fde047" };

  const applyToEl = (el, map) => {
    if (!el) return;
    el.style.fontSize = map[size] || map.large;
    el.style.color = colorMap[color] || "#ffffff";
    if (bg === "solid") {
      el.style.background = "rgba(0, 0, 0, 0.94)";
      el.style.textShadow = "none";
    } else if (bg === "none") {
      el.style.background = "transparent";
      el.style.textShadow = "0 2px 4px #000, 0 0 2px #000, 1px 1px 0 #000, -1px -1px 0 #000";
    } else {
      el.style.background = "rgba(0, 0, 0, 0.68)";
      el.style.textShadow = "0 1px 3px rgba(0,0,0,0.9)";
    }
  };

  applyToEl(document.getElementById("subtitleText"), playerSizeMap);
  applyToEl(document.getElementById("subPreviewText"), previewSizeMap);

  const overlay = document.getElementById("subtitleOverlay");
  overlay.classList.toggle("pos-raised", pos === "raised");
}

function saveSubPrefs() {
  const subLangEl = document.getElementById("subLangPref");
  if (subLangEl) localStorage.setItem("vanta_sub_lang", subLangEl.value);
  localStorage.setItem("vanta_auto_subs", document.getElementById("autoSubPref").value);
  localStorage.setItem("alder_sub_size", document.getElementById("subSizePref").value);
  localStorage.setItem("alder_sub_color", document.getElementById("subColorPref").value);
  localStorage.setItem("alder_sub_bg", document.getElementById("subBgPref").value);
  localStorage.setItem("alder_sub_pos", document.getElementById("subPosPref").value);
  applySubtitleAppearance();
  saveCurrentProfilePrefs();
  updateSettingsSummaries();
}

// --- Init & Navigation ---
async function init() {
  document.getElementById("resPref").value = localStorage.getItem("alder_res") || "1080p";
  document.getElementById("streamSizePref").value = localStorage.getItem("vanta_stream_size") || "balanced";
  ensurePreferMp4SettingRow();
  document.getElementById("langPref").value = localStorage.getItem("alder_lang") || "eng";
  document.getElementById("autoNextPref").value = localStorage.getItem("vanta_autonext_sec") ?? "5";
  const skipIntroEl = document.getElementById("skipIntroPref");
  if (skipIntroEl) skipIntroEl.checked = (localStorage.getItem("vanta_skip_intro") || "on") === "on";
  document.getElementById("extPlayerPref").value = localStorage.getItem("alder_extPlayer") || "vlc";
  document.getElementById("dlLocationPref").value = localStorage.getItem("vanta_dl_location") || "vanta";
  document.getElementById("forceLandPref").checked = (localStorage.getItem("vanta_force_landscape") || "off") === "on";
  applyForceLandscapePref();
  const rawIcon = localStorage.getItem("alder_icon") || "vanta";
  const savedIcon = ["vanta", "classic", "neon"].includes(rawIcon) ? rawIcon : "vanta";
  document.getElementById("iconPref").value = savedIcon;
  document.getElementById("customAddonModePref").value = getCustomAddonMode();
  renderCustomAddonsList();
  document.getElementById("debridSafePref").checked = (localStorage.getItem("vanta_debrid_safe") || "on") === "on";
  document.getElementById("proxyIn").value = localStorage.getItem("alder_proxy") || DEFAULT_PROXY;
  const tmdbEl = document.getElementById("tmdbKeyIn");
  if (tmdbEl) tmdbEl.value = localStorage.getItem("vanta_tmdb_key") || DEFAULT_TMDB_KEY;
  const erudaSaved = localStorage.getItem("vanta_eruda") || "off";
  const erudaEl = document.getElementById("erudaPref");
  if (erudaEl) erudaEl.checked = erudaSaved === "on";
  if (erudaSaved === "on") applyErudaPref("on");
  const telemEl = document.getElementById("telemetryPref");
  if (telemEl) telemEl.checked = (localStorage.getItem("vanta_telemetry") || "off") === "on";
  if (!localStorage.getItem("vanta_cert_migrated_v024")) {
    Object.keys(localStorage).forEach(k => { if (k.startsWith("vanta_cert_")) localStorage.removeItem(k); });
    localStorage.setItem("vanta_cert_migrated_v024", "1");
  }
  const verEl = document.getElementById("appVersionFooter");
  if (verEl) verEl.textContent = `Vanta ${APP_VERSION}`;
  const repinBottomNav = () => {
    const nav = document.querySelector(".bottom-nav-wrap");
    if (!nav) return;
    nav.style.bottom = "";
    void nav.offsetHeight;
  };
  window.addEventListener("resize", () => { syncForceLandscapeBodyClass(); updateSubtitlePositionForVideoBox(); repinBottomNav(); });
  window.addEventListener("orientationchange", () => setTimeout(() => { syncForceLandscapeBodyClass(); updateSubtitlePositionForVideoBox(); repinBottomNav(); }, 180));
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", repinBottomNav);
  }
  let lockedSelectScrollY = null;
  let lockedSelectAt = 0;
  const isScrollLockedControl = el => Boolean(el && el.tagName === "SELECT");
  const restoreSelectScroll = () => {
    if (lockedSelectScrollY === null) return;
    const y = lockedSelectScrollY;
    try { window.scrollTo({ top: y, behavior: "instant" }); }
    catch (err) { window.scrollTo(0, y); }
  };
  const captureSelectScroll = e => {
    if (isScrollLockedControl(e.target)) {
      lockedSelectScrollY = window.scrollY || document.documentElement.scrollTop || 0;
      lockedSelectAt = Date.now();
    }
  };
  document.addEventListener("pointerdown", captureSelectScroll, { capture: true, passive: true });
  document.addEventListener("touchstart", captureSelectScroll, { capture: true, passive: true });
  document.addEventListener("focusin", e => {
    if (isScrollLockedControl(e.target) && lockedSelectScrollY !== null && (Date.now() - lockedSelectAt) < 800) {
      restoreSelectScroll();
      requestAnimationFrame(restoreSelectScroll);
      setTimeout(restoreSelectScroll, 50);
      setTimeout(restoreSelectScroll, 150);
    }
  });
  document.addEventListener("change", e => {
    if (e.target && e.target.tagName === "SELECT") {
      try { e.target.blur(); } catch (err) {}
    }
  });
  document.addEventListener("focusout", e => {
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) {
      if (e.target.closest("#profileStartupOverlay") || e.target.closest("#searchView")) {
        setTimeout(repinBottomNav, 60);
        return;
      }
      const wasLockedCtrl = isScrollLockedControl(e.target);
      const targetY = (wasLockedCtrl && lockedSelectScrollY !== null) ? lockedSelectScrollY : window.scrollY;
      if (wasLockedCtrl) lockedSelectScrollY = null;
      setTimeout(() => {
        try { window.scrollTo({ top: targetY, behavior: "instant" }); }
        catch (err) { window.scrollTo(0, targetY); }
        repinBottomNav();
      }, 60);
    }
  });

  const subLangEl = document.getElementById("subLangPref");
  if (subLangEl) subLangEl.value = getPreferredSubLang();
  document.getElementById("autoSubPref").value = localStorage.getItem("vanta_auto_subs") || "off";
  document.getElementById("subSizePref").value = localStorage.getItem("alder_sub_size") || "large";
  document.getElementById("subColorPref").value = localStorage.getItem("alder_sub_color") || "white";
  document.getElementById("subBgPref").value = localStorage.getItem("alder_sub_bg") || "pill";
  document.getElementById("subPosPref").value = localStorage.getItem("alder_sub_pos") || "bottom";

  if (authKey && activeProfile?.id) {
    loadProfilePrefsIntoActive(activeProfile.id);
  }
  generateAppIcon(savedIcon);
  document.querySelectorAll(".ios-group-body").forEach(body => {
    if (body.firstElementChild?.classList?.contains("ios-group-inner")) return;
    const inner = document.createElement("div");
    inner.className = "ios-group-inner";
    while (body.firstChild) inner.appendChild(body.firstChild);
    body.appendChild(inner);
  });
  document.querySelectorAll("#settingsTab .ios-group.open").forEach(g => {
    if (g.id !== "secAccount") g.classList.remove("open");
  });
  initSearchOverlay();
  initDetailPlayHoldGesture();
  initDownloadToastSwipe();
  initNativeGestures();
  applySubtitleAppearance();
  applyProfileAddonPermissions();
  updateAuthUI();
  updateSettingsSummaries();
  updateOfflineUI();
  setTimeout(() => cleanupOrphanedOpfsFiles(false), 1500);
  setTimeout(() => { if (navigator.onLine) syncFriendRooms(); }, 1800);

  window.addEventListener("offline", () => handleConnectivityChange(false));
  window.addEventListener("online", () => handleConnectivityChange(true));

  if (!navigator.onLine) {
    switchTab("downloads");
    return;
  }

  const paintedCache = renderCachedHomeSnapshot();
  if (!authKey) {
    loadLocalLibraryAndCW();
    if (!paintedCache) renderHomeSkeleton(3);
    loadFallbackHomeCatalogs();
  } else {
    if (shouldShowStartupProfileScreen()) {
      openStartupProfileScreen(cachedAccountProfiles);
    }
    if (!paintedCache) renderHomeSkeleton(3);
    await syncAccount();
  }
}

function updateOfflineUI() {
  isOfflineMode = !navigator.onLine;
  const banner = document.getElementById("offlineBanner");
  banner.classList.toggle("hidden", !isOfflineMode);
  const dlBtn = document.getElementById("offlineDlBtn");
  if (dlBtn) dlBtn.classList.toggle("hidden", activeTab === "downloads");
  updateSignInBanner();
}

async function handleConnectivityChange(online) {
  isOfflineMode = !online;
  updateOfflineUI();
  if (!online) {
    showToast("No internet connection — Offline Mode active", 3000);
    return;
  }
  showToast("Back online — reconnecting...", 2600);
  syncFriendRooms();
  discoverLoaded = false;
  liveLoaded = false;
  if (authKey) {
    await syncAccount();
  } else {
    loadFallbackHomeCatalogs();
  }
  if (activeTab === "discover") loadDiscover();
  else if (activeTab === "live") loadLiveTab();
}

function dismissSignInBanner() {
  try { localStorage.setItem("vanta_dismiss_signin_banner", "1"); } catch (e) {}
  document.getElementById("signInBanner").classList.add("hidden");
}

function dismissPwaInstallBanner() {
  try { localStorage.setItem("vanta_dismiss_pwa_banner", "1"); } catch (e) {}
  document.getElementById("pwaInstallBanner")?.classList.add("hidden");
}

function updatePwaInstallBanner() {
  const el = document.getElementById("pwaInstallBanner");
  if (!el) return;
  const ua = navigator.userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isStandalone = Boolean(window.navigator.standalone || window.matchMedia?.("(display-mode: standalone)")?.matches);
  const dismissed = localStorage.getItem("vanta_dismiss_pwa_banner") === "1";
  const show = isIos && !isStandalone && !dismissed && activeTab !== "settings";
  el.classList.toggle("hidden", !show);
}

function updateSignInBanner() {
  const dismissed = localStorage.getItem("vanta_dismiss_signin_banner") === "1";
  const show = !authKey && !dismissed && activeTab !== "settings" && navigator.onLine;
  document.getElementById("signInBanner").classList.toggle("hidden", !show);
  updatePwaInstallBanner();
}

function goToSignIn() {
  switchTab("settings");
  setTimeout(() => document.getElementById("emailIn")?.focus(), 120);
}

function switchTab(tab, force = false) {
  const prevTab = activeTab;
  const searchEl = document.getElementById("searchView");
  const searchWasHidden = !searchEl || searchEl.classList.contains("hidden");
  if (prevTab === tab && !force) {
    if (!searchWasHidden) {
      closeSearchOverlay(true);
      return;
    }
    try { window.scrollTo({ top: 0, behavior: "smooth" }); }
    catch (e) { window.scrollTo(0, 0); }
    return;
  }
  if (prevTab && prevTab !== tab && searchWasHidden) {
    tabScrollPositions[prevTab] = window.scrollY || document.documentElement.scrollTop || 0;
  }
  activeTab = tab;
  if (!searchWasHidden) closeSearchOverlay(false);
  ["home", "discover", "library", "live", "downloads", "settings"].forEach(t => {
    const tabEl = document.getElementById(`${t}Tab`);
    const isTarget = t === tab;
    tabEl.classList.toggle("hidden", !isTarget);
    tabEl.classList.remove("tab-entering");
    if (isTarget && prevTab && prevTab !== tab) {
      void tabEl.offsetWidth;
      tabEl.classList.add("tab-entering");
    }
    const navBtn = document.getElementById(`nav${t.charAt(0).toUpperCase() + t.slice(1)}`);
    if (navBtn) navBtn.classList.toggle("active", isTarget);
  });
  document.getElementById("topSettingsBtn").classList.toggle("active", tab === "settings");
  updateOfflineUI();

  const targetY = tabScrollPositions[tab] || 0;
  try { window.scrollTo({ top: targetY, behavior: "instant" }); }
  catch (e) { window.scrollTo(0, targetY); }

  if (tab === "discover" && !discoverLoaded) loadDiscover();
  if (tab === "library") renderLibraryTab();
  if (tab === "live" && !liveLoaded) loadLiveTab();
  if (tab === "downloads") renderDownloadsTab();
}

// --- Auth & Account Sync ---
function isMasterProfileActive() {
  return !(authKey && activeProfile && activeProfile.isMaster === false);
}

function canActiveProfileManageAddons() {
  return !(authKey && activeProfile && activeProfile.canManageAddons === false);
}

function isStartupPickerEnabled() {
  return (localStorage.getItem(STARTUP_PICKER_PREF_KEY) || "on") !== "off";
}

function setStartupPickerEnabled(enabled) {
  if (!isMasterProfileActive()) return;
  try { localStorage.setItem(STARTUP_PICKER_PREF_KEY, enabled ? "on" : "off"); } catch (e) {}
  schedulePushVantaCloudConfig();
  showToast(enabled ? "Profile picker enabled on launch" : "Profile picker disabled on launch");
}

function isProfilePickedThisSession() {
  try { return sessionStorage.getItem(SESSION_PROFILE_PICKED_KEY) === "1"; }
  catch (e) { return false; }
}

function markProfilePickedThisSession() {
  try { sessionStorage.setItem(SESSION_PROFILE_PICKED_KEY, "1"); } catch (e) {}
}

function shouldShowStartupProfileScreen() {
  return Boolean(
    navigator.onLine &&
    authKey &&
    masterAuthKey &&
    cachedAccountProfiles.length > 1 &&
    isStartupPickerEnabled() &&
    !isProfilePickedThisSession()
  );
}

function getProfileColorsMap() {
  try {
    const raw = localStorage.getItem(PROFILE_COLORS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === "object") ? parsed : {};
  } catch (e) { return {}; }
}

function getProfileColor(profileId, fallbackIdx = 0) {
  const id = String(profileId || "");
  const map = getProfileColorsMap();
  if (id && map[id] && /^#[0-9a-f]{3,8}$/i.test(map[id])) return map[id];
  if (id) {
    let hash = 0;
    for (let i = 0; i < id.length; i++) hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
    return PROFILE_AVATAR_PALETTE[Math.abs(hash) % PROFILE_AVATAR_PALETTE.length];
  }
  return PROFILE_AVATAR_PALETTE[Math.abs(fallbackIdx) % PROFILE_AVATAR_PALETTE.length];
}

function setProfileColor(profileId, hexColor) {
  if (!profileId || !hexColor) return;
  const map = getProfileColorsMap();
  map[profileId] = hexColor;
  try { localStorage.setItem(PROFILE_COLORS_STORAGE_KEY, JSON.stringify(map)); } catch (e) {}
  schedulePushVantaCloudConfig();
  updateAuthUI();
}

function getProfileInitial(name) {
  const clean = String(name || "").trim();
  return clean ? clean.charAt(0).toUpperCase() : "P";
}

function buildProfileAvatarHtml(profile, sizePx = 36, fallbackIdx = 0, showPinBadge = false) {
  const color = getProfileColor(profile?.id, fallbackIdx);
  const initial = escHtml(getProfileInitial(profile?.name));
  const fontSize = Math.round(sizePx * 0.44);
  const lockBadge = showPinBadge
    ? `<span style="position:absolute; right:-2px; bottom:-2px; width:${Math.max(18, Math.round(sizePx * 0.3))}px; height:${Math.max(18, Math.round(sizePx * 0.3))}px; border-radius:50%; background:#141726; border:1.5px solid rgba(255,255,255,0.22); display:flex; align-items:center; justify-content:center; color:#e2e8f0;"><svg width="${Math.max(10, Math.round(sizePx * 0.16))}" height="${Math.max(10, Math.round(sizePx * 0.16))}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg></span>`
    : "";
  return `<div style="position:relative; width:${sizePx}px; height:${sizePx}px; border-radius:50%; background:${color}; color:#fff; font-weight:700; font-size:${fontSize}px; display:flex; align-items:center; justify-content:center; flex-shrink:0; box-shadow:0 4px 14px rgba(0,0,0,0.35), inset 0 1px 1px rgba(255,255,255,0.28); user-select:none;">${initial}${lockBadge}</div>`;
}

function captureCurrentViewingPrefs() {
  const out = {};
  PER_PROFILE_PREF_KEYS.forEach(k => {
    const v = localStorage.getItem(k);
    if (v !== null) out[k] = v;
  });
  return out;
}

function saveCurrentProfilePrefs(profileId = activeProfile?.id) {
  if (!profileId) return;
  try {
    localStorage.setItem(PROFILE_PREFS_PREFIX + profileId, JSON.stringify(captureCurrentViewingPrefs()));
  } catch (e) {}
}

function syncViewingPrefsToDOM() {
  const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
  const setChk = (id, checked) => { const el = document.getElementById(id); if (el) el.checked = Boolean(checked); };
  setVal("resPref", localStorage.getItem("alder_res") || "1080p");
  setVal("streamSizePref", localStorage.getItem("vanta_stream_size") || "balanced");
  setChk("preferMp4Pref", isPreferMp4Enabled());
  setVal("langPref", localStorage.getItem("alder_lang") || "eng");
  setVal("autoNextPref", localStorage.getItem("vanta_autonext_sec") ?? "5");
  setChk("skipIntroPref", (localStorage.getItem("vanta_skip_intro") || "on") === "on");
  setVal("extPlayerPref", localStorage.getItem("alder_extPlayer") || "vlc");
  setVal("dlLocationPref", localStorage.getItem("vanta_dl_location") || "vanta");
  setChk("forceLandPref", (localStorage.getItem("vanta_force_landscape") || "off") === "on");
  setVal("subLangPref", getPreferredSubLang());
  setVal("autoSubPref", localStorage.getItem("vanta_auto_subs") || "off");
  setVal("subSizePref", localStorage.getItem("alder_sub_size") || "large");
  setVal("subColorPref", localStorage.getItem("alder_sub_color") || "white");
  setVal("subBgPref", localStorage.getItem("alder_sub_bg") || "pill");
  setVal("subPosPref", localStorage.getItem("alder_sub_pos") || "bottom");
  setVal("customAddonModePref", getCustomAddonMode());
  renderCustomAddonsList();
  applyForceLandscapePref();
  applySubtitleAppearance();
  updateSettingsSummaries();
}

function loadProfilePrefsIntoActive(profileId) {
  if (!profileId) return;
  try {
    const raw = localStorage.getItem(PROFILE_PREFS_PREFIX + profileId);
    if (!raw) {
      saveCurrentProfilePrefs(profileId);
      return;
    }
    const prefs = JSON.parse(raw);
    if (prefs && typeof prefs === "object") {
      PER_PROFILE_PREF_KEYS.forEach(k => {
        if (k in prefs && prefs[k] !== null && prefs[k] !== undefined) {
          localStorage.setItem(k, String(prefs[k]));
        } else {
          localStorage.removeItem(k);
        }
      });
      syncViewingPrefsToDOM();
    }
  } catch (e) {}
}

function saveActiveProfileState(profile) {
  activeProfile = (profile && profile.id) ? {
    id: String(profile.id),
    name: String(profile.name || "Profile").trim() || "Profile",
    hasPin: Boolean(profile.hasPin),
    canManageAddons: profile.canManageAddons !== false,
    isMaster: Boolean(profile.isMaster)
  } : null;
  try {
    if (activeProfile) localStorage.setItem(ACTIVE_PROFILE_STORAGE_KEY, JSON.stringify(activeProfile));
    else localStorage.removeItem(ACTIVE_PROFILE_STORAGE_KEY);
  } catch (e) {}
}

function saveCachedAccountProfiles(list) {
  cachedAccountProfiles = Array.isArray(list) ? list : [];
  try {
    if (cachedAccountProfiles.length) localStorage.setItem(CACHED_PROFILES_STORAGE_KEY, JSON.stringify(cachedAccountProfiles));
    else localStorage.removeItem(CACHED_PROFILES_STORAGE_KEY);
  } catch (e) {}
}

function applyProfileAddonPermissions() {
  // 1. Custom Stream Add-ons strictly follow Stremio's per-profile canManageAddons setting
  const addonsAllowed = canActiveProfileManageAddons();
  const urlIn = document.getElementById("customAddonUrlIn");
  const addBtn = document.getElementById("addCustomAddonBtn");
  const modeSel = document.getElementById("customAddonModePref");
  const listEl = document.getElementById("customAddonsList");

  const modeRow = modeSel?.closest(".ios-row");
  const customBlock = listEl?.closest(".ios-block") || urlIn?.closest(".ios-block");

  if (urlIn) urlIn.disabled = !addonsAllowed;
  if (addBtn) addBtn.disabled = !addonsAllowed;
  if (modeSel) modeSel.disabled = !addonsAllowed;
  if (modeRow) modeRow.classList.toggle("hidden", !addonsAllowed);
  if (customBlock) customBlock.classList.toggle("hidden", !addonsAllowed);

  let notice = document.getElementById("customAddonsLockedNotice");
  const addonAnchor = modeRow || customBlock;
  if (!addonsAllowed) {
    if (!notice && addonAnchor?.parentElement) {
      notice = document.createElement("div");
      notice.id = "customAddonsLockedNotice";
      notice.className = "ios-block";
      notice.style.cssText = "padding:12px 14px; color:var(--muted); font-size:0.82rem; line-height:1.42;";
      notice.textContent = "Custom add-on management is locked for this profile. To enable it, update this profile's permissions in Stremio Web.";
      addonAnchor.parentElement.insertBefore(notice, addonAnchor);
    }
    if (notice) notice.classList.remove("hidden");
  } else if (notice) {
    notice.classList.add("hidden");
  }

  // 2. Shared network/proxy infrastructure (Cloudflare Worker, Safe Mode, TMDb key) is locked to the Master profile
  const masterAllowed = isMasterProfileActive();
  const proxyIn = document.getElementById("proxyIn");
  const testProxyBtn = document.getElementById("testProxyBtn");
  const safePref = document.getElementById("debridSafePref");
  const tmdbIn = document.getElementById("tmdbKeyIn");

  const safeRow = safePref?.closest(".ios-row");
  const proxyBlock = proxyIn?.closest(".ios-block, .ios-row");
  const tmdbBlock = tmdbIn?.closest(".ios-block, .ios-row");

  if (proxyIn) proxyIn.disabled = !masterAllowed;
  if (testProxyBtn) testProxyBtn.disabled = !masterAllowed;
  if (safePref) safePref.disabled = !masterAllowed;
  if (tmdbIn) tmdbIn.disabled = !masterAllowed;
  if (safeRow) safeRow.classList.toggle("hidden", !masterAllowed);
  if (proxyBlock) proxyBlock.classList.toggle("hidden", !masterAllowed);
  if (tmdbBlock) tmdbBlock.classList.toggle("hidden", !masterAllowed);

  let netNotice = document.getElementById("masterNetworkLockedNotice");
  const netAnchor = safeRow || proxyBlock || tmdbBlock;
  if (!masterAllowed) {
    if (!netNotice && netAnchor?.parentElement) {
      netNotice = document.createElement("div");
      netNotice.id = "masterNetworkLockedNotice";
      netNotice.className = "ios-block";
      netNotice.style.cssText = "padding:12px 14px; color:var(--muted); font-size:0.82rem; line-height:1.42;";
      netNotice.textContent = "Proxy, Safe Mode, and TMDb settings are managed by the Master profile.";
      netAnchor.parentElement.insertBefore(netNotice, netAnchor);
    }
    if (netNotice) netNotice.classList.remove("hidden");
  } else if (netNotice) {
    netNotice.classList.add("hidden");
  }
}

// --- Stremio Cloud Config Sync (Hidden Master libraryItem Record) ---
function encodeVantaCloudConfig(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return "vanta-cfg:" + btoa(bin);
}

function decodeVantaCloudConfig(raw) {
  const str = String(raw || "");
  if (!str.startsWith("vanta-cfg:")) return null;
  try {
    const bin = atob(str.slice("vanta-cfg:".length));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return (parsed && typeof parsed === "object" && parsed.v === 1) ? parsed : null;
  } catch (e) { return null; }
}

function buildVantaCloudConfigPayload(ts = Date.now(), preservedMasterCfg = null) {
  const isMaster = isMasterProfileActive();
  const baseMaster = (!isMaster && preservedMasterCfg && typeof preservedMasterCfg === "object")
    ? preservedMasterCfg
    : (!isMaster ? lastKnownMasterCloudCfg : null);
  const proxyVal = (!isMaster && baseMaster && typeof baseMaster.proxy === "string")
    ? baseMaster.proxy
    : (localStorage.getItem("alder_proxy") || "").trim();
  const debridSafeVal = (!isMaster && baseMaster && (baseMaster.debridSafe === "on" || baseMaster.debridSafe === "off"))
    ? baseMaster.debridSafe
    : (localStorage.getItem("vanta_debrid_safe") || "on");
  const tmdbVal = (!isMaster && baseMaster && typeof baseMaster.tmdb === "string")
    ? baseMaster.tmdb
    : (localStorage.getItem("vanta_tmdb_key") || "").trim();
  const startupPickerVal = (!isMaster && baseMaster && (baseMaster.startupPicker === "on" || baseMaster.startupPicker === "off"))
    ? baseMaster.startupPicker
    : (localStorage.getItem(STARTUP_PICKER_PREF_KEY) || "on");
  const playbackDefaultsVal = (!isMaster && baseMaster?.playbackDefaults && typeof baseMaster.playbackDefaults === "object")
    ? baseMaster.playbackDefaults
    : {
        res: localStorage.getItem("alder_res") || "1080p",
        size: localStorage.getItem("vanta_stream_size") || "balanced",
        lang: localStorage.getItem("alder_lang") || "eng",
        subLang: getPreferredSubLang(),
        autoSubs: localStorage.getItem("vanta_auto_subs") || "off",
        autoNext: localStorage.getItem("vanta_autonext_sec") ?? "5"
      };
  return {
    v: 1,
    updatedAt: ts,
    masterUpdatedAt: isMaster ? ts : Number(baseMaster?.masterUpdatedAt || baseMaster?.updatedAt || 0),
    proxy: proxyVal,
    debridSafe: debridSafeVal,
    tmdb: tmdbVal,
    startupPicker: startupPickerVal,
    playbackDefaults: playbackDefaultsVal,
    profileColors: { ...(baseMaster?.profileColors || {}), ...getProfileColorsMap() },
    friendsByProfile: { ...(baseMaster?.friendsByProfile || {}), ...getSyncableFriendsByProfile() },
    friendSelfIds: { ...(baseMaster?.friendSelfIds || {}), ...getSyncableFriendSelfIds() }
  };
}

function hasMeaningfulLocalCloudConfig() {
  const proxy = (localStorage.getItem("alder_proxy") || "").trim();
  const tmdb = (localStorage.getItem("vanta_tmdb_key") || "").trim();
  const colors = Object.keys(getProfileColorsMap()).length > 0;
  const friends = Object.values(getSyncableFriendsByProfile()).some(arr => Array.isArray(arr) && arr.length > 0);
  const safeOff = (localStorage.getItem("vanta_debrid_safe") || "on") === "off";
  const pickerOff = (localStorage.getItem(STARTUP_PICKER_PREF_KEY) || "on") === "off";
  return Boolean(proxy || tmdb || colors || friends || safeOff || pickerOff);
}

function applyVantaCloudConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return false;
  lastKnownMasterCloudCfg = cfg;
  const localTs = Number(localStorage.getItem(VANTA_CLOUD_CFG_TS_KEY) || 0);
  const cloudTs = Number(cfg.updatedAt || 0);
  const isFreshDevice = localTs === 0;
  const isSecondary = !isMasterProfileActive();
  const localProxyEmpty = !(localStorage.getItem("alder_proxy") || "").trim();
  const cloudHasProxy = Boolean(cfg.proxy && /^https?:\/\//i.test(String(cfg.proxy).trim()));
  let changed = false;

  // Secondary profiles cannot edit Master network/Safe Mode settings, so Master's cloud values are always authoritative
  if (isSecondary || cloudTs > localTs || (localProxyEmpty && cloudHasProxy)) {
    if (typeof cfg.proxy === "string" && (!cfg.proxy || /^https?:\/\//i.test(cfg.proxy.trim()))) {
      const normP = normalizeProxyUrl(cfg.proxy.trim());
      if (normP !== (localStorage.getItem("alder_proxy") || "")) {
        localStorage.setItem("alder_proxy", normP);
        const el = document.getElementById("proxyIn");
        if (el) el.value = normP;
        changed = true;
      }
    }
    if (cfg.debridSafe === "on" || cfg.debridSafe === "off") {
      if (cfg.debridSafe !== (localStorage.getItem("vanta_debrid_safe") || "on")) {
        localStorage.setItem("vanta_debrid_safe", cfg.debridSafe);
        const el = document.getElementById("debridSafePref");
        if (el) el.checked = cfg.debridSafe === "on";
        changed = true;
      }
    }
    if (typeof cfg.tmdb === "string") {
      const cleanT = cfg.tmdb.trim();
      if (cleanT !== (localStorage.getItem("vanta_tmdb_key") || "")) {
        localStorage.setItem("vanta_tmdb_key", cleanT);
        const el = document.getElementById("tmdbKeyIn");
        if (el) el.value = cleanT;
        changed = true;
      }
    }
    if (cfg.startupPicker === "on" || cfg.startupPicker === "off") {
      if (cfg.startupPicker !== (localStorage.getItem(STARTUP_PICKER_PREF_KEY) || "on")) {
        localStorage.setItem(STARTUP_PICKER_PREF_KEY, cfg.startupPicker);
        changed = true;
      }
    }

    if (isFreshDevice && cfg.playbackDefaults && typeof cfg.playbackDefaults === "object") {
      const pb = cfg.playbackDefaults;
      if (pb.res && ["1080p", "2160p", "720p"].includes(pb.res)) localStorage.setItem("alder_res", pb.res);
      if (pb.size && ["balanced", "saver", "max"].includes(pb.size)) localStorage.setItem("vanta_stream_size", pb.size);
      if (pb.lang && VALID_LANG_CODES.has(pb.lang)) localStorage.setItem("alder_lang", pb.lang);
      if (pb.subLang && VALID_LANG_CODES.has(pb.subLang)) localStorage.setItem("vanta_sub_lang", pb.subLang);
      if (pb.autoSubs === "on" || pb.autoSubs === "off" || pb.autoSubs === "foreign") localStorage.setItem("vanta_auto_subs", pb.autoSubs);
      if (pb.autoNext != null && ["0", "3", "5", "10", "15"].includes(String(pb.autoNext))) localStorage.setItem("vanta_autonext_sec", String(pb.autoNext));
      syncViewingPrefsToDOM();
      if (activeProfile?.id) saveCurrentProfilePrefs(activeProfile.id);
      changed = true;
    }
    if (cfg.profileColors && typeof cfg.profileColors === "object") {
      const mergedColors = { ...getProfileColorsMap(), ...cfg.profileColors };
      try { localStorage.setItem(PROFILE_COLORS_STORAGE_KEY, JSON.stringify(mergedColors)); } catch (e) {}
      changed = true;
    }
    if (cloudTs > localTs) {
      try { localStorage.setItem(VANTA_CLOUD_CFG_TS_KEY, String(cloudTs)); } catch (e) {}
    }
  }

  if (cfg.friendSelfIds && typeof cfg.friendSelfIds === "object") {
    if (mergeFriendSelfIdsFromCloud(cfg.friendSelfIds)) changed = true;
  }

  if (cfg.friendsByProfile && typeof cfg.friendsByProfile === "object") {
    const replaceExisting = cloudTs > localTs;
    if (applyCloudFriendsByProfile(cfg.friendsByProfile, replaceExisting)) changed = true;
  } else if (Array.isArray(cfg.friends) && cfg.friends.length) {
    const fallbackScope = getMasterFriendScopeKey();
    if (mergeWatchPartyFriendsForScope(fallbackScope, cfg.friends)) changed = true;
  }

  if (changed) {
    updateAuthUI();
    updateSettingsSummaries();
    syncFriendRooms();
  }
  return changed;
}

async function pushVantaCloudConfigNow() {
  const mKey = masterAuthKey || authKey;
  if (!navigator.onLine || !mKey) return;
  if (cloudConfigPushTimer) {
    clearTimeout(cloudConfigPushTimer);
    cloudConfigPushTimer = null;
  }
  let preservedMasterCfg = lastKnownMasterCloudCfg;
  if (!isMasterProfileActive()) {
    try {
      const mItems = await stremioPost("datastoreGet", { authKey: mKey, collection: "libraryItem", all: true });
      const rec = (mItems || []).find(i => i && i._id === VANTA_CLOUD_CONFIG_ID);
      const latestMasterCfg = rec ? decodeVantaCloudConfig(rec.background) : null;
      if (latestMasterCfg) {
        preservedMasterCfg = latestMasterCfg;
        lastKnownMasterCloudCfg = latestMasterCfg;
      }
    } catch (e) {}
  }
  const ts = Date.now();
  if (isMasterProfileActive()) {
    try { localStorage.setItem(VANTA_CLOUD_CFG_TS_KEY, String(ts)); } catch (e) {}
  }
  const nowIso = new Date(ts).toISOString();
  const payloadObj = buildVantaCloudConfigPayload(ts, preservedMasterCfg);
  lastKnownMasterCloudCfg = payloadObj;
  const payloadStr = encodeVantaCloudConfig(payloadObj);
  const record = {
    _id: VANTA_CLOUD_CONFIG_ID,
    name: "Vanta Sync",
    type: "other",
    poster: "",
    posterShape: "poster",
    background: payloadStr,
    removed: true,
    temp: false,
    _ctime: nowIso,
    _mtime: nowIso,
    state: { lastWatched: nowIso, timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: "", watched: "", noNotif: true }
  };
  try {
    await stremioPost("datastorePut", { authKey: mKey, collection: "libraryItem", changes: [record] });
  } catch (e) {}
}

function schedulePushVantaCloudConfig() {
  const mKey = masterAuthKey || authKey;
  if (!mKey) return;
  if (cloudConfigPushTimer) clearTimeout(cloudConfigPushTimer);
  cloudConfigPushTimer = setTimeout(() => {
    cloudConfigPushTimer = null;
    pushVantaCloudConfigNow();
  }, 650);
}

function pullVantaCloudConfigFromItems(libItems) {
  const rec = (libItems || []).find(i => i && i._id === VANTA_CLOUD_CONFIG_ID);
  const cfg = rec ? decodeVantaCloudConfig(rec.background) : null;
  if (cfg) {
    applyVantaCloudConfig(cfg);
    const localTs = Number(localStorage.getItem(VANTA_CLOUD_CFG_TS_KEY) || 0);
    if (isMasterProfileActive() && localTs > Number(cfg.updatedAt || 0) + 1500) {
      schedulePushVantaCloudConfig();
    }
  } else if (isMasterProfileActive() && hasMeaningfulLocalCloudConfig()) {
    schedulePushVantaCloudConfig();
  }
}

async function getStremioProfiles(key = masterAuthKey) {
  const mKey = String(key || "").trim();
  if (!mKey) return [];
  const res = await stremioPost("getUser", { type: "GetUser", authKey: mKey });
  const profilesObj = res?.premiumPrefs?.userProfiles || {};
  const list = Object.entries(profilesObj).map(([profileId, info]) => ({
    id: profileId,
    name: String(info?.name || "Profile").trim() || "Profile",
    hasPin: Boolean(info?.hasPin),
    canManageAddons: info?.canManageAddons !== false,
    isMaster: profileId === res?._id
  }));
  list.sort((a, b) => (a.isMaster === b.isMaster) ? a.name.localeCompare(b.name) : (a.isMaster ? -1 : 1));
  saveCachedAccountProfiles(list);
  accountProfilesCheckedForKey = mKey;
  return list;
}

async function switchStremioProfile(profileId, pin = "", key = masterAuthKey) {
  const mKey = String(key || "").trim();
  if (!mKey || !profileId) throw new Error("Missing profile credentials.");
  const res = await stremioPost("premiumPrefs/authenticateProfile", {
    type: "AuthenticateProfile",
    authKey: mKey,
    profileId,
    pin: String(pin || "")
  });
  if (!res?.authKey) throw new Error("Profile authentication failed.");
  return { profileAuthKey: res.authKey, user: res.user || null };
}

function resetStateForProfileSwitch() {
  localStorage.removeItem(HOME_CACHE_KEY);
  Object.keys(localStorage).forEach(k => {
    if (k.startsWith("vanta_stream_") || k.startsWith("vanta_series_sig_")) {
      localStorage.removeItem(k);
    }
  });
  if (homeCatalogObserver) {
    homeCatalogObserver.disconnect();
    homeCatalogObserver = null;
  }
  homeCatalogBatchToken++;
  accountSyncGen++;
  streamAddons = [];
  liveStreamAddons = [];
  trailerAddons = [];
  subtitleAddons = [];
  metaAddons = [];
  stremioHomeCatalogDefs = [];
  stremioLiveCatalogDefs = [];
  stremioDiscoverCatalogDefs = [];
  stremioSearchCatalogDefs = [];
  homeCatalogDefs = [];
  liveCatalogDefs = [];
  discoverCatalogDefs = [];
  searchCatalogDefs = [];
  discoverControlsReady = false;
  discoverLoaded = false;
  liveLoaded = false;
  liveItemsCache = [];
  libraryMap = {};
  leaveWatchParty(true);
  leaveAllFriendRooms();
  const searchInEl = document.getElementById("globalSearch");
  if (searchInEl) searchInEl.value = "";
  const overlayInEl = document.getElementById("overlaySearchInput");
  if (overlayInEl) overlayInEl.value = "";
  document.getElementById("clearSearchBtn")?.classList.add("hidden");
  document.getElementById("overlayClearSearchBtn")?.classList.add("hidden");
  closeSearchOverlay(true);
  searchResultsCache = { all: [], movie: [], series: [] };
  searchFetchedByGroup = new Map();
  searchLastQuery = "";
  searchCatalogFilter = "all";
  refreshSearchControls(false);
  renderPosterRail("cwRail", "cwSection", [], true);
  renderHomeSkeleton(3);
  if (activeTab === "library") renderLibraryTab();
}

function closeStartupProfileScreen() {
  const el = document.getElementById("profileStartupOverlay");
  if (!el || el.classList.contains("hidden")) {
    document.body.classList.remove("startup-picker-open");
    return;
  }
  if (document.activeElement && el.contains(document.activeElement)) {
    try { document.activeElement.blur(); } catch (e) {}
  }
  clearTimeout(el._closeTimer);
  const resetTop = () => {
    if ((window.scrollY || document.documentElement.scrollTop || 0) > 0) {
      try { window.scrollTo({ top: 0, behavior: "instant" }); }
      catch (e) { window.scrollTo(0, 0); }
    }
  };
  resetTop();
  document.body.classList.remove("startup-picker-open");
  el.classList.add("is-closing");
  setTimeout(resetTop, 90);
  el._closeTimer = setTimeout(() => {
    el.classList.add("hidden");
    el.classList.remove("is-closing", "is-picking");
    syncBodyScrollLock();
  }, 220);
}

async function completeProfileActivation(profile, pin = "", key = masterAuthKey, isInitialLogin = false, errEl = null, pendingEmail = "") {
  if (activeProfile?.id) saveCurrentProfilePrefs(activeProfile.id);
  const { profileAuthKey, user } = await switchStremioProfile(profile.id, pin, key);
  masterAuthKey = key;
  authKey = profileAuthKey;
  if (pendingEmail && (!userEmail || isInitialLogin)) {
    userEmail = pendingEmail;
    localStorage.setItem("stremio_email", userEmail);
  }
  if (user?.email && (!userEmail || userEmail === "Auth Key Account")) {
    userEmail = user.email;
    localStorage.setItem("stremio_email", userEmail);
  }
  localStorage.setItem(MASTER_AUTH_STORAGE_KEY, masterAuthKey);
  localStorage.setItem("stremio_authKey", authKey);
  saveActiveProfileState(profile);
  loadProfilePrefsIntoActive(profile.id);
  markProfilePickedThisSession();
  closeSheet();
  closeStartupProfileScreen();
  resetStateForProfileSwitch();
  applyProfileAddonPermissions();
  updateAuthUI();
  await syncAccount();
  syncFriendRooms();
  switchTab("home");
  showToast(isInitialLogin ? `Signed in as ${profile.name}` : `Switched to ${profile.name}`);
}

function openStartupProfileScreen(profiles = cachedAccountProfiles, opts = {}) {
  if (!Array.isArray(profiles) || profiles.length <= 1) return;
  let currentProfiles = profiles.slice();
  let inPinView = false;
  const isInitialLogin = Boolean(opts.isInitialLogin);
  const authKeyForSwitch = opts.key || masterAuthKey;
  const displayEmail = opts.email || userEmail;
  let overlay = document.getElementById("profileStartupOverlay");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "profileStartupOverlay";
    overlay.style.cssText = "position:fixed; inset:0; z-index:9999; background:radial-gradient(circle at 50% 18%, #231e46 0%, #0b0c16 68%); display:flex; flex-direction:column; align-items:center; justify-content:center; padding:max(28px, env(safe-area-inset-top)) 22px max(28px, env(safe-area-inset-bottom)); box-sizing:border-box; overflow-y:auto;";
    document.body.appendChild(overlay);
  }

  const refreshStartupProfilesLive = async () => {
    if (isInitialLogin || !navigator.onLine || !authKeyForSwitch) return;
    try {
      const fresh = await getStremioProfiles(authKeyForSwitch);
      if (!overlay || overlay.classList.contains("hidden")) return;
      if (fresh.length <= 1) {
        if (fresh.length === 1) saveActiveProfileState(fresh[0]);
        markProfilePickedThisSession();
        closeStartupProfileScreen();
        updateAuthUI();
        return;
      }
      const prevSig = currentProfiles.map(x => `${x.id}:${x.name}:${x.hasPin}`).join("|");
      const nextSig = fresh.map(x => `${x.id}:${x.name}:${x.hasPin}`).join("|");
      if (prevSig !== nextSig) {
        currentProfiles = fresh;
        if (!inPinView) renderGrid();
      }
    } catch (e) {}
  };

  const renderGrid = () => {
    inPinView = false;
    overlay.classList.remove("is-picking");
    overlay.innerHTML = `
      <div style="width:100%; max-width:440px; text-align:center;">
        <div class="startup-header-text">
          <div style="font-size:1.55rem; font-weight:800; letter-spacing:-0.02em; color:#fff; margin-bottom:6px;">Who's Watching?</div>
          <div style="font-size:0.84rem; color:var(--muted); margin-bottom:28px;">${escHtml(displayEmail || "Select a profile")}</div>
        </div>
        <div id="startupProfileGrid" style="display:flex; flex-wrap:wrap; justify-content:center; gap:22px 24px;"></div>
        ${isInitialLogin ? `<div class="startup-header-text" style="margin-top:26px;"><button id="startupCancelLoginBtn" type="button" class="btn-secondary" style="padding:9px 20px; font-size:0.84rem;">Cancel Sign In</button></div>` : ""}
      </div>
    `;
    if (isInitialLogin) {
      overlay.querySelector("#startupCancelLoginBtn").onclick = () => {
        closeStartupProfileScreen();
        const btn = document.getElementById("authActionBtn");
        if (btn) btn.textContent = "Sign In & Sync";
      };
    }
    const grid = overlay.querySelector("#startupProfileGrid");
    currentProfiles.forEach((p, idx) => {
      const isCurrent = !isInitialLogin && activeProfile?.id === p.id;
      const card = document.createElement("button");
      card.type = "button";
      card.className = "startup-profile-card";
      card.style.cssText = "background:none; border:none; padding:6px; cursor:pointer; display:flex; flex-direction:column; align-items:center; width:104px; color:#fff; -webkit-tap-highlight-color:transparent;";
      card.innerHTML = `
        <div style="padding:3px; border-radius:50%; border:2px solid ${isCurrent ? "var(--progress)" : "transparent"}; transition:transform 0.15s ease;">
          ${buildProfileAvatarHtml(p, 76, idx, p.hasPin)}
        </div>
        <div style="margin-top:10px; font-size:0.9rem; font-weight:600; color:#f1f5f9; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escHtml(p.name)}</div>
        <div class="startup-card-sub" style="margin-top:2px; font-size:0.7rem; color:var(--muted); min-height:14px;">${isCurrent ? "Current" : ""}</div>
      `;
      card.onclick = async () => {
        if (overlay.classList.contains("is-picking")) return;
        if (p.hasPin) {
          renderStartupPin(p, idx);
          return;
        }
        overlay.classList.add("is-picking");
        card.classList.add("is-selected");
        if (isCurrent) {
          markProfilePickedThisSession();
          setTimeout(() => closeStartupProfileScreen(), 150);
          return;
        }
        const subEl = card.querySelector(".startup-card-sub");
        if (subEl) subEl.textContent = "Switching...";
        try {
          await completeProfileActivation(p, "", authKeyForSwitch, isInitialLogin, null, displayEmail);
        } catch (err) {
          overlay.classList.remove("is-picking");
          card.classList.remove("is-selected");
          if (subEl) subEl.textContent = "";
          showToast(err?.message || "Could not switch profile.", 3200);
          refreshStartupProfilesLive();
        }
      };
      grid.appendChild(card);
    });
  };

  const renderStartupPin = (profile, idx) => {
    inPinView = true;
    overlay.innerHTML = `
      <div class="startup-pin-wrap" style="width:100%; max-width:340px; text-align:center;">
        <div style="display:flex; justify-content:center; margin-bottom:14px;">${buildProfileAvatarHtml(profile, 76, idx, true)}</div>
        <div style="font-size:1.15rem; font-weight:700; color:#fff; margin-bottom:4px;">${escHtml(profile.name)}</div>
        <div style="font-size:0.84rem; color:var(--muted); margin-bottom:18px;">Enter the PIN for this profile</div>
        <input id="startupPinInput" type="password" inputmode="numeric" autocomplete="one-time-code" placeholder="Enter PIN" style="width:100%; box-sizing:border-box; padding:13px 16px; border-radius:14px; border:1px solid var(--border); background:rgba(255,255,255,0.06); color:#fff; font-size:1.05rem; text-align:center; letter-spacing:0.22em; margin-bottom:8px;" />
        <div id="startupPinErr" style="color:var(--danger); font-size:0.82rem; min-height:20px; margin-bottom:12px;"></div>
        <div style="display:flex; gap:10px;">
          <button id="startupPinBackBtn" type="button" class="btn-secondary" style="flex:1;">Back</button>
          <button id="startupPinSubmitBtn" type="button" class="btn-primary" style="flex:1.4;">Unlock</button>
        </div>
      </div>
    `;
    const pinInput = document.getElementById("startupPinInput");
    const errEl = document.getElementById("startupPinErr");
    const backBtn = document.getElementById("startupPinBackBtn");
    const submitBtn = document.getElementById("startupPinSubmitBtn");

    const submitPin = async () => {
      const pinVal = (pinInput?.value || "").trim();
      if (!pinVal) { errEl.textContent = "Enter the profile PIN."; return; }
      errEl.textContent = "";
      submitBtn.disabled = true;
      submitBtn.textContent = "Verifying...";
      try {
        if (!isInitialLogin && activeProfile?.id === profile.id) {
          await switchStremioProfile(profile.id, pinVal, authKeyForSwitch);
          markProfilePickedThisSession();
          closeStartupProfileScreen();
          return;
        }
        await completeProfileActivation(profile, pinVal, authKeyForSwitch, isInitialLogin, errEl, displayEmail);
      } catch (err) {
        errEl.textContent = err?.message || "Invalid PIN.";
        submitBtn.disabled = false;
        submitBtn.textContent = "Unlock";
        if (pinInput) { pinInput.value = ""; pinInput.focus(); }
      }
    };

    backBtn.onclick = renderGrid;
    submitBtn.onclick = submitPin;
    pinInput.addEventListener("keydown", e => { if (e.key === "Enter") submitPin(); });
    setTimeout(() => pinInput?.focus(), 60);
  };

  renderGrid();
  clearTimeout(overlay._closeTimer);
  overlay.classList.remove("hidden", "is-closing", "is-picking");
  document.body.classList.add("startup-picker-open");
  syncBodyScrollLock();
  refreshStartupProfilesLive();
}

function openProfilePickerSheet({ profiles = [], key = masterAuthKey, isInitialLogin = false } = {}) {
  const body = document.getElementById("sheetBody");
  openSheet(isInitialLogin ? "Choose Profile" : "Switch Profile", "");
  body.innerHTML = "";

  if (!profiles.length) {
    body.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; margin:0;">No additional profiles found on this Stremio account.</p>`;
    return;
  }

  const renderProfileList = () => {
    body.innerHTML = "";
    profiles.forEach((p, idx) => {
      const isCurrent = !isInitialLogin && activeProfile?.id === p.id;
      const btn = document.createElement("button");
      btn.className = isCurrent ? "sheet-option active-stream" : "sheet-option";
      const subParts = [p.isMaster ? "Account owner" : "Profile"];
      if (p.canManageAddons === false) subParts.push("Add-ons locked");
      if (p.hasPin) subParts.push("PIN protected");
      btn.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px; min-width:0;">
          ${buildProfileAvatarHtml(p, 38, idx, p.hasPin)}
          <div style="min-width:0; text-align:left;">
            <div class="sheet-option-main">${escHtml(p.name)}${p.hasPin ? ` <span class="sub-tag-badge">PIN</span>` : ""}</div>
            <div class="sheet-option-sub">${escHtml(subParts.join(" · "))}</div>
          </div>
        </div>
        ${isCurrent
          ? `<span class="stream-playing-pill">● Active</span>`
          : `<span style="color:var(--progress); font-weight:700; font-size:0.82rem;">Select</span>`}
      `;
      btn.onclick = async () => {
        if (isCurrent) { closeSheet(); return; }
        if (p.hasPin) {
          renderPinPrompt(p, idx);
          return;
        }
        btn.disabled = true;
        const origHtml = btn.innerHTML;
        btn.innerHTML = `<div class="sheet-option-main">Switching to ${escHtml(p.name)}...</div>`;
        try {
          await completeProfileActivation(p, "", key, isInitialLogin);
        } catch (err) {
          btn.disabled = false;
          btn.innerHTML = origHtml;
          showToast(err?.message || "Could not switch profile.", 3200);
        }
      };
      body.appendChild(btn);
    });
  };

  const renderPinPrompt = (profile, idx = 0) => {
    body.innerHTML = `
      <div style="display:flex; align-items:center; gap:12px; margin-bottom:14px;">
        ${buildProfileAvatarHtml(profile, 44, idx, true)}
        <div>
          <div style="font-weight:700; font-size:0.95rem; margin-bottom:2px;">${escHtml(profile.name)}</div>
          <div style="color:var(--muted); font-size:0.82rem;">Enter the PIN for this Stremio profile.</div>
        </div>
      </div>
      <input id="profilePinInput" type="password" inputmode="numeric" autocomplete="one-time-code" placeholder="Enter PIN" style="width:100%; box-sizing:border-box; padding:12px 14px; border-radius:12px; border:1px solid var(--border); background:rgba(255,255,255,0.05); color:#fff; font-size:1rem; letter-spacing:0.18em; margin-bottom:8px;" />
      <div id="profilePinErr" style="color:var(--danger); font-size:0.8rem; min-height:18px; margin-bottom:10px;"></div>
      <div style="display:flex; gap:10px;">
        <button id="profilePinBackBtn" class="btn-secondary" style="flex:1;">Back</button>
        <button id="profilePinSubmitBtn" class="btn-primary" style="flex:1.4;">Unlock</button>
      </div>
    `;
    const pinInput = document.getElementById("profilePinInput");
    const errEl = document.getElementById("profilePinErr");
    const backBtn = document.getElementById("profilePinBackBtn");
    const submitBtn = document.getElementById("profilePinSubmitBtn");

    const submitPin = async () => {
      const pinVal = (pinInput?.value || "").trim();
      if (!pinVal) { errEl.textContent = "Enter the profile PIN."; return; }
      errEl.textContent = "";
      submitBtn.disabled = true;
      submitBtn.textContent = "Verifying...";
      try {
        await completeProfileActivation(profile, pinVal, key, isInitialLogin, errEl);
      } catch (err) {
        errEl.textContent = err?.message || "Invalid PIN.";
        submitBtn.disabled = false;
        submitBtn.textContent = "Unlock";
        if (pinInput) { pinInput.value = ""; pinInput.focus(); }
      }
    };

    backBtn.onclick = renderProfileList;
    submitBtn.onclick = submitPin;
    pinInput.addEventListener("keydown", e => { if (e.key === "Enter") submitPin(); });
    setTimeout(() => pinInput?.focus(), 60);
  };

  renderProfileList();
}

async function openProfileSwitcherFromSettings() {
  if (!navigator.onLine) {
    showToast("Offline Mode — Connect to switch profiles.");
    return;
  }
  const mKey = masterAuthKey || authKey;
  if (!mKey) return;
  const btn = document.getElementById("switchProfileBtn");
  if (btn) { btn.disabled = true; btn.textContent = "Loading..."; }
  try {
    const profiles = await getStremioProfiles(mKey);
    if (profiles.length <= 1) {
      showToast("Only one profile on this Stremio account.");
      updateAuthUI();
      return;
    }
    openProfilePickerSheet({ profiles, key: mKey, isInitialLogin: false });
  } catch (err) {
    showToast(err?.message || "Could not load Stremio profiles.", 3200);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Switch Profile"; }
  }
}

function renderProfileSettingsControls(signedInBox) {
  if (!signedInBox) return;
  let wrap = document.getElementById("profileSettingsControls");
  if (!wrap) {
    wrap = document.createElement("div");
    wrap.id = "profileSettingsControls";
    wrap.style.cssText = "margin-top:12px; display:flex; flex-direction:column; gap:10px;";
    signedInBox.appendChild(wrap);
  }

  const hasMulti = Boolean(masterAuthKey && cachedAccountProfiles.length > 1);
  if (!activeProfile?.id && !hasMulti) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");
  wrap.innerHTML = "";

  if (activeProfile?.id) {
    const curColor = getProfileColor(activeProfile.id);
    const colorRow = document.createElement("div");
    colorRow.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 10px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid var(--border);";
    const left = document.createElement("div");
    left.style.cssText = "display:flex; align-items:center; gap:9px; min-width:0;";
    left.innerHTML = `${buildProfileAvatarHtml(activeProfile, 30, 0, false)}<span style="font-size:0.82rem; color:var(--muted); font-weight:600; white-space:nowrap;">Color</span>`;
    const swatches = document.createElement("div");
    swatches.style.cssText = "display:flex; align-items:center; gap:6px; flex-wrap:wrap; justify-content:flex-end;";
    PROFILE_AVATAR_PALETTE.forEach(hex => {
      const sw = document.createElement("button");
      sw.type = "button";
      const isSelected = curColor.toLowerCase() === hex.toLowerCase();
      sw.setAttribute("aria-label", `Avatar color ${hex}`);
      sw.style.cssText = `width:22px; height:22px; border-radius:50%; background:${hex}; border:2px solid ${isSelected ? "#ffffff" : "transparent"}; padding:0; cursor:pointer; box-shadow:${isSelected ? "0 0 0 2px rgba(255,255,255,0.22)" : "none"};`;
      sw.onclick = () => setProfileColor(activeProfile.id, hex);
      swatches.appendChild(sw);
    });
    colorRow.appendChild(left);
    colorRow.appendChild(swatches);
    wrap.appendChild(colorRow);
  }

  if (hasMulti) {
    const switchBtn = document.createElement("button");
    switchBtn.id = "switchProfileBtn";
    switchBtn.type = "button";
    switchBtn.className = "btn-secondary";
    switchBtn.style.cssText = "width:100%; padding:9px 12px; font-size:0.84rem;";
    switchBtn.textContent = "Switch Profile";
    switchBtn.onclick = openProfileSwitcherFromSettings;
    wrap.appendChild(switchBtn);

    if (isMasterProfileActive()) {
      const toggleRow = document.createElement("label");
      toggleRow.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 10px; border-radius:12px; background:rgba(255,255,255,0.03); border:1px solid var(--border); cursor:pointer;";
      toggleRow.innerHTML = `
        <div>
          <div style="font-size:0.83rem; font-weight:600; color:#e2e8f0;">Profile Picker on Launch</div>
          <div style="font-size:0.74rem; color:var(--muted);">Ask who's watching when reopening Vanta</div>
        </div>
        <input id="startupPickerPref" type="checkbox" ${isStartupPickerEnabled() ? "checked" : ""} style="width:18px; height:18px; accent-color:var(--progress); flex-shrink:0;" />
      `;
      toggleRow.querySelector("#startupPickerPref").onchange = e => setStartupPickerEnabled(Boolean(e.target.checked));
      wrap.appendChild(toggleRow);
    }
  }
}

let lastAuthUiLoggedIn = null;

function updateAuthUI() {
  const loggedIn = Boolean(authKey);
  const signedInBox = document.getElementById("signedInBox");
  signedInBox.classList.toggle("hidden", !loggedIn);
  document.getElementById("loginForm").classList.toggle("hidden", loggedIn);
  document.getElementById("signOutBtn").classList.toggle("hidden", !loggedIn || !isMasterProfileActive());
  document.getElementById("authActionBtn").textContent = loggedIn ? "Sync Now" : "Sign In & Sync";
  if (loggedIn) {
    document.getElementById("emailDisplay").textContent = activeProfile?.name
      ? `${activeProfile.name} • ${userEmail}`
      : userEmail;
    document.getElementById("addonCountDisplay").textContent =
      `${streamAddons.length} stream • ${homeCatalogDefs.length} catalog • ${liveCatalogDefs.length} live`;
    renderProfileSettingsControls(signedInBox);
  }
  const secAccount = document.getElementById("secAccount");
  if (secAccount && lastAuthUiLoggedIn !== loggedIn) {
    secAccount.classList.toggle("open", !loggedIn);
    lastAuthUiLoggedIn = loggedIn;
  }
  applyProfileAddonPermissions();
  updateSignInBanner();
  updateSettingsSummaries();
}

function normalizeProxyUrl(raw) {
  const val = String(raw || "").trim();
  if (!val) return "";
  if (!/^https?:\/\//i.test(val)) return val;
  if (/[?&]url=$/i.test(val) || /\?/.test(val)) return val;
  return val.replace(/\/+$/, "") + "/?url=";
}

function getAppShareUrl() {
  return window.location.origin + window.location.pathname;
}

async function copyAppLink() {
  const url = getAppShareUrl();
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      showToast("App link copied — paste in Safari to re-add.");
      return;
    }
  } catch (e) {}
  showToast(url, 3600);
}

async function shareAppLink() {
  const url = getAppShareUrl();
  if (navigator.share) {
    try {
      await navigator.share({ title: "Vanta", text: "Open Vanta in Safari to add to Home Screen", url });
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
  }
  copyAppLink();
}

function savePrefs() {
  localStorage.setItem("alder_res", document.getElementById("resPref").value);
  localStorage.setItem("vanta_stream_size", document.getElementById("streamSizePref").value);
  localStorage.setItem("alder_lang", document.getElementById("langPref").value);
  localStorage.setItem("vanta_autonext_sec", document.getElementById("autoNextPref").value);
  const skipIntroEl = document.getElementById("skipIntroPref");
  if (skipIntroEl) localStorage.setItem("vanta_skip_intro", skipIntroEl.checked ? "on" : "off");
  const preferMp4El = document.getElementById("preferMp4Pref");
  if (preferMp4El) localStorage.setItem("vanta_prefer_mp4", preferMp4El.checked ? "on" : "off");
  localStorage.setItem("alder_extPlayer", document.getElementById("extPlayerPref").value);
  localStorage.setItem("vanta_dl_location", document.getElementById("dlLocationPref").value);
  localStorage.setItem("vanta_force_landscape", document.getElementById("forceLandPref").checked ? "on" : "off");
  localStorage.setItem("alder_icon", document.getElementById("iconPref").value);
  applyForceLandscapePref();
  saveCurrentProfilePrefs();

  if (canActiveProfileManageAddons()) {
    const prevMode = getCustomAddonMode();
    const nextMode = document.getElementById("customAddonModePref").value;
    setCustomAddonMode(nextMode);
    if (nextMode !== prevMode) {
      rebuildCatalogDefsWithCustom();
      refreshDiscoverControls(true);
      liveLoaded = false;
      localStorage.removeItem(HOME_CACHE_KEY);
      loadHomeCatalogRows();
      if (activeTab === "discover") loadDiscover(false);
    }
  }

  if (isMasterProfileActive()) {
    localStorage.setItem("vanta_debrid_safe", document.getElementById("debridSafePref").checked ? "on" : "off");

    const proxyInputEl = document.getElementById("proxyIn");
    const rawProxy = proxyInputEl.value.trim();
    const prevProxy = localStorage.getItem("alder_proxy") || DEFAULT_PROXY;
    if (rawProxy && (/manifest\.json/i.test(rawProxy) || /^stremio:\/\//i.test(rawProxy))) {
      showToast("That's a Stremio add-on URL, not a CORS proxy — paste add-ons above.", 3800);
      proxyInputEl.value = prevProxy;
    } else if (rawProxy && !/^https?:\/\//i.test(rawProxy)) {
      showToast("CORS Proxy URL must start with https:// or http://", 3200);
      proxyInputEl.value = prevProxy;
    } else {
      const normalizedProxy = normalizeProxyUrl(rawProxy);
      proxyInputEl.value = normalizedProxy;
      localStorage.setItem("alder_proxy", normalizedProxy);
      if (rawProxy && normalizedProxy !== rawProxy) {
        showToast("Saved CORS proxy (auto-added /?url=)", 2200);
      }
      if (normalizedProxy && normalizedProxy !== prevProxy) {
        testProxyUrl(false);
      } else if (!normalizedProxy) {
        const stEl = document.getElementById("proxyStatusMsg");
        if (stEl) stEl.textContent = "";
      }
    }

    const tmdbEl = document.getElementById("tmdbKeyIn");
    if (tmdbEl) localStorage.setItem("vanta_tmdb_key", tmdbEl.value.trim());
    schedulePushVantaCloudConfig();
  }
  updateSettingsSummaries();
}

async function testProxyUrl(manual = false) {
  const proxyInputEl = document.getElementById("proxyIn");
  const statusEl = document.getElementById("proxyStatusMsg");
  const btn = document.getElementById("testProxyBtn");
  const raw = (proxyInputEl?.value || localStorage.getItem("alder_proxy") || "").trim();
  if (!raw) {
    if (statusEl) statusEl.textContent = "";
    if (manual) showToast("Enter a CORS proxy URL first.");
    return;
  }
  const proxy = normalizeProxyUrl(raw);
  if (proxyInputEl && proxy !== raw) {
    proxyInputEl.value = proxy;
    localStorage.setItem("alder_proxy", proxy);
  }
  if (!/^https?:\/\//i.test(proxy)) {
    if (statusEl) { statusEl.style.color = "var(--danger)"; statusEl.textContent = "Invalid URL — must start with https://"; }
    if (manual) showToast("Proxy URL must start with https://");
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = "..."; }
  if (statusEl) { statusEl.style.color = "var(--muted)"; statusEl.textContent = "Testing proxy..."; }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6500);
  try {
    const testTarget = "https://v3-cinemeta.strem.io/manifest.json";
    const res = await fetch(proxy + encodeURIComponent(testTarget), { signal: ctrl.signal, cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data || !data.id) throw new Error("Unexpected response");
    if (statusEl) { statusEl.style.color = "#4ade80"; statusEl.textContent = "Proxy connected ✓"; }
    if (manual) showToast("CORS proxy is working ✓");
  } catch (e) {
    const reason = e?.name === "AbortError" ? "timed out" : (e?.message || "unreachable");
    if (statusEl) { statusEl.style.color = "var(--danger)"; statusEl.textContent = `Proxy unreachable (${reason}) — check URL`; }
    if (manual) showToast(`Proxy failed (${reason}) — check your Worker URL`, 3400);
  } finally {
    clearTimeout(timer);
    if (btn) { btn.disabled = false; btn.textContent = "Test"; }
  }
}

let useAuthKeyMode = false;
function toggleAuthMode() {
  useAuthKeyMode = !useAuthKeyMode;
  document.getElementById("emailPassFields").classList.toggle("hidden", useAuthKeyMode);
  document.getElementById("authKeyFields").classList.toggle("hidden", !useAuthKeyMode);
  document.getElementById("authModeToggle").textContent = useAuthKeyMode ? "Use Email & Password instead" : "Use Auth Key instead";
  document.getElementById("authErr").textContent = "";
}

async function handleAuth() {
  savePrefs();
  const errEl = document.getElementById("authErr");
  errEl.textContent = "";

  if (authKey) {
    if (isMasterProfileActive() && (cloudConfigPushTimer || hasMeaningfulLocalCloudConfig())) {
      await pushVantaCloudConfigNow();
    }
    await syncAccount();
    switchTab("home");
    return;
  }

  if (useAuthKeyMode) {
    const pastedKey = document.getElementById("authKeyIn").value.trim();
    if (!pastedKey) { errEl.textContent = "Paste your Stremio authKey."; return; }
    try {
      document.getElementById("authActionBtn").textContent = "Verifying...";
      await stremioPost("addonCollectionGet", { type: "AddonCollectionGet", authKey: pastedKey, update: false });
      const profiles = await getStremioProfiles(pastedKey).catch(() => []);
      if (profiles.length > 1) {
        document.getElementById("authActionBtn").textContent = "Sign In & Sync";
        openStartupProfileScreen(profiles, { isInitialLogin: true, key: pastedKey, email: "Auth Key Account" });
        return;
      }
      masterAuthKey = pastedKey;
      authKey = pastedKey;
      userEmail = "Auth Key Account";
      localStorage.setItem(MASTER_AUTH_STORAGE_KEY, masterAuthKey);
      localStorage.setItem("stremio_authKey", authKey);
      localStorage.setItem("stremio_email", userEmail);
      saveActiveProfileState(profiles[0] || null);
      if (profiles[0]?.id) loadProfilePrefsIntoActive(profiles[0].id);
      markProfilePickedThisSession();
      await syncAccount();
      switchTab("home");
    } catch (e) {
      errEl.textContent = e.message || "Invalid authKey.";
      document.getElementById("authActionBtn").textContent = "Sign In & Sync";
    }
    return;
  }

  const email = document.getElementById("emailIn").value.trim();
  const password = document.getElementById("passIn").value;
  if (!email || !password) { errEl.textContent = "Enter your Stremio email and password."; return; }

  try {
    document.getElementById("authActionBtn").textContent = "Signing in...";
    const res = await stremioPost("login", { type: "Login", email, password });
    const profiles = await getStremioProfiles(res.authKey).catch(() => []);
    if (profiles.length > 1) {
      document.getElementById("authActionBtn").textContent = "Sign In & Sync";
      openStartupProfileScreen(profiles, { isInitialLogin: true, key: res.authKey, email });
      return;
    }
    masterAuthKey = res.authKey;
    authKey = res.authKey;
    userEmail = email;
    localStorage.setItem(MASTER_AUTH_STORAGE_KEY, masterAuthKey);
    localStorage.setItem("stremio_authKey", authKey);
    localStorage.setItem("stremio_email", userEmail);
    saveActiveProfileState(profiles[0] || null);
    if (profiles[0]?.id) loadProfilePrefsIntoActive(profiles[0].id);
    markProfilePickedThisSession();
    await syncAccount();
    switchTab("home");
  } catch (e) {
    errEl.textContent = e.message;
    document.getElementById("authActionBtn").textContent = "Sign In & Sync";
  }
}

const LOCAL_LIBRARY_KEY = "vanta_local_library_v1";

function loadLocalLibraryAndCW() {
  libraryMap = {};
  try {
    const raw = localStorage.getItem(LOCAL_LIBRARY_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    if (Array.isArray(arr)) {
      arr.forEach(i => {
        if (i && i._id && i.name && (!i.removed || i.temp)) libraryMap[i._id] = i;
      });
    }
  } catch (e) {}
  renderContinueWatchingFromLibrary();
}

function saveLocalLibraryMap() {
  try {
    const activeItems = Object.values(libraryMap).filter(i => i && i._id && i.name && (!i.removed || i.temp));
    localStorage.setItem(LOCAL_LIBRARY_KEY, JSON.stringify(activeItems));
  } catch (e) {}
}

function isItemContinueWatching(i) {
  if (!i || !i._id || i._id === VANTA_CLOUD_CONFIG_ID) return false;
  if (i.removed && !i.temp) return false;
  const st = i.state;
  if (!st) return false;
  const dur = Number(st.duration || 0);
  const off = Number(st.timeOffset || 0);
  if (off <= 0 || dur <= 0) return false;
  return (off / dur) < (i.type === "series" ? 0.85 : 0.7);
}

function renderContinueWatchingFromLibrary() {
  const cw = Object.values(libraryMap)
    .filter(isItemContinueWatching)
    .sort((a, b) => new Date(b.state?.lastWatched || b._mtime || 0) - new Date(a.state?.lastWatched || a._mtime || 0));
  renderPosterRail("cwRail", "cwSection", cw, true);
}

const HOME_CACHE_KEY = "vanta_home_cache_v1";

function loadHomeCache() {
  try {
    const raw = localStorage.getItem(HOME_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === "object") ? parsed : null;
  } catch (e) { return null; }
}

function saveHomeCache(patch) {
  try {
    const prev = loadHomeCache() || {};
    const next = { ...prev, savedAt: Date.now() };
    if (Array.isArray(patch.cw)) {
      next.cw = patch.cw.slice(0, 16).map(i => ({
        _id: i._id, name: i.name, type: i.type,
        poster: i.poster || "", background: i.background || "",
        state: i.state ? {
          timeOffset: i.state.timeOffset || 0,
          duration: i.state.duration || 0,
          lastWatched: i.state.lastWatched || "",
          video_id: i.state.video_id || ""
        } : null
      }));
    }
    if (Array.isArray(patch.rows)) {
      next.rows = patch.rows.slice(0, 6).map(r => ({
        title: r.title,
        type: r.type,
        items: (r.items || []).slice(0, 16).map(m => ({
          id: m.id || m._id,
          name: m.name || "",
          type: m.type || r.type,
          poster: m.poster || "",
          background: m.background || ""
        }))
      }));
    }
    localStorage.setItem(HOME_CACHE_KEY, JSON.stringify(next));
  } catch (e) {}
}

function renderHomeSkeleton(rowCount = 3) {
  const container = document.getElementById("homeCatalogRows");
  if (!container) return;
  container.innerHTML = "";
  delete container.dataset.cached;
  container.dataset.skeleton = "1";
  for (let r = 0; r < rowCount; r++) {
    const sec = document.createElement("section");
    sec.className = "section";
    let cardsHtml = "";
    for (let c = 0; c < 4; c++) cardsHtml += `<div class="poster-card skeleton-card"></div>`;
    sec.innerHTML = `
      <div class="section-header"><div class="skeleton-title"></div></div>
      <div class="rail">${cardsHtml}</div>
    `;
    container.appendChild(sec);
  }
}

const loadedPosterUrls = new Set();

function getPosterRailSignature(items, isCW = false) {
  return (items || []).slice(0, 16).map(m => {
    const id = m._id || m.id || "";
    const pct = (m.state?.duration > 0 && m.state?.timeOffset > 0)
      ? Math.min(100, Math.round((m.state.timeOffset / m.state.duration) * 100))
      : 0;
    const watched = !isCW && isItemWatched(m) ? 1 : 0;
    return `${id}|${m.poster || ""}|${pct}|${watched}`;
  }).join(";");
}

function getHomeRowSignature(title, metas, fallbackType) {
  return `${title}::${fallbackType || ""}::${getPosterRailSignature(metas, false)}`;
}

function buildHomeCatalogSection(title, metas, fallbackType, catalogDef = null) {
  const section = document.createElement("section");
  section.className = "section";
  section.dataset.rowSig = getHomeRowSignature(title, metas, fallbackType);
  const header = document.createElement("div");
  header.className = "section-header";
  const h2 = document.createElement("h2");
  h2.className = "section-title";
  h2.textContent = title;

  const seeAll = document.createElement("button");
  seeAll.className = "see-all-btn";
  seeAll.innerHTML = `See All <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`;
  seeAll.onclick = () => openSeeAll(title, metas, fallbackType, catalogDef);
  section._seeAllBtn = seeAll;

  const rail = document.createElement("div");
  rail.className = "rail";
  metas.slice(0, 16).forEach(m => {
    rail.appendChild(createPosterCard({
      _id: m.id || m._id,
      name: m.name,
      type: m.type || fallbackType,
      poster: m.poster,
      background: m.background
    }, false));
  });

  header.appendChild(h2);
  header.appendChild(seeAll);
  section.appendChild(header);
  section.appendChild(rail);
  return section;
}

function renderCachedHomeSnapshot() {
  const cache = loadHomeCache();
  if (!cache) return false;
  if (authKey && Array.isArray(cache.cw) && cache.cw.length) {
    renderPosterRail("cwRail", "cwSection", cache.cw, true);
  }
  const container = document.getElementById("homeCatalogRows");
  if (container && Array.isArray(cache.rows) && cache.rows.length) {
    container.innerHTML = "";
    const frag = document.createDocumentFragment();
    cache.rows.forEach(row => {
      if (row?.items?.length) {
        frag.appendChild(buildHomeCatalogSection(row.title, row.items, row.type));
      }
    });
    if (frag.childNodes.length) {
      container.appendChild(frag);
      container.dataset.cached = "1";
      delete container.dataset.skeleton;
      return true;
    }
  }
  return false;
}

function performSignOut() {
  localStorage.removeItem("stremio_authKey");
  localStorage.removeItem(MASTER_AUTH_STORAGE_KEY);
  localStorage.removeItem(ACTIVE_PROFILE_STORAGE_KEY);
  localStorage.removeItem(CACHED_PROFILES_STORAGE_KEY);
  localStorage.removeItem(VANTA_CLOUD_CFG_TS_KEY);
  localStorage.removeItem(PARTY_FRIENDS_BY_PROFILE_KEY);
  localStorage.removeItem(PARTY_FRIEND_SELF_IDS_KEY);
  try { sessionStorage.removeItem(SESSION_PROFILE_PICKED_KEY); } catch (e) {}
  localStorage.removeItem("stremio_email");
  localStorage.removeItem(HOME_CACHE_KEY);
  Object.keys(localStorage).forEach(k => {
    if (k.startsWith("vanta_stream_") || k.startsWith("vanta_series_sig_")) {
      localStorage.removeItem(k);
    }
  });
  location.reload();
}

function signOut() {
  if (!isMasterProfileActive()) {
    showToast("Only the Master profile can sign out.");
    return;
  }
  openSheet("Sign Out?", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = `<p style="color:var(--muted); font-size:0.88rem; line-height:1.45; margin:0 0 16px;">Sign out of <strong>${escHtml(userEmail || "your Stremio account")}</strong> on this device? Your saved offline downloads will stay on your device.</p>`;
  const confirmBtn = document.createElement("button");
  confirmBtn.className = "btn-primary";
  confirmBtn.style.cssText = "width:100%; margin-bottom:10px; background:rgba(248,113,113,0.2); color:var(--danger); border:1px solid rgba(248,113,113,0.42);";
  confirmBtn.textContent = "Sign Out";
  confirmBtn.onclick = () => {
    closeSheet();
    performSignOut();
  };
  body.appendChild(confirmBtn);
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn-secondary";
  cancelBtn.style.width = "100%";
  cancelBtn.textContent = "Cancel";
  cancelBtn.onclick = closeSheet;
  body.appendChild(cancelBtn);
}

async function refreshLibraryAndCWOnly() {
  if (!navigator.onLine || !authKey) return;
  try {
    const libItems = await stremioPost("datastoreGet", { authKey, collection: "libraryItem", all: true });
    libraryMap = {};
    const valid = (libItems || []).filter(i => i._id && i.name && i._id !== VANTA_CLOUD_CONFIG_ID);
    valid.forEach(i => { libraryMap[i._id] = i; });

    const cw = valid
      .filter(isItemContinueWatching)
      .sort((a, b) => new Date(b.state?.lastWatched || b._mtime || 0) - new Date(a.state?.lastWatched || a._mtime || 0));

    renderPosterRail("cwRail", "cwSection", cw, true);
    saveHomeCache({ cw });
    if (activeTab === "library") renderLibraryTab();
  } catch (err) {
    console.warn("Library refresh skipped:", err?.message || err);
  }
}

async function syncAccount() {
  if (!navigator.onLine) return;
  const mySyncGen = ++accountSyncGen;
  const syncKey = authKey;
  try {
    const needSeparateMasterLib = Boolean(masterAuthKey && masterAuthKey !== syncKey);
    const [addonRes, libItems, masterLibItems] = await Promise.all([
      stremioPost("addonCollectionGet", {
        type: "AddonCollectionGet",
        authKey: syncKey,
        update: true
      }),
      stremioPost("datastoreGet", { authKey: syncKey, collection: "libraryItem", all: true }),
      needSeparateMasterLib
        ? stremioPost("datastoreGet", { authKey: masterAuthKey, collection: "libraryItem", all: true }).catch(() => null)
        : Promise.resolve(null)
    ]);
    if (mySyncGen !== accountSyncGen || syncKey !== authKey) return;

    const allAddons = addonRes.addons || [];
    streamAddons = [];
    liveStreamAddons = [];
    trailerAddons = [];
    subtitleAddons = [];
    metaAddons = [];

    allAddons.forEach(a => {
      const manifest = a.manifest || {};
      const name = manifest.name || "Add-on";
      const baseUrl = a.transportUrl.replace(/\/manifest\.json$/, "").replace(/\/$/, "");
      const resources = manifest.resources || [];
      const hasStream = resources.some(r => r === "stream" || r?.name === "stream");
      const hasSubs = resources.some(r => r === "subtitles" || r?.name === "subtitles");
      const hasMeta = resources.some(r => r === "meta" || r?.name === "meta");

      if (hasSubs) subtitleAddons.push({ name, baseUrl, _isFallback: false });

      if (hasMeta) {
        const metaResObj = resources.find(r => typeof r === "object" && r?.name === "meta");
        const mTypes = metaResObj?.types || manifest.types || [];
        const mPrefixes = metaResObj?.idPrefixes || manifest.idPrefixes || [];
        const isCinemeta = baseUrl.includes("v3-cinemeta.strem.io");
        const isLive = isLiveAddonName(`${name} ${baseUrl}`);
        if (!isCinemeta && !isLive && (!mTypes.length || mTypes.includes("movie") || mTypes.includes("series"))) {
          metaAddons.push({ name, baseUrl, types: mTypes, idPrefixes: mPrefixes });
        }
      }

      if (hasStream) {
        const streamResObj = resources.find(r => typeof r === "object" && r?.name === "stream");
        const types = streamResObj?.types || manifest.types || [];
        const idPrefixes = streamResObj?.idPrefixes || manifest.idPrefixes || [];
        const entry = { name, baseUrl, types, idPrefixes };

        if (/streailer|trailer/i.test(`${name} ${baseUrl}`)) {
          trailerAddons.push(entry);
          return;
        }

        const isSportsOrTvName = isLiveAddonName(`${name} ${baseUrl}`);
        const supportsMovieOrSeries = types.includes("movie") || types.includes("series");
        const supportsTvOrChannel = types.some(isLiveTypeName) || isSportsOrTvName;
        const acceptsImdb = !idPrefixes.length || idPrefixes.some(p => p === "tt" || p === "imdb");

        if (supportsTvOrChannel) liveStreamAddons.push(entry);
        if (supportsMovieOrSeries && acceptsImdb && !isSportsOrTvName) {
          streamAddons.push(entry);
        }
      }
    });

    // Always keep OpenSubtitles v3 available as a CORS-friendly fallback subtitle source
    if (!subtitleAddons.some(a => a.baseUrl.includes("opensubtitles-v3.strem.io"))) {
      subtitleAddons.push({ name: "OpenSubtitles v3", baseUrl: FALLBACK_SUB_ADDON, _isFallback: true });
    }

    stremioHomeCatalogDefs = [];
    stremioLiveCatalogDefs = [];
    stremioDiscoverCatalogDefs = [];
    stremioSearchCatalogDefs = [];

    allAddons.forEach(a => {
      const baseUrl = a.transportUrl.replace(/\/manifest\.json$/, "").replace(/\/$/, "");
      collectAddonCatalogDefs(a.manifest?.name || "Add-on", baseUrl, a.manifest?.catalogs || [], stremioHomeCatalogDefs, stremioLiveCatalogDefs, stremioDiscoverCatalogDefs, stremioSearchCatalogDefs);
    });
    rebuildCatalogDefsWithCustom();

    libraryMap = {};
    const valid = (libItems || []).filter(i => i._id && i.name && i._id !== VANTA_CLOUD_CONFIG_ID);
    valid.forEach(i => { libraryMap[i._id] = i; });
    if (!masterAuthKey || masterAuthKey === syncKey) {
      masterCloudConfigCheckedForKey = masterAuthKey || syncKey;
      pullVantaCloudConfigFromItems(libItems);
    } else if (Array.isArray(masterLibItems)) {
      masterCloudConfigCheckedForKey = masterAuthKey;
      pullVantaCloudConfigFromItems(masterLibItems);
    }

    const cw = valid
      .filter(isItemContinueWatching)
      .sort((a, b) => new Date(b.state?.lastWatched || b._mtime || 0) - new Date(a.state?.lastWatched || a._mtime || 0));

    renderPosterRail("cwRail", "cwSection", cw, true);
    saveHomeCache({ cw });
    updateAuthUI();
    if (masterAuthKey && accountProfilesCheckedForKey !== masterAuthKey) {
      getStremioProfiles(masterAuthKey).then(profiles => {
        if (!authKey) return;
        if (profiles.length > 0 && !activeProfile) {
          saveActiveProfileState(profiles.find(p => p.isMaster) || profiles[0]);
        } else if (profiles.length > 0 && activeProfile) {
          const fresh = profiles.find(p => p.id === activeProfile.id);
          if (fresh) {
            saveActiveProfileState(fresh);
          } else {
            const masterProf = profiles.find(p => p.isMaster) || profiles[0];
            if (masterProf) {
              authKey = masterAuthKey;
              localStorage.setItem("stremio_authKey", authKey);
              saveActiveProfileState(masterProf);
              loadProfilePrefsIntoActive(masterProf.id);
              showToast(`Previous profile was deleted — switched to ${masterProf.name}`, 3200);
            }
          }
        }
        updateAuthUI();
      }).catch(() => {});
    }

    loadHomeCatalogRows();
    refreshDiscoverControls(true);
    if (activeTab === "discover") loadDiscover();
    if (activeTab === "library") renderLibraryTab();
    liveLoaded = false;
  } catch (err) {
    console.error("Sync failed:", err);
  }
}

// --- Shared Catalog & Live Add-on Classification Helpers ---
function isLiveTypeName(t) {
  return /^(tv|channel|channels|live|sports?|events?|iptv)$/i.test(String(t || "").trim());
}

function isLiveAddonName(str) {
  return /sport|iptv|live\s*tv|usa\s*tv|uk\s*tv|daddylive|ppv|moveonjoy|pluto|samsung\s*tv|plex\s*live|m3u|tv\s*channels?/i.test(String(str || ""));
}

function collectAddonCatalogDefs(addonName, baseUrl, catalogs, homeOut, liveOut, discoverOut = null, searchOut = null) {
  if (!Array.isArray(catalogs) || !catalogs.length) return;
  const addonIsLive = isLiveAddonName(`${addonName} ${baseUrl}`);

  catalogs.forEach(c => {
    if (!c || !c.id || !c.type) return;
    if (/last-videos|calendar-videos/i.test(c.id)) return;

    const extras = Array.isArray(c.extra) ? c.extra : [];
    const reqExtras = extras.filter(ex => ex && ex.isRequired);
    const legacyReq = Array.isArray(c.extraRequired) ? c.extraRequired : [];
    const legacySup = Array.isArray(c.extraSupported) ? c.extraSupported : [];
    const searchExtra = extras.find(ex => ex && ex.name === "search");
    const supportsSearch = Boolean(searchExtra || legacySup.includes("search") || legacyReq.includes("search"));
    const requiresSearch = Boolean(searchExtra?.isRequired || legacyReq.includes("search"));
    const hasOtherReqForSearch = reqExtras.some(ex => ex.name !== "search") || legacyReq.some(n => n !== "search");

    const cType = String(c.type);
    const cName = String(c.name || "").trim();
    const isLiveCatalog = isLiveTypeName(cType) ||
      (cType !== "movie" && cType !== "series" && (addonIsLive || /live|sport|tv|channel/i.test(`${c.id} ${cName}`))) ||
      (addonIsLive && /live|sport|channel|tv/i.test(`${c.id} ${cName}`));

    const cleanAddon = String(addonName || "Add-on").replace(/\s*\(Vanta\)$/i, "").trim();

    if (searchOut && supportsSearch && !isLiveCatalog && !hasOtherReqForSearch) {
      searchOut.push({
        key: `${baseUrl}|${cType}|${c.id}`,
        addonName: cleanAddon,
        baseUrl,
        type: cType,
        id: c.id,
        name: cName || c.id
      });
    }

    if (requiresSearch) return;

    const genreExtra = extras.find(ex => ex && ex.name === "genre");
    const legacyGenres = Array.isArray(c.genres) ? c.genres : [];
    const genreOptions = (Array.isArray(genreExtra?.options) && genreExtra.options.length
      ? genreExtra.options
      : legacyGenres
    ).map(g => String(g || "").trim()).filter(Boolean);
    const genreRequired = Boolean(genreExtra?.isRequired || legacyReq.includes("genre"));
    const reqGenre = genreRequired && genreOptions.length ? { options: genreOptions } : null;
    const hasUnsupportedRequired = reqExtras.some(ex => ex.name !== "genre") || legacyReq.some(n => n !== "genre");
    if (hasUnsupportedRequired) return;
    if (genreRequired && !genreOptions.length) return;

    const hasSkip = extras.some(ex => ex && ex.name === "skip") ||
      legacySup.includes("skip") ||
      (!extras.length && !legacySup.length);

    if (isLiveCatalog) {
      if (reqGenre) {
        reqGenre.options.slice(0, 12).forEach(opt => {
          const gVal = String(opt || "").trim();
          if (!gVal) return;
          liveOut.push({
            addonName: cleanAddon,
            baseUrl,
            type: cType,
            id: c.id,
            genre: gVal,
            catalogName: gVal,
            title: `${cleanAddon} • ${gVal}`
          });
        });
      } else {
        liveOut.push({
          addonName: cleanAddon,
          baseUrl,
          type: cType,
          id: c.id,
          catalogName: cName || c.id,
          title: cName ? `${cName} - Live` : `${cleanAddon} Live`
        });
      }
    } else {
      if (discoverOut) {
        discoverOut.push({
          key: `${baseUrl}|${cType}|${c.id}`,
          addonName: cleanAddon,
          baseUrl,
          type: cType,
          id: c.id,
          name: cName || c.id,
          genres: genreOptions,
          genreRequired,
          hasSkip
        });
      }
      if (cType === "movie" || cType === "series") {
        if (reqGenre) return; // Genre-required movie/series catalogs belong in Discover
        const typeLabel = cType === "series" ? "Series" : "Movie";
        const hasTypeWord = cType === "series"
          ? /\b(series|shows?|tv)\b/i.test(cName)
          : /\b(movies?|films?)\b/i.test(cName);
        homeOut.push({
          addonName: cleanAddon,
          baseUrl,
          type: cType,
          id: c.id,
          title: cName ? (hasTypeWord ? cName : `${cName} - ${typeLabel}`) : `${cleanAddon} ${typeLabel}`
        });
      }
    }
  });
}

function collectCustomAddonCatalogBuckets() {
  const cHome = [];
  const cLive = [];
  const cDisc = [];
  const cSearch = [];
  const seenHome = new Set();
  const seenLive = new Set();
  const seenDisc = new Set();
  const seenSearch = new Set();
  const customList = loadCustomAddonStore();
  customList.forEach(a => {
    if (!Array.isArray(a.catalogs) || !a.catalogs.length) return;
    const hTmp = [];
    const lTmp = [];
    const dTmp = [];
    const sTmp = [];
    collectAddonCatalogDefs(a.name || "Custom Add-on", a.baseUrl, a.catalogs, hTmp, lTmp, dTmp, sTmp);
    hTmp.forEach(d => {
      const k = `${d.baseUrl}|${d.type}|${d.id}|${d.genre || ""}`;
      if (!seenHome.has(k)) { seenHome.add(k); cHome.push(d); }
    });
    lTmp.forEach(d => {
      const k = `${d.baseUrl}|${d.type}|${d.id}|${d.genre || ""}`;
      if (!seenLive.has(k)) { seenLive.add(k); cLive.push(d); }
    });
    dTmp.forEach(d => {
      if (!seenDisc.has(d.key)) { seenDisc.add(d.key); cDisc.push(d); }
    });
    sTmp.forEach(d => {
      if (!seenSearch.has(d.key)) { seenSearch.add(d.key); cSearch.push(d); }
    });
  });
  return { cHome, cLive, cDisc, cSearch };
}

function mergeCustomAddonCatalogDefs(homeOut, liveOut, discoverOut = null, searchOut = null) {
  const { cHome, cLive, cDisc, cSearch } = collectCustomAddonCatalogBuckets();
  const isOverride = getCustomAddonMode() === "override";

  const applyBucket = (target, customItems, keyFn) => {
    if (!target || !customItems.length) return;
    if (isOverride) {
      target.length = 0;
      customItems.forEach(d => target.push(d));
      return;
    }
    const base = target.slice();
    const seen = new Set(customItems.map(keyFn));
    target.length = 0;
    customItems.forEach(d => target.push(d));
    base.forEach(d => {
      const k = keyFn(d);
      if (!seen.has(k)) { seen.add(k); target.push(d); }
    });
  };

  const catKey = d => `${d.baseUrl}|${d.type}|${d.id}|${d.genre || ""}`;
  applyBucket(homeOut, cHome, catKey);
  applyBucket(liveOut, cLive, catKey);
  if (discoverOut) applyBucket(discoverOut, cDisc, d => d.key);
  if (searchOut) applyBucket(searchOut, cSearch, d => d.key);
}

function rebuildCatalogDefsWithCustom() {
  homeCatalogDefs = stremioHomeCatalogDefs.slice();
  liveCatalogDefs = stremioLiveCatalogDefs.slice();
  discoverCatalogDefs = stremioDiscoverCatalogDefs.slice();
  searchCatalogDefs = stremioSearchCatalogDefs.slice();
  mergeCustomAddonCatalogDefs(homeCatalogDefs, liveCatalogDefs, discoverCatalogDefs, searchCatalogDefs);
  refreshSearchControls(true);
}

// --- Home Dynamic Catalog Rows (Lazy-Loaded in Batches via IntersectionObserver) ---
function loadFallbackHomeCatalogs() {
  stremioHomeCatalogDefs = [
    { baseUrl: CINEMETA, type: "movie", id: "top", title: "Trending Movies" },
    { baseUrl: CINEMETA, type: "series", id: "top", title: "Trending Series" },
    { baseUrl: CINEMETA, type: "movie", id: "top", genre: "Action", title: "Action Movies" },
    { baseUrl: CINEMETA, type: "series", id: "top", genre: "Comedy", title: "Comedy Series" }
  ];
  stremioLiveCatalogDefs = [];
  stremioDiscoverCatalogDefs = getDefaultDiscoverCatalogDefs();
  stremioSearchCatalogDefs = getDefaultSearchCatalogDefs();
  rebuildCatalogDefsWithCustom();
  refreshDiscoverControls(true);
  loadHomeCatalogRows();
}

async function loadHomeCatalogRows() {
  const container = document.getElementById("homeCatalogRows");
  if (homeCatalogObserver) {
    homeCatalogObserver.disconnect();
    homeCatalogObserver = null;
  }
  const myToken = ++homeCatalogBatchToken;
  if (!navigator.onLine) {
    if (container.dataset.cached !== "1") {
      container.innerHTML = `<div class="empty-msg">You're offline. Open the Downloads tab to watch saved videos.</div>`;
    }
    return;
  }

  const hasCachedOrSkeleton = container.dataset.cached === "1" || container.dataset.skeleton === "1";
  if (!hasCachedOrSkeleton) {
    renderHomeSkeleton(3);
  }

  const defs = homeCatalogDefs.length ? homeCatalogDefs.slice() : [
    { baseUrl: CINEMETA, type: "movie", id: "top", title: "Trending Movies" },
    { baseUrl: CINEMETA, type: "series", id: "top", title: "Trending Series" }
  ];

  if (defs.length <= 4) {
    defs.push(
      { baseUrl: CINEMETA, type: "movie", id: "top", genre: "Action", title: "Action - Movie" },
      { baseUrl: CINEMETA, type: "movie", id: "top", genre: "Comedy", title: "Comedy - Movie" }
    );
  }

  const BATCH_SIZE = 6;
  let cursor = 0;
  let batchLoading = false;
  let firstBatchMounted = false;

  const sentinel = document.createElement("div");
  sentinel.id = "homeCatalogSentinel";
  sentinel.style.height = "1px";

  const fetchCatalogWithTimeout = async (url) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    try {
      const r = await proxiedFetch(url, { signal: ctrl.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch (e) {
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  const loadNextBatch = async () => {
    if (batchLoading || cursor >= defs.length || myToken !== homeCatalogBatchToken) return;
    batchLoading = true;
    const slice = defs.slice(cursor, cursor + BATCH_SIZE);
    cursor += slice.length;

    const results = await Promise.all(slice.map(async def => {
      const url = def.genre
        ? `${def.baseUrl}/catalog/${def.type}/${def.id}/genre=${encodeURIComponent(def.genre)}.json`
        : `${def.baseUrl}/catalog/${def.type}/${def.id}.json`;
      const data = await fetchCatalogWithTimeout(url);
      const metas = (data?.metas || []).filter(m => m.poster);
      return metas.length ? { def, metas } : null;
    }));

    batchLoading = false;
    if (myToken !== homeCatalogBatchToken) return;

    const validRows = results.filter(Boolean);

    if (!firstBatchMounted) {
      firstBatchMounted = true;
      const existingBySig = new Map();
      const existingSections = container.dataset.cached === "1"
        ? Array.from(container.querySelectorAll(":scope > section.section"))
        : [];
      existingSections.forEach(sec => {
        if (sec.dataset.rowSig && !existingBySig.has(sec.dataset.rowSig)) {
          existingBySig.set(sec.dataset.rowSig, sec);
        }
      });

      const nextNodes = validRows.map(({ def, metas }) => {
        const sig = getHomeRowSignature(def.title, metas, def.type);
        const reused = existingBySig.get(sig);
        if (reused) {
          existingBySig.delete(sig);
          if (reused._seeAllBtn) {
            reused._seeAllBtn.onclick = () => openSeeAll(def.title, metas, def.type, def);
          }
          return reused;
        }
        return buildHomeCatalogSection(def.title, metas, def.type, def);
      });

      const unchangedOrder = existingSections.length > 0 &&
        existingSections.length === nextNodes.length &&
        existingSections.every((sec, idx) => sec === nextNodes[idx]);

      delete container.dataset.cached;
      delete container.dataset.skeleton;
      if (unchangedOrder) {
        container.appendChild(sentinel);
      } else {
        const frag = document.createDocumentFragment();
        nextNodes.forEach(node => frag.appendChild(node));
        container.innerHTML = "";
        container.appendChild(frag);
        container.appendChild(sentinel);
      }
      if (validRows.length) {
        saveHomeCache({
          rows: validRows.map(({ def, metas }) => ({
            title: def.title,
            type: def.type,
            items: metas
          }))
        });
      }
      if (typeof IntersectionObserver === "function" && cursor < defs.length) {
        homeCatalogObserver = new IntersectionObserver(entries => {
          if (entries.some(e => e.isIntersecting)) loadNextBatch();
        }, { rootMargin: "600px 0px" });
        homeCatalogObserver.observe(sentinel);
      }
    } else if (validRows.length) {
      const frag = document.createDocumentFragment();
      validRows.forEach(({ def, metas }) => {
        frag.appendChild(buildHomeCatalogSection(def.title, metas, def.type, def));
      });
      container.insertBefore(frag, sentinel);
    }

    if (cursor >= defs.length) {
      if (homeCatalogObserver) { homeCatalogObserver.disconnect(); homeCatalogObserver = null; }
      if (sentinel.parentNode) sentinel.remove();
      return;
    }
    // If this batch was mostly empty and sentinel is already near the viewport, pull another batch
    const rect = sentinel.getBoundingClientRect();
    if (activeTab === "home" && rect.top <= window.innerHeight + 600) {
      loadNextBatch();
    }
  };

  loadNextBatch();
}

let seeAllState = null;

function getPosterGridCols(gridEl) {
  if (gridEl) {
    try {
      const tpl = (getComputedStyle(gridEl).gridTemplateColumns || "").trim();
      if (tpl && tpl !== "none") {
        const rep = tpl.match(/^repeat\(\s*(\d+)\s*,/i);
        if (rep) {
          const n = Number(rep[1]);
          if (n >= 2 && n <= 10) return n;
        } else {
          const count = tpl.split(/\s+/).filter(Boolean).length;
          if (count >= 2 && count <= 10) return count;
        }
      }
    } catch (e) {}
  }
  const w = window.innerWidth || 390;
  return w >= 1024 ? 6 : (w >= 768 ? 5 : 3);
}

function openSeeAll(title, metas, fallbackType, catalogDef = null) {
  document.getElementById("seeAllTitle").textContent = title;
  const view = document.getElementById("seeAllView");
  const grid = document.getElementById("seeAllGrid");
  const wrap = document.getElementById("seeAllLoadMoreWrap");
  const btn = document.getElementById("seeAllLoadMoreBtn");
  clearTimeout(view._closeTimer);
  view.style.transform = "";
  view.classList.remove("hidden", "is-dragging");
  grid.innerHTML = "";
  const seenIds = new Set();
  const validItems = [];
  (metas || []).forEach(m => {
    const mid = m.id || m._id;
    if (!mid || seenIds.has(mid) || !m.poster) return;
    seenIds.add(mid);
    validItems.push({ _id: mid, name: m.name, type: m.type || fallbackType, poster: m.poster, background: m.background });
  });
  const canLoadMore = Boolean(catalogDef && catalogDef.baseUrl && (metas || []).length >= 15);
  const cols = getPosterGridCols(grid);
  const renderCount = (canLoadMore && validItems.length >= cols)
    ? Math.floor(validItems.length / cols) * cols
    : validItems.length;
  validItems.slice(0, renderCount).forEach(item => {
    grid.appendChild(createPosterCard(item, false));
  });
  seeAllState = {
    def: catalogDef || null,
    fallbackType,
    skip: (metas || []).length,
    seenIds,
    overflow: canLoadMore ? validItems.slice(renderCount) : [],
    loading: false
  };
  if (wrap) wrap.classList.toggle("hidden", !canLoadMore);
  if (btn) { btn.disabled = false; btn.textContent = "Load More"; }
  view.scrollTop = 0;
  void view.offsetWidth;
  view.classList.add("is-open");
  syncBodyScrollLock();
}

async function loadMoreSeeAll() {
  if (!seeAllState?.def || seeAllState.loading) return;
  if (!navigator.onLine) {
    showToast("Offline Mode — Connect to load more.");
    return;
  }
  const st = seeAllState;
  const def = st.def;
  const wrap = document.getElementById("seeAllLoadMoreWrap");
  const btn = document.getElementById("seeAllLoadMoreBtn");
  const grid = document.getElementById("seeAllGrid");
  st.loading = true;
  if (btn) { btn.disabled = true; btn.textContent = "Loading..."; }

  const extraPart = def.genre
    ? `genre=${encodeURIComponent(def.genre)}&skip=${st.skip}`
    : `skip=${st.skip}`;
  const url = `${def.baseUrl}/catalog/${def.type}/${def.id}/${extraPart}.json`;

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await proxiedFetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (seeAllState !== st) return;
    const rawMetas = data?.metas || [];
    const freshItems = [];
    rawMetas.forEach(m => {
      const mid = m.id || m._id;
      if (!mid || st.seenIds.has(mid) || !m.poster) return;
      st.seenIds.add(mid);
      freshItems.push({ _id: mid, name: m.name, type: m.type || st.fallbackType, poster: m.poster, background: m.background });
    });
    st.skip += rawMetas.length;
    const hasMore = freshItems.length > 0 && rawMetas.length >= 10;
    const pool = (st.overflow || []).concat(freshItems);
    const cols = getPosterGridCols(grid);
    const renderCount = (hasMore && pool.length >= cols)
      ? Math.floor(pool.length / cols) * cols
      : pool.length;
    pool.slice(0, renderCount).forEach(item => {
      grid.appendChild(createPosterCard(item, false));
    });
    st.overflow = hasMore ? pool.slice(renderCount) : [];
    if (!hasMore) {
      if (wrap) wrap.classList.add("hidden");
    } else if (btn) {
      btn.disabled = false;
      btn.textContent = "Load More";
    }
  } catch (e) {
    if (seeAllState === st && btn) {
      btn.disabled = false;
      btn.textContent = "Try Again";
    }
  } finally {
    st.loading = false;
  }
}

function closeSeeAll() {
  seeAllState = null;
  const view = document.getElementById("seeAllView");
  view.classList.remove("is-dragging", "is-open");
  view.style.transform = "";
  syncBodyScrollLock();
  clearTimeout(view._closeTimer);
  view._closeTimer = setTimeout(() => {
    if (!view.classList.contains("is-open")) view.classList.add("hidden");
  }, 310);
}

// --- Poster Cards ---
function isInLibrary(item) {
  return Boolean(item && !item.removed && !item.temp);
}

function isItemWatched(item) {
  if (!item) return false;
  const id = item._id || item.id;
  const libItem = (id && libraryMap[id]) ? libraryMap[id] : item;
  const st = libItem?.state;
  if (!st) return false;
  if (st.flaggedWatched > 0 || st.timesWatched > 0) return true;
  if (st.duration > 0 && (st.timeOffset / st.duration) >= 0.9) return true;
  return false;
}

function createPosterCard(item, isContinueWatching, showWatchedBadge = true) {
  const card = document.createElement("div");
  card.className = "poster-card";
  const pct = (item.state?.duration > 0 && item.state?.timeOffset > 0)
    ? Math.min(100, Math.round((item.state.timeOffset / item.state.duration) * 100))
    : 0;
  const watched = !isContinueWatching && showWatchedBadge && isItemWatched(item);

  const posterUrl = item.poster || "";
  const alreadyLoaded = Boolean(posterUrl && loadedPosterUrls.has(posterUrl));

  card.innerHTML = `
    <img class="${alreadyLoaded ? "is-loaded" : ""}" src="${escHtml(posterUrl)}" alt="${escHtml(item.name || '')}" loading="lazy" decoding="async" onerror="this.closest('.lib-card-wrap')?.remove(); this.closest('.poster-card')?.remove();" />
    ${watched ? `<div class="watched-badge"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg></div>` : ""}
    ${pct > 0 && (isContinueWatching || showWatchedBadge) ? `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>` : ""}
  `;
  const imgEl = card.querySelector("img");
  if (imgEl) {
    const markImgLoaded = () => {
      if (posterUrl) loadedPosterUrls.add(posterUrl);
      imgEl.classList.add("is-loaded");
    };
    if (alreadyLoaded || (imgEl.complete && imgEl.naturalWidth > 0)) markImgLoaded();
    else imgEl.addEventListener("load", markImgLoaded, { once: true });
  }

  let holdTimer = null, holdTriggered = false, startX = 0, startY = 0;
  const startHold = (x, y) => {
    holdTriggered = false; startX = x; startY = y;
    holdTimer = setTimeout(() => { holdTriggered = true; openContinueWatchingMenu(item, card, isContinueWatching); }, 450);
  };
  const cancelHold = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } };

  card.addEventListener("touchstart", e => startHold(e.touches[0].clientX, e.touches[0].clientY), { passive: true });
  card.addEventListener("touchmove", e => {
    if (Math.abs(e.touches[0].clientX - startX) > 10 || Math.abs(e.touches[0].clientY - startY) > 10) cancelHold();
  }, { passive: true });
  card.addEventListener("touchend", cancelHold);
  card.addEventListener("touchcancel", cancelHold);
  card.addEventListener("mousedown", e => startHold(e.clientX, e.clientY));
  card.addEventListener("mouseup", cancelHold);
  card.addEventListener("mouseleave", cancelHold);
  card.addEventListener("contextmenu", e => e.preventDefault());
  card.addEventListener("click", e => {
    if (holdTriggered) { e.preventDefault(); return; }
    if (isContinueWatching) resumeFromContinueWatching(item);
    else openDetail(item);
  });

  return card;
}

function onCwBackdropClick() {
  if (Date.now() - cwPopoverOpenedAt < 400) return;
  closeCwPopover();
}

function closeCwPopover() {
  const bd = document.getElementById("cwPopoverBackdrop");
  if (bd) bd.classList.add("hidden");
  if (cwScrollCloseHandler) {
    window.removeEventListener("scroll", cwScrollCloseHandler, true);
    cwScrollCloseHandler = null;
  }
}

function openContinueWatchingMenu(item, cardEl, isContinueWatching = false) {
  const backdrop = document.getElementById("cwPopoverBackdrop");
  const pop = document.getElementById("cwPopover");
  if (!backdrop || !pop || !cardEl) return;

  const id = item._id || item.id;
  const existing = (id && libraryMap[id]) ? libraryMap[id] : null;
  const inLib = isInLibrary(existing);
  const watched = isItemWatched(existing || item);

  closeCwPopover();
  pop.innerHTML = "";

  let actionCount = 0;
  const addAction = (label, onClick, isDanger = false) => {
    if (actionCount > 0) {
      const div = document.createElement("div");
      div.className = "cw-popover-divider";
      pop.appendChild(div);
    }
    const btn = document.createElement("button");
    btn.className = "cw-popover-item";
    if (isDanger) btn.style.color = "var(--danger)";
    btn.textContent = label;
    btn.onclick = onClick;
    pop.appendChild(btn);
    actionCount++;
  };

  const buildBaseRecord = (overrides = {}) => {
    const now = new Date().toISOString();
    return {
      _id: id,
      name: item.name || existing?.name || "",
      type: item.type || existing?.type || "movie",
      poster: item.poster || existing?.poster || "",
      posterShape: "poster",
      background: item.background || existing?.background || "",
      removed: !inLib,
      temp: !inLib,
      _ctime: existing?._ctime || now,
      _mtime: now,
      state: {
        lastWatched: now,
        timeWatched: 0,
        timeOffset: 0,
        overallTimeWatched: 0,
        timesWatched: 0,
        flaggedWatched: 0,
        duration: 0,
        video_id: id,
        watched: "",
        noNotif: false,
        ...(existing?.state || item.state || {})
      },
      ...overrides
    };
  };

  addAction("Details", () => { closeCwPopover(); openDetail(item); });

  addAction(inLib ? "Remove from Library" : "Add to Library", async () => {
    closeCwPopover();
    if (!id) return;
    const updated = buildBaseRecord(inLib
      ? { removed: true, temp: Boolean(existing?.state?.timeOffset > 0) }
      : { removed: false, temp: false }
    );
    if (!authKey && updated.removed && !updated.temp) {
      delete libraryMap[id];
    } else {
      libraryMap[id] = updated;
    }
    if (currentDetailMeta && currentDetailMeta._id === id) updateDetailLibIcon();
    if (activeTab === "library") renderLibraryTab();
    showToast(inLib ? "Removed from Library" : "Added to Library");
    if (!authKey) {
      saveLocalLibraryMap();
      renderContinueWatchingFromLibrary();
    } else {
      stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updated] }).catch(() => {});
    }
  }, inLib);

  addAction(watched ? "Mark as Unwatched" : "Mark as Watched", async () => {
    closeCwPopover();
    if (!id) return;
    const base = buildBaseRecord();
    const updated = {
      ...base,
      state: {
        ...base.state,
        flaggedWatched: watched ? 0 : 1,
        timesWatched: watched ? 0 : Math.max(1, base.state.timesWatched || 0),
        timeOffset: 0
      }
    };
    libraryMap[id] = updated;
    const badge = cardEl.querySelector(".watched-badge");
    if (watched && badge) {
      badge.remove();
    } else if (!watched && !badge) {
      const b = document.createElement("div");
      b.className = "watched-badge";
      b.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
      cardEl.appendChild(b);
    }
    if (activeTab === "library") renderLibraryTab();
    renderContinueWatchingFromLibrary();
    showToast(watched ? "Marked as Unwatched" : "Marked as Watched");
    if (!authKey) saveLocalLibraryMap();
    else stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updated] }).catch(() => {});
  });

  if (isContinueWatching) {
    addAction("Dismiss", async () => {
      closeCwPopover();
      const base = buildBaseRecord();
      const updated = {
        ...base,
        temp: false,
        state: { ...base.state, timeOffset: 0, video_id: "" }
      };
      libraryMap[id] = updated;
      if (cardEl) cardEl.remove();
      const rail = document.getElementById("cwRail");
      if (rail && !rail.children.length) document.getElementById("cwSection").classList.add("hidden");
      showToast("Dismissed from Continue Watching");
      if (!authKey) saveLocalLibraryMap();
      else stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updated] }).catch(() => {});
    });
  }

  const rect = cardEl.getBoundingClientRect();
  const popW = 192;
  const popH = actionCount * 46 + 10;
  const pad = 12;
  let left = rect.left + (rect.width / 2) - (popW / 2);
  left = Math.max(pad, Math.min(window.innerWidth - popW - pad, left));

  let top = rect.bottom + 8;
  if (top + popH > window.innerHeight - 90) {
    top = Math.max(pad, rect.top - popH - 8);
  }

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  cwPopoverOpenedAt = Date.now();
  backdrop.classList.remove("hidden");

  cwScrollCloseHandler = () => {
    if (Date.now() - cwPopoverOpenedAt < 400) return;
    closeCwPopover();
  };
  window.addEventListener("scroll", cwScrollCloseHandler, { capture: true, passive: true });
}

function renderPosterRail(railId, sectionId, items, isCW) {
  const sec = document.getElementById(sectionId);
  const rail = document.getElementById(railId);
  if (!items.length) {
    sec.classList.add("hidden");
    delete rail.dataset.sig;
    rail.innerHTML = "";
    return;
  }
  const sig = getPosterRailSignature(items, isCW);
  sec.classList.remove("hidden");
  if (rail.dataset.sig === sig && rail.children.length === items.length) return;
  rail.dataset.sig = sig;
  rail.innerHTML = "";
  items.forEach(item => rail.appendChild(createPosterCard(item, isCW)));
}

// --- Upgraded Library Tab ---
function setLibraryType(type) {
  libraryTypeFilter = type;
  renderLibraryTab();
}

function setLibrarySort(mode) {
  librarySortMode = mode;
  const map = { lastWatched: "libSortLast", watched: "libSortWatched", unwatched: "libSortUnwatched", az: "libSortAZ" };
  Object.entries(map).forEach(([k, id]) => document.getElementById(id).classList.toggle("active", k === mode));
  renderLibraryTab();
}

function renderLibraryTab() {
  const grid = document.getElementById("libraryGrid");
  let items = Object.values(libraryMap).filter(isInLibrary);

  if (libraryTypeFilter !== "all") {
    items = items.filter(i => i.type === libraryTypeFilter);
  }

  if (librarySortMode === "watched") {
    items = items.filter(isItemWatched).sort((a, b) => new Date(b.state?.lastWatched || b._mtime || 0) - new Date(a.state?.lastWatched || a._mtime || 0));
  } else if (librarySortMode === "unwatched") {
    items = items.filter(i => !isItemWatched(i)).sort((a, b) => new Date(b._mtime || 0) - new Date(a._mtime || 0));
  } else if (librarySortMode === "az") {
    items.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  } else {
    items.sort((a, b) => new Date(b.state?.lastWatched || b._mtime || 0) - new Date(a.state?.lastWatched || a._mtime || 0));
  }

  grid.innerHTML = "";
  if (!items.length) {
    grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1; padding:0;">No matching titles in your library.</div>`;
    return;
  }

  items.forEach(item => {
    grid.appendChild(createPosterCard(item, false, true));
  });
}

function openLibraryItemMenu(item) {
  const watched = isItemWatched(item);
  openSheet(item.name || "Library Item", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = "";

  const addOpt = (label, onClick, isDanger = false) => {
    const btn = document.createElement("button");
    btn.className = "sheet-option";
    btn.innerHTML = `<div class="sheet-option-main" style="${isDanger ? "color:var(--danger);" : ""}">${label}</div>`;
    btn.onclick = onClick;
    body.appendChild(btn);
  };

  addOpt("Open Details", () => { closeSheet(); openDetail(item); });
  addOpt(watched ? "Mark as Unwatched" : "Mark as Watched", async () => {
    closeSheet();
    const now = new Date().toISOString();
    const updated = {
      ...item,
      _mtime: now,
      state: {
        ...(item.state || {}),
        flaggedWatched: watched ? 0 : 1,
        timesWatched: watched ? 0 : Math.max(1, item.state?.timesWatched || 0),
        timeOffset: 0
      }
    };
    libraryMap[item._id] = updated;
    renderLibraryTab();
    if (!authKey) { saveLocalLibraryMap(); renderContinueWatchingFromLibrary(); }
    else stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updated] }).catch(() => {});
  });
  addOpt("Remove from Library", async () => {
    closeSheet();
    const updated = { ...item, removed: true, temp: Boolean(item?.state?.timeOffset > 0), _mtime: new Date().toISOString() };
    if (!authKey) {
      delete libraryMap[item._id];
      saveLocalLibraryMap();
      renderContinueWatchingFromLibrary();
    } else {
      libraryMap[item._id] = updated;
    }
    renderLibraryTab();
    if (authKey) stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updated] }).catch(() => {});
  }, true);
}

// --- Live Tab (Multi-Addon Organized TV & Sports) ---
function detectLiveCategory(item, catalogName = "", catalogTitle = "") {
  const text = `${item.name || ""} ${(item.genres || []).join(" ")} ${item.description || ""} ${catalogTitle}`.toLowerCase();
  if (/\btennis\b|\batp\b|\bwta\b|wimbledon|roland garros|us open tennis|australian open/i.test(text)) return "Tennis";
  if (/\bnfl\b|\bncaaf\b|\bcfl\b|american football|college football|redzone|super bowl|\bfootball\b/i.test(text) && !/soccer|premier league|champions league|la liga|serie a|bundesliga|uefa|fifa/i.test(text)) return "Football";
  if (/soccer|premier league|champions league|europa league|\bmls\b|la liga|serie a|bundesliga|ligue 1|\bfifa\b|\buefa\b|world cup|fa cup|carabao|espn fc/i.test(text)) return "Soccer";
  if (/\bnba\b|\bwnba\b|\bncaab\b|march madness|euroleague|basketball/i.test(text)) return "Basketball";
  if (/\bmlb\b|baseball|world series|ncaa baseball/i.test(text)) return "Baseball";
  if (/\bnhl\b|hockey|stanley cup|\bahl\b|\bkhl\b/i.test(text)) return "Hockey";
  if (/\bgolf\b|\bpga\b|\bliv golf\b|masters|ryder cup|\blpga\b/i.test(text)) return "Golf";
  if (/\bufc\b|\bmma\b|boxing|\bwwe\b|\baew\b|bellator|\bpfl\b|fight night|combat/i.test(text)) return "Combat";
  if (/\bf1\b|formula\s*1|nascar|motogp|indycar|racing|motorsport|grand prix/i.test(text)) return "Motorsports";
  if (/\brugby\b|six nations|nrl/i.test(text)) return "Rugby";
  if (/\bcricket\b|\bipl\b|ashes|t20/i.test(text)) return "Cricket";
  if (/volleyball|lacrosse|cycling|olympics|athletics|darts|snooker|billiards/i.test(text)) return "Other Sports";

  // Preserve item's own genre tag or catalog name for TV channels (e.g. News, Entertainment, Kids)
  const rawGenre = (item.genres || []).find(g => g && g.trim().length > 1 && g.trim().length < 26 && !/^all$/i.test(g.trim()));
  if (rawGenre) {
    const clean = rawGenre.trim();
    return clean.charAt(0).toUpperCase() + clean.slice(1);
  }
  const cleanCat = String(catalogName || "").replace(/\s*-\s*live$/i, "").trim();
  if (cleanCat && cleanCat.length < 28 && !/^(tv|channels?|live|all|top|default)$/i.test(cleanCat)) {
    return cleanCat.charAt(0).toUpperCase() + cleanCat.slice(1);
  }
  return "Live TV";
}

async function ensureCustomAddonManifestsSynced() {
  const list = loadCustomAddonStore();
  if (!list.length) return;
  let changed = false;
  await Promise.all(list.map(async addon => {
    if (Array.isArray(addon.catalogs) && typeof addon.hasSubs === "boolean") return;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      const res = await proxiedFetch(addon.manifestUrl || `${addon.baseUrl}/manifest.json`, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) return;
      const manifest = await res.json();
      if (manifest?.name) addon.name = String(manifest.name).trim();
      const resources = manifest?.resources || [];
      addon.hasStream = resources.some(r => r === "stream" || r?.name === "stream");
      addon.hasSubs = resources.some(r => r === "subtitles" || r?.name === "subtitles");
      const streamRes = resources.find(r => typeof r === "object" && r?.name === "stream");
      const mTypes = streamRes?.types || manifest?.types;
      const mPrefixes = streamRes?.idPrefixes || manifest?.idPrefixes;
      if (Array.isArray(mTypes) && mTypes.length) addon.types = mTypes;
      if (Array.isArray(mPrefixes) && mPrefixes.length) addon.idPrefixes = mPrefixes;
      addon.catalogs = (manifest?.catalogs || []).map(c => ({
        id: c.id,
        type: c.type,
        name: c.name || "",
        ...(Array.isArray(c.genres) ? { genres: c.genres.slice(0, 60) } : {}),
        ...(Array.isArray(c.extraSupported) ? { extraSupported: c.extraSupported.slice(0, 10) } : {}),
        ...(Array.isArray(c.extraRequired) ? { extraRequired: c.extraRequired.slice(0, 10) } : {}),
        extra: Array.isArray(c.extra) ? c.extra.map(ex => ({
          name: ex.name,
          isRequired: Boolean(ex.isRequired),
          ...(Array.isArray(ex.options) ? { options: ex.options.slice(0, 60) } : {})
        })) : []
      }));
      changed = true;
    } catch (e) {}
  }));
  if (changed) saveCustomAddonStore(list);
}

function setLiveSourceFilter(sourceVal) {
  activeLiveSource = sourceVal || "all";
  activeSportFilter = "All";
  liveRenderLimit = 80;
  rebuildLiveCategoryPills();
  renderLiveGrid();
}

function resetLivePaginationAndRender() {
  liveRenderLimit = 80;
  renderLiveGrid();
}

function showMoreLiveChannels() {
  liveRenderLimit += 80;
  renderLiveGrid();
}

function rebuildLiveCategoryPills() {
  const pillsWrap = document.getElementById("liveCategoryPills");
  if (!pillsWrap) return;
  const scoped = activeLiveSource === "all"
    ? liveItemsCache
    : liveItemsCache.filter(i => i.sourceAddon === activeLiveSource);

  const preferredOrder = ["All", "Football", "Basketball", "Baseball", "Hockey", "Soccer", "Tennis", "Golf", "Combat", "Motorsports", "Rugby", "Cricket", "Other Sports", "Live TV"];
  const present = new Set(scoped.map(i => i.sport));
  const dynamicExtras = Array.from(present).filter(s => !preferredOrder.includes(s)).sort();
  const availableCats = [...preferredOrder.filter(s => s === "All" || present.has(s)), ...dynamicExtras];

  if (!availableCats.includes(activeSportFilter)) activeSportFilter = "All";
  pillsWrap.innerHTML = "";
  availableCats.forEach(cat => {
    const btn = document.createElement("button");
    btn.className = `pill-tab ${cat === activeSportFilter ? "active" : ""}`;
    btn.textContent = cat;
    btn.onclick = () => {
      activeSportFilter = cat;
      liveRenderLimit = 80;
      pillsWrap.querySelectorAll(".pill-tab").forEach(b => b.classList.toggle("active", b.textContent === cat));
      renderLiveGrid();
    };
    pillsWrap.appendChild(btn);
  });
}

async function loadLiveTab() {
  const grid = document.getElementById("liveGrid");
  const pillsWrap = document.getElementById("liveCategoryPills");
  const sourceSelect = document.getElementById("liveSourceSelect");
  const searchWrap = document.getElementById("liveSearchWrap");
  const loadMoreWrap = document.getElementById("liveLoadMoreWrap");
  document.getElementById("liveCount").textContent = "";
  if (loadMoreWrap) loadMoreWrap.classList.add("hidden");
  if (searchWrap) searchWrap.classList.add("hidden");
  if (sourceSelect) sourceSelect.classList.add("hidden");
  if (pillsWrap) pillsWrap.innerHTML = "";

  if (!navigator.onLine) {
    grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1; padding:0;">Offline Mode — Live TV requires an internet connection.</div>`;
    return;
  }
  liveLoaded = true;
  grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1; padding:0;">Loading live channels from your add-ons...</div>`;

  await ensureCustomAddonManifestsSynced();
  const combinedLiveDefs = liveCatalogDefs.slice();
  mergeCustomAddonCatalogDefs([], combinedLiveDefs);

  if (!combinedLiveDefs.length) {
    grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1; padding:0;">No Live TV / Sports add-ons found. Add one to your Stremio account or under Settings → Add-ons &amp; Network.</div>`;
    return;
  }

  const defsToFetch = combinedLiveDefs.slice(0, 30);
  const reqs = defsToFetch.map(def => {
    const url = def.genre
      ? `${def.baseUrl}/catalog/${def.type}/${def.id}/genre=${encodeURIComponent(def.genre)}.json`
      : `${def.baseUrl}/catalog/${def.type}/${def.id}.json`;
    return proxiedFetch(url)
      .then(r => r.json())
      .then(d => (d.metas || []).map(m => ({
        _id: m.id,
        name: m.name || "Live Channel",
        type: m.type || def.type,
        poster: m.poster || m.logo || m.background || "",
        background: m.background || m.poster || "",
        sport: detectLiveCategory(m, def.catalogName || "", def.title),
        sourceAddon: def.addonName || "Live",
        sourceBaseUrl: def.baseUrl
      })))
      .catch(() => []);
  });

  const all = (await Promise.all(reqs)).flat();
  const seen = new Set();
  liveItemsCache = all.filter(item => {
    const key = `${item.sourceBaseUrl}|${item._id}`;
    if (!item._id || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (!liveItemsCache.length) {
    const hasProxy = Boolean((localStorage.getItem("alder_proxy") || DEFAULT_PROXY || "").trim());
    grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1; padding:0;">Found ${defsToFetch.length} live catalog${defsToFetch.length === 1 ? "" : "s"}, but 0 channels loaded.${hasProxy ? "" : " Some Live TV add-ons require a proxy URL under Settings → Add-ons &amp; Network."}</div>`;
    return;
  }

  const sources = Array.from(new Set(liveItemsCache.map(i => i.sourceAddon).filter(Boolean)));
  activeLiveSource = "all";
  activeSportFilter = "All";
  liveRenderLimit = 80;

  if (sourceSelect) {
    if (sources.length > 1) {
      sourceSelect.innerHTML = `<option value="all">All Sources (${sources.length})</option>` +
        sources.map(s => `<option value="${escHtml(s)}">${escHtml(s)}</option>`).join("");
      sourceSelect.value = "all";
      sourceSelect.classList.remove("hidden");
    } else {
      sourceSelect.classList.add("hidden");
    }
  }

  if (searchWrap) {
    const searchIn = document.getElementById("liveSearchInput");
    if (searchIn) searchIn.value = "";
    searchWrap.classList.toggle("hidden", liveItemsCache.length < 10);
  }

  rebuildLiveCategoryPills();
  renderLiveGrid();
}

function renderLiveGrid() {
  const grid = document.getElementById("liveGrid");
  const loadMoreWrap = document.getElementById("liveLoadMoreWrap");
  const q = (document.getElementById("liveSearchInput")?.value || "").trim().toLowerCase();

  const filtered = liveItemsCache.filter(i => {
    if (activeLiveSource !== "all" && i.sourceAddon !== activeLiveSource) return false;
    if (activeSportFilter !== "All" && i.sport !== activeSportFilter) return false;
    if (q && !`${i.name} ${i.sport} ${i.sourceAddon}`.toLowerCase().includes(q)) return false;
    return true;
  });

  document.getElementById("liveCount").textContent = `${filtered.length} live`;
  grid.innerHTML = "";
  if (!filtered.length) {
    if (loadMoreWrap) loadMoreWrap.classList.add("hidden");
    grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1; padding:0;">No live channels match this filter.</div>`;
    return;
  }

  const showSourceTag = activeLiveSource === "all" && new Set(liveItemsCache.map(i => i.sourceAddon)).size > 1;
  const visible = filtered.slice(0, liveRenderLimit);
  visible.forEach(ch => {
    const card = document.createElement("div");
    card.className = "live-card";
    const subText = showSourceTag ? `${ch.sport} • ${ch.sourceAddon}` : ch.sport;
    card.innerHTML = `
      <div class="live-thumb-wrap">
        <span class="live-badge">LIVE</span>
        ${ch.poster ? `<img src="${escHtml(ch.poster)}" alt="${escHtml(ch.name)}" loading="lazy" decoding="async" />` : `<span style="color:var(--muted); font-size:0.8rem;">Live Feed</span>`}
      </div>
      <div class="live-meta">
        <div class="live-name">${escHtml(ch.name)}</div>
        <div class="live-sport">${escHtml(subText)}</div>
      </div>
    `;
    card.onclick = () => startPlayback(ch, ch.type, ch._id, ch.name, 0, ch.background, true);
    grid.appendChild(card);
  });

  if (loadMoreWrap) {
    const remaining = filtered.length - visible.length;
    loadMoreWrap.classList.toggle("hidden", remaining <= 0);
    const btn = document.getElementById("liveLoadMoreBtn");
    if (btn && remaining > 0) btn.textContent = `Show More (${remaining} remaining)`;
  }
}

// --- Discover & Search ---
let discoverSkip = 0;
let discoverSeenIds = new Set();
let discoverOverflow = [];
let discoverLoading = false;
let discoverReqToken = 0;

function getDefaultDiscoverCatalogDefs() {
  const defaultGenres = ["Action", "Adventure", "Animation", "Comedy", "Crime", "Drama", "Fantasy", "Horror", "Mystery", "Romance", "Sci-Fi", "Thriller"];
  return [
    { key: `${CINEMETA}|movie|top`, addonName: "Cinemeta", baseUrl: CINEMETA, type: "movie", id: "top", name: "Popular", genres: defaultGenres, genreRequired: false, hasSkip: true },
    { key: `${CINEMETA}|movie|imdbRating`, addonName: "Cinemeta", baseUrl: CINEMETA, type: "movie", id: "imdbRating", name: "Top Rated", genres: defaultGenres, genreRequired: false, hasSkip: true },
    { key: `${CINEMETA}|series|top`, addonName: "Cinemeta", baseUrl: CINEMETA, type: "series", id: "top", name: "Popular", genres: defaultGenres, genreRequired: false, hasSkip: true },
    { key: `${CINEMETA}|series|imdbRating`, addonName: "Cinemeta", baseUrl: CINEMETA, type: "series", id: "imdbRating", name: "Top Rated", genres: defaultGenres, genreRequired: false, hasSkip: true }
  ];
}

function getEffectiveDiscoverCatalogs() {
  return discoverCatalogDefs.length ? discoverCatalogDefs : getDefaultDiscoverCatalogDefs();
}

function formatDiscoverTypeLabel(t) {
  const clean = String(t || "").trim();
  if (!clean) return "Other";
  if (clean.toLowerCase() === "movie") return "Movie";
  if (clean.toLowerCase() === "series") return "Series";
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function refreshDiscoverControls(preserveSelection = true) {
  const typeSel = document.getElementById("discType");
  if (!typeSel) return;
  const catalogs = getEffectiveDiscoverCatalogs();
  const prevType = preserveSelection ? typeSel.value : "";

  const typeSet = new Set();
  catalogs.forEach(c => { if (c?.type) typeSet.add(c.type); });
  const orderedTypes = [];
  if (typeSet.has("movie")) orderedTypes.push("movie");
  if (typeSet.has("series")) orderedTypes.push("series");
  Array.from(typeSet).forEach(t => { if (!orderedTypes.includes(t)) orderedTypes.push(t); });
  if (!orderedTypes.length) orderedTypes.push("movie", "series");

  typeSel.innerHTML = "";
  orderedTypes.forEach(t => {
    const opt = document.createElement("option");
    opt.value = t;
    opt.textContent = formatDiscoverTypeLabel(t);
    typeSel.appendChild(opt);
  });
  if (prevType && orderedTypes.includes(prevType)) {
    typeSel.value = prevType;
  }

  discoverControlsReady = true;
  populateDiscoverCatalogDropdown(preserveSelection);
}

function cleanDiscoverCatalogLabel(rawName, selectedType) {
  let label = String(rawName || "").trim();
  if (!label) return "";
  const stripped = selectedType === "movie"
    ? label.replace(/\s*[-–·]?\s*\b(movies?|films?)\b$/i, "").trim()
    : selectedType === "series"
      ? label.replace(/\s*[-–·]?\s*\b(tv\s+shows?|series|shows?)\b$/i, "").trim()
      : label;
  return stripped.length >= 2 ? stripped : label;
}

function populateDiscoverCatalogDropdown(preserveSelection = true) {
  const typeSel = document.getElementById("discType");
  const sortSel = document.getElementById("discSort");
  if (!typeSel || !sortSel) return;

  const selectedType = typeSel.value || "movie";
  const prevKey = preserveSelection ? sortSel.value : "";
  const catalogs = getEffectiveDiscoverCatalogs().filter(c => c.type === selectedType);

  const groupOrder = [];
  const groups = new Map();
  catalogs.forEach(c => {
    const isCinemeta = c.baseUrl === CINEMETA || /^cinemeta$/i.test(c.addonName || "");
    const groupName = isCinemeta ? "Cinemeta" : (c.addonName || "Other");
    if (!groups.has(groupName)) {
      groups.set(groupName, []);
      if (isCinemeta) groupOrder.unshift(groupName);
      else groupOrder.push(groupName);
    }
    groups.get(groupName).push(c);
  });

  sortSel.innerHTML = "";
  const useOptgroups = groupOrder.length > 1;
  groupOrder.forEach(groupName => {
    const container = useOptgroups ? document.createElement("optgroup") : sortSel;
    if (useOptgroups) container.label = groupName;
    groups.get(groupName).forEach(c => {
      const opt = document.createElement("option");
      opt.value = c.key;
      opt.textContent = cleanDiscoverCatalogLabel(c.name || c.id, selectedType) || (c.name || c.id);
      container.appendChild(opt);
    });
    if (useOptgroups) sortSel.appendChild(container);
  });

  if (prevKey && catalogs.some(c => c.key === prevKey)) {
    sortSel.value = prevKey;
  }

  populateDiscoverGenreDropdown(preserveSelection);
}

function populateDiscoverGenreDropdown(preserveSelection = true) {
  const sortSel = document.getElementById("discSort");
  const genreSel = document.getElementById("discGenre");
  if (!sortSel || !genreSel) return;

  const prevGenre = preserveSelection ? genreSel.value : "";
  const activeCat = getEffectiveDiscoverCatalogs().find(c => c.key === sortSel.value);
  const genres = Array.isArray(activeCat?.genres) ? activeCat.genres : [];

  if (!genres.length) {
    genreSel.innerHTML = "";
    genreSel.classList.add("hidden");
    return;
  }

  genreSel.innerHTML = "";
  if (!activeCat.genreRequired) {
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = "All";
    genreSel.appendChild(allOpt);
  }
  genres.forEach(g => {
    const opt = document.createElement("option");
    opt.value = g;
    opt.textContent = g;
    genreSel.appendChild(opt);
  });

  if (prevGenre && genres.includes(prevGenre)) {
    genreSel.value = prevGenre;
  } else if (activeCat.genreRequired) {
    genreSel.value = genres[0];
  } else {
    genreSel.value = "";
  }
  genreSel.classList.remove("hidden");
}

function onDiscoverTypeChange() {
  populateDiscoverCatalogDropdown(false);
  loadDiscover(false);
}

function onDiscoverCatalogChange() {
  populateDiscoverGenreDropdown(false);
  loadDiscover(false);
}

async function loadDiscover(append = false) {
  const grid = document.getElementById("discoverGrid");
  const wrap = document.getElementById("discoverLoadMoreWrap");
  const btn = document.getElementById("discoverLoadMoreBtn");
  if (!discoverControlsReady || !document.getElementById("discSort").options.length) {
    refreshDiscoverControls(true);
  }
  if (!navigator.onLine) {
    if (!append) {
      grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">Offline Mode — Discover requires an internet connection.</div>`;
      if (wrap) wrap.classList.add("hidden");
    } else {
      showToast("Offline Mode — Connect to load more.");
    }
    return;
  }
  if (append && discoverLoading) return;
  discoverLoaded = true;
  discoverLoading = true;
  const myToken = append ? discoverReqToken : ++discoverReqToken;

  const type = document.getElementById("discType").value || "movie";
  const catKey = document.getElementById("discSort").value;
  const genreSel = document.getElementById("discGenre");
  const genre = (!genreSel || genreSel.classList.contains("hidden")) ? "" : genreSel.value;

  const allCats = getEffectiveDiscoverCatalogs();
  const cat = allCats.find(c => c.key === catKey) || allCats.find(c => c.type === type) || allCats[0];
  if (!cat) {
    discoverLoading = false;
    grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">No catalogs available.</div>`;
    if (wrap) wrap.classList.add("hidden");
    return;
  }

  if (!append) {
    discoverSkip = 0;
    discoverSeenIds = new Set();
    discoverOverflow = [];
    let skel = "";
    for (let i = 0; i < 9; i++) skel += `<div class="poster-card skeleton-card"></div>`;
    grid.innerHTML = skel;
    if (wrap) wrap.classList.add("hidden");
  } else if (btn) {
    btn.disabled = true;
    btn.textContent = "Loading...";
  }

  const extraParts = [];
  if (genre) extraParts.push(`genre=${encodeURIComponent(genre)}`);
  if (discoverSkip > 0) extraParts.push(`skip=${discoverSkip}`);
  const extraPath = extraParts.length ? `/${extraParts.join("&")}` : "";
  const url = `${cat.baseUrl}/catalog/${encodeURIComponent(cat.type)}/${encodeURIComponent(cat.id)}${extraPath}.json`;

  try {
    const res = await proxiedFetch(url);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (myToken !== discoverReqToken) return;
    const rawMetas = data.metas || [];
    if (!append) grid.innerHTML = "";
    const freshItems = [];
    rawMetas.forEach(m => {
      const mid = m.id || m._id;
      if (!mid || discoverSeenIds.has(mid) || !m.poster) return;
      discoverSeenIds.add(mid);
      freshItems.push({ _id: mid, name: m.name, type: m.type || cat.type || type, poster: m.poster, background: m.background });
    });
    discoverSkip += rawMetas.length;
    const hasMore = Boolean(cat.hasSkip) && freshItems.length > 0 && rawMetas.length >= 15;
    const pool = discoverOverflow.concat(freshItems);
    const cols = getPosterGridCols(grid);
    const renderCount = (hasMore && pool.length >= cols)
      ? Math.floor(pool.length / cols) * cols
      : pool.length;
    const toRender = pool.slice(0, renderCount);
    discoverOverflow = hasMore ? pool.slice(renderCount) : [];
    toRender.forEach(item => {
      grid.appendChild(createPosterCard(item, false));
    });
    if (!append && toRender.length === 0) {
      grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">No titles found.</div>`;
    }
    if (wrap) wrap.classList.toggle("hidden", !hasMore);
    if (btn) { btn.disabled = false; btn.textContent = "Load More"; }
  } catch (e) {
    if (myToken !== discoverReqToken) return;
    if (!append) {
      grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">Failed to load catalog.</div>`;
      if (wrap) wrap.classList.add("hidden");
    } else if (btn) {
      btn.disabled = false;
      btn.textContent = "Try Again";
    }
  } finally {
    if (myToken === discoverReqToken) discoverLoading = false;
  }
}

let searchOverlayReady = false;

function initSearchOverlay() {
  if (searchOverlayReady) return;
  const searchView = document.getElementById("searchView");
  const topInput = document.getElementById("globalSearch");
  const topPill = topInput?.closest(".search-pill");
  if (!searchView || !topInput || !topPill) return;
  searchOverlayReady = true;

  // Turn the top bar search pill into a non-focusing trigger so tapping it never shifts iOS viewport
  topInput.readOnly = true;
  topInput.tabIndex = -1;
  topInput.setAttribute("inputmode", "none");
  topInput.setAttribute("aria-hidden", "true");

  const openTrigger = e => {
    if (e.target.closest("#clearSearchBtn")) return;
    e.preventDefault();
    openSearchOverlay();
  };
  topPill.addEventListener("click", openTrigger);

  // Build fixed Search Overlay header inside #searchView
  if (!document.getElementById("searchOverlayHeader")) {
    const hdr = document.createElement("div");
    hdr.id = "searchOverlayHeader";
    hdr.className = "search-overlay-header";
    hdr.innerHTML = `
      <form id="searchOverlayForm" class="search-overlay-form" action="javascript:void(0)">
        <div class="search-pill search-overlay-pill">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          <input id="overlaySearchInput" type="search" placeholder="${escHtml(topInput.placeholder || "Search movies & shows...")}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" />
          <button id="overlayClearSearchBtn" type="button" class="clear-search hidden" aria-label="Clear search">✕</button>
        </div>
      </form>
      <button id="searchCancelBtn" type="button" class="search-cancel-btn">Cancel</button>
    `;
    searchView.insertBefore(hdr, searchView.firstChild);

    const overlayIn = hdr.querySelector("#overlaySearchInput");
    const overlayClear = hdr.querySelector("#overlayClearSearchBtn");
    const overlayForm = hdr.querySelector("#searchOverlayForm");
    const cancelBtn = hdr.querySelector("#searchCancelBtn");

    overlayIn.addEventListener("input", handleSearchInput);
    overlayIn.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        e.preventDefault();
        runSearch();
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeSearchOverlay(true);
      }
    });
    overlayForm.addEventListener("submit", e => {
      e.preventDefault();
      runSearch();
    });
    overlayClear.addEventListener("click", () => {
      overlayIn.value = "";
      topInput.value = "";
      overlayClear.classList.add("hidden");
      document.getElementById("clearSearchBtn")?.classList.add("hidden");
      searchReqToken++;
      searchLastQuery = "";
      searchFetchedByGroup = new Map();
      searchResultsCache = { all: [], movie: [], series: [] };
      updateSearchStatusLine("");
      const grid = document.getElementById("searchGrid");
      if (grid) grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">Search movies and TV shows.</div>`;
      try { overlayIn.focus({ preventScroll: true }); } catch (err) { overlayIn.focus(); }
    });
    cancelBtn.addEventListener("click", () => closeSearchOverlay(true));
  }

  mountSearchDropdownControls();
}

function getDefaultSearchCatalogDefs() {
  return [
    { key: `${CINEMETA}|movie|top`, addonName: "Cinemeta", baseUrl: CINEMETA, type: "movie", id: "top", name: "Popular" },
    { key: `${CINEMETA}|series|top`, addonName: "Cinemeta", baseUrl: CINEMETA, type: "series", id: "top", name: "Popular" }
  ];
}

function getEffectiveSearchCatalogDefs() {
  return searchCatalogDefs.length ? searchCatalogDefs : getDefaultSearchCatalogDefs();
}

function getEffectiveSearchCatalogGroups() {
  const defs = getEffectiveSearchCatalogDefs();
  const groupMap = new Map();
  const groupOrder = [];
  const baseToGroupKeys = new Map();

  defs.forEach(def => {
    const isCinemeta = def.baseUrl === CINEMETA || /^cinemeta$/i.test(def.addonName || "");
    const rawCat = String(def.name || def.id || "").trim();
    const cleanedCat = rawCat
      .replace(/\b(movies?|films?|tv\s+shows?|series|shows?)\b/gi, "")
      .replace(/^[\s\-–·:()]+|[\s\-–·:()]+$/g, "")
      .trim();
    const normCat = cleanedCat.toLowerCase();
    const gKey = isCinemeta ? "cinemeta" : `${def.baseUrl}|${normCat || "default"}`;

    if (!groupMap.has(gKey)) {
      const entry = {
        key: gKey,
        addonName: isCinemeta ? "Cinemeta" : (def.addonName || "Add-on"),
        baseUrl: def.baseUrl,
        catLabel: cleanedCat,
        label: isCinemeta ? "Cinemeta" : (def.addonName || "Add-on"),
        isCinemeta,
        catalogs: [],
        types: new Set()
      };
      groupMap.set(gKey, entry);
      if (isCinemeta) groupOrder.unshift(gKey);
      else groupOrder.push(gKey);

      if (!baseToGroupKeys.has(def.baseUrl)) baseToGroupKeys.set(def.baseUrl, []);
      baseToGroupKeys.get(def.baseUrl).push(gKey);
    }

    const grp = groupMap.get(gKey);
    if (!grp.catalogs.some(c => c.type === def.type && c.id === def.id)) {
      grp.catalogs.push(def);
      grp.types.add(def.type);
    }
  });

  // If one add-on exposes multiple distinct search catalogs (e.g., AIOMetadata), disambiguate labels
  baseToGroupKeys.forEach(keys => {
    if (keys.length <= 1) return;
    keys.forEach(k => {
      const grp = groupMap.get(k);
      if (!grp || grp.isCinemeta) return;
      const sub = grp.catLabel || grp.catalogs[0]?.name || grp.catalogs[0]?.id || "";
      if (sub && sub.toLowerCase() !== grp.addonName.toLowerCase()) {
        grp.label = sub.toLowerCase().includes(grp.addonName.toLowerCase())
          ? sub
          : `${grp.addonName} · ${sub}`;
      }
    });
  });

  return groupOrder.map(k => groupMap.get(k)).filter(Boolean);
}

function formatSearchTypeLabel(t) {
  const clean = String(t || "").trim().toLowerCase();
  if (clean === "all") return "All Types";
  if (clean === "movie") return "Movies";
  if (clean === "series") return "Shows";
  return clean ? (clean.charAt(0).toUpperCase() + clean.slice(1)) : "Other";
}

function updateSearchStatusLine(text = "") {
  const el = document.getElementById("searchStatusLine");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("hidden", !text);
}

function mountSearchDropdownControls() {
  const searchView = document.getElementById("searchView");
  if (!searchView) return;

  const oldAllBtn = document.getElementById("searchFilterAll");
  let bar = document.getElementById("searchDropdownBar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "searchDropdownBar";
    bar.className = "stream-filter-row";
    bar.style.cssText = "padding:0 16px; margin:4px 0 12px; gap:8px; flex-wrap:nowrap;";

    const typeSel = document.createElement("select");
    typeSel.id = "searchTypeSelect";
    typeSel.className = "stream-filter-select";
    typeSel.setAttribute("aria-label", "Filter search by type");
    typeSel.style.cssText = "flex:0 0 auto; min-width:108px;";
    typeSel.onchange = () => {
      searchFilterMode = typeSel.value || "all";
      typeSel.classList.toggle("is-active", searchFilterMode !== "all");
      renderSearchGrid();
    };

    const catSel = document.createElement("select");
    catSel.id = "searchCatalogSelect";
    catSel.className = "stream-filter-select";
    catSel.setAttribute("aria-label", "Filter search by catalog");
    catSel.style.cssText = "flex:1 1 auto; min-width:0; max-width:100%;";
    catSel.onchange = () => {
      searchCatalogFilter = catSel.value || "all";
      catSel.classList.toggle("is-active", searchCatalogFilter !== "all");
      refreshSearchTypeOptions(true);
      const q = (document.getElementById("overlaySearchInput")?.value || document.getElementById("globalSearch")?.value || "").trim();
      if (q && q === searchLastQuery) {
        const groups = getEffectiveSearchCatalogGroups();
        const needed = searchCatalogFilter === "all"
          ? groups.slice(0, 12)
          : groups.filter(g => g.key === searchCatalogFilter);
        const missing = needed.some(g => !searchFetchedByGroup.has(g.key));
        if (missing) {
          runSearch(true);
          return;
        }
        renderSearchGrid();
      } else if (q) {
        runSearch();
      }
    };

    bar.appendChild(typeSel);
    bar.appendChild(catSel);

    const statusLine = document.createElement("div");
    statusLine.id = "searchStatusLine";
    statusLine.className = "hidden";
    statusLine.style.cssText = "padding:0 16px; margin:-4px 0 10px; font-size:0.74rem; color:var(--muted);";

    const legacyBar = oldAllBtn?.parentElement;
    if (legacyBar) legacyBar.classList.add("hidden");
    if (legacyBar && legacyBar.parentElement === searchView) {
      searchView.insertBefore(bar, legacyBar.nextSibling);
      searchView.insertBefore(statusLine, bar.nextSibling);
    } else {
      const grid = document.getElementById("searchGrid");
      if (grid && grid.parentElement) {
        grid.parentElement.insertBefore(bar, grid);
        grid.parentElement.insertBefore(statusLine, grid);
      } else {
        searchView.appendChild(bar);
        searchView.appendChild(statusLine);
      }
    }
  }

  refreshSearchControls(true);
}

function refreshSearchTypeOptions(preserveSelection = true) {
  const typeSel = document.getElementById("searchTypeSelect");
  if (!typeSel) return;
  const prevType = preserveSelection ? (searchFilterMode || typeSel.value || "all") : "all";
  const groups = getEffectiveSearchCatalogGroups();
  const activeGroups = searchCatalogFilter === "all"
    ? groups
    : groups.filter(g => g.key === searchCatalogFilter);

  const typeSet = new Set(["movie", "series"]);
  activeGroups.forEach(g => g.types.forEach(t => { if (t) typeSet.add(t); }));
  for (const [gKey, entry] of searchFetchedByGroup.entries()) {
    if (searchCatalogFilter !== "all" && gKey !== searchCatalogFilter) continue;
    (entry.items || []).forEach(it => { if (it?.type) typeSet.add(it.type); });
  }

  const ordered = ["all"];
  if (typeSet.has("movie")) ordered.push("movie");
  if (typeSet.has("series")) ordered.push("series");
  Array.from(typeSet).forEach(t => {
    if (t !== "movie" && t !== "series" && !ordered.includes(t)) ordered.push(t);
  });

  typeSel.innerHTML = "";
  ordered.forEach(t => {
    const opt = document.createElement("option");
    opt.value = t;
    opt.textContent = formatSearchTypeLabel(t);
    typeSel.appendChild(opt);
  });

  searchFilterMode = ordered.includes(prevType) ? prevType : "all";
  typeSel.value = searchFilterMode;
  typeSel.classList.toggle("is-active", searchFilterMode !== "all");
}

function refreshSearchControls(preserveSelection = true) {
  const catSel = document.getElementById("searchCatalogSelect");
  if (!catSel) return;
  const groups = getEffectiveSearchCatalogGroups();
  const prevCat = preserveSelection ? (searchCatalogFilter || catSel.value || "all") : "all";

  catSel.innerHTML = "";
  if (groups.length > 1) {
    const allOpt = document.createElement("option");
    allOpt.value = "all";
    allOpt.textContent = "All Catalogs";
    catSel.appendChild(allOpt);
  }
  groups.forEach(g => {
    const opt = document.createElement("option");
    opt.value = g.key;
    opt.textContent = g.label;
    catSel.appendChild(opt);
  });

  if (groups.length <= 1) {
    searchCatalogFilter = groups[0]?.key || "all";
  } else if (prevCat === "all" || groups.some(g => g.key === prevCat)) {
    searchCatalogFilter = prevCat;
  } else {
    searchCatalogFilter = "all";
  }
  catSel.classList.toggle("hidden", groups.length <= 1);
  catSel.value = searchCatalogFilter;
  catSel.classList.toggle("is-active", groups.length > 1 && searchCatalogFilter !== "all");
  refreshSearchTypeOptions(preserveSelection);
}

function openSearchOverlay() {
  initSearchOverlay();
  refreshSearchControls(true);
  const searchView = document.getElementById("searchView");
  const overlayIn = document.getElementById("overlaySearchInput");
  const topInput = document.getElementById("globalSearch");
  const overlayClear = document.getElementById("overlayClearSearchBtn");
  if (!searchView) return;

  clearTimeout(searchView._closeTimer);
  searchView.classList.remove("hidden");
  searchView.scrollTop = 0;

  if (overlayIn) {
    if (!overlayIn.value && topInput?.value) overlayIn.value = topInput.value;
    if (overlayClear) overlayClear.classList.toggle("hidden", !overlayIn.value.trim());
    if (!overlayIn.value.trim() && !searchFetchedByGroup.size) {
      updateSearchStatusLine("");
      const grid = document.getElementById("searchGrid");
      if (grid) grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">Search movies and TV shows.</div>`;
    }
  }

  void searchView.offsetWidth;
  searchView.classList.add("is-open");
  syncBodyScrollLock();

  // Focus synchronously inside tap handler so iOS keyboard opens on first tap with zero viewport jump
  if (overlayIn) {
    try { overlayIn.focus({ preventScroll: true }); }
    catch (err) { overlayIn.focus(); }
  }
}

function closeSearchOverlay(clearQuery = false) {
  const searchView = document.getElementById("searchView");
  const overlayIn = document.getElementById("overlaySearchInput");
  const topInput = document.getElementById("globalSearch");
  if (overlayIn && document.activeElement === overlayIn) {
    try { overlayIn.blur(); } catch (e) {}
  }
  if (clearQuery) {
    if (overlayIn) overlayIn.value = "";
    if (topInput) topInput.value = "";
    document.getElementById("overlayClearSearchBtn")?.classList.add("hidden");
    document.getElementById("clearSearchBtn")?.classList.add("hidden");
    searchReqToken++;
    searchLastQuery = "";
    searchFetchedByGroup = new Map();
    searchResultsCache = { all: [], movie: [], series: [] };
    updateSearchStatusLine("");
  }
  if (!searchView || searchView.classList.contains("hidden")) {
    syncBodyScrollLock();
    return;
  }
  clearTimeout(searchView._closeTimer);
  searchView.classList.remove("is-open");
  syncBodyScrollLock();
  searchView._closeTimer = setTimeout(() => {
    if (!searchView.classList.contains("is-open")) {
      searchView.classList.add("hidden");
    }
  }, 200);
}

function handleSearchInput() {
  const overlayIn = document.getElementById("overlaySearchInput");
  const topInput = document.getElementById("globalSearch");
  const val = (overlayIn ? overlayIn.value : (topInput?.value || "")).trim();
  if (overlayIn && topInput) topInput.value = overlayIn.value;
  document.getElementById("overlayClearSearchBtn")?.classList.toggle("hidden", !val);
  document.getElementById("clearSearchBtn")?.classList.toggle("hidden", !val);
  if (!val) {
    searchReqToken++;
    searchLastQuery = "";
    searchFetchedByGroup = new Map();
    searchResultsCache = { all: [], movie: [], series: [] };
    updateSearchStatusLine("");
    const grid = document.getElementById("searchGrid");
    if (grid) grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">Search movies and TV shows.</div>`;
  }
}

function clearSearch() {
  closeSearchOverlay(true);
}

function setSearchFilter(mode) {
  searchFilterMode = mode || "all";
  const typeSel = document.getElementById("searchTypeSelect");
  if (typeSel) {
    typeSel.value = searchFilterMode;
    typeSel.classList.toggle("is-active", searchFilterMode !== "all");
  }
  renderSearchGrid();
}

function renderSearchGrid() {
  const grid = document.getElementById("searchGrid");
  if (!grid) return;

  const groups = getEffectiveSearchCatalogGroups();
  const activeGroups = searchCatalogFilter === "all"
    ? groups
    : groups.filter(g => g.key === searchCatalogFilter);

  const anyLoading = activeGroups.some(g => searchFetchedByGroup.get(g.key)?.status === "loading");
  const collected = [];
  const seenIds = new Set();

  if (searchCatalogFilter !== "all" && activeGroups.length === 1) {
    const entry = searchFetchedByGroup.get(activeGroups[0].key);
    const items = entry?.items || [];
    for (const x of items) {
      if (searchFilterMode !== "all" && x.type !== searchFilterMode) continue;
      if (seenIds.has(x.id)) continue;
      seenIds.add(x.id);
      collected.push(x);
    }
  } else {
    const merged = [];
    activeGroups.forEach(g => {
      const entry = searchFetchedByGroup.get(g.key);
      if (!entry?.items?.length) return;
      entry.items.forEach(x => {
        if (searchFilterMode !== "all" && x.type !== searchFilterMode) return;
        merged.push(x);
      });
    });
    merged.sort((a, b) => (b._searchScore || 0) - (a._searchScore || 0));
    for (const x of merged) {
      if (seenIds.has(x.id)) continue;
      seenIds.add(x.id);
      collected.push(x);
      if (collected.length >= 60) break;
    }
  }

  searchResultsCache[searchFilterMode] = collected;
  grid.innerHTML = "";
  if (!collected.length) {
    grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">${anyLoading ? "Searching..." : "No results found."}</div>`;
    return;
  }
  collected.forEach(x => {
    grid.appendChild(createPosterCard({ _id: x.id, name: x.name, type: x.type, poster: x.poster, background: x.background }, false));
  });
}

async function runSearch(incrementalForMissing = false) {
  const overlayIn = document.getElementById("overlaySearchInput");
  const topInput = document.getElementById("globalSearch");
  const q = (overlayIn ? overlayIn.value : (topInput?.value || "")).trim();
  if (!q) return;
  if (topInput) topInput.value = q;
  if (!navigator.onLine) {
    showToast("Offline Mode — Search requires an internet connection.");
    return;
  }
  const searchView = document.getElementById("searchView");
  if (searchView && searchView.classList.contains("hidden")) {
    openSearchOverlay();
  }
  if (overlayIn && !incrementalForMissing) {
    try { overlayIn.blur(); } catch (e) {}
  }
  if (searchView && !incrementalForMissing) searchView.scrollTop = 0;

  const isSameQuery = incrementalForMissing && q === searchLastQuery;
  const myToken = ++searchReqToken;
  searchLastQuery = q;
  if (!isSameQuery) {
    searchFetchedByGroup = new Map();
    searchResultsCache = { all: [], movie: [], series: [] };
  }

  const allGroups = getEffectiveSearchCatalogGroups();
  const targetGroups = (searchCatalogFilter === "all"
    ? allGroups.slice(0, 12)
    : allGroups.filter(g => g.key === searchCatalogFilter)
  ).filter(g => !isSameQuery || !searchFetchedByGroup.has(g.key));

  if (!targetGroups.length) {
    renderSearchGrid();
    return;
  }

  targetGroups.forEach(g => searchFetchedByGroup.set(g.key, { items: [], status: "loading" }));
  if (!isSameQuery) {
    const grid = document.getElementById("searchGrid");
    if (grid) grid.innerHTML = `<div class="empty-msg" style="grid-column:1/-1;">Searching...</div>`;
  } else {
    renderSearchGrid();
  }

  const norm = str => String(str || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const nq = norm(q);
  const qTokens = q.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 2);
  const scoreMetas = (arr, fallbackType, isCinemeta) => (arr || [])
    .filter(x => x && (x.id || x._id) && x.poster && /^https?:\/\//i.test(x.poster))
    .map((x, idx) => {
      const mid = x.id || x._id;
      const nx = norm(x.name);
      const lx = String(x.name || "").toLowerCase();
      let score = Math.max(0, 24 - idx * 2);
      if (nq && nx === nq) {
        score += 65;
      } else if (nq && nx.startsWith(nq)) {
        score += 38;
      } else if (nq && nx.includes(nq)) {
        score += 26;
      } else if (qTokens.length) {
        let matched = 0;
        for (let ti = 0; ti < qTokens.length; ti++) {
          if (lx.includes(qTokens[ti])) matched++;
        }
        if (matched === qTokens.length) score += 22;
        else if (matched > 0) score += Math.round((matched / qTokens.length) * 14);
        else score -= 35;
      }
      const rating = parseFloat(x.imdbRating);
      if (Number.isFinite(rating) && rating > 0) score += rating * 3;
      if (x.releaseInfo) score += 3;
      if (isCinemeta) score += 10;
      return { ...x, id: mid, type: x.type || fallbackType, _searchScore: score };
    });

  const fetchOneCatalog = async def => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), def.baseUrl === CINEMETA ? 8000 : 15000);
    const url = `${def.baseUrl}/catalog/${encodeURIComponent(def.type)}/${encodeURIComponent(def.id)}/search=${encodeURIComponent(q)}.json`;
    try {
      const res = def.baseUrl === CINEMETA
        ? await fetch(url, { signal: ctrl.signal })
        : await proxiedFetch(url, { signal: ctrl.signal });
      if (!res.ok) return [];
      const data = await res.json();
      return scoreMetas(data?.metas || [], def.type, def.baseUrl === CINEMETA).slice(0, 24);
    } catch (e) {
      return [];
    } finally {
      clearTimeout(t);
    }
  };

  let remaining = targetGroups.length;
  const refreshStatus = () => {
    if (myToken !== searchReqToken) return;
    if (remaining > 0 && targetGroups.length > 1) {
      updateSearchStatusLine(`Searching ${remaining} more catalog${remaining === 1 ? "" : "s"}…`);
    } else {
      updateSearchStatusLine("");
    }
  };
  refreshStatus();

  const shouldHoldForCinemeta = !isSameQuery && searchCatalogFilter === "all" && targetGroups.some(g => g.isCinemeta);
  let firstPaintAllowed = !shouldHoldForCinemeta;
  const firstPaintTimer = shouldHoldForCinemeta
    ? setTimeout(() => {
        if (myToken !== searchReqToken || firstPaintAllowed) return;
        firstPaintAllowed = true;
        renderSearchGrid();
      }, 700)
    : null;

  try {
    await Promise.all(targetGroups.map(async grp => {
      const perTypeLists = await Promise.all(grp.catalogs.slice(0, 4).map(fetchOneCatalog));
      if (myToken !== searchReqToken) return;
      const seen = new Set();
      const combined = [];
      // Interleave results across types within the group (preserving each catalog's ranking)
      const maxLen = perTypeLists.reduce((m, a) => Math.max(m, a.length), 0);
      for (let i = 0; i < maxLen; i++) {
        for (const arr of perTypeLists) {
          const item = arr[i];
          if (!item || seen.has(item.id)) continue;
          seen.add(item.id);
          combined.push(item);
        }
      }
      searchFetchedByGroup.set(grp.key, { items: combined.slice(0, 48), status: "done" });
      remaining--;
      refreshSearchTypeOptions(true);
      refreshStatus();
      if (grp.isCinemeta || remaining === 0) {
        firstPaintAllowed = true;
        if (firstPaintTimer) clearTimeout(firstPaintTimer);
      }
      if (firstPaintAllowed) renderSearchGrid();
    }));
  } finally {
    if (firstPaintTimer) clearTimeout(firstPaintTimer);
  }
}

// --- Detail Page & Trailers ---
function renderDetailMetaBadges(meta, cert = "") {
  const metaBadges = [];
  if (cert) metaBadges.push(`<span class="meta-badge meta-badge-cert">${escHtml(String(cert).trim().toUpperCase())}</span>`);
  if (meta.imdbRating) metaBadges.push(`<span class="meta-badge meta-badge-imdb">★ ${escHtml(meta.imdbRating)} IMDb</span>`);
  if (meta.releaseInfo) metaBadges.push(`<span class="meta-badge">${escHtml(meta.releaseInfo)}</span>`);
  document.getElementById("detailMeta").innerHTML = metaBadges.join("");
}

async function fetchContentRating(meta) {
  if (!meta || !meta._id) return "";
  const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const targetTitle = norm(meta.name);
  const yearMatch = String(meta.releaseInfo || "").match(/\d{4}/);
  const targetYear = yearMatch ? Number(yearMatch[0]) : 0;
  const isImdbId = String(meta._id).startsWith("tt");

  const fromTmdb = async () => {
    const key = (localStorage.getItem("vanta_tmdb_key") || DEFAULT_TMDB_KEY || "").trim();
    if (!key || !isImdbId) return "";
    try {
      const findRes = await fetch(`https://api.themoviedb.org/3/find/${encodeURIComponent(meta._id)}?api_key=${encodeURIComponent(key)}&external_source=imdb_id`);
      if (!findRes.ok) return "";
      const findData = await findRes.json();
      const isSeries = meta.type === "series";
      const hit = isSeries
        ? (findData.tv_results?.[0] || findData.movie_results?.[0])
        : (findData.movie_results?.[0] || findData.tv_results?.[0]);
      if (!hit?.id) return "";

      if (isSeries && findData.tv_results?.[0]) {
        const crRes = await fetch(`https://api.themoviedb.org/3/tv/${hit.id}/content_ratings?api_key=${encodeURIComponent(key)}`);
        if (!crRes.ok) return "";
        const crData = await crRes.json();
        const us = (crData.results || []).find(r => r.iso_3166_1 === "US" && r.rating);
        return us ? String(us.rating).trim() : "";
      } else {
        const rdRes = await fetch(`https://api.themoviedb.org/3/movie/${hit.id}/release_dates?api_key=${encodeURIComponent(key)}`);
        if (!rdRes.ok) return "";
        const rdData = await rdRes.json();
        const us = (rdData.results || []).find(r => r.iso_3166_1 === "US");
        const certObj = (us?.release_dates || []).find(d => d.certification && d.certification.trim());
        return certObj ? String(certObj.certification).trim() : "";
      }
    } catch (e) { return ""; }
  };

  const fromImdb = async () => {
    if (!isImdbId) return "";
    try {
      const res = await proxiedFetch(`https://api.imdbapi.dev/titles/${encodeURIComponent(meta._id)}`);
      if (!res.ok) return "";
      const data = await res.json();
      const cert = data.contentRating || data.certificate || data.rating?.contentRating || "";
      return cert ? String(cert).trim() : "";
    } catch (e) { return ""; }
  };

  const fromItunes = async () => {
    if (!meta.name) return "";
    try {
      const isSeries = meta.type === "series";
      const media = isSeries ? "tvShow" : "movie";
      const entity = isSeries ? "tvSeason" : "movie";
      const url = `https://itunes.apple.com/search?term=${encodeURIComponent(meta.name)}&country=US&media=${media}&entity=${entity}&limit=10`;
      const res = await proxiedFetch(url);
      if (!res.ok) return "";
      const data = await res.json();
      const results = (data.results || []).filter(r => r.contentAdvisoryRating);
      if (!results.length) return "";

      let best = null;
      let bestScore = -1;
      for (const r of results) {
        const candidate = norm(isSeries ? (r.artistName || r.collectionName) : (r.trackName || r.collectionName));
        if (candidate !== targetTitle) continue;
        let score = 10;
        if (targetYear && r.releaseDate) {
          const rYear = Number(String(r.releaseDate).slice(0, 4));
          if (rYear === targetYear) score += 6;
          else if (Math.abs(rYear - targetYear) <= 1) score += 3;
          else continue;
        }
        if (score > bestScore) { bestScore = score; best = r; }
      }
      return best?.contentAdvisoryRating ? String(best.contentAdvisoryRating).trim() : "";
    } catch (e) { return ""; }
  };

  const [tmdbRes, imdbRes, itunesRes] = await Promise.allSettled([fromTmdb(), fromImdb(), fromItunes()]);
  const cert = (tmdbRes.status === "fulfilled" && tmdbRes.value)
    ? tmdbRes.value
    : ((imdbRes.status === "fulfilled" && imdbRes.value)
      ? imdbRes.value
      : ((itunesRes.status === "fulfilled" && itunesRes.value) ? itunesRes.value : ""));

  if (cert) {
    try { localStorage.setItem(`vanta_cert_${meta._id}`, cert); } catch (e) {}
  }
  return cert;
}

function getPrimarySeriesEpisode(meta) {
  if (!meta || meta.type !== "series" || !Array.isArray(meta.videos) || !meta.videos.length) return null;
  const existing = libraryMap[meta._id];
  const savedVid = existing?.state?.video_id || "";
  if (savedVid) {
    const matched = meta.videos.find(v => (v.id || `${meta._id}:${v.season}:${v.episode}`) === savedVid);
    if (matched) return { ep: matched, isResume: (existing?.state?.timeOffset || 0) > 15000 };
  }
  const regular = meta.videos
    .filter(v => (v.season ?? 0) > 0)
    .sort((a, b) => (a.season - b.season) || ((a.episode || 0) - (b.episode || 0)));
  const first = regular[0] || meta.videos[0];
  return first ? { ep: first, isResume: false } : null;
}

async function fetchMetaFromAddons(type, id) {
  const eligible = metaAddons.filter(a => {
    if (a.types?.length && !a.types.includes(type)) return false;
    if (a.idPrefixes?.length && !a.idPrefixes.some(p => String(id).startsWith(p))) return false;
    return true;
  });
  const sources = [...eligible, { name: "Cinemeta", baseUrl: CINEMETA, _isCinemeta: true }];
  let fallbackPartial = null;

  for (const src of sources) {
    const url = `${src.baseUrl}/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), src._isCinemeta ? 7000 : 4500);
    try {
      const res = src._isCinemeta
        ? await fetch(url, { signal: ctrl.signal, cache: "no-store" })
        : await proxiedFetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) continue;
      const data = await res.json();
      const meta = data?.meta;
      if (!meta || typeof meta !== "object") continue;
      if (type === "series" && (!Array.isArray(meta.videos) || !meta.videos.length)) {
        if (!fallbackPartial) fallbackPartial = meta;
        continue;
      }
      return meta;
    } catch (e) {
    } finally {
      clearTimeout(timer);
    }
  }
  return fallbackPartial;
}

async function openDetail(item) {
  if (!navigator.onLine) {
    showToast("Offline Mode — Open Downloads to watch saved media.");
    return;
  }
  const id = item._id || item.id;
  const type = item.type || "movie";

  const detailEl = document.getElementById("detailView");
  clearTimeout(detailEl._closeTimer);
  detailEl.style.transform = "";
  detailEl.classList.remove("hidden", "is-dragging");
  detailEl.scrollTop = 0;
  void detailEl.offsetWidth;
  detailEl.classList.add("is-open");
  syncBodyScrollLock();
  const logoEl = document.getElementById("detailLogo");
  const titleEl = document.getElementById("detailTitle");
  logoEl.classList.add("hidden");
  logoEl.removeAttribute("src");
  titleEl.classList.remove("hidden");
  titleEl.textContent = item.name || "";
  document.getElementById("detailMeta").innerHTML = "";
  document.getElementById("detailSubline").classList.add("hidden");
  document.getElementById("detailDesc").innerHTML = `<div class="skeleton-line" style="width:94%;"></div><div class="skeleton-line" style="width:86%;"></div><div class="skeleton-line" style="width:62%; margin-bottom:0;"></div>`;
  document.getElementById("detailHero").style.backgroundImage = `url('${item.background || item.poster || ""}')`;
  document.getElementById("detailActionsRow").classList.add("hidden");
  document.getElementById("genresBlock").classList.add("hidden");
  document.getElementById("castBlock").classList.add("hidden");
  document.getElementById("seriesBlock").classList.add("hidden");

  try {
    const fetchedMeta = await fetchMetaFromAddons(type, id);
    const meta = fetchedMeta || item;
    meta._id = meta.id || id;
    meta.type = meta.type || type;
    currentDetailMeta = meta;

    document.getElementById("detailHero").style.backgroundImage = `url('${meta.poster || meta.background || ""}')`;
    titleEl.textContent = meta.name || "";
    if (meta.logo) {
      logoEl.src = meta.logo;
      logoEl.alt = meta.name || "";
      logoEl.onload = () => {
        logoEl.classList.remove("hidden");
        titleEl.classList.add("hidden");
      };
      logoEl.onerror = () => {
        logoEl.classList.add("hidden");
        titleEl.classList.remove("hidden");
      };
    }

    const inlineCert = meta.certification || meta.contentRating || meta.ageRating ||
      (typeof meta.rating === "string" && !/^\d+(\.\d+)?$/.test(meta.rating.trim()) ? meta.rating : "") || "";
    const cachedCert = inlineCert || localStorage.getItem(`vanta_cert_${meta._id}`) || "";
    renderDetailMetaBadges(meta, cachedCert);
    if (!cachedCert) {
      fetchContentRating(meta).then(cert => {
        if (cert && currentDetailMeta && currentDetailMeta._id === meta._id) {
          renderDetailMetaBadges(meta, cert);
        }
      });
    }

    // Subline right above synopsis (like "Tron Legacy | Sci-Fi • 2h 5m")
    const subEl = document.getElementById("detailSubline");
    const firstGenre = (meta.genres || meta.genre || [])[0] || "";
    const formattedRuntime = meta.type === "movie" ? formatRuntime(meta.runtime) : "";
    const accentBits = [firstGenre, formattedRuntime].filter(Boolean).join(" • ");
    subEl.innerHTML = `<span>${escHtml(meta.name || "")}</span>${accentBits ? `<span style="color:var(--muted);">|</span><span class="detail-subline-accent">${escHtml(accentBits)}</span>` : ""}`;
    subEl.classList.remove("hidden");

    document.getElementById("detailDesc").textContent = meta.description || "";
    updateDetailLibIcon();

    document.getElementById("detailActionsRow").classList.remove("hidden");
    const isMovie = meta.type === "movie";
    const playLabelEl = document.getElementById("detailPlayLabel");
    if (isMovie) {
      const existing = libraryMap[meta._id];
      playLabelEl.textContent = (existing?.state?.timeOffset || 0) > 15000 ? "Resume" : "Play";
    } else {
      const target = getPrimarySeriesEpisode(meta);
      if (target?.ep) {
        playLabelEl.textContent = `${target.isResume ? "Resume" : "Play"} S${target.ep.season}E${target.ep.episode}`;
      } else {
        playLabelEl.textContent = "Play";
      }
    }
    document.getElementById("detailTrailerLabel").textContent = "Trailer";

    const genres = meta.genres || meta.genre || [];
    if (genres.length) {
      document.getElementById("genresBlock").classList.remove("hidden");
      document.getElementById("genresRow").innerHTML = genres.map(g => `<span class="info-pill">${escHtml(g)}</span>`).join("");
    }

    const cast = (meta.cast || []).slice(0, 12);
    if (cast.length) {
      document.getElementById("castBlock").classList.remove("hidden");
      document.getElementById("castRow").innerHTML = cast.map(c => `<span class="info-pill">${escHtml(c)}</span>`).join("");
    }

    if (!isMovie && meta.videos && meta.videos.length) {
      buildSeriesSeasons(meta.videos);
    }
  } catch (e) {
    document.getElementById("detailDesc").textContent = "Could not load full metadata.";
  }
}

async function openCurrentTrailer() {
  if (!currentDetailMeta) return;
  const lbl = document.getElementById("detailTrailerLabel");
  lbl.textContent = "Loading...";

  let ytId = currentDetailMeta.trailers?.[0]?.source || currentDetailMeta.trailerStreams?.[0]?.ytId || "";

  if (!ytId && trailerAddons.length) {
    for (const addon of trailerAddons) {
      try {
        const res = await proxiedFetch(`${addon.baseUrl}/stream/${currentDetailMeta.type}/${currentDetailMeta._id}.json`);
        const data = await res.json();
        const streams = data.streams || [];
        const match = streams.find(s => s.ytId || (s.url && /youtu\.?be/i.test(s.url)));
        if (match?.ytId) { ytId = match.ytId; break; }
        if (match?.url) {
          const m = match.url.match(/(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/);
          if (m) { ytId = m[1]; break; }
        }
      } catch (e) {}
    }
  }

  lbl.textContent = "Trailer";

  if (!ytId) {
    openSheet("No Trailer Found", `<p style="color:var(--muted); margin:0;">No trailer was listed for ${currentDetailMeta.name}.</p>`);
    return;
  }

  document.getElementById("trailerTitle").textContent = `${currentDetailMeta.name} — Trailer`;
  document.getElementById("trailerFrameWrap").innerHTML = `
    <iframe
      src="https://www.youtube-nocookie.com/embed/${ytId}?autoplay=1&playsinline=1&rel=0"
      allow="autoplay; encrypted-media; picture-in-picture"
      allowfullscreen>
    </iframe>
  `;
  document.getElementById("trailerModal").classList.remove("hidden");
}

function closeTrailer() {
  document.getElementById("trailerModal").classList.add("hidden");
  document.getElementById("trailerFrameWrap").innerHTML = "";
}

const tvmazeRuntimeCache = {};

async function fetchTvmazeEpisodeRuntimes(imdbId) {
  if (!imdbId || !String(imdbId).startsWith("tt")) return null;
  if (tvmazeRuntimeCache[imdbId]) return tvmazeRuntimeCache[imdbId];
  try {
    const lookupRes = await proxiedFetch(`https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbId)}`);
    if (!lookupRes.ok) return null;
    const show = await lookupRes.json();
    if (!show?.id) return null;
    const epsRes = await proxiedFetch(`https://api.tvmaze.com/shows/${show.id}/episodes`);
    if (!epsRes.ok) return null;
    const eps = await epsRes.json();
    const map = {};
    (eps || []).forEach(e => {
      if (e.season != null && e.number != null && e.runtime > 0) {
        map[`${e.season}:${e.number}`] = e.runtime;
      }
    });
    tvmazeRuntimeCache[imdbId] = map;
    return map;
  } catch (e) {
    return null;
  }
}

// --- Episode Watched Checkmarks (Stremio Bitfield Decoder + Local Fallback) ---
function inflateZlibFallback(data) {
  if (!data || data.length < 6) throw new Error("Invalid zlib");
  let pos = 2, bitBuf = 0, bitCnt = 0;
  const readBits = n => {
    while (bitCnt < n) {
      if (pos >= data.length) throw new Error("EOF");
      bitBuf |= data[pos++] << bitCnt;
      bitCnt += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return val;
  };
  const buildHuff = lengths => {
    let maxLen = 0;
    for (let i = 0; i < lengths.length; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
    const blCount = new Array(maxLen + 1).fill(0);
    for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
    const nextCode = new Array(maxLen + 1).fill(0);
    let code = 0;
    for (let b = 1; b <= maxLen; b++) {
      code = (code + blCount[b - 1]) << 1;
      nextCode[b] = code;
    }
    const table = new Map();
    for (let sym = 0; sym < lengths.length; sym++) {
      const l = lengths[sym];
      if (l > 0) {
        table.set((l << 16) | nextCode[l], sym);
        nextCode[l]++;
      }
    }
    return { table, maxLen };
  };
  const decodeSym = h => {
    let code = 0;
    for (let l = 1; l <= h.maxLen; l++) {
      code = (code << 1) | readBits(1);
      const sym = h.table.get((l << 16) | code);
      if (sym !== undefined) return sym;
    }
    throw new Error("Bad Huffman code");
  };
  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXT  = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXT  = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const CL_ORDER  = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
  const out = [];
  let bfinal = 0;
  while (!bfinal) {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0; bitCnt = 0;
      const len = data[pos] | (data[pos + 1] << 8);
      pos += 4;
      for (let i = 0; i < len; i++) out.push(data[pos++]);
    } else if (btype === 1 || btype === 2) {
      let litLens, distLens;
      if (btype === 1) {
        litLens = [...new Array(144).fill(8), ...new Array(112).fill(9), ...new Array(24).fill(7), ...new Array(8).fill(8)];
        distLens = new Array(32).fill(5);
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
        const clHuff = buildHuff(clLens);
        const lens = [];
        while (lens.length < hlit + hdist) {
          const sym = decodeSym(clHuff);
          if (sym < 16) lens.push(sym);
          else if (sym === 16) {
            const rep = readBits(2) + 3, prev = lens[lens.length - 1] || 0;
            for (let k = 0; k < rep; k++) lens.push(prev);
          } else if (sym === 17) {
            const rep = readBits(3) + 3;
            for (let k = 0; k < rep; k++) lens.push(0);
          } else {
            const rep = readBits(7) + 11;
            for (let k = 0; k < rep; k++) lens.push(0);
          }
        }
        litLens = lens.slice(0, hlit);
        distLens = lens.slice(hlit);
      }
      const litHuff = buildHuff(litLens);
      const distHuff = buildHuff(distLens);
      while (true) {
        const sym = decodeSym(litHuff);
        if (sym < 256) out.push(sym);
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          const mlen = LEN_BASE[li] + readBits(LEN_EXT[li]);
          const di = decodeSym(distHuff);
          const mdist = DIST_BASE[di] + readBits(DIST_EXT[di]);
          for (let k = 0; k < mlen; k++) out.push(out[out.length - mdist]);
        }
      }
    } else {
      throw new Error("Invalid deflate block");
    }
  }
  return new Uint8Array(out);
}

async function decompressZlibBytes(bytes) {
  if (typeof DecompressionStream === "function") {
    try {
      const ds = new DecompressionStream("deflate");
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) {}
  }
  return inflateZlibFallback(bytes);
}

function getWatchedEpsStorageKey(seriesId) {
  return activeProfile?.id
    ? `vanta_watched_eps_${activeProfile.id}_${seriesId}`
    : `vanta_watched_eps_${seriesId}`;
}

function getLocalWatchedEpisodes(seriesId) {
  if (!seriesId) return new Set();
  try {
    let raw = localStorage.getItem(getWatchedEpsStorageKey(seriesId));
    if (raw === null && activeProfile?.id && activeProfile.isMaster) {
      raw = localStorage.getItem("vanta_watched_eps_" + seriesId);
    }
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (e) { return new Set(); }
}

function markEpisodeWatchedLocally(seriesId, videoId) {
  if (!seriesId || !videoId) return;
  try {
    const set = getLocalWatchedEpisodes(seriesId);
    if (set.has(videoId)) return;
    set.add(videoId);
    localStorage.setItem(getWatchedEpsStorageKey(seriesId), JSON.stringify(Array.from(set)));
    if (currentDetailMeta && currentDetailMeta._id === seriesId) {
      currentWatchedEpisodeIds.add(videoId);
    }
  } catch (e) {}
}

async function decodeStremioWatchedBitfield(watchedStr, seriesId, videos) {
  const result = new Set();
  if (!watchedStr || typeof watchedStr !== "string" || !Array.isArray(videos) || !videos.length) return result;
  const parts = watchedStr.split(":");
  if (parts.length < 3) return result;
  const b64 = parts.pop();
  const storedLen = parseInt(parts.pop(), 10);
  const anchorId = parts.join(":");
  if (!b64 || !Number.isFinite(storedLen) || storedLen <= 0) return result;

  try {
    const binStr = atob(b64);
    const comp = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) comp[i] = binStr.charCodeAt(i);
    const raw = await decompressZlibBytes(comp);

    const ordered = videos.slice().sort((a, b) => {
      const sa = a.season ?? 0, sb = b.season ?? 0;
      if (sa !== sb) return sa - sb;
      const ea = a.episode ?? 0, eb = b.episode ?? 0;
      if (ea !== eb) return ea - eb;
      return new Date(a.released || 0) - new Date(b.released || 0);
    });
    const orderedIds = ordered.map(v => v.id || `${seriesId}:${v.season}:${v.episode}`);
    const anchorIdx = orderedIds.indexOf(anchorId);
    let offset = 0;
    if (anchorIdx !== -1) {
      offset = (anchorIdx + 1) - storedLen;
    } else if (storedLen !== orderedIds.length) {
      return result;
    }

    for (let i = 0; i < storedLen; i++) {
      const byteIdx = i >> 3;
      const bitIdx = i & 7;
      if (byteIdx < raw.length && (raw[byteIdx] & (1 << bitIdx))) {
        const mappedIdx = i + offset;
        if (mappedIdx >= 0 && mappedIdx < orderedIds.length) {
          result.add(orderedIds[mappedIdx]);
        }
      }
    }
  } catch (e) {}
  return result;
}

function zlibStoreUncompressed(raw) {
  const len = raw.length;
  const blocks = Math.max(1, Math.ceil(len / 65535));
  const out = new Uint8Array(2 + len + blocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let pos = 2;
  let offset = 0;
  for (let b = 0; b < blocks; b++) {
    const chunkLen = Math.min(65535, len - offset);
    const isFinal = b === blocks - 1 ? 1 : 0;
    out[pos++] = isFinal;
    out[pos++] = chunkLen & 0xff;
    out[pos++] = (chunkLen >> 8) & 0xff;
    const nlen = (~chunkLen) & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >> 8) & 0xff;
    if (chunkLen > 0) {
      out.set(raw.subarray(offset, offset + chunkLen), pos);
      pos += chunkLen;
      offset += chunkLen;
    }
  }
  let s1 = 1, s2 = 0;
  for (let i = 0; i < len; i++) {
    s1 = (s1 + raw[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;
  out[pos++] = (adler >>> 24) & 0xff;
  out[pos++] = (adler >>> 16) & 0xff;
  out[pos++] = (adler >>> 8) & 0xff;
  out[pos++] = adler & 0xff;
  return out;
}

async function compressZlibBytes(raw) {
  if (typeof CompressionStream === "function") {
    try {
      const cs = new CompressionStream("deflate");
      const writer = cs.writable.getWriter();
      writer.write(raw);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return new Uint8Array(buf);
    } catch (e) {}
  }
  return zlibStoreUncompressed(raw);
}

async function encodeStremioWatchedBitfield(watchedSet, seriesId, videos) {
  if (!seriesId || !Array.isArray(videos) || !videos.length) return "";
  const ordered = videos.slice().sort((a, b) => {
    const sa = a.season ?? 0, sb = b.season ?? 0;
    if (sa !== sb) return sa - sb;
    const ea = a.episode ?? 0, eb = b.episode ?? 0;
    if (ea !== eb) return ea - eb;
    return new Date(a.released || 0) - new Date(b.released || 0);
  });
  const orderedIds = ordered.map(v => v.id || `${seriesId}:${v.season}:${v.episode}`);
  const len = orderedIds.length;
  if (!len) return "";
  const raw = new Uint8Array(Math.ceil(len / 8));
  let anyWatched = false;
  for (let i = 0; i < len; i++) {
    if (watchedSet.has(orderedIds[i])) {
      raw[i >> 3] |= (1 << (i & 7));
      anyWatched = true;
    }
  }
  if (!anyWatched) return "";
  const comp = await compressZlibBytes(raw);
  let bin = "";
  for (let i = 0; i < comp.length; i++) bin += String.fromCharCode(comp[i]);
  const b64 = btoa(bin);
  const anchorId = orderedIds[len - 1];
  return `${anchorId}:${len}:${b64}`;
}

async function syncSeriesWatchedBitfieldToStremio(seriesId, videos, watchedSet, metaObj = null) {
  if (!seriesId || !Array.isArray(videos) || !videos.length) return;
  const existing = libraryMap[seriesId];
  const watchedStr = await encodeStremioWatchedBitfield(watchedSet, seriesId, videos);
  const nowIso = new Date().toISOString();
  const inLib = isInLibrary(existing);
  const srcMeta = metaObj || currentDetailMeta || existing || { _id: seriesId, name: "", type: "series" };
  const updatedItem = {
    _id: seriesId,
    name: srcMeta.name || existing?.name || "",
    type: "series",
    poster: srcMeta.poster || existing?.poster || "",
    posterShape: "poster",
    background: srcMeta.background || existing?.background || "",
    removed: !inLib,
    temp: !inLib,
    _ctime: existing?._ctime || nowIso,
    _mtime: nowIso,
    state: {
      lastWatched: existing?.state?.lastWatched || nowIso,
      timeWatched: 0,
      timeOffset: 0,
      overallTimeWatched: 0,
      timesWatched: 0,
      flaggedWatched: 0,
      duration: 0,
      video_id: "",
      noNotif: false,
      ...(existing?.state || {}),
      watched: watchedStr
    }
  };
  libraryMap[seriesId] = updatedItem;
  if (!authKey) {
    saveLocalLibraryMap();
    return;
  }
  if (!navigator.onLine) return;
  try {
    await stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updatedItem] });
  } catch (e) {}
}

function buildSeriesSeasons(videos) {
  currentVideosBySeason = {};
  videos.forEach(v => {
    const s = v.season ?? 0;
    if (!currentVideosBySeason[s]) currentVideosBySeason[s] = [];
    currentVideosBySeason[s].push(v);
  });
  Object.keys(currentVideosBySeason).forEach(s => currentVideosBySeason[s].sort((a, b) => (a.episode || 0) - (b.episode || 0)));

  const seasonNums = Object.keys(currentVideosBySeason).map(Number).sort((a, b) => a - b);
  const tabsEl = document.getElementById("seasonTabs");
  tabsEl.innerHTML = "";
  const defaultSeason = seasonNums.includes(1) ? 1 : seasonNums[0];

  seasonNums.forEach(s => {
    const btn = document.createElement("button");
    btn.className = `season-pill ${s === defaultSeason ? "active" : ""}`;
    btn.textContent = s === 0 ? "Special" : `Season ${s}`;
    btn.onclick = () => {
      tabsEl.querySelectorAll(".season-pill").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      renderEpisodes(s);
    };
    tabsEl.appendChild(btn);
  });

  const seriesId = currentDetailMeta?._id || "";
  currentWatchedEpisodeIds = getLocalWatchedEpisodes(seriesId);
  const libEntry = seriesId ? libraryMap[seriesId] : null;
  if (libEntry?.state?.video_id && libEntry.state.duration > 0 && (libEntry.state.timeOffset / libEntry.state.duration) >= 0.9) {
    currentWatchedEpisodeIds.add(libEntry.state.video_id);
  }

  document.getElementById("seriesBlock").classList.remove("hidden");
  renderEpisodes(defaultSeason);

  const rerenderActiveSeason = () => {
    if (!currentDetailMeta || currentDetailMeta._id !== seriesId) return;
    const activeTabBtn = document.querySelector("#seasonTabs .season-pill.active");
    const activeLabel = activeTabBtn ? activeTabBtn.textContent : "";
    const activeSeason = activeLabel === "Special" ? 0 : Number((activeLabel.match(/\d+/) || [defaultSeason])[0]);
    renderEpisodes(activeSeason);
  };

  if (libEntry?.state?.watched) {
    decodeStremioWatchedBitfield(libEntry.state.watched, seriesId, videos).then(decoded => {
      if (!decoded.size || currentDetailMeta?._id !== seriesId) return;
      decoded.forEach(id => currentWatchedEpisodeIds.add(id));
      rerenderActiveSeason();
    });
  }

  if (seriesId && String(seriesId).startsWith("tt")) {
    fetchTvmazeEpisodeRuntimes(seriesId).then(map => {
      if (!map || currentDetailMeta?._id !== seriesId) return;
      rerenderActiveSeason();
    });
  }
}

function toggleSeasonWatched(seasonNum) {
  if (!currentDetailMeta) return;
  const seriesId = currentDetailMeta._id;
  const eps = currentVideosBySeason[seasonNum] || [];
  if (!seriesId || !eps.length) return;

  const epIds = eps.map(ep => ep.id || `${seriesId}:${ep.season}:${ep.episode}`);
  const allWatched = epIds.every(id => currentWatchedEpisodeIds.has(id));
  const localSet = getLocalWatchedEpisodes(seriesId);

  if (allWatched) {
    epIds.forEach(id => {
      currentWatchedEpisodeIds.delete(id);
      localSet.delete(id);
    });
  } else {
    epIds.forEach(id => {
      currentWatchedEpisodeIds.add(id);
      localSet.add(id);
    });
  }

  try {
    localStorage.setItem(getWatchedEpsStorageKey(seriesId), JSON.stringify(Array.from(localSet)));
  } catch (e) {}

  const seasonLabel = seasonNum === 0 ? "Specials" : `Season ${seasonNum}`;
  showToast(allWatched ? `Marked ${seasonLabel} unwatched` : `Marked ${seasonLabel} watched`);
  syncEpisodeWatchedUIInPlace(seasonNum);
  if (Array.isArray(currentDetailMeta?.videos) && currentDetailMeta.videos.length) {
    syncSeriesWatchedBitfieldToStremio(seriesId, currentDetailMeta.videos, currentWatchedEpisodeIds, currentDetailMeta);
  }
}

function updateSeasonWatchedHeader(seasonNum) {
  const actionRow = document.getElementById("seasonActionRow");
  const countEl = document.getElementById("seasonEpCount");
  const watchBtn = document.getElementById("seasonWatchBtn");
  const eps = currentVideosBySeason[seasonNum] || [];
  if (!actionRow || !countEl || !watchBtn) return;
  if (eps.length) {
    const seriesId = currentDetailMeta?._id || "";
    const epIds = eps.map(ep => ep.id || `${seriesId}:${ep.season}:${ep.episode}`);
    const watchedCount = epIds.filter(id => currentWatchedEpisodeIds.has(id)).length;
    const allWatched = watchedCount === epIds.length;
    countEl.textContent = watchedCount > 0
      ? `${eps.length} episode${eps.length === 1 ? "" : "s"} · ${watchedCount} watched`
      : `${eps.length} episode${eps.length === 1 ? "" : "s"}`;
    watchBtn.classList.toggle("is-watched", allWatched);
    watchBtn.innerHTML = allWatched
      ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg><span>Season Watched</span>`
      : `<span>Mark Season Watched</span>`;
    watchBtn.onclick = () => toggleSeasonWatched(seasonNum);
    actionRow.classList.remove("hidden");
  } else {
    actionRow.classList.add("hidden");
  }
}

function syncEpisodeWatchedUIInPlace(seasonNum) {
  updateSeasonWatchedHeader(seasonNum);
  const listEl = document.getElementById("episodeList");
  if (!listEl) return;
  listEl.querySelectorAll(".episode-row[data-video-id]").forEach(row => {
    const vid = row.dataset.videoId;
    const isWatched = currentWatchedEpisodeIds.has(vid);
    const wrap = row.querySelector(".ep-thumb-wrap");
    if (!wrap) return;
    const existing = wrap.querySelector(".ep-watched-badge");
    if (isWatched && !existing) {
      const b = document.createElement("div");
      b.className = "ep-watched-badge";
      b.title = "Watched";
      b.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
      wrap.appendChild(b);
    } else if (!isWatched && existing) {
      existing.remove();
    }
  });
}

function renderEpisodes(seasonNum) {
  const listEl = document.getElementById("episodeList");
  const eps = currentVideosBySeason[seasonNum] || [];
  listEl.innerHTML = "";
  updateSeasonWatchedHeader(seasonNum);

  eps.forEach(ep => {
    const row = document.createElement("div");
    row.className = "episode-row";
    const tvMap = currentDetailMeta?._id ? tvmazeRuntimeCache[currentDetailMeta._id] : null;
    const realMins = tvMap ? tvMap[`${ep.season}:${ep.episode}`] : null;
    const epRun = formatRuntime(ep.runtime || (realMins ? `${realMins} min` : ""));
    const rawDate = ep.released ? new Date(ep.released).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";
    const dateStr = [epRun, rawDate].filter(Boolean).join(" • ");
    const epName = ep.name || ep.title || `Episode ${ep.episode}`;
    const title = `${ep.episode ? ep.episode + ". " : ""}${epName}`;
    const videoId = ep.id || `${currentDetailMeta._id}:${ep.season}:${ep.episode}`;
    row.dataset.videoId = videoId;
    const displayTitle = epName;
    const isWatchedEp = currentWatchedEpisodeIds.has(videoId);

    const fallbackThumb = currentDetailMeta?.background || currentDetailMeta?.poster || "";
    const isUnreleasedEp = Boolean(ep.released && Number.isFinite(Date.parse(ep.released)) && Date.parse(ep.released) > Date.now());
    const primaryThumb = (!isUnreleasedEp && ep.thumbnail) ? ep.thumbnail : fallbackThumb;
    row.innerHTML = `
      <div class="ep-thumb-wrap">
        <img class="ep-thumb" src="${escHtml(primaryThumb)}" loading="lazy" decoding="async" />
        ${isWatchedEp ? `<div class="ep-watched-badge" title="Watched"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg></div>` : ""}
      </div>
      <div class="ep-info">
        <div class="ep-header">
          <div class="ep-title">${escHtml(title)}</div>
          <div class="ep-date">${escHtml(dateStr)}</div>
        </div>
        <div class="ep-overview">${escHtml(ep.overview || ep.description || "")}</div>
      </div>
      <button class="ep-dl-icon" aria-label="Download">↓</button>
    `;

    const thumbImg = row.querySelector(".ep-thumb");
    if (thumbImg && fallbackThumb) {
      thumbImg.onerror = () => {
        if (thumbImg.dataset.fbApplied) return;
        thumbImg.dataset.fbApplied = "1";
        thumbImg.src = fallbackThumb;
      };
    }

    row.querySelector(".ep-dl-icon").onclick = e => {
      e.stopPropagation();
      openDownloadPicker("series", videoId, `${currentDetailMeta.name} (${ep.season}×${ep.episode})`, currentDetailMeta.poster || ep.thumbnail, currentDetailMeta.name, epName);
    };

    let epHoldTimer = null, epHoldTriggered = false, epStartX = 0, epStartY = 0;
    const startEpHold = (x, y, target) => {
      if (target?.closest?.(".ep-dl-icon")) return;
      epHoldTriggered = false; epStartX = x; epStartY = y;
      epHoldTimer = setTimeout(() => {
        epHoldTriggered = true;
        openEpisodeContextMenu(ep, videoId, displayTitle, seasonNum, row);
      }, 450);
    };
    const cancelEpHold = () => { if (epHoldTimer) { clearTimeout(epHoldTimer); epHoldTimer = null; } };

    row.addEventListener("touchstart", e => startEpHold(e.touches[0].clientX, e.touches[0].clientY, e.target), { passive: true });
    row.addEventListener("touchmove", e => {
      if (Math.abs(e.touches[0].clientX - epStartX) > 10 || Math.abs(e.touches[0].clientY - epStartY) > 10) cancelEpHold();
    }, { passive: true });
    row.addEventListener("touchend", cancelEpHold);
    row.addEventListener("touchcancel", cancelEpHold);
    row.addEventListener("mousedown", e => startEpHold(e.clientX, e.clientY, e.target));
    row.addEventListener("mouseup", cancelEpHold);
    row.addEventListener("mouseleave", cancelEpHold);
    row.addEventListener("contextmenu", e => e.preventDefault());
    row.addEventListener("click", e => {
      if (epHoldTriggered) { e.preventDefault(); return; }
      startPlayback(currentDetailMeta, "series", videoId, displayTitle, 0, ep.thumbnail || currentDetailMeta.background, false);
    });
    listEl.appendChild(row);
  });
}

function openEpisodeContextMenu(ep, videoId, displayTitle, seasonNum, rowEl) {
  const backdrop = document.getElementById("cwPopoverBackdrop");
  const pop = document.getElementById("cwPopover");
  if (!backdrop || !pop || !rowEl || !currentDetailMeta) return;

  const seriesId = currentDetailMeta._id;
  const isWatched = currentWatchedEpisodeIds.has(videoId);

  closeCwPopover();
  pop.innerHTML = "";

  let actionCount = 0;
  const addAction = (label, onClick) => {
    if (actionCount > 0) {
      const div = document.createElement("div");
      div.className = "cw-popover-divider";
      pop.appendChild(div);
    }
    const btn = document.createElement("button");
    btn.className = "cw-popover-item";
    btn.textContent = label;
    btn.onclick = onClick;
    pop.appendChild(btn);
    actionCount++;
  };

  addAction("Play Episode", () => {
    closeCwPopover();
    startPlayback(currentDetailMeta, "series", videoId, displayTitle, 0, ep.thumbnail || currentDetailMeta.background, false);
  });

  addAction("Choose Stream", () => {
    closeCwPopover();
    openPrePlayStreamPicker(currentDetailMeta, "series", videoId, displayTitle, 0, ep.thumbnail || currentDetailMeta.background);
  });

  addAction(isWatched ? "Mark as Unwatched" : "Mark as Watched", () => {
    closeCwPopover();
    const localSet = getLocalWatchedEpisodes(seriesId);
    if (isWatched) {
      currentWatchedEpisodeIds.delete(videoId);
      localSet.delete(videoId);
    } else {
      currentWatchedEpisodeIds.add(videoId);
      localSet.add(videoId);
    }
    try {
      localStorage.setItem(getWatchedEpsStorageKey(seriesId), JSON.stringify(Array.from(localSet)));
    } catch (e) {}
    showToast(isWatched ? `Marked S${ep.season}E${ep.episode} unwatched` : `Marked S${ep.season}E${ep.episode} watched`);
    syncEpisodeWatchedUIInPlace(seasonNum);
    if (Array.isArray(currentDetailMeta?.videos) && currentDetailMeta.videos.length) {
      syncSeriesWatchedBitfieldToStremio(seriesId, currentDetailMeta.videos, currentWatchedEpisodeIds, currentDetailMeta);
    }
  });

  addAction("Download Episode", () => {
    closeCwPopover();
    openDownloadPicker("series", videoId, `${currentDetailMeta.name} (${ep.season}×${ep.episode})`, currentDetailMeta.poster || ep.thumbnail, currentDetailMeta.name, displayTitle);
  });

  const rect = rowEl.getBoundingClientRect();
  const popW = 192;
  const popH = actionCount * 46 + 10;
  const pad = 12;
  let left = rect.left + (rect.width / 2) - (popW / 2);
  left = Math.max(pad, Math.min(window.innerWidth - popW - pad, left));
  let top = rect.bottom + 6;
  if (top + popH > window.innerHeight - 30) {
    top = Math.max(pad, rect.top - popH - 6);
  }

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  cwPopoverOpenedAt = Date.now();
  backdrop.classList.remove("hidden");

  cwScrollCloseHandler = () => {
    if (Date.now() - cwPopoverOpenedAt < 400) return;
    closeCwPopover();
  };
  window.addEventListener("scroll", cwScrollCloseHandler, { capture: true, passive: true });
}

let detailPlayHoldSuppressUntil = 0;

function initDetailPlayHoldGesture() {
  const playBtn = document.getElementById("detailPlayLabel")?.closest("button");
  if (!playBtn || playBtn.dataset.holdBound === "1") return;
  playBtn.dataset.holdBound = "1";
  playBtn.style.webkitTouchCallout = "none";
  playBtn.style.webkitUserSelect = "none";
  playBtn.style.userSelect = "none";
  playBtn.style.transition = "transform 0.14s ease, opacity 0.14s ease";

  let holdTimer = null;
  let startX = 0;
  let startY = 0;

  const clearHold = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    playBtn.style.transform = "";
  };

  const startHold = (x, y) => {
    clearHold();
    startX = x;
    startY = y;
    playBtn.style.transform = "scale(0.96)";
    holdTimer = setTimeout(() => {
      holdTimer = null;
      playBtn.style.transform = "";
      detailPlayHoldSuppressUntil = Date.now() + 750;
      openDetailStreamPickerPrimary();
    }, 450);
  };

  playBtn.addEventListener("touchstart", e => {
    if (e.touches.length !== 1) { clearHold(); return; }
    startHold(e.touches[0].clientX, e.touches[0].clientY);
  }, { passive: true });
  playBtn.addEventListener("touchmove", e => {
    if (!holdTimer || e.touches.length !== 1) return;
    if (Math.abs(e.touches[0].clientX - startX) > 10 || Math.abs(e.touches[0].clientY - startY) > 10) {
      clearHold();
    }
  }, { passive: true });
  playBtn.addEventListener("touchend", clearHold, { passive: true });
  playBtn.addEventListener("touchcancel", clearHold, { passive: true });
  playBtn.addEventListener("mousedown", e => {
    if (e.button !== 0) return;
    startHold(e.clientX, e.clientY);
  });
  playBtn.addEventListener("mouseup", clearHold);
  playBtn.addEventListener("mouseleave", clearHold);
  playBtn.addEventListener("contextmenu", e => e.preventDefault());
  playBtn.addEventListener("click", e => {
    if (Date.now() < detailPlayHoldSuppressUntil) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
}

function getDetailPrimaryTarget() {
  if (!currentDetailMeta) return null;
  const existing = libraryMap[currentDetailMeta._id];
  if (currentDetailMeta.type === "movie") {
    const offset = existing?.state?.timeOffset ? Math.floor(existing.state.timeOffset / 1000) : 0;
    return {
      item: currentDetailMeta,
      type: "movie",
      videoId: currentDetailMeta._id,
      title: currentDetailMeta.name,
      offset,
      backdrop: currentDetailMeta.background || currentDetailMeta.poster
    };
  }
  const target = getPrimarySeriesEpisode(currentDetailMeta);
  if (!target?.ep) return null;
  const ep = target.ep;
  const videoId = ep.id || `${currentDetailMeta._id}:${ep.season}:${ep.episode}`;
  const epName = ep.name || ep.title || `Episode ${ep.episode}`;
  const offset = target.isResume && existing?.state?.timeOffset ? Math.floor(existing.state.timeOffset / 1000) : 0;
  return {
    item: currentDetailMeta,
    type: "series",
    videoId,
    title: epName,
    offset,
    backdrop: ep.thumbnail || currentDetailMeta.background
  };
}

function playCurrentDetailPrimary() {
  if (Date.now() < detailPlayHoldSuppressUntil) return;
  const t = getDetailPrimaryTarget();
  if (!t) return;
  startPlayback(t.item, t.type, t.videoId, t.title, t.offset, t.backdrop, false);
}

function openDetailStreamPickerPrimary() {
  const t = getDetailPrimaryTarget();
  if (!t) return;
  openPrePlayStreamPicker(t.item, t.type, t.videoId, t.title, t.offset, t.backdrop);
}

async function openPrePlayStreamPicker(item, type, videoId, title, startAtSec, backdropUrl) {
  if (!navigator.onLine) {
    showToast("Offline Mode — Connect to the internet to stream.");
    return;
  }
  if (partyRoom && !partyIsHost && !partyAllowGuestControls && !partyApplyingRemote) {
    showToast("You're in a Watch Party — leave the room to watch something else.", 3000);
    return;
  }
  if (!getEffectiveStreamAddons(false).length) {
    openSheet("Choose Stream", `<p style="color:var(--muted);">Sign in under Settings or add a custom stream add-on first.</p>`);
    return;
  }

  if (prePlayPickerAbortCtrl) {
    try { prePlayPickerAbortCtrl.abort(); } catch (e) {}
  }
  const pickerCtrl = new AbortController();
  prePlayPickerAbortCtrl = pickerCtrl;
  const myToken = ++prePlayPickerToken;

  openSheet(`Choose Stream — ${title}`, `<p style="color:var(--muted);">Finding streams...</p>`, { tall: true });

  const body = document.getElementById("sheetBody");
  const titleEl = document.getElementById("sheetTitle");
  const pickerFilters = { res: "all", size: "all", lang: "all", sort: "best" };
  let allRawStreams = [];
  let shellMounted = false;

  const filterRowHost = document.createElement("div");
  const statusBanner = document.createElement("div");
  statusBanner.style.cssText = "font-size:0.74rem; color:var(--muted); margin:0 2px 8px;";
  const listHost = document.createElement("div");

  const renderList = () => {
    listHost.innerHTML = "";
    const { filtered } = getIndexedFilteredStreams(allRawStreams, pickerFilters);
    if (titleEl) {
      titleEl.textContent = filtered.length === allRawStreams.length
        ? `Choose Stream (${allRawStreams.length})`
        : `Choose Stream (${filtered.length} of ${allRawStreams.length})`;
    }
    if (!filtered.length) {
      const empty = document.createElement("p");
      empty.style.cssText = "color:var(--muted); font-size:0.84rem; margin:8px 2px;";
      empty.textContent = "No streams match these filters.";
      listHost.appendChild(empty);
      return;
    }

    const PAGE_SIZE = 40;
    let renderedCount = 0;
    const listWrap = document.createElement("div");
    listHost.appendChild(listWrap);

    const moreBtn = document.createElement("button");
    moreBtn.className = "btn-secondary";
    moreBtn.style.cssText = "width:100%; margin-top:6px;";
    listHost.appendChild(moreBtn);

    const renderNextBatch = () => {
      const nextEnd = Math.min(filtered.length, renderedCount + PAGE_SIZE);
      for (let i = renderedCount; i < nextEnd; i++) {
        const { s, origIdx } = filtered[i];
        const btn = document.createElement("button");
        btn.className = "sheet-option";
        const shortName = (s._filename || s.title || s.name || "").split("\n")[0].slice(0, 58);
        btn.innerHTML = `
          <div>
            <div class="sheet-option-main">#${origIdx + 1} · ${escHtml(s._resText)}${s._hdrTag ? " • " + escHtml(s._hdrTag) : ""} • ${escHtml(s._sizeText || "—")} • ${escHtml(s._container)}${s._isCached ? " ⚡" : ""}</div>
            <div class="sheet-option-sub">${escHtml(s._addon)}${shortName ? " — " + escHtml(shortName) : ""}</div>
          </div>
          <span style="color:var(--progress); font-weight:700; display:inline-flex; align-items:center;">${INLINE_PLAY_SVG}</span>
        `;
        btn.onclick = () => {
          const pickedList = allRawStreams.slice();
          closeSheet();
          startPlayback(item, type, videoId, title, startAtSec, backdropUrl, false, {
            preselectedStream: s,
            preloadedStreams: pickedList
          });
        };
        listWrap.appendChild(btn);
      }
      renderedCount = nextEnd;
      const remaining = filtered.length - renderedCount;
      if (remaining > 0) {
        moreBtn.textContent = `Show More (${remaining} remaining)`;
        moreBtn.classList.remove("hidden");
      } else {
        moreBtn.classList.add("hidden");
      }
    };
    moreBtn.onclick = renderNextBatch;
    renderNextBatch();
  };

  const renderFilterBar = () => {
    filterRowHost.innerHTML = "";
    if (allRawStreams.length <= 1) return;
    const { indexed } = getIndexedFilteredStreams(allRawStreams, pickerFilters);
    const filterRow = document.createElement("div");
    filterRow.className = "stream-filter-row";

    const makeSel = (options, initialVal, onChange) => {
      const sel = document.createElement("select");
      sel.className = "stream-filter-select";
      options.forEach(([val, label]) => {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = label;
        sel.appendChild(opt);
      });
      if (options.some(([val]) => val === initialVal)) sel.value = initialVal;
      sel.classList.toggle("is-active", sel.value !== options[0][0]);
      sel.onchange = () => {
        sel.classList.toggle("is-active", sel.value !== options[0][0]);
        onChange(sel.value);
      };
      return sel;
    };

    const resOrder = ["4K", "1080p", "720p", "480p", "Other"];
    const presentRes = resOrder.filter(r => indexed.some(x => x.resBucket === r));
    if (presentRes.length > 1) {
      if (pickerFilters.res !== "all" && !presentRes.includes(pickerFilters.res)) pickerFilters.res = "all";
      filterRow.appendChild(makeSel(
        [["all", "Res: All"], ...presentRes.map(r => [r, r])],
        pickerFilters.res,
        v => { pickerFilters.res = v; renderList(); }
      ));
    } else {
      pickerFilters.res = "all";
    }

    const sizeDefs = [["lt2", "< 2 GB"], ["2to6", "2–6 GB"], ["6to15", "6–15 GB"], ["15plus", "15 GB+"]];
    const presentSizes = sizeDefs.filter(([k]) => indexed.some(x => x.sizeBucket === k));
    if (presentSizes.length > 1) {
      if (pickerFilters.size !== "all" && !presentSizes.some(([k]) => k === pickerFilters.size)) pickerFilters.size = "all";
      filterRow.appendChild(makeSel(
        [["all", "Size: Any"], ...presentSizes],
        pickerFilters.size,
        v => { pickerFilters.size = v; renderList(); }
      ));
    } else {
      pickerFilters.size = "all";
    }

    const langOpts = [];
    if (indexed.some(x => x.langs.has("multi"))) langOpts.push(["multi", "Multi / Dual"]);
    for (const l of LANGUAGE_LIST) {
      if (l.streamRe && indexed.some(x => x.langs.has(l.code))) langOpts.push([l.code, l.name]);
    }
    if (langOpts.length > 0) {
      if (pickerFilters.lang !== "all" && !langOpts.some(([k]) => k === pickerFilters.lang)) pickerFilters.lang = "all";
      filterRow.appendChild(makeSel(
        [["all", "Lang: All"], ...langOpts],
        pickerFilters.lang,
        v => { pickerFilters.lang = v; renderList(); }
      ));
    } else {
      pickerFilters.lang = "all";
    }

    if (indexed.some(x => (x.s._sizeBytes || 0) > 0)) {
      filterRow.appendChild(makeSel(
        [["best", "Sort: Best"], ["small", "Smallest"], ["large", "Largest"]],
        pickerFilters.sort,
        v => { pickerFilters.sort = v; renderList(); }
      ));
    }

    if (filterRow.children.length) filterRowHost.appendChild(filterRow);
  };

  const applyUpdate = (rawList, isFinal = false) => {
    if (myToken !== prePlayPickerToken || pickerCtrl.signal.aborted) return;
    allRawStreams = Array.isArray(rawList) ? rawList : [];

    if (!allRawStreams.length) {
      if (isFinal) {
        if (titleEl) titleEl.textContent = `Choose Stream — ${title}`;
        body.innerHTML = `<p style="color:var(--muted);">No streams found.</p>`;
      }
      return;
    }

    if (!shellMounted) {
      shellMounted = true;
      body.innerHTML = "";
      body.appendChild(filterRowHost);
      body.appendChild(statusBanner);
      body.appendChild(listHost);
    }

    if (isFinal) {
      statusBanner.textContent = "";
      statusBanner.classList.add("hidden");
    } else {
      statusBanner.textContent = "Checking remaining sources…";
      statusBanner.classList.remove("hidden");
    }

    renderFilterBar();
    renderList();
  };

  const seriesIdForSig = type === "series" ? (item?._id || item?.id || videoId.split(":")[0]) : null;
  let preferredSig = seriesIdForSig ? getSeriesSignature(seriesIdForSig) : null;
  if (preferredSig && isPreferMp4Enabled() && preferredSig.container === "MKV") preferredSig = null;
  const cachedStream = getCachedStream(videoId);

  let lateMerged = false;
  const initialStreams = await fetchAndProcessStreams(
    type,
    videoId,
    false,
    preferredSig,
    pickerCtrl.signal,
    updatedList => {
      lateMerged = true;
      applyUpdate(updatedList, true);
    },
    null,
    cachedStream?._addon || ""
  );
  if (myToken !== prePlayPickerToken || pickerCtrl.signal.aborted) return;
  applyUpdate(initialStreams, lateMerged || getEffectiveStreamAddons(false).length <= 1);
}

function downloadCurrentDetailPrimary() {
  if (!currentDetailMeta) return;
  if (currentDetailMeta.type === "movie") {
    openDownloadPicker("movie", currentDetailMeta._id, currentDetailMeta.name, currentDetailMeta.poster || currentDetailMeta.background, "");
    return;
  }
  const target = getPrimarySeriesEpisode(currentDetailMeta);
  if (!target?.ep) return;
  const ep = target.ep;
  const videoId = ep.id || `${currentDetailMeta._id}:${ep.season}:${ep.episode}`;
  const epName = ep.name || ep.title || `Episode ${ep.episode}`;
  openDownloadPicker("series", videoId, `${currentDetailMeta.name} (${ep.season}×${ep.episode})`, currentDetailMeta.poster || ep.thumbnail, currentDetailMeta.name, epName);
}

function closeDetail() {
  const detailEl = document.getElementById("detailView");
  detailEl.classList.remove("is-dragging", "is-open");
  detailEl.style.transform = "";
  syncBodyScrollLock();
  clearTimeout(detailEl._closeTimer);
  detailEl._closeTimer = setTimeout(() => {
    if (!detailEl.classList.contains("is-open")) detailEl.classList.add("hidden");
  }, 310);
}

function updateDetailLibIcon() {
  if (!currentDetailMeta) return;
  const inLib = isInLibrary(libraryMap[currentDetailMeta._id]);
  const btn = document.getElementById("detailLibBtn");
  const icon = document.getElementById("detailLibIcon");
  const label = document.getElementById("detailLibLabel");
  btn.classList.toggle("active-list", inLib);
  if (inLib) {
    icon.innerHTML = `<polyline points="20 6 9 17 4 12"></polyline>`;
    label.textContent = "In List";
  } else {
    icon.innerHTML = `<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>`;
    label.textContent = "Add to List";
  }
}

async function toggleLibraryCurrent() {
  if (!currentDetailMeta) return;
  const id = currentDetailMeta._id;
  const existing = libraryMap[id];
  const now = new Date().toISOString();
  const willRemove = isInLibrary(existing);
  const updated = {
    _id: id, name: currentDetailMeta.name, type: currentDetailMeta.type,
    poster: currentDetailMeta.poster || "", posterShape: "poster", background: currentDetailMeta.background || "",
    removed: willRemove, temp: willRemove ? Boolean(existing?.state?.timeOffset > 0) : false,
    _ctime: existing?._ctime || now, _mtime: now,
    state: existing?.state || { lastWatched: now, timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0, duration: 0, video_id: id, watched: "", noNotif: false }
  };
  if (!authKey) {
    if (willRemove) delete libraryMap[id];
    else libraryMap[id] = updated;
    saveLocalLibraryMap();
    renderContinueWatchingFromLibrary();
    showToast(willRemove ? "Removed from Library" : "Added to Library");
  } else {
    libraryMap[id] = updated;
  }
  updateDetailLibIcon();
  if (activeTab === "library") renderLibraryTab();
  if (authKey) {
    try {
      await stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updated] });
      if (activeTab === "library") renderLibraryTab();
    } catch (e) {}
  }
}

// --- Stream Persistence & Smart Next-Episode Signature Helpers ---
function parseStreamSignature(stream) {
  const text = `${stream.name || ""} ${stream.title || ""} ${stream.description || ""} ${stream._filename || stream.behaviorHints?.filename || ""}`;
  const res = (text.match(/(2160p|4k|1080p|720p|480p)/i) || [""])[0].toLowerCase();
  const codec = (text.match(/(x265|h\.?265|hevc|x264|h\.?264|avc|av1)/i) || [""])[0].toLowerCase().replace(".", "");
  const grpMatch = text.match(/(?:\[([a-z0-9_\-]{2,18})\]|-([a-z0-9]{2,14})(?:\.[a-z0-9]{2,4})?$)/i);
  const grp = (grpMatch ? (grpMatch[1] || grpMatch[2] || "") : "").toLowerCase();
  return { addon: (stream._addon || "").toLowerCase(), res, codec, grp, container: stream._container || "" };
}

function normStreamReleaseTitle(stream) {
  const raw = String(stream?.title || stream?.description || stream?.name || "").split(/\r?\n/)[0] || "";
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 140);
}

function saveCachedStream(videoId, stream) {
  if (!videoId || !stream?.url) return;
  try {
    localStorage.setItem(`vanta_stream_${videoId}`, JSON.stringify({
      url: stream.url, name: stream.name || "", title: stream.title || "",
      description: stream.description || "",
      normTitle: normStreamReleaseTitle(stream),
      _addon: stream._addon || "", _filename: stream._filename || "",
      _resText: stream._resText || "HD",
      _sizeBytes: Number(stream._sizeBytes || stream.behaviorHints?.videoSize || 0),
      _sizeText: stream._sizeText || "",
      _container: stream._container || "STREAM", _isConfirmedMkv: Boolean(stream._isConfirmedMkv),
      _isCached: Boolean(stream._isCached), audioLang: getPreferredAudioLang(), savedAt: Date.now()
    }));
  } catch (e) {}
}

function getCachedStream(videoId) {
  try {
    const raw = localStorage.getItem(`vanta_stream_${videoId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.url ? parsed : null;
  } catch (e) { return null; }
}

function findCachedStreamMatchIndex(streams, cached) {
  if (!Array.isArray(streams) || !streams.length || !cached) return -1;
  // 1. Exact URL match
  let idx = streams.findIndex(s => s.url === cached.url);
  if (idx >= 0) return idx;
  // 2. Exact filename match (case-insensitive)
  if (cached._filename) {
    const fn = String(cached._filename).trim().toLowerCase();
    idx = streams.findIndex(s => s._filename && String(s._filename).trim().toLowerCase() === fn);
    if (idx >= 0) return idx;
  }
  const cAddon = String(cached._addon || "").trim().toLowerCase();
  const cBytes = Number(cached._sizeBytes || 0);
  // 3. Exact byte-size match (prefer same add-on first)
  if (cBytes > 0) {
    if (cAddon) {
      idx = streams.findIndex(s => Number(s._sizeBytes || 0) === cBytes && String(s._addon || "").trim().toLowerCase() === cAddon);
      if (idx >= 0) return idx;
    }
    idx = streams.findIndex(s => Number(s._sizeBytes || 0) === cBytes);
    if (idx >= 0) return idx;
  }
  // 4. Strict fallback: same add-on + same formatted size + same normalized release title
  const cSize = String(cached._sizeText || "").trim().toUpperCase();
  const cNorm = String(cached.normTitle || normStreamReleaseTitle(cached) || "");
  if (cAddon && cSize && cNorm.length >= 6) {
    idx = streams.findIndex(s =>
      String(s._addon || "").trim().toLowerCase() === cAddon &&
      String(s._sizeText || "").trim().toUpperCase() === cSize &&
      normStreamReleaseTitle(s) === cNorm
    );
    if (idx >= 0) return idx;
  }
  return -1;
}

function saveSeriesSignature(seriesId, stream) {
  if (!seriesId || !stream) return;
  try {
    localStorage.setItem(`vanta_series_sig_${seriesId}`, JSON.stringify(parseStreamSignature(stream)));
  } catch (e) {}
}

function getSeriesSignature(seriesId) {
  try {
    const raw = localStorage.getItem(`vanta_series_sig_${seriesId}`);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

// --- Stream Scraping, Isolation, Deduplication & Ranking ---
function processRawStreams(results, isLive = false, preferredSig = null, mediaType = "") {
  const placeholderRe = /match not found|has ended|stream offline|no streams? available/i;
  const httpStreams = results.filter(s => {
    if (!s.url || !s.url.startsWith("http")) return false;
    const metaText = `${s.name || ""} ${s.title || ""} ${s.description || ""}`;
    if (placeholderRe.test(metaText)) return false;
    return true;
  });

  const ranked = rankStreams(httpStreams, isLive, preferredSig, mediaType);
  const seenKeys = new Set();
  const deduped = [];
  for (const s of ranked) {
    const key = s._filename ? `${s._filename.toLowerCase()}|${s._sizeText}` : s.url;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(s);
  }
  return deduped;
}

function normalizeAddonUrl(input) {
  let url = String(input || "").trim();
  if (!url) return null;
  if (/^stremio:\/\//i.test(url)) url = "https://" + url.slice("stremio://".length);
  if (!/^https?:\/\//i.test(url)) return null;
  const baseUrl = url.replace(/\/manifest\.json(\?.*)?$/i, "").replace(/\/$/, "");
  if (!baseUrl) return null;
  return { baseUrl, manifestUrl: `${baseUrl}/manifest.json` };
}

function fallbackAddonName(baseUrl, idx = 0) {
  try {
    const u = new URL(baseUrl);
    const part = u.hostname.replace(/^www\./, "").split(".")[0] || `Custom #${idx + 1}`;
    return part.charAt(0).toUpperCase() + part.slice(1);
  } catch (e) {
    return `Custom #${idx + 1}`;
  }
}

function getCustomAddonScopeKey() {
  return (authKey && activeProfile?.id) ? String(activeProfile.id) : "local";
}

function getCustomAddonStorageKey() {
  return `vanta_custom_addons_${getCustomAddonScopeKey()}`;
}

function getCustomAddonModeStorageKey() {
  return `vanta_custom_addon_mode_${getCustomAddonScopeKey()}`;
}

function getCustomAddonMode() {
  const key = getCustomAddonModeStorageKey();
  const scoped = localStorage.getItem(key);
  if (scoped === "merge" || scoped === "override") return scoped;
  if (!authKey || isMasterProfileActive()) {
    const legacy = localStorage.getItem("vanta_custom_addon_mode");
    if (legacy === "merge" || legacy === "override") {
      try { localStorage.setItem(key, legacy); } catch (e) {}
      return legacy;
    }
  }
  return "merge";
}

function setCustomAddonMode(mode) {
  const clean = mode === "override" ? "override" : "merge";
  try { localStorage.setItem(getCustomAddonModeStorageKey(), clean); } catch (e) {}
}

function loadCustomAddonStore() {
  const scopedKey = getCustomAddonStorageKey();
  const existing = localStorage.getItem(scopedKey);
  if (existing !== null) {
    try {
      const parsed = JSON.parse(existing);
      if (Array.isArray(parsed)) return parsed.filter(a => a && a.baseUrl);
    } catch (e) {}
  }
  // Only migrate legacy shared device add-ons once for Master (or signed-out local); secondary profiles start isolated
  if (authKey && !isMasterProfileActive()) return [];
  const legacyListRaw = localStorage.getItem("vanta_custom_stream_addons_list");
  if (legacyListRaw !== null) {
    try {
      const parsed = JSON.parse(legacyListRaw);
      if (Array.isArray(parsed)) {
        const cleaned = parsed.filter(a => a && a.baseUrl);
        saveCustomAddonStore(cleaned);
        return cleaned;
      }
    } catch (e) {}
  }
  const legacy = (localStorage.getItem("vanta_custom_stream_addons") || "").trim();
  if (!legacy) return [];
  const migrated = [];
  const seen = new Set();
  legacy.split(/[\n,]+/).map(s => s.trim()).filter(Boolean).forEach((line, idx) => {
    const norm = normalizeAddonUrl(line);
    if (!norm || seen.has(norm.baseUrl)) return;
    seen.add(norm.baseUrl);
    migrated.push({
      name: fallbackAddonName(norm.baseUrl, idx),
      baseUrl: norm.baseUrl,
      manifestUrl: norm.manifestUrl,
      types: ["movie", "series"],
      idPrefixes: ["tt"]
    });
  });
  saveCustomAddonStore(migrated);
  return migrated;
}

function saveCustomAddonStore(list) {
  try {
    localStorage.setItem(getCustomAddonStorageKey(), JSON.stringify(list || []));
  } catch (e) {}
}

function renderCustomAddonsList() {
  const wrap = document.getElementById("customAddonsList");
  if (!wrap) return;
  const list = loadCustomAddonStore();
  wrap.innerHTML = "";
  if (!list.length) {
    wrap.innerHTML = `<div class="custom-addon-empty">No custom stream add-ons added yet.</div>`;
    return;
  }
  list.forEach(addon => {
    const row = document.createElement("div");
    row.className = "custom-addon-row";
    let hostText = addon.baseUrl;
    try {
      const u = new URL(addon.baseUrl);
      hostText = u.hostname + (u.pathname && u.pathname !== "/" ? u.pathname.slice(0, 28) + (u.pathname.length > 28 ? "…" : "") : "");
    } catch (e) {}
    row.innerHTML = `
      <div class="custom-addon-info">
        <div class="custom-addon-name">${escHtml(addon.name || "Custom Add-on")}</div>
        <div class="custom-addon-host">${escHtml(hostText)}</div>
      </div>
      <button class="dl-del-btn">Remove</button>
    `;
    row.querySelector(".dl-del-btn").onclick = () => removeCustomStreamAddon(addon.baseUrl);
    wrap.appendChild(row);
  });
}

async function addCustomStreamAddon() {
  if (!canActiveProfileManageAddons()) {
    showToast("Add-on management is locked for this profile.");
    return;
  }
  const input = document.getElementById("customAddonUrlIn");
  const btn = document.getElementById("addCustomAddonBtn");
  if (!input || !btn) return;
  const norm = normalizeAddonUrl(input.value);
  if (!norm) {
    showToast("Enter a valid https:// or stremio:// manifest URL.");
    return;
  }
  const list = loadCustomAddonStore();
  if (list.some(a => a.baseUrl === norm.baseUrl)) {
    showToast("That add-on is already added.");
    return;
  }

  btn.disabled = true;
  btn.textContent = "Adding...";
  let name = fallbackAddonName(norm.baseUrl, list.length);
  let types = ["movie", "series"];
  let idPrefixes = ["tt"];
  let catalogs = [];
  let hasStream = true;
  let hasSubs = false;

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const res = await proxiedFetch(norm.manifestUrl, { signal: ctrl.signal });
    clearTimeout(t);
    if (res.ok) {
      const manifest = await res.json();
      if (manifest?.name) name = String(manifest.name).trim();
      const resources = manifest?.resources || [];
      hasStream = resources.length ? resources.some(r => r === "stream" || r?.name === "stream") : true;
      hasSubs = resources.some(r => r === "subtitles" || r?.name === "subtitles");
      const streamRes = resources.find(r => typeof r === "object" && r?.name === "stream");
      const mTypes = streamRes?.types || manifest?.types;
      const mPrefixes = streamRes?.idPrefixes || manifest?.idPrefixes;
      if (Array.isArray(mTypes) && mTypes.length) types = mTypes;
      if (Array.isArray(mPrefixes) && mPrefixes.length) idPrefixes = mPrefixes;
      if (Array.isArray(manifest?.catalogs)) {
        catalogs = manifest.catalogs.map(c => ({
          id: c.id,
          type: c.type,
          name: c.name || "",
          ...(Array.isArray(c.genres) ? { genres: c.genres.slice(0, 60) } : {}),
          ...(Array.isArray(c.extraSupported) ? { extraSupported: c.extraSupported.slice(0, 10) } : {}),
          ...(Array.isArray(c.extraRequired) ? { extraRequired: c.extraRequired.slice(0, 10) } : {}),
          extra: Array.isArray(c.extra) ? c.extra.map(ex => ({
            name: ex.name,
            isRequired: Boolean(ex.isRequired),
            ...(Array.isArray(ex.options) ? { options: ex.options.slice(0, 60) } : {})
          })) : []
        }));
      }
    }
  } catch (e) {}

  list.push({ name, baseUrl: norm.baseUrl, manifestUrl: norm.manifestUrl, types, idPrefixes, catalogs, hasStream, hasSubs });
  saveCustomAddonStore(list);
  liveLoaded = false;
  rebuildCatalogDefsWithCustom();
  refreshDiscoverControls(true);
  localStorage.removeItem(HOME_CACHE_KEY);
  loadHomeCatalogRows();
  if (activeTab === "discover") loadDiscover(false);
  input.value = "";
  btn.disabled = false;
  btn.textContent = "Add";
  renderCustomAddonsList();
  updateSettingsSummaries();
  showToast(`Added ${name} (this device & profile only)`);
}

function removeCustomStreamAddon(baseUrl) {
  if (!canActiveProfileManageAddons()) {
    showToast("Add-on management is locked for this profile.");
    return;
  }
  const list = loadCustomAddonStore().filter(a => a.baseUrl !== baseUrl);
  saveCustomAddonStore(list);
  rebuildCatalogDefsWithCustom();
  refreshDiscoverControls(true);
  liveLoaded = false;
  localStorage.removeItem(HOME_CACHE_KEY);
  loadHomeCatalogRows();
  if (activeTab === "discover") loadDiscover(false);
  renderCustomAddonsList();
  updateSettingsSummaries();
  showToast("Custom add-on removed.");
}

function getCustomStreamAddons() {
  return loadCustomAddonStore()
    .filter(a => a.hasStream !== false)
    .map((a, idx) => {
      const baseName = a.name || fallbackAddonName(a.baseUrl, idx);
      return {
        name: /\(Vanta\)$/i.test(baseName) ? baseName : `${baseName} (Vanta)`,
        baseUrl: a.baseUrl,
        types: Array.isArray(a.types) && a.types.length ? a.types : ["movie", "series"],
        idPrefixes: Array.isArray(a.idPrefixes) && a.idPrefixes.length ? a.idPrefixes : ["tt"]
      };
    });
}

function isSyncSubtitleAddonName(nameOrUrl) {
  return /subtitles?[\s._-]*sync|subsync|autosync|alass|ffsubsync/i.test(String(nameOrUrl || ""));
}

function getCustomSubtitleAddons() {
  return loadCustomAddonStore()
    .filter(a => a.hasSubs === true)
    .map((a, idx) => {
      const baseName = a.name || fallbackAddonName(a.baseUrl, idx);
      return {
        name: /\(Vanta\)$/i.test(baseName) ? baseName : `${baseName} (Vanta)`,
        baseUrl: a.baseUrl,
        _isCustom: true,
        _isFallback: false
      };
    });
}

function getEffectiveSubtitleAddons() {
  const custom = getCustomSubtitleAddons();
  const mode = getCustomAddonMode();
  const base = (mode === "override" && custom.length) ? [] : subtitleAddons;
  const merged = [];
  const seen = new Set();
  const pushUnique = a => {
    if (!a?.baseUrl) return;
    const key = String(a.baseUrl).replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({
      name: a.name || "Subtitles",
      baseUrl: a.baseUrl,
      _isCustom: Boolean(a._isCustom),
      _isFallback: Boolean(a._isFallback),
      _isSyncAddon: isSyncSubtitleAddonName(`${a.name || ""} ${a.baseUrl || ""}`)
    });
  };
  custom.forEach(pushUnique);
  base.forEach(pushUnique);
  if (!merged.length) {
    pushUnique({ name: "OpenSubtitles v3", baseUrl: FALLBACK_SUB_ADDON, _isFallback: true });
  }
  return merged;
}

function getSubtitlePriorityRank(sub) {
  const hay = `${sub?._source || ""} ${sub?.id || ""} ${sub?.title || ""} ${sub?.label || ""}`;
  if (sub?._isSyncAddon || /\bsynced\b/i.test(hay)) return 0;
  if (sub?._isFallback || String(sub?._addonBaseUrl || "").includes("opensubtitles-v3.strem.io")) return 2;
  return 1;
}

function getEffectiveStreamAddons(isLive = false, preferredSource = null) {
  const custom = getCustomStreamAddons();
  if (isLive) {
    const customLive = custom.filter(a => a.types.some(isLiveTypeName) || isLiveAddonName(`${a.name} ${a.baseUrl}`));
    const merged = [];
    const seen = new Set();
    const pushUnique = a => {
      if (!a?.baseUrl || seen.has(a.baseUrl)) return;
      seen.add(a.baseUrl);
      merged.push(a);
    };
    if (preferredSource?.baseUrl) pushUnique({ name: preferredSource.name || "Live", baseUrl: preferredSource.baseUrl, types: [], idPrefixes: [] });
    customLive.forEach(pushUnique);
    liveStreamAddons.forEach(pushUnique);
    if (!merged.length) streamAddons.forEach(pushUnique);
    return merged;
  }
  const mode = getCustomAddonMode();
  if (mode === "override" && custom.length) return custom;
  if (!custom.length) return streamAddons;
  const seen = new Set(custom.map(a => a.baseUrl));
  return [...custom, ...streamAddons.filter(a => !seen.has(a.baseUrl))];
}

async function fetchAndProcessStreams(type, videoId, isLive = false, preferredSig = null, parentSignal = null, onLateMerge = null, preferredSource = null, cachedAddonName = "") {
  const pool = getEffectiveStreamAddons(isLive, preferredSource);
  const eligible = pool.filter(addon => {
    if (!isLive) {
      if (addon.types?.length && !addon.types.includes(type)) return false;
      if (addon.idPrefixes?.length && !addon.idPrefixes.some(p => videoId.startsWith(p))) return false;
    }
    return true;
  });

  if (!eligible.length) return [];

  const CACHED_ADDON_WAIT_CAP_MS = 3500;
  const targetCachedAddon = String(cachedAddonName || "").trim().toLowerCase();
  const waitingForCachedAddon = Boolean(
    !isLive &&
    targetCachedAddon &&
    eligible.some(a => String(a.name || "").trim().toLowerCase() === targetCachedAddon)
  );
  let cachedAddonDone = !waitingForCachedAddon;
  let cachedWaitTimedOut = false;

  const collected = [];
  let completedCount = 0;
  let resolvedEarly = false;
  let earlyTimer = null;
  let cachedCapTimer = null;

  return new Promise(resolve => {
    const finishEarlyIfReady = () => {
      if (resolvedEarly) return;
      if (!cachedAddonDone && !cachedWaitTimedOut) return;
      const processed = processRawStreams(collected, isLive, preferredSig, type);
      const prefLang = getPreferredAudioLang();
      const preferMp4 = !isLive && isPreferMp4Enabled();
      const needsNonEngMatch = !isLive && prefLang !== "any" && prefLang !== "eng";
      const hasStrongMatch = isLive
        ? processed.length > 0
        : needsNonEngMatch
          ? processed.some(s => !s._isUncached && s._isCached && (!s._isConfirmedMkv || isMkvWasmSupported()) && s._matchesPrefLang && (!preferMp4 || s._container === "MP4" || s._container === "HLS"))
          : preferMp4
            ? processed.some(s => !s._isUncached && s._isCached && (s._container === "MP4" || s._container === "HLS") && s._score >= 250)
            : processed.some(s => !s._isUncached && s._isCached && (!s._isConfirmedMkv || isMkvWasmSupported()) && s._score >= 100);
      if (hasStrongMatch) {
        resolvedEarly = true;
        clearTimeout(earlyTimer);
        clearTimeout(cachedCapTimer);
        resolve(processed);
      }
    };

    if (waitingForCachedAddon && onLateMerge) {
      cachedCapTimer = setTimeout(() => {
        cachedWaitTimedOut = true;
        if (!resolvedEarly && collected.length > 0) finishEarlyIfReady();
      }, CACHED_ADDON_WAIT_CAP_MS);
    }

    const requests = eligible.map(addon => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ADDON_SCRAPE_TIMEOUT_MS);
      const onParentAbort = () => ctrl.abort();
      if (parentSignal) parentSignal.addEventListener("abort", onParentAbort, { once: true });
      const isCachedAddon = waitingForCachedAddon && String(addon.name || "").trim().toLowerCase() === targetCachedAddon;
      return proxiedFetch(`${addon.baseUrl}/stream/${type}/${videoId}.json`, { signal: ctrl.signal })
        .then(r => r.json())
        .then(d => {
          const items = (d.streams || []).map(s => ({ ...s, _addon: addon.name }));
          if (items.length) collected.push(...items);
        })
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer);
          if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
          completedCount++;
          if (isCachedAddon) {
            cachedAddonDone = true;
            clearTimeout(cachedCapTimer);
          }
          if (resolvedEarly && onLateMerge && !parentSignal?.aborted) {
            onLateMerge(processRawStreams(collected, isLive, preferredSig, type));
          } else if (!resolvedEarly && onLateMerge && collected.length > 0) {
            if (isCachedAddon && earlyTimer) {
              // Cached add-on just arrived after another add-on already started the early window -> evaluate now
              finishEarlyIfReady();
            } else if (!earlyTimer) {
              earlyTimer = setTimeout(finishEarlyIfReady, EARLY_START_WINDOW_MS);
            }
          }
        });
    });

    Promise.all(requests).then(() => {
      clearTimeout(earlyTimer);
      clearTimeout(cachedCapTimer);
      const finalList = processRawStreams(collected, isLive, preferredSig, type);
      if (!resolvedEarly) {
        resolvedEarly = true;
        resolve(finalList);
      } else if (onLateMerge && !parentSignal?.aborted) {
        onLateMerge(finalList);
      }
    });
  });
}

function rankStreams(streams, isLive = false, preferredSig = null, mediaType = "") {
  const prefRes = localStorage.getItem("alder_res") || "1080p";
  const prefSize = localStorage.getItem("vanta_stream_size") || "balanced";
  const prefLang = getPreferredAudioLang();
  const preferMp4 = !isLive && isPreferMp4Enabled();

  const uncachedRe = /(⏳|⬇|☁️?|📥|💤|❌|✖|🧲|uncached|not cached|caching to debrid|\[(?:tb|rd|ad|pm|dl|ed|oc) download\]|\bdownload\b)/i;
  const cachedRe = /(⚡|✅|(?:tb|rd|ad|pm|dl|ed|oc)\+|instant|cached)/i;
  const prefLangObj = LANGUAGE_LIST.find(l => l.code === prefLang);
  const multiLangRe = /(\bmulti\b|\bdual[\s.-]?audio\b|\bdual\b)/i;
  const anyForeignRe = /(?:^|[^a-z0-9])(?:\d+x)?(ita|italian|subita|french|fre|vf|vff|vfi|truefrench|subfrench|vostfr|esp|spa|spanish|latino|latam|lat|castellano|ger|german|rus|russian|ukr|ukrainian|hin|hindi|tam|tamil|tel|telugu|por|portuguese|dublado|pol|polish|pl|tur|turkish|jpn|japanese|kor|korean|chi|chinese|cze|czech|hun|hungarian|ara|arabic|dut|dutch|swe|swedish|nor|norwegian|dan|danish|fin|finnish|gre|greek|rom|romanian|vie|vietnamese|tha|thai)(?=[^a-z0-9]|$)|🇫🇷|🇪🇸|🇮🇹|🇩🇪|🇷🇺|🇺🇦|🇧🇷|🇵🇹|🇮🇳|🇵🇱|🇹🇷|🇲🇽|🇯🇵|🇰🇷|🇨🇳|🇳🇱|🇨🇿|🇭🇺|🇸🇪|🇳🇴|🇩🇰|🇫🇮|🇬🇷|🇷🇴/i;

  return streams.map(s => {
    const filename = s.behaviorHints?.filename || "";
    const text = `${s.name || ""} ${s.title || ""} ${s.description || ""} ${filename} ${s.url}`;
    let score = 0;

    const isMp4 = /\.mp4\b|\bmp4\b/i.test(filename || text);
    const isHls = /\.m3u8\b|hls/i.test(text);
    const isConfirmedMkv = /\.mkv\b/i.test(filename) || (/\.mkv\b|\bmkv\b/i.test(text) && !isMp4 && !isHls);
    const isUncached = !isLive && uncachedRe.test(text) && !/⚡|✅|(?:tb|rd|ad|pm|dl|ed|oc)\+/i.test(text);
    const isCached = cachedRe.test(text) && !isUncached;

    const is2160 = /\b(2160p|4k|uhd)\b/i.test(text);
    const is1080 = /\b1080p\b/i.test(text);
    const is720 = /\b720p\b/i.test(text);
    const is480 = /\b(480p|360p|sd)\b/i.test(text);
    const streamRes = is2160 ? "2160p" : is1080 ? "1080p" : is720 ? "720p" : is480 ? "480p" : "";

    if (isLive) {
      if (isHls) score += 120;
    } else {
      if (isUncached) score -= 900;
      if (isCached) score += 100;

      // Preferred Resolution takes top priority among cached, playable streams
      if (streamRes && streamRes === prefRes) {
        score += 320;
      } else if (prefRes === "2160p") {
        if (streamRes === "1080p") score += 140;
        else if (streamRes === "720p") score += 40;
      } else if (prefRes === "1080p") {
        if (streamRes === "2160p") score += 100;
        else if (streamRes === "720p") score += 80;
      } else if (prefRes === "720p") {
        if (streamRes === "1080p") score += 120;
        else if (streamRes === "2160p") score += 40;
      }
      if (is480 && (prefRes === "2160p" || prefRes === "1080p")) {
        score -= 140;
      }

      let matchesPrefLang = false;
      let isMultiLang = false;
      let isWrongForeignLang = false;
      if (prefLang !== "any" && prefLangObj?.streamRe) {
        matchesPrefLang = prefLangObj.streamRe.test(text);
        isMultiLang = multiLangRe.test(text);
        const hasForeign = anyForeignRe.test(text);
        isWrongForeignLang = Boolean(hasForeign && !matchesPrefLang);
        if (prefLang === "eng") {
          if (matchesPrefLang && !hasForeign) score += 90;
          else if (hasForeign && !matchesPrefLang) score -= 240;
          else if (hasForeign && matchesPrefLang) score -= 80;
        } else {
          if (matchesPrefLang) score += 260;
          else if (isMultiLang) score += 110;
          else if (hasForeign) score -= 240;
        }
      }

      // Within the same resolution tier, lightly prefer native MP4/HLS over MKV for faster startup,
      // or strongly prioritize Safari/AirPlay-safe MP4/HLS when Prefer MP4 (AirPlay) is enabled.
      const mkvOk = isMkvWasmSupported();
      const isSafeModeCorsBlockedMkv = Boolean(isConfirmedMkv && isDebridSafeMode() && isSafeModeCorsBlockedHost(s.url));
      const hasDvForMp4Check = /\bdv\b|\bdovi\b|dolby[\s.-]?vision/i.test(text);
      const hasUnsafeHevcMp4 = /\bhev1\b/i.test(text) || (/\b(x265|h\.?265|hevc)\b/i.test(text) && !/\bhvc1\b/i.test(text));
      const isSafariSafeMp4 = isMp4 && !isConfirmedMkv && !hasDvForMp4Check && !hasUnsafeHevcMp4;
      const nonEngInspectMkv = prefLang !== "any" && prefLang !== "eng" && !matchesPrefLang && mkvOk && !isSafeModeCorsBlockedMkv;
      if (preferMp4) {
        if (isSafariSafeMp4 && !isWrongForeignLang) score += 280;
        else if (isHls && !isWrongForeignLang) score += 240;
        if (isConfirmedMkv) score -= (mkvOk ? 140 : 260);
      } else {
        if (nonEngInspectMkv) {
          if (isConfirmedMkv) score += isMultiLang ? 65 : 30;
        } else {
          if (isMp4) score += mkvOk ? 40 : 180;
          if (isHls) score += mkvOk ? 30 : 140;
        }
        if (isConfirmedMkv && !mkvOk) score -= 260;
      }
      if (isSafeModeCorsBlockedMkv) score -= 550;

      // Favor file sizes according to Stream Size preference (Balanced / Data Saver / Max Quality)
      const estSizeBytes = s.behaviorHints?.videoSize || (() => {
        const sm = (parseSizeFromText(text) || "").match(/^(\d+(?:\.\d+)?)\s*(GB|MB)$/i);
        if (!sm) return 0;
        return Number(sm[1]) * (sm[2].toUpperCase() === "GB" ? 1073741824 : 1048576);
      })();
      if (estSizeBytes > 0) {
        const sizeGB = estSizeBytes / 1073741824;
        const allowSweetSpotBonus = !is480 || prefRes === "480p";
        if (prefSize === "saver") {
          if (mediaType === "series") {
            if (sizeGB >= 0.15 && sizeGB <= 1.5) { if (allowSweetSpotBonus) score += 95; }
            else if (sizeGB > 1.5 && sizeGB <= 3.0) { if (allowSweetSpotBonus) score += 35; }
            else if (sizeGB > 3.0 && sizeGB <= 6.0) score -= 60;
            else if (sizeGB > 6.0) score -= 120;
          } else {
            if (sizeGB >= 0.5 && sizeGB <= 4.0) { if (allowSweetSpotBonus) score += 95; }
            else if (sizeGB > 4.0 && sizeGB <= 8.0) { if (allowSweetSpotBonus) score += 35; }
            else if (sizeGB > 8.0 && sizeGB <= 15.0) score -= 80;
            else if (sizeGB > 15.0) score -= 120;
          }
        } else if (prefSize === "max") {
          if (mediaType === "series") {
            if (sizeGB >= 4.0) score += 75;
            else if (sizeGB >= 1.8) score += 40;
            else if (sizeGB < 0.8) score -= 20;
          } else {
            if (sizeGB >= 20.0) score += 85;
            else if (sizeGB >= 10.0) score += 50;
            else if (sizeGB >= 5.0) score += 20;
            else if (sizeGB < 3.0) score -= 30;
          }
        } else {
          // Balanced (default): sweet-spot encodes, strong penalty on massive 45-90 GB REMUXes
          if (mediaType === "series") {
            if (prefRes === "2160p" && streamRes === "2160p") {
              if (sizeGB >= 1.5 && sizeGB <= 6.5) score += 75;
              else if (sizeGB > 6.5 && sizeGB <= 12.0) score += 25;
              else if (sizeGB > 12.0 && sizeGB <= 20.0) score -= 45;
              else if (sizeGB > 20.0) score -= 95;
              else if (sizeGB < 1.0) score -= 15;
            } else {
              if (sizeGB >= 0.18 && sizeGB <= 2.5) { if (allowSweetSpotBonus) score += 75; }
              else if (sizeGB > 2.5 && sizeGB <= 5.5) { if (allowSweetSpotBonus) score += 35; }
              else if (sizeGB > 5.5 && sizeGB <= 10.0) score -= 10;
              else if (sizeGB > 10.0 && sizeGB <= 15.0) score -= 45;
              else if (sizeGB > 15.0) score -= 95;
              else if (sizeGB < 0.18) score -= 15;
            }
          } else {
            if (prefRes === "2160p" && streamRes === "2160p") {
              if (sizeGB >= 6.0 && sizeGB <= 22.0) score += 80;
              else if ((sizeGB >= 3.0 && sizeGB < 6.0) || (sizeGB > 22.0 && sizeGB <= 32.0)) score += 30;
              else if (sizeGB > 32.0 && sizeGB <= 45.0) score -= 60;
              else if (sizeGB > 45.0) score -= 110;
              else if (sizeGB < 2.5) score -= 20;
            } else {
              if (sizeGB >= 0.8 && sizeGB <= 8.5) { if (allowSweetSpotBonus) score += 75; }
              else if (sizeGB > 8.5 && sizeGB <= 15.0) { if (allowSweetSpotBonus) score += 30; }
              else if (sizeGB > 15.0 && sizeGB <= 25.0) score -= 45;
              else if (sizeGB > 25.0) score -= 95;
              else if (sizeGB < 0.45) score -= 25;
            }
          }
        }
      }

      // Video & HDR: boost HDR10; penalize DV MP4s (even hybrid DV+HDR10+, since Safari rejects dvhe/hev1 MP4s with a black screen), DV-only MKVs, and hev1 MP4s
      const hasHdr = /\b(hdr10\+?|hdr)\b/i.test(text);
      const hasDv = /\bdv\b|\bdovi\b|dolby[\s.-]?vision/i.test(text);
      if (hasHdr) score += (prefRes === "2160p" ? 25 : 10);
      if (isMp4 && !isConfirmedMkv && hasDv) score -= 220;
      else if (hasDv && !hasHdr) score -= 180;
      if (isMp4 && !isConfirmedMkv && /\bhev1\b/i.test(text)) score -= 180;
      else if (isMp4 && !isConfirmedMkv && /\b(x265|h\.?265|hevc)\b/i.test(text) && !/\bhvc1\b/i.test(text)) score -= 140;
      if (/\b(x264|h\.?264|avc)\b/i.test(text) && prefRes !== "2160p") score += 20;
      if (/\bav1\b/i.test(text)) score -= 220;

      // REMUX & Audio codecs
      if (/\bremux\b/i.test(text)) {
        if (prefSize === "max") score += 30;
        else if (prefSize === "saver") score -= 160;
        else score -= 90;
      }
      if (/\bopus\b/i.test(text)) score -= 280;
      if (/\baac\b|e-?ac-?3|\bddp\b|\bec-3\b/i.test(text)) score += 15;
      if (/truehd|dts[\s.-]?hd/i.test(text)) score -= 25;
    }

    const resMatch = text.match(/(2160p|4k|1080p|720p|480p)/i);
    const hdrTag = /\bhdr10\+/i.test(text) ? "HDR10+" : /\bhdr10\b/i.test(text) ? "HDR10" : /\bhdr\b/i.test(text) ? "HDR" : "";
    const parsedSizeBytes = s.behaviorHints?.videoSize || (() => {
      const sm = (parseSizeFromText(text) || "").match(/^(\d+(?:\.\d+)?)\s*(GB|MB)$/i);
      if (!sm) return 0;
      return Number(sm[1]) * (sm[2].toUpperCase() === "GB" ? 1073741824 : 1048576);
    })();

    // Smart series & Watch Party release matching: prioritize exact filename/size/group/res/codec
    if (!isLive && preferredSig) {
      const sig = parseStreamSignature({ ...s, _filename: filename });
      if (preferredSig.filename && filename && filename.trim().toLowerCase() === preferredSig.filename.trim().toLowerCase()) {
        score += 520;
      }
      if (preferredSig.sizeBytes > 0 && parsedSizeBytes > 0) {
        const relDiff = Math.abs(parsedSizeBytes - preferredSig.sizeBytes) / preferredSig.sizeBytes;
        if (relDiff <= 0.02) score += 280;
        else if (relDiff <= 0.08) score += 90;
      }
      if (preferredSig.addon && sig.addon === preferredSig.addon) score += 140;
      if (preferredSig.grp && sig.grp && sig.grp === preferredSig.grp) score += 180;
      if (preferredSig.res && sig.res === preferredSig.res) score += 60;
      if (preferredSig.codec && sig.codec === preferredSig.codec) score += 40;
    }
    return {
      ...s,
      _score: score,
      _filename: filename,
      _sizeBytes: parsedSizeBytes,
      _sizeText: parsedSizeBytes ? formatBytes(parsedSizeBytes) : parseSizeFromText(text),
      _resText: resMatch ? resMatch[1].toUpperCase() : (isLive ? "LIVE" : "HD"),
      _hdrTag: isLive ? "" : hdrTag,
      _container: isHls ? "HLS" : isMp4 ? "MP4" : isConfirmedMkv ? "MKV" : "STREAM",
      _isConfirmedMkv: isConfirmedMkv,
      _isUncached: isUncached,
      _isCached: isCached,
      _matchesPrefLang: Boolean(prefLang !== "any" && prefLangObj?.streamRe && prefLangObj.streamRe.test(text))
    };
  }).sort((a, b) => {
    const diff = b._score - a._score;
    if (Math.abs(diff) <= 15 && a._sizeBytes > 0 && b._sizeBytes > 0 && a._sizeBytes !== b._sizeBytes) {
      return a._sizeBytes - b._sizeBytes;
    }
    return diff;
  });
}

// --- Bottom Sheet Helpers ---
let sheetBackAction = null;
let sheetOpenedFromPlayerMenu = false;
function resolvePlayerMenuBackOpts(opts = null) {
  if (opts && typeof opts === "object" && "fromPlayerMenu" in opts) {
    sheetOpenedFromPlayerMenu = Boolean(opts.fromPlayerMenu);
  } else if (document.getElementById("bottomSheet")?.classList.contains("hidden")) {
    sheetOpenedFromPlayerMenu = false;
  }
  return (sheetOpenedFromPlayerMenu && !playerOverlay.classList.contains("hidden"))
    ? { backLabel: "Back", onBack: openUnifiedPlayerMenu }
    : {};
}
function openSheet(title, html, opts = {}) {
  document.getElementById("sheetTitle").textContent = title;
  document.getElementById("sheetBody").innerHTML = html;
  const backdrop = document.getElementById("bottomSheet");
  const sheet = backdrop.querySelector(".sheet");
  const hdrBtn = backdrop.querySelector(".sheet-header button");
  sheetBackAction = typeof opts?.onBack === "function" ? opts.onBack : null;
  if (hdrBtn) {
    if (hdrBtn.hasAttribute("onclick")) hdrBtn.removeAttribute("onclick");
    if (sheetBackAction) {
      hdrBtn.textContent = opts.backLabel || "Back";
      hdrBtn.onclick = e => {
        e.stopPropagation();
        const fn = sheetBackAction;
        sheetBackAction = null;
        if (fn) fn();
      };
    } else {
      hdrBtn.textContent = "Close";
      hdrBtn.onclick = e => { e.stopPropagation(); closeSheet(); };
    }
  }
  clearTimeout(backdrop._closeTimer);
  if (sheet) {
    sheet.classList.remove("is-dragging");
    sheet.classList.toggle("is-tall", Boolean(opts?.tall));
    sheet.style.transform = "";
    sheet.scrollTop = 0;
  }
  backdrop.classList.remove("hidden");
  void backdrop.offsetWidth;
  backdrop.classList.add("is-open");
  syncBodyScrollLock();
}
let dlPreviewMkvPlayer = null;
let dlPreviewAbortCtrl = null;
let dlPreviewAttemptId = 0;
let dlPickerAbortCtrl = null;
let dlPickerToken = 0;
let prePlayPickerAbortCtrl = null;
let prePlayPickerToken = 0;

async function destroyDownloadPreview() {
  dlPreviewAttemptId++;
  if (dlPreviewAbortCtrl) {
    try { dlPreviewAbortCtrl.abort(); } catch (e) {}
    dlPreviewAbortCtrl = null;
  }
  if (dlPreviewMkvPlayer) {
    const p = dlPreviewMkvPlayer;
    dlPreviewMkvPlayer = null;
    try { await p.destroy(); } catch (e) {}
  }
  const pvVid = document.getElementById("dlPreviewVideo");
  if (pvVid) {
    try { pvVid.pause(); } catch (e) {}
    pvVid.removeAttribute("src");
    try { pvVid.load(); } catch (e) {}
  }
  const pvBox = document.getElementById("dlPreviewBox");
  if (pvBox) pvBox.classList.add("hidden");
}

function closeSheet() {
  sheetBackAction = null;
  sheetOpenedFromPlayerMenu = false;
  activeFriendChatSecret = "";
  dlPickerToken++;
  if (dlPickerAbortCtrl) {
    try { dlPickerAbortCtrl.abort(); } catch (e) {}
    dlPickerAbortCtrl = null;
  }
  prePlayPickerToken++;
  if (prePlayPickerAbortCtrl) {
    try { prePlayPickerAbortCtrl.abort(); } catch (e) {}
    prePlayPickerAbortCtrl = null;
  }
  destroyDownloadPreview();
  const backdrop = document.getElementById("bottomSheet");
  const sheet = backdrop.querySelector(".sheet");
  if (sheet) {
    sheet.classList.remove("is-dragging");
    sheet.style.transform = "";
  }
  backdrop.classList.remove("is-open");
  syncBodyScrollLock();
  clearTimeout(backdrop._closeTimer);
  backdrop._closeTimer = setTimeout(() => {
    if (!backdrop.classList.contains("is-open")) {
      backdrop.classList.add("hidden");
      if (sheet) sheet.classList.remove("is-tall");
    }
  }, 280);
}

// --- Native iOS Gestures (Edge Swipe-Back, Sheet Swipe-Down, Home Pull-to-Refresh) ---
function initNativeGestures() {
  // 1. Left-edge swipe-back for Detail & See All
  const attachEdgeSwipe = (el, onClose) => {
    if (!el) return;
    let tracking = false, dragging = false, startX = 0, startY = 0, startT = 0, lastDx = 0;
    el.addEventListener("touchstart", e => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (t.clientX > 28) { tracking = false; return; }
      tracking = true;
      dragging = false;
      startX = t.clientX;
      startY = t.clientY;
      startT = Date.now();
      lastDx = 0;
    }, { passive: true });

    el.addEventListener("touchmove", e => {
      if (!tracking || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!dragging) {
        if (Math.abs(dy) > 14 && Math.abs(dy) > dx) { tracking = false; return; }
        if (dx > 10 && dx > Math.abs(dy) * 1.3) {
          dragging = true;
          el.classList.add("is-dragging");
        }
      }
      if (dragging && dx > 0) {
        if (e.cancelable) e.preventDefault();
        lastDx = dx;
        el.style.transform = `translate3d(${dx}px, 0, 0)`;
      }
    }, { passive: false });

    const finish = () => {
      if (!tracking) return;
      tracking = false;
      if (!dragging) return;
      dragging = false;
      el.classList.remove("is-dragging");
      const dt = Math.max(1, Date.now() - startT);
      const velocity = lastDx / dt;
      if (lastDx > window.innerWidth * 0.28 || (lastDx > 48 && velocity > 0.45)) {
        onClose();
      } else {
        el.style.transform = "";
      }
    };
    el.addEventListener("touchend", finish, { passive: true });
    el.addEventListener("touchcancel", finish, { passive: true });
  };

  attachEdgeSwipe(document.getElementById("detailView"), closeDetail);
  attachEdgeSwipe(document.getElementById("seeAllView"), closeSeeAll);

  // 2. Bottom sheet swipe-down to dismiss
  const backdrop = document.getElementById("bottomSheet");
  const sheet = backdrop?.querySelector(".sheet");
  if (sheet) {
    let tracking = false, dragging = false, startY = 0, startX = 0, startT = 0, lastDy = 0;
    const hasScrolledNestedChild = target => {
      let node = target;
      while (node && node !== sheet) {
        if (node.scrollTop > 2 && node.scrollHeight > node.clientHeight + 2) return true;
        node = node.parentElement;
      }
      return false;
    };
    sheet.addEventListener("touchstart", e => {
      if (e.touches.length !== 1) return;
      if (e.target.closest("input[type='range'], select, textarea")) { tracking = false; return; }
      const onHandle = Boolean(e.target.closest(".sheet-grabber-wrap") || e.target.closest(".sheet-header"));
      if (!onHandle && (sheet.scrollTop > 2 || hasScrolledNestedChild(e.target))) { tracking = false; return; }
      tracking = true;
      dragging = false;
      startY = e.touches[0].clientY;
      startX = e.touches[0].clientX;
      startT = Date.now();
      lastDy = 0;
    }, { passive: true });

    sheet.addEventListener("touchmove", e => {
      if (!tracking || e.touches.length !== 1) return;
      const rawDy = e.touches[0].clientY - startY;
      const rawDx = e.touches[0].clientX - startX;
      const isForceLand = document.body.classList.contains("vanta-player-force-land");
      const dy = isForceLand ? -rawDx : rawDy;
      const dx = isForceLand ? rawDy : rawDx;
      if (!dragging) {
        if (dy < -8 || (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy))) { tracking = false; return; }
        if (dy > 8 && sheet.scrollTop <= 0) {
          dragging = true;
          sheet.classList.add("is-dragging");
        }
      }
      if (dragging && dy > 0) {
        if (e.cancelable) e.preventDefault();
        sheet.scrollTop = 0;
        lastDy = dy;
        sheet.style.transform = `translate3d(0, ${dy}px, 0)`;
      }
    }, { passive: false });

    const finishSheet = () => {
      if (!tracking) return;
      tracking = false;
      if (!dragging) return;
      dragging = false;
      sheet.classList.remove("is-dragging");
      const dt = Math.max(1, Date.now() - startT);
      const velocity = lastDy / dt;
      if (lastDy > 90 || (lastDy > 40 && velocity > 0.45)) {
        closeSheet();
      } else {
        sheet.style.transform = "";
      }
    };
    sheet.addEventListener("touchend", finishSheet, { passive: true });
    sheet.addEventListener("touchcancel", finishSheet, { passive: true });
  }

  // 3. Home Pull-to-Refresh for Continue Watching & Catalogs
  const homeTab = document.getElementById("homeTab");
  const ptrEl = document.getElementById("homePtrIndicator");
  const ptrLabel = document.getElementById("homePtrLabel");
  if (homeTab && ptrEl && ptrLabel) {
    let pulling = false, refreshing = false, startY = 0, startX = 0, pullDist = 0;
    homeTab.addEventListener("touchstart", e => {
      if (refreshing || activeTab !== "home" || e.touches.length !== 1) return;
      if (document.body.classList.contains("overlay-open")) return;
      if ((window.scrollY || document.documentElement.scrollTop || 0) > 2) return;
      if (e.target.closest(".rail")) return;
      pulling = true;
      startY = e.touches[0].clientY;
      startX = e.touches[0].clientX;
      pullDist = 0;
    }, { passive: true });

    homeTab.addEventListener("touchmove", e => {
      if (!pulling || refreshing || e.touches.length !== 1) return;
      const dy = e.touches[0].clientY - startY;
      const dx = e.touches[0].clientX - startX;
      if (dy <= 0 || Math.abs(dx) > dy) {
        if (pullDist > 0) {
          pullDist = 0;
          ptrEl.classList.remove("is-pulling");
          ptrEl.style.height = "0px";
          ptrEl.style.opacity = "0";
        }
        if (dy < -6) pulling = false;
        return;
      }
      pullDist = Math.min(84, dy * 0.48);
      ptrEl.classList.add("is-pulling");
      ptrEl.style.height = `${Math.round(pullDist)}px`;
      ptrEl.style.opacity = String(Math.min(1, pullDist / 48));
      ptrLabel.textContent = pullDist >= 56 ? "Release to refresh" : "Pull to refresh";
    }, { passive: true });

    const finishPtr = async () => {
      if (!pulling) return;
      pulling = false;
      ptrEl.classList.remove("is-pulling");
      if (pullDist >= 56 && !refreshing && navigator.onLine) {
        refreshing = true;
        ptrEl.classList.add("is-refreshing");
        ptrEl.style.height = "46px";
        ptrEl.style.opacity = "1";
        ptrLabel.textContent = "Refreshing...";
        try {
          if (authKey) await refreshLibraryAndCWOnly();
          else loadHomeCatalogRows();
          ptrLabel.textContent = "Updated";
        } catch (e) {}
        setTimeout(() => {
          ptrEl.classList.remove("is-refreshing");
          ptrEl.style.height = "0px";
          ptrEl.style.opacity = "0";
          refreshing = false;
        }, 420);
      } else {
        ptrEl.style.height = "0px";
        ptrEl.style.opacity = "0";
      }
      pullDist = 0;
    };
    homeTab.addEventListener("touchend", finishPtr, { passive: true });
    homeTab.addEventListener("touchcancel", finishPtr, { passive: true });
  }
}

// --- Swipe-to-Dismiss Download Toast ---
function initDownloadToastSwipe() {
  const toast = document.getElementById("dlToast");
  let startY = 0;
  toast.addEventListener("touchstart", e => {
    startY = e.touches[0].clientY;
    toast.style.transition = "none";
  }, { passive: true });
  toast.addEventListener("touchmove", e => {
    const dy = e.touches[0].clientY - startY;
    if (dy < 0) toast.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  toast.addEventListener("touchend", e => {
    toast.style.transition = "";
    const dy = e.changedTouches[0].clientY - startY;
    if (dy < -35) {
      dlToastDismissed = true;
      toast.classList.add("dismissed");
      setTimeout(() => {
        toast.classList.add("hidden");
        toast.classList.remove("dismissed");
        toast.style.transform = "";
      }, 230);
    } else {
      toast.style.transform = "";
    }
  });
}

// --- Disk-Backed Downloader (Cloudflare Proxy + OPFS + Live Cancel + Show Grouping) ---
async function openDownloadPicker(type, videoId, title, poster, showTitle = "", episodeName = "") {
  if (!getEffectiveStreamAddons(false).length) {
    openSheet("Download", `<p style="color:var(--muted);">Sign in under Settings or add a Vanta custom stream add-on first.</p>`);
    return;
  }

  if (dlPickerAbortCtrl) {
    try { dlPickerAbortCtrl.abort(); } catch (e) {}
  }
  const pickerCtrl = new AbortController();
  dlPickerAbortCtrl = pickerCtrl;
  const myPickerToken = ++dlPickerToken;

  openSheet(`Download — ${title}`, `<p style="color:var(--muted);">Finding cached streams...</p>`, { tall: true });

  const dlLoc = getDownloadLocation();
  const body = document.getElementById("sheetBody");
  let shellMounted = false;
  let allRawStreams = [];
  let userChangedCachedFilter = false;
  const dlFilters = { cached: "ready", res: "all", size: "all", lang: "all", sort: "small" };
  let didInitialCorsProbe = false;

  // Sticky 16:9 Vanta-styled mini preview player + audio/subtitle download readout
  const previewBox = document.createElement("div");
  previewBox.id = "dlPreviewBox";
  previewBox.className = "dl-preview-box hidden";
  previewBox.innerHTML = `
    <div class="dl-preview-head">
      <span id="dlPreviewLabel" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; flex:1; min-width:0;">Preview</span>
      <button type="button" id="dlPreviewDlBtn" class="dl-pv-dl-btn hidden">Download</button>
      <button type="button" id="dlPreviewCloseBtn" class="clear-search" aria-label="Close preview">✕</button>
    </div>
    <div id="dlPreviewStage" class="dl-pv-stage">
      <video id="dlPreviewVideo" class="dl-preview-video" playsinline webkit-playsinline></video>
      <button type="button" id="dlPreviewCenterBtn" class="dl-pv-center-btn" aria-label="Play/Pause">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
      </button>
    </div>
    <div class="dl-pv-controls">
      <button type="button" id="dlPreviewPlayBtn" class="dl-pv-icon-btn" aria-label="Play/Pause">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
      </button>
      <input id="dlPreviewScrub" class="dl-pv-scrub" type="range" min="0" max="100" value="0" step="0.5" />
      <span id="dlPreviewTime" class="dl-pv-time">0:00 / 0:00</span>
      <button type="button" id="dlPreviewMuteBtn" class="dl-pv-icon-btn" aria-label="Mute">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>
      </button>
    </div>
    <div id="dlPreviewTracks" class="dl-pv-tracks">
      <div class="dl-pv-track-row"><span class="dl-pv-track-lbl">Audio</span><span id="dlPreviewAudioList">Detecting…</span></div>
      <div class="dl-pv-track-row"><span class="dl-pv-track-lbl">Embedded</span><span id="dlPreviewEmbSubList">Checking…</span></div>
      <div class="dl-pv-track-row"><span class="dl-pv-track-lbl">Online</span><span id="dlPreviewOnlineSubList">Checking…</span></div>
    </div>
  `;
  previewBox.querySelector("#dlPreviewCloseBtn").onclick = () => {
    body.querySelectorAll(".dl-preview-btn.active").forEach(b => b.classList.remove("active"));
    destroyDownloadPreview();
  };

  const pvVidEl = previewBox.querySelector("#dlPreviewVideo");
  const pvStageEl = previewBox.querySelector("#dlPreviewStage");
  const pvCenterBtn = previewBox.querySelector("#dlPreviewCenterBtn");
  const pvPlayBtn = previewBox.querySelector("#dlPreviewPlayBtn");
  const pvScrubEl = previewBox.querySelector("#dlPreviewScrub");
  const pvTimeEl = previewBox.querySelector("#dlPreviewTime");
  const pvMuteBtn = previewBox.querySelector("#dlPreviewMuteBtn");
  const pvDlBtn = previewBox.querySelector("#dlPreviewDlBtn");
  const pvAudioListEl = previewBox.querySelector("#dlPreviewAudioList");
  const pvEmbSubListEl = previewBox.querySelector("#dlPreviewEmbSubList");
  const pvOnlineSubListEl = previewBox.querySelector("#dlPreviewOnlineSubList");
  let pvScrubbing = false;
  let pvSeekGuardUntil = 0;
  let pvActiveStream = null;
  let pvBundledSubPromise = null;

  const peekBundledSubtitleInfo = () => {
    if (pvBundledSubPromise) return pvBundledSubPromise;
    pvBundledSubPromise = (async () => {
      if (!navigator.onLine || !videoId) return null;
      const mediaType = type || (videoId.includes(":") ? "series" : "movie");
      const prefLang = getPreferredSubLang();
      const addons = getEffectiveSubtitleAddons();
      try {
        const reqs = addons.map(a =>
          proxiedFetch(`${a.baseUrl}/subtitles/${mediaType}/${videoId}.json`)
            .then(r => r.json())
            .then(d => (d.subtitles || []).map(s => ({ ...s, _source: a.name, _addonBaseUrl: a.baseUrl, _isFallback: a._isFallback, _isSyncAddon: a._isSyncAddon })))
            .catch(() => [])
        );
        const all = (await Promise.all(reqs)).flat().filter(s => s.url);
        if (!all.length) return null;
        const langRe = prefLang === "any" ? /eng|^en$/i : new RegExp(`^${prefLang}|^${prefLang.slice(0,2)}$`, "i");
        const sorted = all.sort((a, b) => {
          const aM = langRe.test(a.lang || "") ? 0 : 1;
          const bM = langRe.test(b.lang || "") ? 0 : 1;
          if (aM !== bM) return aM - bM;
          return getSubtitlePriorityRank(a) - getSubtitlePriorityRank(b);
        });
        const best = sorted[0];
        return best ? { lang: getLanguageName(best.lang || "eng"), source: best._source || "Add-on" } : null;
      } catch (e) { return null; }
    })();
    return pvBundledSubPromise;
  };

  const syncPvPlayUI = () => {
    const playing = Boolean(!pvVidEl.paused && !pvVidEl.ended);
    pvStageEl.classList.toggle("is-playing", playing);
    const iconSvg = playing
      ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>`
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>`;
    pvPlayBtn.innerHTML = iconSvg;
    pvCenterBtn.innerHTML = playing
      ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>`
      : `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>`;
  };

  const syncPvMuteUI = () => {
    pvMuteBtn.innerHTML = pvVidEl.muted
      ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>`
      : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>`;
  };

  const syncPvTimeUI = () => {
    if (pvScrubbing || pvVidEl.seeking || Date.now() < pvSeekGuardUntil) return;
    const dur = Number.isFinite(pvVidEl.duration) && pvVidEl.duration > 0 ? pvVidEl.duration : 0;
    const cur = Number.isFinite(pvVidEl.currentTime) ? pvVidEl.currentTime : 0;
    pvTimeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
    if (dur > 0) {
      pvScrubEl.max = String(Math.floor(dur));
      pvScrubEl.value = String(Math.floor(cur));
    }
  };

  const togglePvPlay = () => {
    if (pvVidEl.paused) pvVidEl.play().catch(() => {});
    else pvVidEl.pause();
  };
  pvStageEl.onclick = togglePvPlay;
  pvCenterBtn.onclick = e => { e.stopPropagation(); togglePvPlay(); };
  pvPlayBtn.onclick = e => { e.stopPropagation(); togglePvPlay(); };
  pvMuteBtn.onclick = e => { e.stopPropagation(); pvVidEl.muted = !pvVidEl.muted; syncPvMuteUI(); };
  pvScrubEl.addEventListener("pointerdown", () => { pvScrubbing = true; });
  pvScrubEl.addEventListener("input", () => {
    const dur = Number.isFinite(pvVidEl.duration) && pvVidEl.duration > 0 ? pvVidEl.duration : 0;
    pvTimeEl.textContent = `${formatTime(Number(pvScrubEl.value || 0))} / ${formatTime(dur)}`;
  });
  pvScrubEl.addEventListener("change", () => {
    pvScrubbing = false;
    const t = Number(pvScrubEl.value || 0);
    if (Number.isFinite(t)) {
      pvSeekGuardUntil = Date.now() + 1800;
      const dur = Number.isFinite(pvVidEl.duration) && pvVidEl.duration > 0 ? pvVidEl.duration : 0;
      pvTimeEl.textContent = `${formatTime(t)} / ${formatTime(dur)}`;
      pvVidEl.currentTime = t;
    }
  });
  pvVidEl.addEventListener("play", syncPvPlayUI);
  pvVidEl.addEventListener("pause", syncPvPlayUI);
  pvVidEl.addEventListener("ended", syncPvPlayUI);
  pvVidEl.addEventListener("seeked", () => { pvSeekGuardUntil = 0; syncPvTimeUI(); });
  pvVidEl.addEventListener("timeupdate", syncPvTimeUI);
  pvVidEl.addEventListener("loadedmetadata", syncPvTimeUI);

  pvDlBtn.onclick = e => {
    e.stopPropagation();
    const s = pvActiveStream;
    if (!s) return;
    const isMkv = s._isConfirmedMkv;
    const useVlc = dlLoc === "vlc" || (isMkv && !isMkvWasmSupported());
    closeSheet();
    if (useVlc) {
      downloadInVlc(s.url);
    } else {
      startInAppDownload(s.url, videoId, title, poster, s._sizeText, showTitle, type, {
        isMkv,
        knownTotal: s._sizeBytes || s.behaviorHints?.videoSize || 0,
        sourceUrl: s.url,
        episodeName
      });
    }
  };

  const renderPvTracks = (audioTracks, embeddedSubs = []) => {
    pvAudioListEl.innerHTML = "";
    if (Array.isArray(audioTracks) && audioTracks.length) {
      audioTracks.forEach((tr, idx) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `dl-pv-chip ${tr.active ? "active" : ""} ${tr.switchable ? "" : "static"}`;
        chip.textContent = formatAudioTrackLabel(tr, idx);
        if (tr.switchable) {
          chip.onclick = async e => {
            e.stopPropagation();
            if (!dlPreviewMkvPlayer?.switchAudioTrack) return;
            chip.textContent = "Switching…";
            await dlPreviewMkvPlayer.switchAudioTrack(tr.index);
            const updated = dlPreviewMkvPlayer.getAudioTracks?.() || [];
            renderPvTracks(updated.map(t => ({ ...t, switchable: true })), embeddedSubs);
          };
        }
        pvAudioListEl.appendChild(chip);
      });
    } else {
      pvAudioListEl.textContent = "Default track";
    }

    if (Array.isArray(embeddedSubs) && embeddedSubs.length) {
      const names = Array.from(new Set(embeddedSubs.map(sub => {
        const raw = sub?.label || sub?.lang || sub?.language || "";
        return raw ? getLanguageName(raw) : "Sub";
      }))).slice(0, 4);
      const extra = embeddedSubs.length > names.length ? ` (+${embeddedSubs.length - names.length})` : "";
      pvEmbSubListEl.innerHTML = `<span class="dl-pv-chip static">${escHtml(`${embeddedSubs.length} track${embeddedSubs.length === 1 ? "" : "s"}: ${names.join(", ")}${extra}`)}</span>`;
    } else {
      pvEmbSubListEl.innerHTML = `<span>None in file</span>`;
    }
  };

  // Title-wide online subtitle check (auto-bundled on download) runs once per picker
  peekBundledSubtitleInfo().then(info => {
    if (!pvOnlineSubListEl) return;
    pvOnlineSubListEl.innerHTML = info
      ? `<span class="dl-pv-chip static">${escHtml(info.lang)} (${escHtml(info.source)})</span>`
      : `<span>None found</span>`;
  });

  const startStreamPreview = async (s, pvBtn) => {
    const myId = ++dlPreviewAttemptId;
    pvActiveStream = s;
    body.querySelectorAll(".dl-preview-btn.active").forEach(b => b.classList.remove("active"));
    if (pvBtn) pvBtn.classList.add("active");

    await destroyDownloadPreview();
    dlPreviewAttemptId = myId;

    const pvBox = document.getElementById("dlPreviewBox");
    const pvLbl = document.getElementById("dlPreviewLabel");
    const pvVid = document.getElementById("dlPreviewVideo");
    if (!pvBox || !pvVid) return;

    const tag = `${s._resText} • ${s._sizeText || "—"} • ${s._container}`;
    pvLbl.textContent = `Loading preview (${tag})…`;
    pvDlBtn.classList.remove("hidden");
    pvDlBtn.textContent = (dlLoc === "vlc" || (s._isConfirmedMkv && !isMkvWasmSupported())) ? "VLC ↓" : "Download ↓";
    pvAudioListEl.textContent = "Detecting…";
    pvEmbSubListEl.textContent = "Checking…";
    pvScrubEl.value = "0";
    pvTimeEl.textContent = "0:00 / 0:00";
    syncPvPlayUI();
    syncPvMuteUI();
    pvBox.classList.remove("hidden");
    pvBox.scrollIntoView({ behavior: "smooth", block: "nearest" });

    const ctrl = new AbortController();
    dlPreviewAbortCtrl = ctrl;

    if (s._isConfirmedMkv && isMkvWasmSupported()) {
      try {
        const { createMkvPlayer } = await getMkvEngine();
        if (myId !== dlPreviewAttemptId || ctrl.signal.aborted) return;
        const proxy = localStorage.getItem("alder_proxy") || DEFAULT_PROXY;
        const p = await createMkvPlayer(pvVid, {
          url: s.url,
          signal: ctrl.signal,
          proxyUrl: isDebridSafeMode() ? "" : proxy,
          knownLength: s._sizeBytes || s.behaviorHints?.videoSize || 0,
          preferredLang: getPreferredAudioLang(),
          startAt: 120,
          onStatus: msg => { if (myId === dlPreviewAttemptId && pvLbl) pvLbl.textContent = `${msg} (${tag})`; },
          onError: () => {}
        });
        if (myId !== dlPreviewAttemptId || ctrl.signal.aborted) {
          try { await p.destroy(); } catch (e) {}
          return;
        }
        dlPreviewMkvPlayer = p;
        pvLbl.textContent = tag;
        const tracks = (p.getAudioTracks?.() || []).map(t => ({ ...t, switchable: true }));
        renderPvTracks(tracks, Array.isArray(p.subtitles) ? p.subtitles : []);
        pvVid.play().catch(() => {});
      } catch (err) {
        if (myId !== dlPreviewAttemptId || ctrl.signal.aborted) return;
        pvLbl.textContent = `Preview unavailable (${tag})`;
        pvAudioListEl.textContent = "Unavailable";
        pvEmbSubListEl.textContent = "Unavailable";
      }
    } else {
      pvVid.src = s.url;
      pvVid.load();
      pvVid.addEventListener("loadedmetadata", () => {
        if (myId !== dlPreviewAttemptId) return;
        if (Number.isFinite(pvVid.duration) && pvVid.duration > 180) {
          pvVid.currentTime = Math.min(120, Math.floor(pvVid.duration * 0.1));
        }
        pvLbl.textContent = tag;
        const nativeAudio = pvVid.audioTracks
          ? Array.from(pvVid.audioTracks).map((t, i) => ({
              index: i,
              lang: t.language || "und",
              label: t.label || "",
              active: Boolean(t.enabled),
              switchable: false
            }))
          : [];
        const embSubs = pvVid.textTracks ? Array.from(pvVid.textTracks) : [];
        renderPvTracks(nativeAudio, embSubs);
      }, { once: true });
      pvVid.addEventListener("error", () => {
        if (myId === dlPreviewAttemptId && pvLbl) {
          pvLbl.textContent = `Preview unavailable (${tag})`;
          pvAudioListEl.textContent = "Unavailable";
          pvEmbSubListEl.textContent = "Unavailable";
        }
      }, { once: true });
      pvVid.play().catch(() => {});
    }
  };

  const isSafeBlockedInApp = s => Boolean(dlLoc === "vanta" && isDebridSafeMode() && isSafeModeCorsBlockedHost(s?.url));

  const renderStreamBtn = (s, badge = "", parentEl = body) => {
    const btn = document.createElement("div");
    btn.className = "sheet-option";
    const isMkv = s._isConfirmedMkv;
    const useVlc = dlLoc === "vlc" || (isMkv && !isMkvWasmSupported());
    const canPreview = !isMkv || isMkvWasmSupported();
    const safeCorsTagged = isSafeBlockedInApp(s);
    const subParts = [s._addon];
    if (safeCorsTagged) subParts.push("Files / VLC only (Safe Mode)");
    else if (useVlc) subParts.push("Download in VLC");
    btn.innerHTML = `
      <div style="min-width:0; flex:1;">
        <div class="sheet-option-main">${badge ? `<span class="sub-tag-badge" style="margin-left:0; margin-right:6px;">${escHtml(badge)}</span>` : ""}${escHtml(s._resText)} • ${escHtml(s._sizeText || "Size unknown")} • ${escHtml(s._container)}${s._isCached ? " ⚡" : ""}</div>
        <div class="sheet-option-sub">${escHtml(subParts.join(" • "))}</div>
      </div>
      <div class="dl-row-actions">
        ${canPreview ? `<button type="button" class="dl-preview-btn" aria-label="Preview stream" title="Preview">${INLINE_PLAY_SVG}</button>` : ""}
        <span class="dl-action-icon${useVlc ? " is-vlc" : ""}">${useVlc ? "VLC ↓" : "↓"}</span>
      </div>
    `;
    const pvBtn = btn.querySelector(".dl-preview-btn");
    if (pvBtn) {
      pvBtn.onclick = e => {
        e.stopPropagation();
        startStreamPreview(s, pvBtn);
      };
    }
    btn.onclick = () => {
      closeSheet();
      if (useVlc) {
        downloadInVlc(s.url);
      } else {
        startInAppDownload(s.url, videoId, title, poster, s._sizeText, showTitle, type, {
          isMkv,
          knownTotal: s._sizeBytes || s.behaviorHints?.videoSize || 0,
          sourceUrl: s.url,
          episodeName
        });
      }
    };
    parentEl.appendChild(btn);
  };

  const filterRowHost = document.createElement("div");
  const statusBanner = document.createElement("div");
  statusBanner.style.cssText = "font-size:0.74rem; color:var(--muted); margin:0 2px 8px;";
  const resultsContainer = document.createElement("div");

  const getActivePool = () => {
    const playable = allRawStreams.filter(s => !s._isConfirmedMkv || isMkvWasmSupported());
    const basePool = playable.length ? playable : allRawStreams;
    const readyPool = basePool.filter(s => !s._isUncached);
    if (!userChangedCachedFilter) {
      dlFilters.cached = readyPool.length > 0 ? "ready" : "all";
    }
    if (dlFilters.cached === "ready" && readyPool.length > 0) {
      return { basePool, readyPool, pool: readyPool };
    }
    return { basePool, readyPool, pool: basePool };
  };

  const buildQuickPicksAndRest = pool => {
    const nonUncached = pool.filter(s => !s._isUncached);
    const pickSource = nonUncached.length ? nonUncached : pool;
    const corsFriendly = pickSource.filter(s => !isSafeBlockedInApp(s));
    const qpPool = corsFriendly.length >= 3 ? corsFriendly : (corsFriendly.length > 0 ? corsFriendly : pickSource);

    const sortBySizeReadyFirst = arr => arr.slice().sort((a, b) => {
      const uDiff = (a._isUncached ? 1 : 0) - (b._isUncached ? 1 : 0);
      if (uDiff !== 0) return uDiff;
      const corsDiff = (isSafeBlockedInApp(a) ? 1 : 0) - (isSafeBlockedInApp(b) ? 1 : 0);
      if (corsDiff !== 0) return corsDiff;
      const cDiff = (b._isCached ? 1 : 0) - (a._isCached ? 1 : 0);
      if (cDiff !== 0) return cDiff;
      return (a._sizeBytes || Number.MAX_SAFE_INTEGER) - (b._sizeBytes || Number.MAX_SAFE_INTEGER);
    });

    const qpWithSize = qpPool.filter(s => s._sizeBytes > 0).sort((a, b) => a._sizeBytes - b._sizeBytes);
    const quickPicks = [];
    const pickedUrls = new Set();
    const addPick = (badge, stream) => {
      if (!stream || pickedUrls.has(stream.url)) return;
      pickedUrls.add(stream.url);
      quickPicks.push({ badge, stream });
    };

    if (qpWithSize.length) {
      const minReasonable = type === "series" ? 150 * 1048576 : 450 * 1048576;
      const saverPick = qpWithSize.find(s => s._sizeBytes >= minReasonable) || qpWithSize[0];
      addPick("Data Saver", saverPick);

      const targetBal = type === "series" ? 1.5 * 1073741824 : 4.0 * 1073741824;
      const balCandidates = qpWithSize.filter(s => !pickedUrls.has(s.url));
      if (balCandidates.length) {
        balCandidates.sort((a, b) => Math.abs(a._sizeBytes - targetBal) - Math.abs(b._sizeBytes - targetBal));
        addPick("Balanced", balCandidates[0]);
      }

      const maxPracticalBytes = type === "series" ? 5 * 1073741824 : 15 * 1073741824;
      const bestCandidates = qpPool.filter(s => !pickedUrls.has(s.url));
      const practicalBest = bestCandidates.filter(s => s._sizeBytes > 0 && s._sizeBytes <= maxPracticalBytes);
      const resRank = r => r === "2160P" || r === "4K" ? 3 : r === "1080P" ? 2 : r === "720P" ? 1 : 0;
      if (practicalBest.length) {
        practicalBest.sort((a, b) => {
          const rd = resRank(b._resText) - resRank(a._resText);
          if (rd !== 0) return rd;
          return (b._sizeBytes || 0) - (a._sizeBytes || 0);
        });
        addPick("Best Quality", practicalBest[0]);
      } else if (bestCandidates.length) {
        const sizedFallback = bestCandidates.filter(s => s._sizeBytes > 0).sort((a, b) => a._sizeBytes - b._sizeBytes);
        addPick("Best Quality", sizedFallback[0] || bestCandidates[0]);
      }
    } else {
      qpPool.slice(0, 3).forEach((s, i) => addPick(["Quick Pick 1", "Quick Pick 2", "Quick Pick 3"][i], s));
    }

    const bySize = sortBySizeReadyFirst(pool);
    const rest = bySize.filter(s => !pickedUrls.has(s.url));
    return { quickPicks, rest };
  };

  const renderDownloadLists = () => {
    resultsContainer.innerHTML = "";
    const { pool } = getActivePool();
    const { quickPicks, rest } = buildQuickPicksAndRest(pool);
    const usingFilters = dlFilters.res !== "all" || dlFilters.size !== "all" || dlFilters.lang !== "all" || dlFilters.sort !== "small";

    if (!usingFilters) {
      if (quickPicks.length) {
        const lbl = document.createElement("div");
        lbl.className = "pm-section-label";
        lbl.textContent = "Quick Picks";
        resultsContainer.appendChild(lbl);
        quickPicks.forEach(p => renderStreamBtn(p.stream, p.badge, resultsContainer));
      }
      if (rest.length) {
        const lbl2 = document.createElement("div");
        lbl2.className = "pm-section-label";
        lbl2.textContent = dlFilters.cached === "ready"
          ? `Ready Streams — Smallest First (${rest.length})`
          : `All Streams — Ready First (${rest.length})`;
        resultsContainer.appendChild(lbl2);

        const PAGE_SIZE = 25;
        let renderedCount = 0;
        const listWrap = document.createElement("div");
        resultsContainer.appendChild(listWrap);

        const moreBtn = document.createElement("button");
        moreBtn.className = "btn-secondary";
        moreBtn.style.cssText = "width:100%; margin-top:6px;";
        resultsContainer.appendChild(moreBtn);

        const renderNextBatch = () => {
          const nextEnd = Math.min(rest.length, renderedCount + PAGE_SIZE);
          for (let i = renderedCount; i < nextEnd; i++) {
            renderStreamBtn(rest[i], "", listWrap);
          }
          renderedCount = nextEnd;
          const remaining = rest.length - renderedCount;
          if (remaining > 0) {
            moreBtn.textContent = `Show More (${remaining} remaining)`;
            moreBtn.classList.remove("hidden");
          } else {
            moreBtn.classList.add("hidden");
          }
        };
        moreBtn.onclick = renderNextBatch;
        renderNextBatch();
      }
      return;
    }

    const { filtered } = getIndexedFilteredStreams(pool, dlFilters);
    const ordered = filtered.slice().sort((a, b) => {
      if (dlFilters.cached === "all") {
        const uDiff = (a.s._isUncached ? 1 : 0) - (b.s._isUncached ? 1 : 0);
        if (uDiff !== 0) return uDiff;
      }
      const corsDiff = (isSafeBlockedInApp(a.s) ? 1 : 0) - (isSafeBlockedInApp(b.s) ? 1 : 0);
      if (corsDiff !== 0) return corsDiff;
      return 0;
    });
    const lbl = document.createElement("div");
    lbl.className = "pm-section-label";
    lbl.textContent = `Matching Streams (${ordered.length})`;
    resultsContainer.appendChild(lbl);

    if (!ordered.length) {
      const empty = document.createElement("p");
      empty.style.cssText = "color:var(--muted); font-size:0.84rem; margin:8px 2px;";
      empty.textContent = "No streams match these filters.";
      resultsContainer.appendChild(empty);
      return;
    }

    const PAGE_SIZE = 25;
    let renderedCount = 0;
    const listWrap = document.createElement("div");
    resultsContainer.appendChild(listWrap);

    const moreBtn = document.createElement("button");
    moreBtn.className = "btn-secondary";
    moreBtn.style.cssText = "width:100%; margin-top:6px;";
    resultsContainer.appendChild(moreBtn);

    const renderNextBatch = () => {
      const nextEnd = Math.min(ordered.length, renderedCount + PAGE_SIZE);
      for (let i = renderedCount; i < nextEnd; i++) {
        renderStreamBtn(ordered[i].s, "", listWrap);
      }
      renderedCount = nextEnd;
      const remaining = ordered.length - renderedCount;
      if (remaining > 0) {
        moreBtn.textContent = `Show More (${remaining} remaining)`;
        moreBtn.classList.remove("hidden");
      } else {
        moreBtn.classList.add("hidden");
      }
    };
    moreBtn.onclick = renderNextBatch;
    renderNextBatch();
  };

  const renderFilterBar = () => {
    filterRowHost.innerHTML = "";
    const { basePool, readyPool, pool } = getActivePool();
    if (basePool.length <= 1 && !readyPool.length) return;

    const { indexed: dlIndexed } = getIndexedFilteredStreams(pool, dlFilters);
    const filterRow = document.createElement("div");
    filterRow.className = "stream-filter-row";

    const makeDlSelect = (options, initialVal, onChange, forceActive = false) => {
      const sel = document.createElement("select");
      sel.className = "stream-filter-select";
      options.forEach(([val, label]) => {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = label;
        sel.appendChild(opt);
      });
      if (options.some(([val]) => val === initialVal)) sel.value = initialVal;
      sel.classList.toggle("is-active", forceActive || sel.value !== options[0][0]);
      sel.onchange = () => {
        sel.classList.toggle("is-active", forceActive ? sel.value === options[0][0] : sel.value !== options[0][0]);
        onChange(sel.value);
      };
      return sel;
    };

    if (readyPool.length > 0 && basePool.length > readyPool.length) {
      const cachedSel = makeDlSelect(
        [["ready", `Ready Only (${readyPool.length})`], ["all", `All Sources (${basePool.length})`]],
        dlFilters.cached,
        v => {
          userChangedCachedFilter = true;
          dlFilters.cached = v;
          renderFilterBar();
          renderDownloadLists();
        },
        true
      );
      cachedSel.classList.toggle("is-active", dlFilters.cached === "ready");
      filterRow.appendChild(cachedSel);
    }

    const resOrder = ["4K", "1080p", "720p", "480p", "Other"];
    const presentRes = resOrder.filter(r => dlIndexed.some(x => x.resBucket === r));
    if (presentRes.length > 1) {
      if (dlFilters.res !== "all" && !presentRes.includes(dlFilters.res)) dlFilters.res = "all";
      filterRow.appendChild(makeDlSelect(
        [["all", "Res: All"], ...presentRes.map(r => [r, r])],
        dlFilters.res,
        v => { dlFilters.res = v; renderDownloadLists(); }
      ));
    } else {
      dlFilters.res = "all";
    }

    const sizeDefs = [["lt2", "< 2 GB"], ["2to6", "2–6 GB"], ["6to15", "6–15 GB"], ["15plus", "15 GB+"]];
    const presentSizes = sizeDefs.filter(([k]) => dlIndexed.some(x => x.sizeBucket === k));
    if (presentSizes.length > 1) {
      if (dlFilters.size !== "all" && !presentSizes.some(([k]) => k === dlFilters.size)) dlFilters.size = "all";
      filterRow.appendChild(makeDlSelect(
        [["all", "Size: Any"], ...presentSizes],
        dlFilters.size,
        v => { dlFilters.size = v; renderDownloadLists(); }
      ));
    } else {
      dlFilters.size = "all";
    }

    const langOpts = [];
    if (dlIndexed.some(x => x.langs.has("multi"))) langOpts.push(["multi", "Multi / Dual"]);
    for (const l of LANGUAGE_LIST) {
      if (l.streamRe && dlIndexed.some(x => x.langs.has(l.code))) langOpts.push([l.code, l.name]);
    }
    if (langOpts.length > 0) {
      if (dlFilters.lang !== "all" && !langOpts.some(([k]) => k === dlFilters.lang)) dlFilters.lang = "all";
      filterRow.appendChild(makeDlSelect(
        [["all", "Lang: All"], ...langOpts],
        dlFilters.lang,
        v => { dlFilters.lang = v; renderDownloadLists(); }
      ));
    } else {
      dlFilters.lang = "all";
    }

    const hasSizes = dlIndexed.some(x => (x.s._sizeBytes || 0) > 0);
    if (hasSizes) {
      filterRow.appendChild(makeDlSelect(
        [["small", "Sort: Smallest"], ["best", "Sort: Best"], ["large", "Sort: Largest"]],
        dlFilters.sort,
        v => { dlFilters.sort = v; renderDownloadLists(); }
      ));
    }

    if (filterRow.children.length) filterRowHost.appendChild(filterRow);
  };

  const applyStreamsUpdate = (rawList, isFinal = false) => {
    if (myPickerToken !== dlPickerToken || pickerCtrl.signal.aborted) return;
    allRawStreams = Array.isArray(rawList) ? rawList : [];

    if (!allRawStreams.length) {
      if (isFinal) {
        body.innerHTML = `<p style="color:var(--muted);">No downloadable streams found.</p>`;
      }
      return;
    }

    if (!shellMounted) {
      shellMounted = true;
      body.innerHTML = "";
      body.appendChild(previewBox);
      body.appendChild(filterRowHost);
      body.appendChild(statusBanner);
      body.appendChild(resultsContainer);
    }

    if (isFinal) {
      statusBanner.textContent = "";
      statusBanner.classList.add("hidden");
    } else {
      statusBanner.textContent = "Checking remaining sources…";
      statusBanner.classList.remove("hidden");
    }

    renderFilterBar();
    renderDownloadLists();

    if (!didInitialCorsProbe && dlLoc === "vanta" && isDebridSafeMode() && allRawStreams.length > 0) {
      didInitialCorsProbe = true;
      probeSafeModeCorsHostsForStreams(allRawStreams, pickerCtrl.signal).then(learned => {
        if (!learned || myPickerToken !== dlPickerToken || pickerCtrl.signal.aborted) return;
        renderDownloadLists();
      }).catch(() => {});
    }
  };

  let lateMerged = false;
  const initialStreams = await fetchAndProcessStreams(
    type,
    videoId,
    false,
    null,
    pickerCtrl.signal,
    updatedList => {
      lateMerged = true;
      applyStreamsUpdate(updatedList, true);
    }
  );
  if (myPickerToken !== dlPickerToken || pickerCtrl.signal.aborted) return;
  applyStreamsUpdate(initialStreams, lateMerged || getEffectiveStreamAddons(false).length <= 1);
}

function removeFromDownloadQueue(videoId) {
  const idx = downloadQueue.findIndex(q => q.videoId === videoId);
  if (idx === -1) return;
  downloadQueue.splice(idx, 1);
  showToast("Removed from download queue");
  if (activeTab === "downloads") renderDownloadsTab();
}

function processNextQueuedDownload() {
  if (Object.keys(activeDownloads).length > 0 || !downloadQueue.length) return;
  if (!navigator.onLine) return;
  const next = downloadQueue.shift();
  if (!next) return;
  setTimeout(() => {
    startInAppDownload(
      next.url, next.videoId, next.title, next.poster,
      next.fallbackSizeText, next.showTitle, next.mediaType, next.resumeOpts
    );
  }, 150);
}

function pauseActiveDownload(videoId) {
  const dl = activeDownloads[videoId];
  if (!dl) return;
  dl.paused = true;
  dl.controller.abort();
  if (activeToastDlId === videoId) {
    document.getElementById("dlToast").classList.add("hidden");
    activeToastDlId = null;
  }
  showToast("Download paused — resume anytime in Downloads");
}

async function cancelActiveDownload(videoId) {
  const dl = activeDownloads[videoId];
  if (!dl) return;
  dl.cancelled = true;
  dl.controller.abort();
  delete activeDownloads[videoId];
  removePartialDownloadRecord(videoId);
  if (dl.opfsFile && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(dl.opfsFile);
    } catch (e) {}
  }
  if (activeToastDlId === videoId) {
    document.getElementById("dlToast").classList.add("hidden");
    activeToastDlId = null;
  }
  showToast("Download cancelled");
  if (activeTab === "downloads") renderDownloadsTab();
  processNextQueuedDownload();
}

async function fetchBestSubtitleForOffline(type, videoId) {
  if (!navigator.onLine || !videoId) return [];
  const mediaType = type || (videoId.includes(":") ? "series" : "movie");
  const prefLang = getPreferredSubLang();
  const addons = getEffectiveSubtitleAddons();
  try {
    const reqs = addons.map(a =>
      proxiedFetch(`${a.baseUrl}/subtitles/${mediaType}/${videoId}.json`)
        .then(r => r.json())
        .then(d => (d.subtitles || []).map(s => ({ ...s, _source: a.name, _addonBaseUrl: a.baseUrl, _isFallback: a._isFallback, _isSyncAddon: a._isSyncAddon })))
        .catch(() => [])
    );
    const all = (await Promise.all(reqs)).flat().filter(s => s.url);
    if (!all.length) return [];

    const sorted = all.sort((a, b) => {
      const langRe = prefLang === "any" ? /eng|^en$/i : new RegExp(`^${prefLang}|^${prefLang.slice(0,2)}$`, "i");
      const aMatch = langRe.test(a.lang || "") ? 0 : 1;
      const bMatch = langRe.test(b.lang || "") ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return getSubtitlePriorityRank(a) - getSubtitlePriorityRank(b);
    });

    for (const sub of sorted.slice(0, 3)) {
      try {
        const res = await proxiedFetch(sub.url);
        if (!res.ok) continue;
        const text = await res.text();
        const cues = parseSrtOrVtt(text);
        if (cues.length) {
          return [{ lang: (sub.lang || "ENG").toUpperCase().slice(0, 6), source: sub._source || "Offline", cues }];
        }
      } catch (e) {}
    }
  } catch (e) {}
  return [];
}

async function fetchChunkWithRetry(url, start, end, signal, maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      const res = await mediaFetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
        cache: "no-store",
        signal
      });
      if (res.status === 206 || res.ok) {
        const buf = await res.arrayBuffer();
        if (buf.byteLength > 0) return { buf, status: res.status };
      }
      lastErr = new Error("HTTP " + res.status);
      lastErr.httpStatus = res.status;
      if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410 || res.status === 416) break;
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      lastErr = e;
    }
    if (attempt < maxAttempts) {
      await new Promise(r => setTimeout(r, attempt * 800));
    }
  }
  throw lastErr || new Error("Chunk download failed");
}

// Stream range chunks directly from fetch() -> OPFS SyncAccessHandle inside a Web Worker
// (zero 8 MB main-thread ArrayBuffer churn, cache: "no-store", periodic 16 MB disk flushes)
function downloadInOpfsWorker(url, fileName, total, onProgress, signal, opts = {}) {
  if (typeof Worker === "undefined" || !navigator.storage?.getDirectory) {
    return Promise.reject(new Error("NO_OPFS_WORKER"));
  }

  const proxyUrl = isDebridSafeMode() ? "" : ((localStorage.getItem("alder_proxy") || DEFAULT_PROXY || "").trim());
  const resumeOffset = Math.max(0, Number(opts.resumeFrom || 0));

  const workerCode = `
    let handle = null;
    let rootDir = null;
    let abortCtrl = null;
    let aborted = false;
    let removeOnAbort = false;

    async function fetchWithFallback(targetUrl, proxyUrl, start, end, sig) {
      const reqOpts = { headers: { Range: "bytes=" + start + "-" + end }, cache: "no-store", signal: sig };
      let directRes = null;
      let directErr = null;
      try {
        directRes = await fetch(targetUrl, reqOpts);
        if (directRes.status === 206 || directRes.ok || !proxyUrl) return directRes;
      } catch (e) {
        if (e && e.name === "AbortError") throw e;
        directErr = e;
        if (!proxyUrl) throw e;
      }
      try {
        return await fetch(proxyUrl + encodeURIComponent(targetUrl), reqOpts);
      } catch (e) {
        if (directRes) return directRes;
        throw directErr || e;
      }
    }

    self.onmessage = async (e) => {
      const msg = e.data || {};
      if (msg.cmd === "abort") {
        aborted = true;
        removeOnAbort = Boolean(msg.removeFile);
        try { abortCtrl?.abort(); } catch {}
        return;
      }
      if (msg.cmd !== "start") return;

      const { url, proxyUrl, fileName, total, resumeOffset } = msg;
      const CHUNK_SIZE = 8 * 1024 * 1024;
      const FLUSH_INTERVAL = 16 * 1024 * 1024;
      abortCtrl = new AbortController();
      let received = 0;
      let bytesSinceFlush = 0;
      let httpStatus = 0;

      try {
        rootDir = await navigator.storage.getDirectory();
        const fh = await rootDir.getFileHandle(fileName, { create: true });
        if (typeof fh.createSyncAccessHandle !== "function") {
          throw new Error("NO_SYNC_ACCESS_HANDLE");
        }
        handle = await fh.createSyncAccessHandle();

        const existingSize = handle.getSize();
        if (resumeOffset > 0 && resumeOffset < total && existingSize > 0) {
          received = Math.min(resumeOffset, existingSize);
          if (received < existingSize) handle.truncate(received);
        } else {
          received = 0;
          handle.truncate(0);
        }
        handle.flush();
        self.postMessage({ type: "opened", startOffset: received });

        let chunkIdx = 0;
        let lastProgTs = 0;

        while (received < total) {
          if (aborted || abortCtrl.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const rangeStart = received;
          const rangeEnd = Math.min(total - 1, rangeStart + CHUNK_SIZE - 1);
          const tChunk = performance.now();
          let chunkDone = false;
          let lastErr = null;
          let gotFull200 = false;

          for (let attempt = 1; attempt <= 3; attempt++) {
            if (aborted || abortCtrl.signal.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
            const curStart = received;
            try {
              const res = await fetchWithFallback(url, proxyUrl, curStart, rangeEnd, abortCtrl.signal);
              if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410 || res.status === 416) {
                httpStatus = res.status;
                lastErr = new Error("HTTP " + res.status);
                break;
              }
              if (res.status !== 206 && !res.ok) {
                httpStatus = res.status;
                lastErr = new Error("HTTP " + res.status);
              } else {
                if (res.status === 200 && curStart === 0) {
                  gotFull200 = true;
                }
                if (res.body && typeof res.body.getReader === "function") {
                  const reader = res.body.getReader();
                  while (true) {
                    if (aborted || abortCtrl.signal.aborted) {
                      try { await reader.cancel(); } catch {}
                      throw new DOMException("Aborted", "AbortError");
                    }
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value && value.byteLength > 0) {
                      handle.write(value, { at: received });
                      received += value.byteLength;
                      bytesSinceFlush += value.byteLength;
                      if (bytesSinceFlush >= FLUSH_INTERVAL) {
                        handle.flush();
                        bytesSinceFlush = 0;
                        self.postMessage({ type: "checkpoint", received, total });
                      }
                      const now = Date.now();
                      if (now - lastProgTs >= 250 || received >= total) {
                        lastProgTs = now;
                        self.postMessage({ type: "progress", received, total });
                      }
                    }
                  }
                } else {
                  const buf = await res.arrayBuffer();
                  if (buf.byteLength > 0) {
                    handle.write(new Uint8Array(buf), { at: received });
                    received += buf.byteLength;
                    bytesSinceFlush += buf.byteLength;
                    self.postMessage({ type: "progress", received, total });
                  }
                }
                if (received > curStart || received >= total) {
                  chunkDone = true;
                  break;
                }
                lastErr = new Error("Empty chunk response");
              }
            } catch (err) {
              if (aborted || (err && err.name === "AbortError")) throw err;
              lastErr = err;
            }
            if (attempt < 3) {
              await new Promise(r => setTimeout(r, attempt * 800));
            }
          }

          if (!chunkDone) {
            throw lastErr || new Error("Chunk download failed");
          }

          chunkIdx++;
          const chunkBytes = received - rangeStart;
          const dtSec = Math.max(0.01, (performance.now() - tChunk) / 1000);
          const mbps = (chunkBytes / 1048576) / dtSec;
          if (chunkIdx <= 3 || chunkIdx % 10 === 0 || mbps < 2) {
            self.postMessage({ type: "log", chunkIdx, chunkBytes, dtSec, mbps, received });
          }
          self.postMessage({ type: "checkpoint", received, total });

          if (gotFull200 && received >= total) break;
        }

        handle.flush();
        handle.close();
        handle = null;
        self.postMessage({ type: "progress", received, total: Math.max(total, received) });
        self.postMessage({ type: "done", ok: true, sizeBytes: received });
      } catch (err) {
        const isAbort = aborted || (err && err.name === "AbortError");
        if (handle) {
          try { handle.flush(); } catch {}
          try { handle.close(); } catch {}
          handle = null;
        }
        const shouldRemove = (isAbort && removeOnAbort) || received === 0;
        if (shouldRemove && rootDir) {
          try { await rootDir.removeEntry(fileName); } catch {}
        }
        self.postMessage({
          type: "done",
          ok: false,
          aborted: isAbort,
          error: err?.message || String(err),
          httpStatus,
          received,
          partialSaved: !shouldRemove && received > 0
        });
      }
    };
  `;

  const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: "application/javascript" }));
  const worker = new Worker(blobUrl);

  return new Promise((resolve, reject) => {
    let settled = false;
    let abortKillTimer = null;

    const cleanup = () => {
      if (abortKillTimer) { clearTimeout(abortKillTimer); abortKillTimer = null; }
      if (signal) signal.removeEventListener("abort", onSignalAbort);
      try { worker.terminate(); } catch {}
      URL.revokeObjectURL(blobUrl);
    };

    const finishResolve = val => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onSignalAbort = () => {
      const isCancelled = opts.isCancelled ? opts.isCancelled() : false;
      try { worker.postMessage({ cmd: "abort", removeFile: isCancelled }); } catch {}
      abortKillTimer = setTimeout(() => {
        const err = new DOMException("Aborted", "AbortError");
        err.isPaused = opts.isPaused ? opts.isPaused() : false;
        finishReject(err);
      }, 2500);
    };

    if (signal) {
      if (signal.aborted) {
        onSignalAbort();
        return;
      }
      signal.addEventListener("abort", onSignalAbort, { once: true });
    }

    worker.onmessage = e => {
      const m = e.data || {};
      if (m.type === "opened") {
        console.log(`[DL] Start ${fileName} | mode=OPFS-Worker-Stream | total=${formatBytes(total)} | resumeFrom=${formatBytes(m.startOffset) || "0"}`);
        if (opts.onStorageMode) opts.onStorageMode(true);
        if (m.startOffset > 0) onProgress(m.startOffset, total);
      } else if (m.type === "progress") {
        onProgress(m.received, m.total);
      } else if (m.type === "checkpoint") {
        if (opts.onCheckpoint) opts.onCheckpoint(m.received, m.total, fileName);
      } else if (m.type === "log") {
        console.log(`[DL] chunk #${m.chunkIdx} (OPFS-Worker-Stream) ${Math.round(m.chunkBytes / 1048576)}MB in ${m.dtSec.toFixed(1)}s (${m.mbps.toFixed(1)} MB/s) | total=${formatBytes(m.received)}`);
      } else if (m.type === "done") {
        if (m.ok) {
          finishResolve({ opfsFile: fileName, sizeBytes: m.sizeBytes });
        } else {
          const err = m.aborted
            ? new DOMException("Aborted", "AbortError")
            : new Error(m.error || "Worker download failed");
          if (m.httpStatus) err.httpStatus = m.httpStatus;
          if (m.partialSaved) {
            err.partialSaved = true;
            err.partialBytes = m.received;
            err.partialFile = fileName;
            err.isPaused = opts.isPaused ? opts.isPaused() : false;
          }
          finishReject(err);
        }
      }
    };

    worker.onerror = e => {
      finishReject(new Error(e?.message || "OPFS download worker crashed"));
    };

    worker.postMessage({
      cmd: "start",
      url,
      proxyUrl,
      fileName,
      total,
      resumeOffset: resumeOffset < total ? resumeOffset : 0
    });
  });
}

async function downloadChunkedToStorage(url, videoId, total, onProgress, signal, opts = {}) {
  const CHUNK_SIZE = 8 * 1024 * 1024;
  const isMkv = Boolean(opts.isMkv);
  const safeName = opts.opfsFile || makeUniqueOpfsFilename(videoId, isMkv);
  const reqResume = Math.max(0, Number(opts.resumeFrom || 0));

  // 1. Prefer full Worker-Streaming OPFS (fetch + getReader + SyncAccessHandle all inside Worker)
  try {
    return await downloadInOpfsWorker(url, safeName, total, onProgress, signal, opts);
  } catch (streamWorkerErr) {
    const msg = streamWorkerErr?.message || "";
    const canFallback = msg === "NO_OPFS_WORKER" || msg === "NO_SYNC_ACCESS_HANDLE";
    if (!canFallback) throw streamWorkerErr;
  }

  let storageMode = "RAM";
  let syncWriter = null;
  let writable = null;
  let root = null;
  let startOffset = 0;

  // 2. Fallback to main-thread OPFS createWritable() if Worker SyncAccessHandle is unavailable
  {
    // 2. Fallback to main-thread OPFS createWritable() if available
    if (navigator.storage?.getDirectory) {
      try {
        root = await navigator.storage.getDirectory();
        const fileHandle = await root.getFileHandle(safeName, { create: true });
        if (typeof fileHandle.createWritable === "function") {
          if (reqResume > 0 && reqResume < total) {
            let existingSize = 0;
            try { existingSize = (await fileHandle.getFile()).size || 0; } catch (e) {}
            if (existingSize > 0) {
              startOffset = Math.min(reqResume, existingSize);
              writable = await fileHandle.createWritable({ keepExistingData: true });
              await writable.seek(startOffset);
            } else {
              writable = await fileHandle.createWritable();
            }
          } else {
            writable = await fileHandle.createWritable();
          }
          storageMode = "OPFS-Writable";
        }
      } catch (e) {
        writable = null;
        startOffset = 0;
      }
    }
  }

  const useOpfs = storageMode !== "RAM";
  console.log(`[DL] Start ${safeName} | mode=${storageMode} | total=${formatBytes(total)} | resumeFrom=${formatBytes(startOffset) || "0"}`);
  if (opts.onStorageMode) opts.onStorageMode(useOpfs);
  const memChunks = [];
  let received = startOffset;
  let chunkIdx = 0;
  if (received > 0) onProgress(received, total);

  try {
    for (let start = startOffset; start < total; start += CHUNK_SIZE) {
      const end = Math.min(total - 1, start + CHUNK_SIZE - 1);
      const tChunk = performance.now();
      const { buf, status } = await fetchChunkWithRetry(url, start, end, signal, 3);
      const chunkLen = buf.byteLength;
      chunkIdx++;

      // Server ignored Range header and returned full file in one shot
      if (status === 200 && start === 0 && chunkLen >= total) {
        if (syncWriter) {
          await syncWriter.write(buf, 0);
          await syncWriter.close(false);
          onProgress(chunkLen, chunkLen);
          return { opfsFile: safeName, sizeBytes: chunkLen };
        } else if (writable) {
          await writable.write(buf);
          await writable.close();
          onProgress(chunkLen, chunkLen);
          return { opfsFile: safeName, sizeBytes: chunkLen };
        } else {
          const blob = new Blob([buf], { type: isMkv ? "video/x-matroska" : "video/mp4" });
          onProgress(blob.size, blob.size);
          return { blob, sizeBytes: blob.size };
        }
      }

      if (syncWriter) {
        await syncWriter.write(buf, received);
      } else if (writable) {
        await writable.write(buf);
      } else {
        memChunks.push(buf);
      }
      received += chunkLen;
      onProgress(received, total);
      if (useOpfs && opts.onCheckpoint) opts.onCheckpoint(received, total, safeName);

      const dtSec = Math.max(0.01, (performance.now() - tChunk) / 1000);
      const mbps = (chunkLen / 1048576) / dtSec;
      if (chunkIdx <= 3 || chunkIdx % 10 === 0 || mbps < 2) {
        console.log(`[DL] chunk #${chunkIdx} (${storageMode}) ${Math.round(chunkLen / 1048576)}MB in ${dtSec.toFixed(1)}s (${mbps.toFixed(1)} MB/s) | total=${formatBytes(received)}`);
      }
    }

    if (syncWriter) {
      await syncWriter.close(false);
      return { opfsFile: safeName, sizeBytes: received };
    }
    if (writable) {
      await writable.close();
      return { opfsFile: safeName, sizeBytes: received };
    }
    const blob = new Blob(memChunks, { type: isMkv ? "video/x-matroska" : "video/mp4" });
    return { blob, sizeBytes: blob.size };
  } catch (err) {
    const isCancelled = opts.isCancelled ? opts.isCancelled() : false;
    const isPaused = opts.isPaused ? opts.isPaused() : false;
    if (syncWriter) {
      const removeFile = isCancelled || received === 0;
      await syncWriter.close(removeFile).catch(() => {});
      if (!isCancelled && received > 0) {
        err.partialSaved = true;
        err.partialBytes = received;
        err.partialFile = safeName;
        err.isPaused = isPaused;
      }
      throw err;
    }
    if (writable) {
      if (!isCancelled && received > 0) {
        try {
          await writable.close();
          err.partialSaved = true;
          err.partialBytes = received;
          err.partialFile = safeName;
          err.isPaused = isPaused;
          throw err;
        } catch (closeErr) {
          if (closeErr === err) throw err;
        }
      }
      await writable.abort().catch(() => {});
      if (root && (isCancelled || received === 0)) {
        await root.removeEntry(safeName).catch(() => {});
      }
    }
    throw err;
  }
}

function downloadInSafari(url, filename = "") {
  if (!url) return;
  showToast("Starting direct Safari download...");
  const a = document.createElement("a");
  a.href = url;
  if (filename) a.download = filename;
  a.rel = "noopener noreferrer";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function startInAppDownload(url, videoId, title, poster, fallbackSizeText, showTitle = "", mediaType = "", resumeOpts = null) {
  if (activeDownloads[videoId] || downloadQueue.some(q => q.videoId === videoId)) {
    showToast("Already downloading or queued.");
    return;
  }

  const existingCompleted = await getDownloadRecord(videoId).catch(() => null);
  if (existingCompleted && !resumeOpts?.allowReplace && !(resumeOpts?.resumeFrom > 0)) {
    openSheet("Already Downloaded", "");
    const body = document.getElementById("sheetBody");
    body.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 14px;"><strong>${escHtml(title)}</strong> is already saved offline (${escHtml(formatBytes(existingCompleted.sizeBytes) || "saved")}). Replace it with this new download? Your existing file stays safe until the new download finishes.</p>`;
    const replaceBtn = document.createElement("button");
    replaceBtn.className = "btn-primary";
    replaceBtn.style.cssText = "width:100%; margin-bottom:10px;";
    replaceBtn.textContent = "Replace Download";
    replaceBtn.onclick = () => {
      closeSheet();
      startInAppDownload(url, videoId, title, poster, fallbackSizeText, showTitle, mediaType, { ...(resumeOpts || {}), allowReplace: true });
    };
    body.appendChild(replaceBtn);
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "btn-secondary";
    cancelBtn.style.width = "100%";
    cancelBtn.textContent = "Cancel";
    cancelBtn.onclick = closeSheet;
    body.appendChild(cancelBtn);
    return;
  }

  // Sequential queue: only run one active download at a time
  if (Object.keys(activeDownloads).length > 0) {
    downloadQueue.push({ url, videoId, title, poster: poster || "", fallbackSizeText: fallbackSizeText || "", showTitle: showTitle || "", mediaType: mediaType || "", resumeOpts: { ...(resumeOpts || {}), allowReplace: true } });
    showToast(`Queued: ${title} (#${downloadQueue.length})`);
    if (activeTab === "downloads") renderDownloadsTab();
    return;
  }

  const toast = document.getElementById("dlToast");
  const titleEl = document.getElementById("dlToastTitle");
  const pctEl = document.getElementById("dlToastPct");
  const barEl = document.getElementById("dlToastBar");
  const noteEl = document.getElementById("dlToastNote");

  navigator.storage?.persist?.().catch(() => {});
  const controller = new AbortController();
  const isMkv = Boolean(resumeOpts?.isMkv || /\.mkv(\?|$)/i.test(url));
  const prevOpfsFile = existingCompleted?.opfsFile || "";
  const safeName = (resumeOpts?.opfsFile && resumeOpts.opfsFile !== prevOpfsFile)
    ? resumeOpts.opfsFile
    : makeUniqueOpfsFilename(videoId, isMkv);
  const resumeFrom = Math.max(0, Number(resumeOpts?.resumeFrom || 0));
  const knownTotal = Math.max(0, Number(resumeOpts?.knownTotal || 0));
  const episodeName = String(resumeOpts?.episodeName || "").trim();
  const originalSourceUrl = resumeOpts?.sourceUrl || url;
  let downloadUrl = url;

  activeDownloads[videoId] = {
    videoId, title, showTitle: showTitle || "", poster: poster || "",
    received: resumeFrom, total: knownTotal,
    pct: knownTotal > 0 ? Math.min(100, Math.round((resumeFrom / knownTotal) * 100)) : 0,
    controller, opfsFile: safeName,
    status: resumeFrom > 0 ? "Resuming..." : "Verifying...",
    speedText: "", etaText: "",
    lastSpeedCalcAt: 0,
    samples: [{ t: Date.now(), bytes: resumeFrom }],
    canPause: false, paused: false, cancelled: false
  };
  activeToastDlId = videoId;
  dlToastDismissed = false;

  toast.classList.remove("hidden", "dismissed");
  toast.style.transform = "";
  titleEl.textContent = `Verifying ${title}...`;
  pctEl.textContent = "";
  barEl.style.width = "0%";
  noteEl.textContent = "Swipe up to hide — continues in Downloads tab.";
  if (activeTab === "downloads") renderDownloadsTab();

  let lastUiUpdate = 0;
  const updateProgress = (received, total) => {
    const dl = activeDownloads[videoId];
    if (!dl) return;
    const now = Date.now();
    dl.received = received;
    dl.total = total;
    dl.pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;

    // Rolling 8-second speed & ETA estimate, refreshed every 1.5s to stay calm and readable
    dl.samples.push({ t: now, bytes: received });
    while (dl.samples.length > 2 && (now - dl.samples[0].t) > 8000) {
      dl.samples.shift();
    }
    if (!dl.lastSpeedCalcAt || (now - dl.lastSpeedCalcAt) >= 1500 || (total > 0 && received >= total)) {
      const oldest = dl.samples[0];
      const dtSec = (now - oldest.t) / 1000;
      const dBytes = received - oldest.bytes;
      if (dtSec >= 0.8 && dBytes > 0) {
        const bps = dBytes / dtSec;
        const mbps = bps / 1048576;
        dl.speedText = mbps >= 1 ? `${mbps.toFixed(1)} MB/s` : `${Math.round(bps / 1024)} KB/s`;
        dl.etaText = (total > received && bps > 0) ? formatEta((total - received) / bps) : "";
        dl.lastSpeedCalcAt = now;
      }
    }

    const sizePart = total > 0 ? `${formatBytes(received)} / ${formatBytes(total)}` : formatBytes(received);
    const extraParts = [dl.speedText, dl.etaText].filter(Boolean);
    dl.status = extraParts.length ? `${sizePart} • ${extraParts.join(" • ")}` : sizePart;

    if (now - lastUiUpdate < 250 && received < total) return;
    lastUiUpdate = now;

    if (!dlToastDismissed && activeToastDlId === videoId) {
      pctEl.textContent = total > 0 ? `${dl.pct}%` : formatBytes(received);
      barEl.style.width = total > 0 ? `${dl.pct}%` : "35%";
      if (extraParts.length) {
        noteEl.textContent = `${extraParts.join(" • ")}${downloadQueue.length ? ` • ${downloadQueue.length} queued` : ""}`;
      }
    }
    if (activeTab === "downloads") updateActiveDownloadRowUI(videoId);
  };

  try {
    // Probe total size & range support first using zero-body HEAD redirect resolution
    // + dedicated per-probe AbortController.abort() so Safari cannot silently download
    // a full multi-GB HTTP 200 body into WebContent RAM when a 302 strips Range.
    let total = knownTotal;
    let supportsRange = resumeFrom > 0 && knownTotal > 0;
    const parseContentRangeTotal = cr => {
      const m = String(cr || "").match(/\/(\d+)$/);
      return m ? Number(m[1]) : 0;
    };
    const makeExpiredErr = status => {
      const expErr = new Error("HTTP " + status);
      expErr.httpStatus = status;
      if (resumeFrom > 0) {
        expErr.partialSaved = true;
        expErr.partialBytes = resumeFrom;
        expErr.partialFile = safeName;
      }
      return expErr;
    };
    const probeDownloadOnce = async (targetUrl, { method = "GET", range = null, directFetch = false } = {}) => {
      if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const probeCtrl = new AbortController();
      let timedOut = false;
      const onParentAbort = () => probeCtrl.abort();
      controller.signal.addEventListener("abort", onParentAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; probeCtrl.abort(); }, 10000);
      try {
        const fetchOpts = {
          method,
          cache: "no-store",
          signal: probeCtrl.signal,
          ...(range ? { headers: { Range: range } } : {})
        };
        const res = directFetch ? await fetch(targetUrl, fetchOpts) : await mediaFetch(targetUrl, fetchOpts);
        const info = {
          status: res.status,
          ok: Boolean(res.ok),
          url: res.url || targetUrl,
          contentRange: res.headers.get("Content-Range") || "",
          contentLengthHeader: Number(res.headers.get("Content-Length") || 0) || 0,
          acceptRanges: (res.headers.get("Accept-Ranges") || "").toLowerCase(),
          contentType: (res.headers.get("Content-Type") || "").toLowerCase()
        };
        try { res.body?.cancel?.(); } catch {}
        if (method === "GET" && res.status !== 206) {
          try { probeCtrl.abort(); } catch {}
        }
        return info;
      } catch (err) {
        if (timedOut && !controller.signal.aborted) {
          const tErr = new Error("DL_PROBE_TIMEOUT");
          tErr.code = "DL_PROBE_TIMEOUT";
          throw tErr;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", onParentAbort);
      }
    };

    try {
      // Step 1: Resolve cross-origin 302 redirects with zero-body HEAD first
      let headLength = 0;
      try {
        const headProbe = await probeDownloadOnce(downloadUrl, { method: "HEAD" });
        if (headProbe.ok && headProbe.url && headProbe.url !== downloadUrl) {
          downloadUrl = headProbe.url;
          console.log(`[DL] HEAD resolved redirect to final CDN URL (status=${headProbe.status})`);
        } else if (!headProbe.ok) {
          console.log(`[DL] HEAD returned status=${headProbe.status}; keeping original URL for Range probe`);
        }
        if (headProbe.ok && headProbe.contentLengthHeader > 1024) {
          headLength = headProbe.contentLengthHeader;
        }
      } catch (headErr) {
        if (headErr?.name === "AbortError" && controller.signal.aborted) throw headErr;
        console.log(`[DL] HEAD probe skipped (${headErr?.code || headErr?.message}); falling back to Range probe`);
      }

      // Step 2: Verify Range support & size on the resolved URL (with immediate per-probe abort)
      const isExpiredStatus = st => st === 400 || st === 401 || st === 403 || st === 404 || st === 410;
      let probe = await probeDownloadOnce(downloadUrl, { method: "GET", range: "bytes=0-0" });
      if (isExpiredStatus(probe.status) && originalSourceUrl && originalSourceUrl !== downloadUrl) {
        console.log(`[DL] Cached CDN URL returned ${probe.status}; re-resolving from original stream URL...`);
        downloadUrl = originalSourceUrl;
        probe = await probeDownloadOnce(downloadUrl, { method: "GET", range: "bytes=0-0" });
      }
      if (isExpiredStatus(probe.status)) {
        throw makeExpiredErr(probe.status);
      }

      // Fallback if HEAD was blocked/rejected and GET followed a 302 that stripped Range.
      // probeDownloadOnce() already aborted the HTTP 200 transfer, preventing background RAM bloat.
      if (probe.url && probe.url !== downloadUrl) {
        downloadUrl = probe.url;
        if (probe.status === 200) {
          console.log("[DL] Redirected to final CDN URL (aborted 200); re-probing with Range...");
          probe = await probeDownloadOnce(downloadUrl, { method: "GET", range: "bytes=0-0" });
          if (isExpiredStatus(probe.status)) {
            throw makeExpiredErr(probe.status);
          }
        }
      }

      if (probe.status === 206) {
        supportsRange = true;
        const crTotal = parseContentRangeTotal(probe.contentRange);
        if (crTotal) total = crTotal;
      } else if (probe.ok) {
        if (probe.acceptRanges === "bytes") supportsRange = true;
        total = probe.contentLengthHeader || total || 0;
        console.log(`[DL] Range probe status=${probe.status}, acceptRanges=${probe.acceptRanges || "none"}, cl=${probe.contentLengthHeader}, type=${probe.contentType || "?"}`);
      } else {
        console.log(`[DL] Range probe non-ok status=${probe.status}, type=${probe.contentType || "?"}`);
      }
      if (!total && headLength > 1024) total = headLength;

      // If CDN hid Content-Range behind CORS (so total is still 0), use 1-byte proxy probe when Safe Mode is Off
      if (supportsRange && !total && !isDebridSafeMode()) {
        const proxy = localStorage.getItem("alder_proxy") || DEFAULT_PROXY;
        if (proxy) {
          try {
            const pRes = await probeDownloadOnce(proxy + encodeURIComponent(downloadUrl), {
              method: "GET",
              range: "bytes=0-0",
              directFetch: true
            });
            if (pRes.status === 206) {
              const cr2Total = parseContentRangeTotal(pRes.contentRange);
              if (cr2Total) total = cr2Total;
            }
          } catch (e) {
            if (e?.name === "AbortError" && controller.signal.aborted) throw e;
          }
        }
      }
    } catch (probeErr) {
      if (probeErr && ((probeErr.name === "AbortError" && controller.signal.aborted) || probeErr.httpStatus === 400 || probeErr.httpStatus === 401 || probeErr.httpStatus === 403 || probeErr.httpStatus === 404 || probeErr.httpStatus === 410)) throw probeErr;
      console.log(`[DL] Range probe skipped (${probeErr?.code || probeErr?.message || probeErr})`);
    }

    if (total > 0 && total < MIN_VALID_DOWNLOAD_BYTES) {
      delete activeDownloads[videoId];
      toast.classList.add("hidden");
      if (activeTab === "downloads") renderDownloadsTab();
      openSheet("Uncached Stream Skipped", `<p style="color:var(--muted);">That stream was only ${formatBytes(total)} (likely an uncached error clip). Pick another source.</p>`);
      processNextQueuedDownload();
      return;
    }

    if (activeDownloads[videoId]) {
      activeDownloads[videoId].status = "Downloading...";
      activeDownloads[videoId].samples = [{ t: Date.now(), bytes: resumeFrom }];
    }
    if (!dlToastDismissed && activeToastDlId === videoId) titleEl.textContent = `Downloading ${title}`;

    const runChunkedDownload = async (targetUrl, targetTotal, startOffset) => {
      const chunkedRes = await downloadChunkedToStorage(targetUrl, videoId, targetTotal, updateProgress, controller.signal, {
        resumeFrom: startOffset,
        isMkv,
        opfsFile: safeName,
        onStorageMode: useOpfs => {
          if (activeDownloads[videoId]) {
            activeDownloads[videoId].canPause = useOpfs;
            if (activeTab === "downloads") renderDownloadsTab();
          }
        },
        onCheckpoint: (recBytes, totBytes, opfsName) => {
          savePartialDownloadRecord({
            videoId, title, showTitle: showTitle || "", episodeName, poster: poster || "",
            mediaType: mediaType || "", url: targetUrl, sourceUrl: originalSourceUrl, fallbackSizeText: fallbackSizeText || "",
            opfsFile: opfsName, isMkv, received: recBytes, total: totBytes, expired: false
          });
        },
        isCancelled: () => Boolean(activeDownloads[videoId]?.cancelled),
        isPaused: () => Boolean(activeDownloads[videoId]?.paused)
      });
      return {
        videoId, title, showTitle: showTitle || "", episodeName, poster: poster || "",
        isMkv,
        sizeBytes: chunkedRes.sizeBytes,
        ...(chunkedRes.opfsFile ? { opfsFile: chunkedRes.opfsFile } : { blob: chunkedRes.blob }),
        createdAt: Date.now()
      };
    };

    const isExpCode = st => st === 400 || st === 401 || st === 403 || st === 404 || st === 410;
    let savedRecord = null;
    let expectedFinalBytes = total || 0;

    if (supportsRange && total > 0) {
      try {
        savedRecord = await runChunkedDownload(downloadUrl, total, resumeFrom);
      } catch (wErr) {
        if (isExpCode(wErr?.httpStatus) && originalSourceUrl && originalSourceUrl !== downloadUrl && !activeDownloads[videoId]?.cancelled && !activeDownloads[videoId]?.paused) {
          console.log(`[DL] Worker hit HTTP ${wErr.httpStatus} on cached CDN URL; re-resolving from original stream URL...`);
          downloadUrl = originalSourceUrl;
          try {
            const reProbe = await probeDownloadOnce(downloadUrl, { method: "GET", range: "bytes=0-0" });
            if (isExpCode(reProbe.status)) throw makeExpiredErr(reProbe.status);
            if (reProbe.url) downloadUrl = reProbe.url;
          } catch (reErr) {
            if (isExpCode(reErr?.httpStatus)) throw reErr;
          }
          savedRecord = await runChunkedDownload(downloadUrl, total, wErr.partialBytes || resumeFrom);
        } else {
          throw wErr;
        }
      }
    } else {
      const singleCtrl = new AbortController();
      const onMainAbort = () => singleCtrl.abort();
      controller.signal.addEventListener("abort", onMainAbort, { once: true });
      let res;
      try {
        res = await mediaFetch(downloadUrl, { cache: "no-store", signal: singleCtrl.signal });
      } finally {
        controller.signal.removeEventListener("abort", onMainAbort);
      }
      if (!res.ok) {
        const httpErr = new Error("HTTP " + res.status);
        httpErr.httpStatus = res.status;
        throw httpErr;
      }
      const respCt = (res.headers.get("Content-Type") || "").toLowerCase();
      const respAcceptRanges = (res.headers.get("Accept-Ranges") || "").toLowerCase();
      const respCl = Number(res.headers.get("Content-Length") || 0) || 0;
      const streamTotal = respCl || total || 0;
      expectedFinalBytes = respCl || 0;
      console.log(`[DL] Fallback GET response: status=${res.status}, type=${respCt || "?"}, cl=${respCl}, acceptRanges=${respAcceptRanges || "none"}`);

      if (/^(text\/|application\/json|application\/xml)/i.test(respCt)) {
        try { res.body?.cancel?.(); } catch {}
        try { singleCtrl.abort(); } catch {}
        throw new Error(`Invalid response type (${respCt})`);
      }

      if (streamTotal > 0 && streamTotal < MIN_VALID_DOWNLOAD_BYTES) {
        try { res.body?.cancel?.(); } catch {}
        try { singleCtrl.abort(); } catch {}
        delete activeDownloads[videoId];
        toast.classList.add("hidden");
        if (activeTab === "downloads") renderDownloadsTab();
        openSheet("Uncached Stream Skipped", `<p style="color:var(--muted);">That stream was only ${formatBytes(streamTotal)} (likely an uncached error clip). Pick another source.</p>`);
        processNextQueuedDownload();
        return;
      }

      // Upgrade to 8 MB resumable OPFS-Worker-Stream if the server advertises Accept-Ranges: bytes + Content-Length
      if (respAcceptRanges === "bytes" && streamTotal >= MIN_VALID_DOWNLOAD_BYTES && navigator.storage?.getDirectory) {
        console.log(`[DL] Upgrading fallback GET to OPFS-Worker-Stream (${formatBytes(streamTotal)})`);
        const upgradedUrl = res.url || downloadUrl;
        try { res.body?.cancel?.(); } catch {}
        try { singleCtrl.abort(); } catch {}
        downloadUrl = upgradedUrl;
        expectedFinalBytes = streamTotal;
        savedRecord = await runChunkedDownload(downloadUrl, streamTotal, resumeFrom);
      } else {
        try {
          const opfsRes = await streamToOPFS(videoId, res, streamTotal, updateProgress, controller.signal, isMkv, safeName);
          savedRecord = {
            videoId, title, showTitle: showTitle || "", episodeName, poster: poster || "",
            isMkv,
            sizeBytes: opfsRes.sizeBytes, opfsFile: opfsRes.opfsFile,
            createdAt: Date.now()
          };
        } catch (opfsErr) {
          if (opfsErr.name === "AbortError") throw opfsErr;
          if (opfsErr.message !== "NO_OPFS" && opfsErr.message !== "NO_OPFS_WRITABLE") throw opfsErr;
          const reader = res.body.getReader();
          const chunks = [];
          let received = 0;
          while (true) {
            if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.byteLength;
            updateProgress(received, streamTotal);
          }
          const blob = new Blob(chunks, { type: isMkv ? "video/x-matroska" : "video/mp4" });
          savedRecord = { videoId, title, showTitle: showTitle || "", episodeName, poster: poster || "", isMkv, sizeBytes: blob.size, blob, createdAt: Date.now() };
        }
      }
    }

    // Post-download integrity check: verify size, truncation, and MKV/MP4 magic header bytes
    let integrityErr = "";
    let magicHex = "";
    try {
      let headBytes = null;
      if (savedRecord?.opfsFile && navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        const fh = await root.getFileHandle(savedRecord.opfsFile);
        const f = await fh.getFile();
        savedRecord.sizeBytes = f.size || savedRecord.sizeBytes;
        headBytes = new Uint8Array(await f.slice(0, 16).arrayBuffer());
      } else if (savedRecord?.blob) {
        headBytes = new Uint8Array(await savedRecord.blob.slice(0, 16).arrayBuffer());
      }
      if (headBytes && headBytes.length >= 8) {
        magicHex = Array.from(headBytes.slice(0, 12)).map(b => b.toString(16).padStart(2, "0")).join(" ");
        const isEbml = headBytes[0] === 0x1a && headBytes[1] === 0x45 && headBytes[2] === 0xdf && headBytes[3] === 0xa3;
        const isFtyp = headBytes[4] === 0x66 && headBytes[5] === 0x74 && headBytes[6] === 0x79 && headBytes[7] === 0x70;
        const isTs = headBytes[0] === 0x47;
        const isRiff = headBytes[0] === 0x52 && headBytes[1] === 0x49 && headBytes[2] === 0x46 && headBytes[3] === 0x46;
        if (isEbml) savedRecord.isMkv = true;
        else if (isFtyp) savedRecord.isMkv = false;
        if (!isEbml && !isFtyp && !isTs && !isRiff) {
          integrityErr = `Unrecognized video header (magic=${magicHex})`;
        }
      }
      if (!integrityErr && savedRecord.sizeBytes < MIN_VALID_DOWNLOAD_BYTES) {
        integrityErr = `File too small (${formatBytes(savedRecord.sizeBytes) || savedRecord.sizeBytes + " B"})`;
      } else if (!integrityErr && expectedFinalBytes > MIN_VALID_DOWNLOAD_BYTES && savedRecord.sizeBytes < expectedFinalBytes * 0.95) {
        integrityErr = `File truncated (${formatBytes(savedRecord.sizeBytes)} of ${formatBytes(expectedFinalBytes)})`;
      }
    } catch (chkErr) {
      console.warn("[DL] Integrity check read warning:", chkErr?.message || chkErr);
    }

    if (integrityErr) {
      console.warn(`[DL] Integrity check failed for ${safeName}: ${integrityErr}`);
      if (savedRecord?.opfsFile && navigator.storage?.getDirectory) {
        try {
          const root = await navigator.storage.getDirectory();
          await root.removeEntry(savedRecord.opfsFile);
        } catch (e) {}
      }
      removePartialDownloadRecord(videoId);
      delete activeDownloads[videoId];
      if (activeToastDlId === videoId) toast.classList.add("hidden");
      if (activeTab === "downloads") renderDownloadsTab();
      openSheet("Invalid Download Discarded", `<p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0;">That source returned incomplete or non-video data (${escHtml(integrityErr)}). Pick a different stream for this title.</p>`);
      processNextQueuedDownload();
      return;
    }

    const savedSubs = await fetchBestSubtitleForOffline(mediaType, videoId).catch(() => []);
    if (savedSubs.length) savedRecord.savedSubtitles = savedSubs;

    await saveDownloadRecord(savedRecord);
    if (prevOpfsFile && prevOpfsFile !== savedRecord.opfsFile && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(prevOpfsFile);
      } catch (e) {}
    }
    removePartialDownloadRecord(videoId);
    delete activeDownloads[videoId];

    if (!dlToastDismissed && activeToastDlId === videoId) {
      pctEl.textContent = "Done";
      barEl.style.width = "100%";
      noteEl.textContent = `Saved (${formatBytes(savedRecord.sizeBytes)}) to Downloads tab.`;
      setTimeout(() => { if (!Object.keys(activeDownloads).length) toast.classList.add("hidden"); }, 2600);
    } else {
      showToast(`Downloaded: ${title}`);
    }
    if (activeTab === "downloads") renderDownloadsTab();
    processNextQueuedDownload();
  } catch (err) {
    const wasPaused = Boolean(activeDownloads[videoId]?.paused || err?.isPaused);
    const wasCancelled = Boolean(activeDownloads[videoId]?.cancelled);
    const lastTotal = activeDownloads[videoId]?.total || knownTotal || 0;
    delete activeDownloads[videoId];
    if (activeToastDlId === videoId) toast.classList.add("hidden");

    if (err?.httpStatus === 416 && !wasCancelled) {
      console.warn(`[DL] Truncated source ${safeName} (HTTP 416 at ${formatBytes(err.partialBytes || resumeFrom) || "0"}) — discarding partial`);
      removePartialDownloadRecord(videoId);
      if (safeName && navigator.storage?.getDirectory) {
        try {
          const root = await navigator.storage.getDirectory();
          await root.removeEntry(safeName);
        } catch (e) {}
      }
      if (activeTab === "downloads") renderDownloadsTab();
      showToast("Source file ended early / truncated — pick another stream.", 3600);
      processNextQueuedDownload();
      return;
    }

    if (err?.partialSaved && !wasCancelled) {
      const isExpired = err.httpStatus === 400 || err.httpStatus === 401 || err.httpStatus === 403 || err.httpStatus === 404 || err.httpStatus === 410;
      if (!wasPaused) {
        console.warn(`[DL] Interrupted ${safeName} (status=${err.httpStatus || 0}, expired=${isExpired}, received=${formatBytes(err.partialBytes || resumeFrom) || "0"}): ${err?.message || err}`);
      }
      savePartialDownloadRecord({
        videoId, title, showTitle: showTitle || "", episodeName, poster: poster || "",
        mediaType: mediaType || "", url: downloadUrl, sourceUrl: originalSourceUrl, fallbackSizeText: fallbackSizeText || "",
        opfsFile: err.partialFile || safeName,
        isMkv,
        received: err.partialBytes || resumeFrom,
        total: lastTotal,
        expired: isExpired
      });
      if (activeTab === "downloads") renderDownloadsTab();
      if (isExpired) {
        showToast("Download link expired — discard and re-download.", 3400);
      } else if (!wasPaused) {
        showToast("Download interrupted — tap Resume in Downloads tab.", 3200);
      }
      processNextQueuedDownload();
      return;
    }

    if (activeTab === "downloads") renderDownloadsTab();
    if (wasCancelled || (err && err.name === "AbortError")) {
      processNextQueuedDownload();
      return;
    }

    console.warn(`[DL] Failed ${safeName} (status=${err?.httpStatus || 0}): ${err?.message || err}`);
    if (isDebridSafeMode() && !err?.httpStatus && err?.name !== "AbortError") {
      markSafeModeCorsBlockedHost(downloadUrl);
      if (originalSourceUrl && originalSourceUrl !== downloadUrl) {
        markSafeModeCorsBlockedHost(originalSourceUrl);
      }
    }
    const safeBlocked = isDebridSafeMode();
    openSheet(safeBlocked ? "In-App Download Blocked" : "In-App Download Failed", "");
    const body = document.getElementById("sheetBody");
    body.innerHTML = `<p style="color:var(--muted); margin-bottom:14px;">${
      safeBlocked
        ? "This server blocked in-app downloads while Safe Mode is On. Save it to the Files app (then play via Open Local File) or download in VLC instead:"
        : "The transfer was interrupted or blocked by iOS storage limits. Save it to the Files app or download in VLC instead:"
    }</p>`;
    const safariBtn = document.createElement("button");
    safariBtn.className = "btn-primary";
    safariBtn.style.width = "100%";
    safariBtn.style.marginBottom = "10px";
    safariBtn.textContent = `Download to Files App${fallbackSizeText ? " (" + fallbackSizeText + ")" : ""}`;
    safariBtn.onclick = () => {
      closeSheet();
      downloadInSafari(downloadUrl, (title || "video").replace(/[^a-zA-Z0-9._ -]/g, "_") + (isMkv ? ".mkv" : ".mp4"));
    };
    body.appendChild(safariBtn);
    const vlcBtn = document.createElement("button");
    vlcBtn.className = "btn-secondary";
    vlcBtn.style.width = "100%";
    vlcBtn.textContent = `Download in VLC${fallbackSizeText ? " (" + fallbackSizeText + ")" : ""}`;
    vlcBtn.onclick = () => { closeSheet(); downloadInVlc(downloadUrl); };
    body.appendChild(vlcBtn);
    processNextQueuedDownload();
  }
}

function formatDownloadEpTag(videoId, title = "") {
  const parts = String(videoId || "").split(":");
  if (parts.length >= 3 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
    return `S${parts[1]}E${parts[2]}`;
  }
  const m = String(title || "").match(/\((\d+)[×x](\d+)\)/i);
  return m ? `S${m[1]}E${m[2]}` : "";
}

function updateActiveDownloadRowUI(videoId) {
  const dl = activeDownloads[videoId];
  if (!dl) return;
  const safeKey = videoId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const metaEl = document.getElementById(`adl-meta-${safeKey}`);
  const barEl = document.getElementById(`adl-bar-${safeKey}`);
  const epTag = formatDownloadEpTag(dl.videoId, dl.title);
  if (metaEl) metaEl.textContent = `${epTag ? epTag + " • " : ""}${dl.status}${dl.total > 0 ? ` (${dl.pct}%)` : ""}`;
  if (barEl) barEl.style.width = `${dl.total > 0 ? dl.pct : 30}%`;
}

function inferShowTitle(item) {
  if (item.showTitle) return item.showTitle;
  const m = (item.title || "").match(/^(.*?)\s*(?:–\s*)?\(\d+[×x]\d+\)/i);
  return m ? m[1].trim() : "";
}

async function renderDownloadsTab() {
  const wrap = document.getElementById("downloadsList");
  const activeList = Object.values(activeDownloads);
  const queuedIds = new Set(downloadQueue.map(q => q.videoId));
  const partialList = Object.values(getPartialDownloadsMap())
    .filter(p => p && p.videoId && !activeDownloads[p.videoId] && !queuedIds.has(p.videoId))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const items = await getAllDownloads();
  wrap.innerHTML = "";

  // Clean Storage Summary Card (actual usage only + manual Clean Up button)
  const savedBytes = items.reduce((sum, it) => sum + (it.sizeBytes || 0), 0);
  const partialBytes = partialList.reduce((sum, p) => sum + (p.received || 0), 0);
  const usedBytes = savedBytes + partialBytes;
  const subParts = [`${items.length} file${items.length === 1 ? "" : "s"} saved offline`];
  if (downloadQueue.length) subParts.push(`${downloadQueue.length} queued`);
  if (partialList.length) subParts.push(`${partialList.length} interrupted`);

  const meterCard = document.createElement("div");
  meterCard.className = "storage-meter-card";
  meterCard.innerHTML = `
    <div class="storage-meter-info">
      <span class="storage-meter-val">${formatBytes(usedBytes) || "0 MB"} used</span>
      <span class="storage-meter-sub">${subParts.join(" • ")}</span>
    </div>
  `;
  wrap.appendChild(meterCard);

  // Active downloads with live progress, pause & cancel
  if (activeList.length) {
    const sub = document.createElement("div");
    sub.className = "dl-subhead";
    sub.textContent = `Active Downloads (${activeList.length})`;
    wrap.appendChild(sub);

    activeList.forEach(dl => {
      const safeKey = dl.videoId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const epTag = formatDownloadEpTag(dl.videoId, dl.title);
      const row = document.createElement("div");
      row.className = "dl-item";
      row.style.cursor = "default";
      row.innerHTML = `
        <img class="dl-thumb" src="${escHtml(dl.poster || '')}" />
        <div class="dl-info">
          <div class="dl-title">${escHtml(dl.title)}</div>
          <div id="adl-meta-${safeKey}" class="dl-meta">${escHtml(epTag ? epTag + " • " : "")}${escHtml(dl.status)}${dl.total > 0 ? ` (${dl.pct}%)` : ""}</div>
          <div class="dl-progress-track"><div id="adl-bar-${safeKey}" class="dl-progress-fill" style="width:${dl.total > 0 ? dl.pct : 30}%"></div></div>
        </div>
        <div class="dl-btn-group">
          ${dl.canPause ? `<button class="dl-resume-btn">Pause</button>` : ""}
          <button class="dl-del-btn">Cancel</button>
        </div>
      `;
      const pauseBtn = row.querySelector(".dl-resume-btn");
      if (pauseBtn) {
        pauseBtn.onclick = e => {
          e.stopPropagation();
          pauseActiveDownload(dl.videoId);
        };
      }
      row.querySelector(".dl-del-btn").onclick = e => {
        e.stopPropagation();
        cancelActiveDownload(dl.videoId);
      };
      wrap.appendChild(row);
    });
  }

  // Queued Downloads (Sequential Queue)
  if (downloadQueue.length) {
    const subQ = document.createElement("div");
    subQ.className = "dl-subhead";
    if (activeList.length) subQ.style.marginTop = "16px";
    subQ.textContent = `Queued (${downloadQueue.length})`;
    wrap.appendChild(subQ);

    downloadQueue.forEach((q, idx) => {
      const epTag = formatDownloadEpTag(q.videoId, q.title);
      const row = document.createElement("div");
      row.className = "dl-item";
      row.style.cursor = "default";
      row.innerHTML = `
        <img class="dl-thumb" src="${escHtml(q.poster || '')}" />
        <div class="dl-info">
          <div class="dl-title">${escHtml(q.title)}</div>
          <div class="dl-meta">${escHtml(epTag ? epTag + " • " : "")}Waiting in queue (#${idx + 1})${
            (q.resumeOpts?.resumeFrom > 0 && q.resumeOpts?.knownTotal > 0)
              ? ` • Resuming ${formatBytes(q.resumeOpts.resumeFrom)} / ${formatBytes(q.resumeOpts.knownTotal)}`
              : (q.fallbackSizeText ? ` • ${q.fallbackSizeText}` : "")
          }</div>
        </div>
        <button class="dl-del-btn">Remove</button>
      `;
      row.querySelector(".dl-del-btn").onclick = e => {
        e.stopPropagation();
        removeFromDownloadQueue(q.videoId);
      };
      wrap.appendChild(row);
    });
  }

  // Interrupted / Paused Partial Downloads (Resume or Discard)
  if (partialList.length) {
    const subP = document.createElement("div");
    subP.className = "dl-subhead";
    if (activeList.length || downloadQueue.length) subP.style.marginTop = "16px";
    subP.textContent = `Interrupted (${partialList.length})`;
    wrap.appendChild(subP);

    partialList.forEach(p => {
      const pct = p.total > 0 ? Math.min(99, Math.max(1, Math.round((p.received / p.total) * 100))) : 0;
      const epTag = formatDownloadEpTag(p.videoId, p.title);
      const baseMeta = p.expired
        ? "Link expired — discard and re-download"
        : `${formatBytes(p.received) || "0 MB"}${p.total > 0 ? ` / ${formatBytes(p.total)} (${pct}%)` : ""} • Paused`;
      const metaText = epTag ? `${epTag} • ${baseMeta}` : baseMeta;
      const row = document.createElement("div");
      row.className = "dl-item";
      row.style.cursor = "default";
      row.innerHTML = `
        <img class="dl-thumb" src="${escHtml(p.poster || '')}" />
        <div class="dl-info">
          <div class="dl-title">${escHtml(p.title)}</div>
          <div class="dl-meta" style="${p.expired ? "color:var(--danger);" : ""}">${escHtml(metaText)}</div>
          <div class="dl-progress-track"><div class="dl-progress-fill" style="width:${pct}%"></div></div>
        </div>
        <div class="dl-btn-group">
          ${p.expired ? "" : `<button class="dl-resume-btn">Resume</button>`}
          <button class="dl-del-btn">Discard</button>
        </div>
      `;
      const resBtn = row.querySelector(".dl-resume-btn");
      if (resBtn) {
        resBtn.onclick = e => {
          e.stopPropagation();
          resumePartialDownload(p.videoId);
        };
      }
      row.querySelector(".dl-del-btn").onclick = e => {
        e.stopPropagation();
        discardPartialDownload(p.videoId);
      };
      wrap.appendChild(row);
    });
  }

  if (!items.length && !activeList.length && !downloadQueue.length && !partialList.length) {
    const empty = document.createElement("div");
    empty.className = "empty-msg";
    empty.style.padding = "0";
    empty.textContent = "No offline downloads yet. Tap ↓ on any movie, episode, or inside the player menu.";
    wrap.appendChild(empty);
    return;
  }

  if (items.length) {
    if (activeList.length || downloadQueue.length || partialList.length) {
      const sub2 = document.createElement("div");
      sub2.className = "dl-subhead";
      sub2.style.marginTop = "16px";
      sub2.textContent = "Saved Offline";
      wrap.appendChild(sub2);
    }

    items.sort((a, b) => b.createdAt - a.createdAt);
    const showGroups = {};
    const movies = [];

    items.forEach(it => {
      const show = inferShowTitle(it);
      if (show) {
        if (!showGroups[show]) showGroups[show] = [];
        showGroups[show].push(it);
      } else {
        movies.push(it);
      }
    });

    // Render Shows (1 episode = direct one-tap row; 2+ episodes = expandable group with direct Play button)
    Object.entries(showGroups).forEach(([showName, eps]) => {
      eps.sort((a, b) => (a.videoId || "").localeCompare(b.videoId || "", undefined, { numeric: true }));

      const renderOfflineMeta = rec => {
        const prog = getOfflineProgress(rec.videoId);
        if (prog && prog.duration > 0) {
          const pct = Math.min(99, Math.max(2, Math.round((prog.time / prog.duration) * 100)));
          return `<div class="dl-meta">${formatBytes(rec.sizeBytes)} • Resume ${formatTime(prog.time)}</div><div class="dl-progress-track"><div class="dl-progress-fill" style="width:${pct}%"></div></div>`;
        }
        return `<div class="dl-meta">${formatBytes(rec.sizeBytes)} • Ready offline</div>`;
      };

      if (eps.length === 1) {
        const ep = eps[0];
        const row = document.createElement("div");
        row.className = "dl-item";
        row.innerHTML = `
          <img class="dl-thumb" src="${escHtml(ep.poster || '')}" />
          <div class="dl-info">
            <div class="dl-title">${escHtml(ep.title)}</div>
            ${renderOfflineMeta(ep)}
          </div>
          <button class="dl-del-btn">Delete</button>
        `;
        row.querySelector(".dl-del-btn").onclick = async e => {
          e.stopPropagation();
          await deleteDownloadRecord(ep);
          renderDownloadsTab();
        };
        row.onclick = () => playOfflineDownload(ep);
        wrap.appendChild(row);
        return;
      }

      const totalBytes = eps.reduce((sum, e) => sum + (e.sizeBytes || 0), 0);
      let resumeEp = eps[0];
      let latestUpdatedAt = 0;
      eps.forEach(ep => {
        const prog = getOfflineProgress(ep.videoId);
        if (prog && prog.time > 0 && (prog.updatedAt || 1) > latestUpdatedAt) {
          latestUpdatedAt = prog.updatedAt || 1;
          resumeEp = ep;
        }
      });
      const groupEl = document.createElement("div");
      groupEl.className = expandedDownloadShows.has(showName) ? "dl-group open" : "dl-group";
      groupEl.innerHTML = `
        <div class="dl-group-header">
          <img class="dl-thumb" src="${escHtml(eps[0].poster || '')}" />
          <div class="dl-info">
            <div class="dl-title">${escHtml(showName)}</div>
            <div class="dl-meta">${eps.length} episodes • ${formatBytes(totalBytes)}</div>
          </div>
          <button class="dl-play-btn" aria-label="${latestUpdatedAt ? "Resume" : "Play"}">${INLINE_PLAY_SVG}<span>${latestUpdatedAt ? "Resume" : "Play"}</span></button>
          <span class="dl-group-chevron"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg></span>
        </div>
        <div class="dl-group-body"></div>
      `;
      groupEl.querySelector(".dl-play-btn").onclick = e => {
        e.stopPropagation();
        playOfflineDownload(resumeEp);
      };
      groupEl.querySelector(".dl-group-header").onclick = () => {
        const isNowOpen = groupEl.classList.toggle("open");
        if (isNowOpen) expandedDownloadShows.add(showName);
        else expandedDownloadShows.delete(showName);
      };

      const formatDropdownEpTitle = ep => {
        const parts = String(ep.videoId || "").split(":");
        let seTag = "";
        let epNum = "";
        if (parts.length >= 3 && /^\d+$/.test(parts[1]) && /^\d+$/.test(parts[2])) {
          seTag = `${parts[1]}×${parts[2]}`;
          epNum = parts[2];
        } else {
          const m = String(ep.title || "").match(/\((\d+)[×x](\d+)\)/i);
          if (m) { seTag = `${m[1]}×${m[2]}`; epNum = m[2]; }
        }
        const cleanEpName = String(ep.episodeName || "").trim();
        if (cleanEpName && cleanEpName.toLowerCase() !== String(showName || "").trim().toLowerCase()) {
          return seTag ? `${seTag} · ${cleanEpName}` : cleanEpName;
        }
        if (seTag && epNum) return `${seTag} · Episode ${epNum}`;
        return ep.title || "";
      };

      const body = groupEl.querySelector(".dl-group-body");
      eps.forEach(ep => {
        const epRow = document.createElement("div");
        epRow.className = "dl-ep-row";
        epRow.innerHTML = `
          <div class="dl-info">
            <div class="dl-title" style="font-size:0.86rem;">${escHtml(formatDropdownEpTitle(ep))}</div>
            ${renderOfflineMeta(ep)}
          </div>
          <button class="dl-del-btn">Delete</button>
        `;
        epRow.querySelector(".dl-del-btn").onclick = async e => {
          e.stopPropagation();
          await deleteDownloadRecord(ep);
          renderDownloadsTab();
        };
        epRow.onclick = () => playOfflineDownload(ep);
        body.appendChild(epRow);
      });
      wrap.appendChild(groupEl);
    });

    // Render Standalone Movies
    movies.forEach(item => {
      const prog = getOfflineProgress(item.videoId);
      const metaHtml = (prog && prog.duration > 0)
        ? `<div class="dl-meta">${formatBytes(item.sizeBytes)} • Resume ${formatTime(prog.time)}</div><div class="dl-progress-track"><div class="dl-progress-fill" style="width:${Math.min(99, Math.max(2, Math.round((prog.time / prog.duration) * 100)))}%"></div></div>`
        : `<div class="dl-meta">${formatBytes(item.sizeBytes)} • Ready offline</div>`;
      const row = document.createElement("div");
      row.className = "dl-item";
      row.innerHTML = `
        <img class="dl-thumb" src="${escHtml(item.poster || '')}" />
        <div class="dl-info">
          <div class="dl-title">${escHtml(item.title)}</div>
          ${metaHtml}
        </div>
        <button class="dl-del-btn">Delete</button>
      `;
      row.querySelector(".dl-del-btn").onclick = async e => {
        e.stopPropagation();
        await deleteDownloadRecord(item);
        renderDownloadsTab();
      };
      row.onclick = () => playOfflineDownload(item);
      wrap.appendChild(row);
    });
  }
}

function handleLocalFilePick(event) {
  const input = event.target;
  const file = input?.files?.[0];
  if (!file) return;
  input.value = "";
  const isMkv = /\.mkv$/i.test(file.name);
  const cleanTitle = file.name.replace(/\.[^/.]+$/, "");
  playOfflineDownload({
    videoId: "local_" + file.name + "_" + file.size,
    title: cleanTitle,
    sizeBytes: file.size,
    blob: file,
    isMkv,
    savedSubtitles: []
  });
}

async function playOfflineDownload(record, opts = {}) {
  let blobOrFile = record.blob;
  if (record.opfsFile) {
    try {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(record.opfsFile);
      blobOrFile = await handle.getFile();
    } catch (e) {
      openSheet("File Missing", `<p style="color:var(--muted);">This offline file was cleared by iOS storage management.</p>`);
      return;
    }
  }

  const isOfflineMkv = Boolean(record.isMkv || record.opfsFile?.endsWith(".mkv")) && isMkvWasmSupported();
  const objectUrl = isOfflineMkv ? null : URL.createObjectURL(blobOrFile);
  const mySession = ++playbackSessionId;
  playContext = {
    item: null, type: "offline", videoId: record.videoId, title: record.title,
    isOffline: true, isLive: false, objectUrl, sessionId: mySession,
    offlineRecord: record, mkvDecodeRecoveredAt: opts.recoveredAt || 0
  };
  const savedPos = getOfflineProgress(record.videoId);
  playbackStarted = false;
  resumeSeconds = Number.isFinite(opts.resumeOverrideSec)
    ? Math.max(0, Math.floor(opts.resumeOverrideSec))
    : ((savedPos && savedPos.time > 5 && (!savedPos.duration || savedPos.time < savedPos.duration * 0.95)) ? savedPos.time : 0);
  lastOfflineSaveMs = 0;
  pendingResumeSeconds = resumeSeconds;
  keepPausedOnSwitch = false;
  userTouchedSubtitles = false;
  allFoundStreams = [];
  autoPlayStreams = [];
  currentPlayingStream = null;
  nextEpisodeObj = null;
  autoNextDismissedForVideoId = "";
  resetSkipSegments();
  resolveNextOfflineEpisode(record, mySession);
  offlineSubtitles = Array.isArray(record.savedSubtitles) ? record.savedSubtitles : [];
  clearSubtitles();
  hideFloatingCTAs();
  resetPlayerScrubberUI();

  playerOverlay.classList.remove("hidden", "hud-hidden");
  playerOverlay.classList.add("is-playing");
  syncBodyScrollLock();
  startTelemetryLoop();
  playerOverlay.style.backgroundImage = record.poster ? `url('${record.poster}')` : "none";
  setPlayerLoaderBranding(null, record.title, record.videoId, false);
  document.getElementById("playerTitle").textContent = record.title;
  document.getElementById("scrubRow").classList.remove("hidden");
  document.getElementById("hudEpisodesBtn").classList.add("hidden");
  updateNextStreamButtonUI();
  updatePlayerHudMeta(isOfflineMkv);

  applyAspectMode(0);
  const myAttempt = ++streamAttemptId;
  await destroyMkvPlayer();
  if (isOfflineMkv) {
    playerOverlay.classList.remove("is-playing");
    setLoaderStatus("Loading...");
    const loadCtrl = new AbortController();
    mkvLoadAbortController = loadCtrl;
    try {
      const { createMkvPlayer } = await getMkvEngine();
      if (mySession !== playbackSessionId || myAttempt !== streamAttemptId || loadCtrl.signal.aborted) return;
      const mkvStartAt = resumeSeconds > 2 ? resumeSeconds : 0;
      const player = await createMkvPlayer(video, {
        file: blobOrFile,
        signal: loadCtrl.signal,
        preferredLang: getPreferredAudioLang(),
        startAt: mkvStartAt,
        onChapters: ({ segments }) => {
          if (mySession === playbackSessionId && myAttempt === streamAttemptId) applyMkvSkipSegments(segments);
        },
        onStatus: msg => { if (mySession === playbackSessionId && myAttempt === streamAttemptId) setLoaderStatus(msg); },
        onError: err => {
          if (mySession !== playbackSessionId || myAttempt !== streamAttemptId) return;
          if (err?.code === "WASM_SEEK_CRASH") { handleMkvSeekCrash(true, record); return; }
          if (err?.name !== "InvalidStateError") console.warn("Offline MKV error:", err);
        }
      });
      if (mySession !== playbackSessionId || myAttempt !== streamAttemptId || loadCtrl.signal.aborted) {
        try { await player.destroy(); } catch (e) {}
        return;
      }
      if (mkvLoadAbortController === loadCtrl) mkvLoadAbortController = null;
      if (mkvStartAt > 2) resumeSeconds = 0;
      activeMkvPlayer = player;
      setLoaderStatus("Loading...");
      video.play().catch(() => {
        if (video.readyState >= 2) {
          playerOverlay.classList.add("is-playing");
          playerOverlay.classList.remove("hud-hidden");
          updatePlayPauseIcon();
        } else {
          video.addEventListener("canplay", () => {
            if (playContext?.sessionId && playContext.sessionId !== playbackSessionId) return;
            playerOverlay.classList.add("is-playing");
            playerOverlay.classList.remove("hud-hidden");
            updatePlayPauseIcon();
          }, { once: true });
        }
      });
    } catch (err) {
      if (mkvLoadAbortController === loadCtrl) mkvLoadAbortController = null;
      if (mySession !== playbackSessionId || myAttempt !== streamAttemptId || err?.name === "AbortError" || loadCtrl.signal.aborted) return;
      const reason = err?.mime || err?.code || err?.message || "unknown";
      console.error("[Vanta Offline MKV] Failed:", reason, err);
      await closePlayer();
      openSheet("Could Not Play Offline MKV", `<p style="color:var(--muted);">Safari could not open this offline MKV (${escHtml(reason)}).</p>`);
      return;
    }
  } else {
    clearVideoSourcesOnly(video);
    video.disableRemotePlayback = false;
    video.src = objectUrl;
    video.load();
    video.play().catch(() => {});
  }
  if ((localStorage.getItem("vanta_auto_subs") || "off") === "on" && offlineSubtitles.length) {
    applyOfflineSubtitle(offlineSubtitles[0], true);
  }
  updateMediaSession(record.title, "Offline Download", record.poster || "");
  scheduleHudHide();
}

// --- Series Episodes & IntroDB (Skip Intro / Skip Recap) ---
async function loadSeriesContextForPlayer(seriesId, currentVideoId) {
  activeSeriesVideos = [];
  nextEpisodeObj = null;
  document.getElementById("hudEpisodesBtn").classList.add("hidden");

  try {
    const meta = await fetchMetaFromAddons("series", seriesId);
    const vids = (meta?.videos || [])
      .filter(v => (v.season ?? 0) > 0)
      .sort((a, b) => (a.season - b.season) || ((a.episode || 0) - (b.episode || 0)));

    activeSeriesVideos = vids;
    if (vids.length) {
      document.getElementById("hudEpisodesBtn").classList.remove("hidden");
      const curIdx = vids.findIndex(v => (v.id || `${seriesId}:${v.season}:${v.episode}`) === currentVideoId);
      if (curIdx !== -1) {
        const curEp = vids[curIdx];
        const resolvedEpName = curEp?.name || curEp?.title || (curEp?.episode ? `Episode ${curEp.episode}` : "");
        if (resolvedEpName && playContext && playContext.videoId === currentVideoId && playContext.title !== resolvedEpName) {
          playContext.title = resolvedEpName;
          const titleEl = document.getElementById("playerTitle");
          if (titleEl) titleEl.textContent = resolvedEpName;
          updateMediaSession(
            resolvedEpName,
            playContext.item?.name || "Vanta",
            playContext.item?.poster || playContext.item?.background || ""
          );
          if (partyRoom && partyIsHost && hasActivePartyPlayer()) {
            broadcastPartyState(true);
          }
        }
        if (curIdx + 1 < vids.length) {
          nextEpisodeObj = vids[curIdx + 1];
        }
      }
    }
  } catch (e) {}
}

function resetSkipSegments() {
  activeSkipSegments = { intro: null, recap: null, outro: null };
  activeSkipKey = null;
  dismissedSkipTypes = new Set();
  const skipBtn = document.getElementById("skipSegmentBtn");
  if (skipBtn) skipBtn.classList.add("hidden");
}

function applyMkvSkipSegments(segments) {
  if (!segments) return;
  // Tier 1 (embedded MKV chapters) always takes priority over external IntroDB timestamps
  for (const key of ["recap", "intro", "outro"]) {
    if (segments[key] && Number.isFinite(segments[key].start) && Number.isFinite(segments[key].end)) {
      activeSkipSegments[key] = segments[key];
    }
  }
  updateFloatingCTAs();
}

function parseIntroDbSegment(raw) {
  if (!raw || typeof raw !== "object") return null;
  const start = Number.isFinite(raw.start_sec) ? raw.start_sec : (Number.isFinite(raw.start_ms) ? raw.start_ms / 1000 : NaN);
  const end = Number.isFinite(raw.end_sec) ? raw.end_sec : (Number.isFinite(raw.end_ms) ? raw.end_ms / 1000 : NaN);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end, source: "introdb" };
}

async function fetchIntroDbSegments(type, videoId, sessionId) {
  if (!navigator.onLine || !videoId) return;
  let url = "";
  if (type === "series" && videoId.includes(":")) {
    const [imdbId, season, episode] = videoId.split(":");
    if (!/^tt\d+$/i.test(imdbId) || !Number(season) || !Number(episode)) return;
    url = `https://api.introdb.app/segments?imdb_id=${encodeURIComponent(imdbId)}&season=${encodeURIComponent(season)}&episode=${encodeURIComponent(episode)}`;
  } else if (type === "movie" && /^tt\d+$/i.test(videoId)) {
    url = `https://api.introdb.app/segments?imdb_id=${encodeURIComponent(videoId)}&is_movie=true`;
  } else {
    return;
  }

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await proxiedFetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok || sessionId !== playbackSessionId) return;
    const data = await res.json();
    if (!data || sessionId !== playbackSessionId) return;

    const recap = parseIntroDbSegment(data.recap);
    const intro = parseIntroDbSegment(data.intro);
    const outro = parseIntroDbSegment(data.outro);

    // Only fill slots that Tier 1 (MKV chapters) didn't already populate, with strict sanity checks
    if (!activeSkipSegments.recap && recap && (recap.end - recap.start) >= 12 && (recap.end - recap.start) <= 210) {
      activeSkipSegments.recap = recap;
    }
    if (!activeSkipSegments.intro && intro && (intro.end - intro.start) >= 15 && (intro.end - intro.start) <= 180) {
      activeSkipSegments.intro = intro;
    }
    if (!activeSkipSegments.outro && outro && outro.start > 60) {
      activeSkipSegments.outro = outro;
    }
    updateFloatingCTAs();
  } catch (e) {}
}

function skipActiveSegment() {
  if (partyRoom && !partyIsHost && !partyAllowGuestControls) return;
  if (!activeSkipKey) return;
  const seg = activeSkipSegments[activeSkipKey];
  if (!seg || !Number.isFinite(video.duration)) return;
  // Land 1.0s before segment end so keyframe-snapped seeks never clip the first line of dialogue
  const target = Math.min(video.duration - 1, Math.max(seg.start, seg.end - 1.0));
  dismissedSkipTypes.add(activeSkipKey);
  activeSkipKey = null;
  const skipBtn = document.getElementById("skipSegmentBtn");
  if (skipBtn) skipBtn.classList.add("hidden");
  video.currentTime = target;
  if (partyRoom && !partyApplyingRemote && (partyIsHost || partyAllowGuestControls)) {
    broadcastPartyState(true, { timeOverride: target, actionType: "seeked" });
  }
  scheduleHudHide();
}

function formatNextEpisodeLabel(epObj) {
  if (!epObj) return "";
  if (epObj.isOffline) return epObj.label || "Next Episode";
  return `S${epObj.season}E${epObj.episode}`;
}

async function resolveNextOfflineEpisode(record, sessionId) {
  const showName = inferShowTitle(record);
  if (!showName || !record?.videoId) return;
  try {
    const all = await getAllDownloads();
    if (sessionId !== playbackSessionId || !playContext?.isOffline || playContext.videoId !== record.videoId) return;
    const eps = all
      .filter(it => inferShowTitle(it) === showName)
      .sort((a, b) => (a.videoId || "").localeCompare(b.videoId || "", undefined, { numeric: true }));
    const curIdx = eps.findIndex(e => e.videoId === record.videoId);
    if (curIdx !== -1 && curIdx + 1 < eps.length) {
      const nextRec = eps[curIdx + 1];
      nextEpisodeObj = {
        isOffline: true,
        record: nextRec,
        label: formatDownloadEpTag(nextRec.videoId, nextRec.title) || nextRec.title || "Next"
      };
      updateMediaSession(record.title, "Offline Download", record.poster || "");
    }
  } catch (e) {}
}

function updateFloatingCTAs() {
  const skipBtn = document.getElementById("skipSegmentBtn");
  const nextBtn = document.getElementById("nextEpisodeBtn");
  const t = video.currentTime;
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;

  const isLockedPartyGuest = Boolean(partyRoom && !partyIsHost && !partyAllowGuestControls);
  const skipIntroEnabled = (localStorage.getItem("vanta_skip_intro") || "on") === "on";
  // Wait until video has actually started playing & seeking has settled so CTAs never appear unclickable over the loader
  const isPlaybackLive = Boolean(playbackStarted && playerOverlay.classList.contains("is-playing") && !video.seeking && video.readyState >= 3 && resumeSeconds === 0);
  // Tier 1 / Tier 2 Skip Recap & Skip Intro pill (hidden for locked party guests)
  const isReadyForSkip = skipIntroEnabled && !isLockedPartyGuest && isPlaybackLive;
  let matchedKey = null;
  if (isReadyForSkip) {
    for (const key of ["recap", "intro"]) {
      const seg = activeSkipSegments[key];
      if (!seg || dismissedSkipTypes.has(key)) continue;
      if (dur > 0 && key === "intro" && seg.start > dur * 0.35) continue;
      if (dur > 0 && key === "recap" && seg.start > dur * 0.25) continue;
      if (t >= seg.start && t <= (seg.end - 2)) {
        matchedKey = key;
        break;
      }
    }
  }

  activeSkipKey = matchedKey;
  if (skipBtn) {
    if (matchedKey) {
      skipBtn.innerHTML = `<span>${matchedKey === "recap" ? "Skip Recap" : "Skip Intro"}</span>${INLINE_PLAY_SVG}`;
      skipBtn.classList.remove("hidden");
    } else {
      skipBtn.classList.add("hidden");
    }
  }

  // Next Episode prompt: trigger right when credits start (MKV chapter / IntroDB outro),
  // falling back to the final 15s when no outro timestamp is available.
  const autoNextDelay = Number(localStorage.getItem("vanta_autonext_sec") ?? 5);
  const autoNextEnabled = Number.isFinite(autoNextDelay) && autoNextDelay > 0;
  const outro = activeSkipSegments.outro;
  const validOutro = outro && dur > 120 && outro.start >= dur * 0.7;
  const atCredits = Boolean(isPlaybackLive && nextEpisodeObj && validOutro && t >= outro.start);
  const nearEnd = Boolean(isPlaybackLive && nextEpisodeObj && dur > 120 && !validOutro && (dur - t) <= 15);
  const curVidId = playContext?.videoId || "";

  if (isLockedPartyGuest || !autoNextEnabled) {
    nextBtn.classList.add("hidden");
    if (autoNextTimer) cancelAutoNext();
  } else if (autoNextTimer) {
    nextBtn.classList.remove("hidden");
  } else if (atCredits || nearEnd || (playbackStarted && nextEpisodeObj && video.ended)) {
    if (!video.paused && autoNextDismissedForVideoId !== curVidId) {
      startAutoNextCountdown();
    } else {
      nextBtn.innerHTML = `<span>Next: ${escHtml(formatNextEpisodeLabel(nextEpisodeObj))}</span>${INLINE_PLAY_SVG}`;
      nextBtn.classList.remove("hidden");
    }
  } else {
    nextBtn.classList.add("hidden");
  }
}

function cancelAutoNext(userCancelled = false) {
  if (userCancelled && playContext?.videoId) {
    autoNextDismissedForVideoId = playContext.videoId;
  }
  if (autoNextTimer) {
    clearInterval(autoNextTimer);
    autoNextTimer = null;
  }
  autoNextRemaining = 0;
  const cancelBtn = document.getElementById("cancelAutoNextBtn");
  if (cancelBtn) cancelBtn.classList.add("hidden");
  if (nextEpisodeObj) {
    document.getElementById("nextEpisodeBtn").innerHTML = `<span>Next: ${escHtml(formatNextEpisodeLabel(nextEpisodeObj))}</span>${INLINE_PLAY_SVG}`;
  }
}

function startAutoNextCountdown() {
  cancelAutoNext();
  if (partyRoom && !partyIsHost && !partyAllowGuestControls) return;
  if (!nextEpisodeObj) return;
  if (!nextEpisodeObj.isOffline && (!playContext?.item || playContext.isOffline)) return;
  const delay = Number(localStorage.getItem("vanta_autonext_sec") ?? 5);
  if (!Number.isFinite(delay) || delay <= 0) return;

  autoNextRemaining = delay;
  const nextLbl = escHtml(formatNextEpisodeLabel(nextEpisodeObj));
  const nextBtn = document.getElementById("nextEpisodeBtn");
  const cancelBtn = document.getElementById("cancelAutoNextBtn");
  nextBtn.classList.remove("hidden");
  cancelBtn.classList.remove("hidden");
  nextBtn.innerHTML = `<span>Next: ${nextLbl} in ${autoNextRemaining}s</span>${INLINE_PLAY_SVG}`;

  autoNextTimer = setInterval(() => {
    autoNextRemaining--;
    if (autoNextRemaining <= 0) {
      cancelAutoNext();
      playNextEpisode();
    } else {
      nextBtn.innerHTML = `<span>Next: ${nextLbl} in ${autoNextRemaining}s</span>${INLINE_PLAY_SVG}`;
    }
  }, 1000);
}

function hideFloatingCTAs() {
  cancelAutoNext();
  activeSkipKey = null;
  const skipBtn = document.getElementById("skipSegmentBtn");
  if (skipBtn) skipBtn.classList.add("hidden");
  document.getElementById("nextEpisodeBtn").classList.add("hidden");
}

function playNextEpisode() {
  cancelAutoNext();
  if (!nextEpisodeObj) return;
  if (nextEpisodeObj.isOffline && nextEpisodeObj.record) {
    playOfflineDownload(nextEpisodeObj.record);
    return;
  }
  if (!playContext?.item) return;
  const ep = nextEpisodeObj;
  const seriesId = playContext.item._id || playContext.item.id;
  const vidId = ep.id || `${seriesId}:${ep.season}:${ep.episode}`;
  const epName = ep.name || ep.title || `Episode ${ep.episode}`;
  startPlayback(playContext.item, "series", vidId, epName, 0, ep.thumbnail || playContext.item.background, false);
}

function openPlayerEpisodesSheet() {
  clearTimeout(hudTimer);
  if (!activeSeriesVideos.length || !playContext?.item) return;

  const seriesId = playContext.item._id || playContext.item.id;
  const curEp = activeSeriesVideos.find(v => (v.id || `${seriesId}:${v.season}:${v.episode}`) === playContext.videoId);
  const curSeason = curEp?.season || activeSeriesVideos[0].season;
  const seasonEps = activeSeriesVideos.filter(v => v.season === curSeason);

  openSheet(`Season ${curSeason} Episodes`, "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = "";

  seasonEps.forEach(ep => {
    const vidId = ep.id || `${seriesId}:${ep.season}:${ep.episode}`;
    const isCurrent = vidId === playContext.videoId;
    const epName = ep.name || ep.title || `Episode ${ep.episode}`;
    const btn = document.createElement("button");
    btn.className = "sheet-option";
    btn.innerHTML = `
      <div>
        <div class="sheet-option-main">${escHtml(ep.episode)}. ${escHtml(epName)}</div>
        <div class="sheet-option-sub">${escHtml((ep.overview || ep.description || "").slice(0, 72))}</div>
      </div>
      <span style="color:var(--progress); font-weight:700; display:inline-flex; align-items:center;">${isCurrent ? "●" : INLINE_PLAY_SVG}</span>
    `;
    btn.onclick = () => {
      closeSheet();
      startPlayback(playContext.item, "series", vidId, epName, 0, ep.thumbnail || playContext.item.background, false);
    };
    body.appendChild(btn);
  });
}

// --- Unified Custom Player Controls (Double-Tap Seek, Zoom-to-Fill, Media Session) ---
function flashSeekBadge(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add("show");
  if (navigator.vibrate) navigator.vibrate(10);
  setTimeout(() => el.classList.remove("show"), 420);
}

function applyAspectMode(mode) {
  aspectMode = ((mode % 3) + 3) % 3;
  video.classList.toggle("zoom-fill", aspectMode === 1);
  video.classList.toggle("zoom-cinema", aspectMode === 2);
  const btn = document.getElementById("aspectBtn");
  if (btn) {
    const titles = ["Original Fit", "Zoom to Fill", "Cinema Zoom"];
    btn.title = titles[aspectMode];
  }
  updateSubtitlePositionForVideoBox();
}

function toggleAspectRatio() {
  applyAspectMode(aspectMode + 1);
  const labels = ["Original Fit", "Zoom to Fill", "Cinema Zoom"];
  showToast(labels[aspectMode], 1400);
  scheduleHudHide();
}

function isPartyGuestLocked() {
  return Boolean(partyRoom && !partyIsHost && !partyAllowGuestControls);
}

function syncPartyGuestControlsUI() {
  const locked = isPartyGuestLocked();
  if (playerOverlay) playerOverlay.classList.toggle("party-guest-locked", locked);
  if (scrubSliderEl) scrubSliderEl.disabled = locked;
}

function updateMediaSession(title, artist, artworkUrl) {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: title || "Vanta",
      artist: artist || "Vanta",
      album: "Vanta",
      artwork: artworkUrl ? [{ src: artworkUrl, sizes: "512x512", type: "image/jpeg" }] : []
    });
    navigator.mediaSession.setActionHandler("play", () => { if (!isPartyGuestLocked()) video.play().catch(() => {}); });
    navigator.mediaSession.setActionHandler("pause", () => { if (!isPartyGuestLocked()) video.pause(); });
    navigator.mediaSession.setActionHandler("seekbackward", d => { if (!isPartyGuestLocked()) seekRelative(-(d?.seekOffset || 10)); });
    navigator.mediaSession.setActionHandler("seekforward", d => { if (!isPartyGuestLocked()) seekRelative(d?.seekOffset || 10); });
    navigator.mediaSession.setActionHandler("seekto", d => {
      if (isPartyGuestLocked()) return;
      if (d?.seekTime != null && Number.isFinite(video.duration)) video.currentTime = d.seekTime;
    });
    navigator.mediaSession.setActionHandler("nexttrack", (nextEpisodeObj && !isPartyGuestLocked()) ? () => playNextEpisode() : null);
  } catch (e) {}
}

function updateMediaSessionPosition() {
  if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
  if (!Number.isFinite(video.duration) || video.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: video.duration,
      playbackRate: video.playbackRate || 1,
      position: Math.min(video.duration, Math.max(0, video.currentTime || 0))
    });
  } catch (e) {}
}

function handlePlayerTap(e) {
  if (!playerOverlay.classList.contains("is-playing")) return;
  if (e.target.closest("button") || e.target.closest("input")) return;

  const now = Date.now();
  const rect = playerOverlay.getBoundingClientRect();
  const isRotatedPortrait = playerOverlay.classList.contains("force-landscape") && window.innerHeight > window.innerWidth;
  const relPos = isRotatedPortrait
    ? ((e.clientY - rect.top) / Math.max(1, rect.height))
    : ((e.clientX - rect.left) / Math.max(1, rect.width));
  const inLeft = relPos < 0.35;
  const inRight = relPos > 0.65;

  if ((inLeft || inRight) && now - lastPlayerTapTime < 280) {
    clearTimeout(singleTapTimer);
    lastPlayerTapTime = 0;
    if (isPartyGuestLocked()) return;
    if (inLeft) {
      seekRelative(-10);
      flashSeekBadge("seekLeftBadge");
    } else {
      seekRelative(10);
      flashSeekBadge("seekRightBadge");
    }
    return;
  }

  lastPlayerTapTime = now;
  clearTimeout(singleTapTimer);
  singleTapTimer = setTimeout(() => {
    if (playerOverlay.classList.contains("hud-hidden")) {
      playerOverlay.classList.remove("hud-hidden");
      syncHudScrubberNow();
      scheduleHudHide();
    } else {
      playerOverlay.classList.add("hud-hidden");
      clearTimeout(hudTimer);
    }
  }, (inLeft || inRight) ? 230 : 0);
}

function scheduleHudHide() {
  clearTimeout(hudTimer);
  if (!video.paused && !isScrubbing) {
    hudTimer = setTimeout(() => {
      if (!isScrubbing) playerOverlay.classList.add("hud-hidden");
    }, 3500);
  }
}

function togglePlayPause() {
  if (isPartyGuestLocked()) return;
  if (video.paused) video.play().catch(() => {});
  else video.pause();
  scheduleHudHide();
}

function getLiveSeekableRange() {
  const sk = video.seekable;
  if (!sk || !sk.length) return null;
  const start = sk.start(0);
  const end = sk.end(sk.length - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

function jumpToLiveEdge() {
  if (!playContext?.isLive) return;
  const range = getLiveSeekableRange();
  const cur = video.currentTime || 0;
  if (range && range.end > range.start + 1) {
    const target = Math.max(range.start, range.end - 1);
    if (Math.abs(target - cur) > 1.2 || video.paused) {
      rapidSeekTarget = null;
      seekGuardUntil = Date.now() + 1800;
      try { video.currentTime = target; } catch (e) {}
      if (video.paused) video.play().catch(() => {});
      updateLiveBadgeState();
      scheduleHudHide();
      showToast("Jumped to Live", 1800);
      return;
    }
  }
  if (currentPlayingStream?.url) {
    const liveUrl = getEffectiveNativeStreamUrl(currentPlayingStream);
    video.pause();
    clearVideoSourcesOnly(video);
    video.src = liveUrl;
    video.load();
    video.play().catch(() => {});
    updateLiveBadgeState();
    scheduleHudHide();
    showToast("Reconnecting to Live...", 2000);
  }
}

function updateLiveBadgeState() {
  const badge = document.getElementById("playerQualityBadge");
  if (!badge || !playContext?.isLive) return;
  const range = getLiveSeekableRange();
  const behindSec = range ? Math.max(0, range.end - (video.currentTime || 0)) : 0;
  const isBehind = video.paused || behindSec > 12;
  badge.textContent = isBehind ? "Go Live" : "LIVE";
  badge.style.cursor = "pointer";
  badge.style.pointerEvents = "auto";
  badge.title = "Jump to live edge";
  badge.onclick = e => {
    e.stopPropagation();
    jumpToLiveEdge();
  };
}

function seekRelative(delta) {
  if (isPartyGuestLocked()) return;
  if (playContext?.isLive || !Number.isFinite(video.duration) || video.duration <= 0) {
    if (!playContext?.isLive) return;
    const range = getLiveSeekableRange();
    const windowSec = range ? (range.end - range.start) : 0;
    if (!range || windowSec < 15) {
      if (delta > 0) {
        jumpToLiveEdge();
      } else {
        showToast("Live buffer too short to rewind", 1800);
        scheduleHudHide();
      }
      return;
    }
    const now = Date.now();
    const base = (rapidSeekTarget !== null && (now - rapidSeekTs) < 1600)
      ? rapidSeekTarget
      : (video.currentTime || range.end);
    const safeStart = Math.min(range.end - 1, range.start + 3);
    const liveEdge = Math.max(safeStart, range.end - 0.5);
    const nextT = Math.max(safeStart, Math.min(liveEdge, base + delta));
    rapidSeekTarget = nextT;
    rapidSeekTs = now;
    seekGuardUntil = now + 1800;
    try { video.currentTime = nextT; } catch (e) {}
    updateLiveBadgeState();
    scheduleHudHide();
    return;
  }
  const now = Date.now();
  const base = (rapidSeekTarget !== null && (now - rapidSeekTs) < 1600)
    ? rapidSeekTarget
    : (video.currentTime || 0);
  const nextT = Math.max(0, Math.min(video.duration, base + delta));
  rapidSeekTarget = nextT;
  rapidSeekTs = now;
  seekGuardUntil = now + 1800;
  markPartyLocalSeek(2500);
  video.currentTime = nextT;
  if (!isScrubbing) {
    const pct = (nextT / video.duration) * 100;
    document.getElementById("scrubSlider").value = pct;
    setScrubVisual(pct);
    document.getElementById("curTimeLabel").textContent = formatTime(nextT);
    document.getElementById("remTimeLabel").textContent = "-" + formatTime(video.duration - nextT);
  }
  scheduleHudHide();
}

function toggleMute() {
  video.muted = !video.muted;
  document.getElementById("muteBtn").style.opacity = video.muted ? "0.45" : "1";
  scheduleHudHide();
}

function getEffectiveDuration() {
  if (Number.isFinite(video.duration) && video.duration > 0) {
    lastKnownMediaDuration = video.duration;
    return video.duration;
  }
  const mkvDur = activeMkvPlayer?.info?.duration;
  if (Number.isFinite(mkvDur) && mkvDur > 0) {
    lastKnownMediaDuration = mkvDur;
    return mkvDur;
  }
  return lastKnownMediaDuration > 0 ? lastKnownMediaDuration : 0;
}

function setScrubVisual(pct) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  if (scrubFillEl) scrubFillEl.style.width = `${clamped}%`;
}

function onScrubStart() {
  if (isPartyGuestLocked()) return;
  isScrubbing = true;
  clearTimeout(hudTimer);
  const wrap = document.getElementById("scrubTrackWrap");
  if (wrap) wrap.classList.add("scrubbing");
}

function onScrubCancel() {
  const wrap = document.getElementById("scrubTrackWrap");
  if (wrap) wrap.classList.remove("scrubbing");
  isScrubbing = false;
  scheduleHudHide();
}

function onScrubInput() {
  if (isPartyGuestLocked()) { syncHudScrubberNow(); return; }
  isScrubbing = true;
  clearTimeout(hudTimer);
  playerOverlay.classList.remove("hud-hidden");
  const wrap = document.getElementById("scrubTrackWrap");
  if (wrap) wrap.classList.add("scrubbing");
  const slider = document.getElementById("scrubSlider");
  const pct = Number(slider.value) || 0;
  const dur = getEffectiveDuration();
  if (dur > 0) {
    const t = (pct / 100) * dur;
    document.getElementById("curTimeLabel").textContent = formatTime(t);
    document.getElementById("remTimeLabel").textContent = "-" + formatTime(Math.max(0, dur - t));
  }
  setScrubVisual(pct);
}

function onScrubChange() {
  if (isPartyGuestLocked()) { isScrubbing = false; syncHudScrubberNow(); return; }
  const slider = document.getElementById("scrubSlider");
  const wrap = document.getElementById("scrubTrackWrap");
  if (wrap) wrap.classList.remove("scrubbing");
  const pct = Number(slider.value) || 0;
  const dur = getEffectiveDuration();
  if (dur > 0) {
    const targetT = (pct / 100) * dur;
    document.getElementById("curTimeLabel").textContent = formatTime(targetT);
    document.getElementById("remTimeLabel").textContent = "-" + formatTime(Math.max(0, dur - targetT));
    seekGuardUntil = Date.now() + 1800;
    markPartyLocalSeek(2500);
    try { video.currentTime = targetT; } catch (e) {}
  }
  setScrubVisual(pct);
  isScrubbing = false;
  scheduleHudHide();
}

function triggerAirPlay() {
  if (typeof video.webkitShowPlaybackTargetPicker === "function") {
    video.webkitShowPlaybackTargetPicker();
  } else {
    showToast("AirPlay is available in iOS Safari.");
  }
}

// --- Picture-in-Picture (iOS Safari + Standard Web API) & Native PiP Subtitles ---
function formatVttTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const whole = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);
  const pad2 = n => String(n).padStart(2, "0");
  const pad3 = n => String(n).padStart(3, "0");
  return `${pad2(h)}:${pad2(m)}:${pad2(whole)}.${pad3(ms === 1000 ? 999 : ms)}`;
}

function cleanupPiPSubTrack() {
  if (pipSubTrackEl) {
    try { pipSubTrackEl.track.mode = "disabled"; } catch (e) {}
    pipSubTrackEl.remove();
    pipSubTrackEl = null;
  }
  if (pipSubBlobUrl) {
    URL.revokeObjectURL(pipSubBlobUrl);
    pipSubBlobUrl = null;
  }
}

function isNativeSubSurfaceActive() {
  return Boolean(isInPiP || isAirPlaying);
}

function enableNativePiPSubtitles() {
  cleanupPiPSubTrack();
  document.getElementById("subtitleOverlay").classList.add("hidden");

  if (activeEmbeddedTrack) {
    activeEmbeddedTrack.mode = "showing";
    return;
  }

  if (!parsedSubCues.length) return;
  const lines = ["WEBVTT", ""];
  parsedSubCues.forEach(c => {
    const start = Math.max(0, c.start + subtitleOffsetSec);
    const end = Math.max(start + 0.2, c.end + subtitleOffsetSec);
    lines.push(`${formatVttTime(start)} --> ${formatVttTime(end)}`);
    lines.push(c.text);
    lines.push("");
  });

  const blob = new Blob([lines.join("\n")], { type: "text/vtt" });
  pipSubBlobUrl = URL.createObjectURL(blob);
  const trackEl = document.createElement("track");
  trackEl.kind = "subtitles";
  trackEl.label = activeSubLabel || "Subtitles";
  trackEl.srclang = "en";
  trackEl.default = true;
  trackEl.src = pipSubBlobUrl;
  trackEl.addEventListener("load", () => {
    if (isNativeSubSurfaceActive() && trackEl.track) trackEl.track.mode = "showing";
  });
  video.appendChild(trackEl);
  pipSubTrackEl = trackEl;
  if (trackEl.track) trackEl.track.mode = "showing";
}

function disableNativePiPSubtitles() {
  cleanupPiPSubTrack();
  if (activeEmbeddedTrack) {
    activeEmbeddedTrack.mode = "hidden";
  }
  updateSubtitleOverlay();
}

function handlePiPStateChange(active) {
  isInPiP = Boolean(active);
  const btn = document.getElementById("pipBtn");
  if (btn) btn.classList.toggle("pip-active", isInPiP);
  if (isNativeSubSurfaceActive()) {
    enableNativePiPSubtitles();
  } else {
    disableNativePiPSubtitles();
  }
}

function handleAirPlayStateChange(active) {
  const next = Boolean(active);
  if (next === isAirPlaying) return;
  isAirPlaying = next;
  const apBtn = document.getElementById("airplayBtn");
  if (apBtn) apBtn.classList.toggle("pip-active", isAirPlaying);
  if (isNativeSubSurfaceActive()) {
    enableNativePiPSubtitles();
    if (isAirPlaying && activeMkvPlayer?.hasAirplayFallback) {
      showToast("AirPlay active (using MP4/HLS fallback)", 2800);
    }
  } else {
    disableNativePiPSubtitles();
  }
}

async function togglePiP() {
  if (video.readyState < 1) {
    showToast("Wait for the stream to start playing first.");
    return;
  }
  const isStandaloneIos = Boolean(window.navigator.standalone);
  if (video.paused) {
    try { await video.play(); } catch (e) {}
  }

  // In iOS Home Screen PWAs, WebKit blocks JS PiP — open Native Fullscreen so iOS system PiP works
  if (isStandaloneIos && typeof video.webkitEnterFullscreen === "function") {
    try {
      enableNativePiPSubtitles();
      video.webkitEnterFullscreen();
      scheduleHudHide();
      return;
    } catch (e) {
      disableNativePiPSubtitles();
    }
  }

  try {
    if (typeof video.webkitSupportsPresentationMode === "function" &&
        video.webkitSupportsPresentationMode("picture-in-picture")) {
      const nextMode = video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture";
      if (nextMode === "picture-in-picture") enableNativePiPSubtitles();
      video.webkitSetPresentationMode(nextMode);
      scheduleHudHide();
      return;
    }
    if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        enableNativePiPSubtitles();
        await video.requestPictureInPicture();
      }
      scheduleHudHide();
      return;
    }
    if (typeof video.webkitEnterFullscreen === "function") {
      enableNativePiPSubtitles();
      video.webkitEnterFullscreen();
      return;
    }
    showToast("Picture-in-Picture isn't supported on this browser.");
  } catch (e) {
    disableNativePiPSubtitles();
    if (typeof video.webkitEnterFullscreen === "function") {
      try {
        enableNativePiPSubtitles();
        video.webkitEnterFullscreen();
        return;
      } catch (e2) {}
    }
    showToast("Could not start Picture-in-Picture.");
  }
}

function updatePlayPauseIcon() {
  const icon = document.getElementById("playPauseIcon");
  if (video.paused) {
    icon.innerHTML = `<polygon points="7 4 20 12 7 20 7 4"></polygon>`;
  } else {
    icon.innerHTML = `<rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect>`;
  }
}

// --- Playback Flow ---
async function resumeFromContinueWatching(item) {
  const rawOffset = item.state?.timeOffset ? Math.floor(item.state.timeOffset / 1000) : 0;
  const rawDur = item.state?.duration ? Math.floor(item.state.duration / 1000) : 0;
  let offset = rawOffset <= 5 ? 0 : rawOffset;
  let videoId = (item.type === "series" && item.state?.video_id) ? item.state.video_id : item._id;

  const finishedLastEp = Boolean(
    item.type === "series" &&
    videoId &&
    videoId.includes(":") &&
    ((rawDur > 0 && (rawOffset / rawDur) >= 0.85) || rawOffset === 0)
  );
  if (finishedLastEp && navigator.onLine) {
    try {
      const seriesId = item._id || item.id || videoId.split(":")[0];
      const meta = await fetchMetaFromAddons("series", seriesId);
      const vids = (meta?.videos || [])
        .filter(v => (v.season ?? 0) > 0)
        .sort((a, b) => (a.season - b.season) || ((a.episode || 0) - (b.episode || 0)));
      const curIdx = vids.findIndex(v => (v.id || `${seriesId}:${v.season}:${v.episode}`) === videoId);
      if (curIdx !== -1 && (rawDur > 0 && (rawOffset / rawDur) >= 0.85) && curIdx + 1 < vids.length) {
        const nextEp = vids[curIdx + 1];
        videoId = nextEp.id || `${seriesId}:${nextEp.season}:${nextEp.episode}`;
        offset = 0;
      }
    } catch (e) {}
  }

  let label = item.name;
  if (item.type === "series" && videoId.includes(":")) {
    const [, , e] = videoId.split(":");
    label = e ? `${item.name} · Episode ${e}` : item.name;
  }
  startPlayback(item, item.type, videoId, label, offset, item.background || item.poster, false);
}

function resetPlayerScrubberUI() {
  lastKnownMediaDuration = 0;
  document.getElementById("scrubSlider").value = 0;
  document.getElementById("curTimeLabel").textContent = "0:00";
  document.getElementById("remTimeLabel").textContent = "-0:00";
  const wrap = document.getElementById("scrubTrackWrap");
  if (wrap) wrap.classList.remove("scrubbing");
  setScrubVisual(0);
}

function syncHudScrubberNow() {
  if (isScrubbing || video.seeking || Date.now() < seekGuardUntil) return;
  const dur = getEffectiveDuration();
  if (dur <= 0) return;
  const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  const pct = Math.max(0, Math.min(100, (cur / dur) * 100));
  if (scrubSliderEl) scrubSliderEl.value = pct;
  setScrubVisual(pct);
  if (curTimeLabelEl) curTimeLabelEl.textContent = formatTime(cur);
  if (remTimeLabelEl) remTimeLabelEl.textContent = "-" + formatTime(Math.max(0, dur - cur));
}

function findAirplayFallbackStream(streams = allFoundStreams) {
  if (!Array.isArray(streams) || !streams.length) return null;
  const prefLang = getPreferredAudioLang();
  const prefLangObj = LANGUAGE_LIST.find(l => l.code === prefLang);
  const anyForeignRe = /(\bita\b|\bitalian\b|\bsubita\b|\bfrench\b|\bfre\b|\bvf\b|\bvff\b|\bvfi\b|\btruefrench\b|\bsubfrench\b|\bvostfr\b|\besp\b|\bspa\b|\bspanish\b|\blatino\b|\blatam\b|\blat\b|\bcastellano\b|\bger\b|\bgerman\b|\brus\b|\brussian\b|\bukr\b|\bukrainian\b|\bhin\b|\bhindi\b|\btam\b|\btamil\b|\btel\b|\btelugu\b|\bpor\b|\bportuguese\b|\bdublado\b|\bpol\b|\bpolish\b|\btur\b|\bturkish\b|\bjpn\b|\bjapanese\b|\bkor\b|\bkorean\b|\bchi\b|\bchinese\b|\bcze\b|\bczech\b|\bhun\b|\bhungarian\b|\bara\b|\barabic\b|\bdut\b|\bdutch\b|\bswe\b|\bswedish\b|\bnor\b|\bnorwegian\b|\bdan\b|\bdanish\b|\bfin\b|\bfinnish\b|\bgre\b|\bgreek\b|\brom\b|\bromanian\b|\bvie\b|\bvietnamese\b|\btha\b|\bthai\b|🇫🇷|🇪🇸|🇮🇹|🇩🇪|🇷🇺|🇺🇦|🇧🇷|🇵🇹|🇮🇳|🇵🇱|🇹🇷|🇲🇽|🇯🇵|🇰🇷|🇨🇳|🇳🇱|🇨🇿|🇭🇺|🇸🇪|🇳🇴|🇩🇰|🇫🇮|🇬🇷|🇷🇴)/i;

  const isSafariAirplaySafe = s => {
    if (!s?.url || s._isUncached || s._isConfirmedMkv) return false;
    if (s._container !== "MP4" && s._container !== "HLS") return false;
    const txt = `${s.name || ""} ${s.title || ""} ${s.description || ""} ${s._filename || ""}`;
    if (s._container === "MP4") {
      if (/\bdv\b|\bdovi\b|dolby[\s.-]?vision/i.test(txt)) return false;
      if (/\bhev1\b|\bav1\b/i.test(txt)) return false;
    }
    return true;
  };

  const candidates = streams.filter(isSafariAirplaySafe);
  if (!candidates.length) return null;

  const langMatched = candidates.filter(s => {
    if (prefLang === "any" || !prefLangObj?.streamRe) return true;
    const txt = `${s.name || ""} ${s.title || ""} ${s.description || ""} ${s._filename || ""}`;
    const matches = prefLangObj.streamRe.test(txt);
    const foreign = anyForeignRe.test(txt);
    return prefLang === "eng" ? (!foreign || matches) : matches;
  });

  const pool = langMatched.length ? langMatched : candidates;
  const cachedFirst = pool.filter(s => s._isCached);
  const best = (cachedFirst.length ? cachedFirst : pool)[0];
  if (!best?.url) return null;
  return {
    url: best.url,
    type: best._container === "HLS" ? "application/x-mpegURL" : "video/mp4",
    stream: best
  };
}

function updatePlayerHudMeta(isMkvOverride = null, hasAirplayFallbackOverride = null) {
  const badge = document.getElementById("playerQualityBadge");
  const airplayBtn = document.getElementById("airplayBtn");
  const isMkvActive = isMkvOverride !== null
    ? Boolean(isMkvOverride)
    : Boolean(activeMkvPlayer || (currentPlayingStream?._isConfirmedMkv && isMkvWasmSupported()));
  const hasAirplayFallback = hasAirplayFallbackOverride !== null
    ? Boolean(hasAirplayFallbackOverride)
    : Boolean(activeMkvPlayer?.hasAirplayFallback);

  if (airplayBtn) {
    airplayBtn.classList.toggle("hidden", isMkvActive && !hasAirplayFallback);
  }

  if (!badge) return;
  let parts = [];
  if (playContext?.isLive) {
    parts = ["LIVE"];
  } else if (playContext?.isOffline) {
    parts = ["Offline", isMkvActive ? "MKV" : "MP4"];
  } else if (currentPlayingStream) {
    const resLabel = currentPlayingStream._resText === "2160P" ? "4K" : (currentPlayingStream._resText || "");
    if (resLabel && resLabel !== "HD") parts.push(resLabel);
    if (currentPlayingStream._hdrTag) parts.push(currentPlayingStream._hdrTag);
    if (currentPlayingStream._container && currentPlayingStream._container !== "STREAM") {
      parts.push(currentPlayingStream._container);
    }
  }
  if (playContext?.isLive) {
    badge.classList.remove("hidden");
    updateLiveBadgeState();
  } else if (parts.length) {
    badge.onclick = null;
    badge.style.cursor = "";
    badge.style.pointerEvents = "";
    badge.title = "";
    badge.textContent = parts.join(" · ");
    badge.classList.remove("hidden");
  } else {
    badge.onclick = null;
    badge.style.cursor = "";
    badge.style.pointerEvents = "";
    badge.title = "";
    badge.textContent = "";
    badge.classList.add("hidden");
  }
}

function setPlayerLoaderBranding(item, fallbackTitle, videoId = "", isLive = false) {
  const logoEl = document.getElementById("loaderLogo");
  const titleEl = document.getElementById("loaderTitleFallback");
  if (!logoEl || !titleEl) return;

  logoEl.onload = null;
  logoEl.onerror = null;

  const displayName = item?.name || fallbackTitle || "";
  titleEl.textContent = displayName;

  const imdbId = String(item?._id || item?.id || videoId || "").split(":")[0];
  const logoUrl = (!isLive && navigator.onLine)
    ? (item?.logo || (imdbId.startsWith("tt") ? `https://images.metahub.space/logo/medium/${imdbId}/img` : ""))
    : "";

  if (!logoUrl) {
    logoEl.classList.add("hidden");
    logoEl.removeAttribute("src");
    titleEl.classList.toggle("hidden", !displayName);
    return;
  }

  const showLogo = () => {
    logoEl.classList.remove("hidden");
    titleEl.classList.add("hidden");
  };
  const showFallback = () => {
    logoEl.classList.add("hidden");
    titleEl.classList.toggle("hidden", !displayName);
  };

  logoEl.classList.add("hidden");
  titleEl.classList.toggle("hidden", !displayName);
  logoEl.onload = showLogo;
  logoEl.onerror = showFallback;
  logoEl.src = logoUrl;
  if (logoEl.complete && logoEl.naturalWidth > 0) showLogo();
}

async function startPlayback(item, type, videoId, title, startAtSec, backdropUrl, isLive = false, opts = null) {
  if (!navigator.onLine) {
    showToast("Offline Mode — Connect to the internet to stream.");
    return;
  }
  if (partyRoom && !partyIsHost && !partyAllowGuestControls && !partyApplyingRemote) {
    showToast("You're in a Watch Party — leave the room to watch something else.", 3000);
    return;
  }
  const mySession = ++playbackSessionId;
  playbackStarted = false;
  streamQueueHadTimeout = false;
  sessionHadPlayableStream = false;
  sessionPrunedSafeModeMkvs = false;
  video.playbackRate = 1;
  if (streamFetchAbortController) {
    try { streamFetchAbortController.abort(); } catch (e) {}
  }
  streamFetchAbortController = new AbortController();

  cancelAutoNext();
  autoNextDismissedForVideoId = "";
  manualStreamMode = false;
  keepPausedOnSwitch = false;
  activeStreamFilters = { res: "all", size: "all", lang: "all", sort: "best" };
  langMismatchCandidate = null;
  langMismatchAttempts = 0;
  langMismatchRejectedSizes = new Set();
  decoderRejectedSizes = new Set();
  allLiveStreamsFailed = false;
  currentSubFetchKey = "";
  currentSubHasHashMatch = false;
  currentSubFetchToken++;
  currentSubPendingCount = 0;
  currentSubApplyToken++;
  currentStreamIgnoreLang = false;
  sessionIgnoreLangPref = false;
  currentStreamAudioIsForeign = false;
  allFoundStreams = [];
  autoPlayStreams = [];
  currentPlayingStream = null;
  currentStreamSizeText = "";
  playContext = { item, type, videoId, title, isOffline: false, isLive, objectUrl: null, sessionId: mySession };
  resumeSeconds = startAtSec || 0;
  pendingResumeSeconds = resumeSeconds;
  lastSyncMs = 0;
  lastOfflineSaveMs = 0;
  userTouchedSubtitles = false;
  availableSubtitles = [];
  offlineSubtitles = [];
  nextEpisodeObj = null;
  resetSkipSegments();
  clearSubtitles();
  hideFloatingCTAs();
  resetPlayerScrubberUI();

  playerOverlay.classList.remove("hidden", "is-playing", "hud-hidden");
  syncBodyScrollLock();
  startTelemetryLoop();
  const resolvedLoaderBg = backdropUrl || item?.poster || "";
  playerOverlay.style.backgroundImage = resolvedLoaderBg ? `url('${resolvedLoaderBg}')` : "none";
  setPlayerLoaderBranding(item, title, videoId, isLive);
  document.getElementById("playerTitle").textContent = title;
  document.getElementById("scrubRow").classList.toggle("hidden", isLive);
  document.getElementById("hudEpisodesBtn").classList.add("hidden");
  updateNextStreamButtonUI();
  updatePlayerHudMeta(false);
  document.getElementById("loaderActionBtn")?.classList.add("hidden");
  setLoaderStatus("Loading...");
  applyAspectMode(0);

  streamAttemptId++;
  hidePartySyncOverlay();
  clearWatchdogs();
  clearTimeout(videoCheckTimer);
  await destroyMkvPlayer();
  video.pause();
  video.removeAttribute("src");
  video.load();

  // Parallel pre-load: tell Watch Party peers immediately what title is loading (paused until host starts)
  if (!isLive && partyRoom) {
    partyReadyVideoId = "";
    partyStagedStart = Boolean(partyIsHost && partyActivePeers.size > 0);
    publishPartySelfProfile(false);
    if (!partyApplyingRemote && (partyIsHost || partyAllowGuestControls)) {
      broadcastPartyState(true, {
        loading: true,
        timeOverride: startAtSec || 0,
        pausedOverride: true,
        actionType: "loaded"
      });
    }
  }

  const preferredSource = (isLive && item?.sourceBaseUrl)
    ? { baseUrl: item.sourceBaseUrl, name: item.sourceAddon || "Live" }
    : null;

  if (!getEffectiveStreamAddons(isLive, preferredSource).length) {
    setLoaderStatus("Sign in to Stremio or add a custom stream add-on to play.");
    document.getElementById("loaderActionBtn")?.classList.remove("hidden");
    return;
  }

  // Pre-warm MKV engine module in parallel while scraping stream add-ons
  if (!isLive && isMkvWasmSupported()) {
    getMkvEngine().catch(() => {});
  }

  // Fast path: user manually chose a stream before playback via long-press Play or episode menu
  if (opts?.preselectedStream?.url) {
    const picked = opts.preselectedStream;
    const preList = Array.isArray(opts.preloadedStreams) && opts.preloadedStreams.length
      ? opts.preloadedStreams.slice()
      : [picked];
    if (!preList.some(s => s && s.url === picked.url)) preList.unshift(picked);
    allFoundStreams = preList;
    autoPlayStreams = isLive
      ? preList.slice()
      : preList.filter(s => !s._isUncached && (!s._isConfirmedMkv || isMkvWasmSupported()));
    if (!autoPlayStreams.some(s => s.url === picked.url)) autoPlayStreams.unshift(picked);
    streamIdx = Math.max(0, autoPlayStreams.findIndex(s => s.url === picked.url));
    manualStreamMode = true;
    updateNextStreamButtonUI();

    if (!isLive) {
      fetchIntroDbSegments(type, videoId, mySession);
      if (type === "series") {
        const seriesId = item._id || item.id || videoId.split(":")[0];
        loadSeriesContextForPlayer(seriesId, videoId);
      }
      fetchSubtitles(type, videoId, mySession, buildStreamSubExtras(picked));
    }

    playSpecificStream(picked, "Loading...", false);
    return;
  }

  const seriesIdForSig = (!isLive && type === "series") ? (item?._id || item?.id || videoId.split(":")[0]) : null;
  let preferredSig = seriesIdForSig ? getSeriesSignature(seriesIdForSig) : null;
  if (preferredSig && isPreferMp4Enabled() && preferredSig.container === "MKV") {
    preferredSig = null;
  }
  if (!isLive && partyRoom && !partyIsHost && partyLastState && partyLastState.videoId === videoId && (partyLastState.streamFilename || partyLastState.streamSizeBytes > 0)) {
    const hostParsed = partyLastState.streamFilename ? parseStreamSignature({ _filename: partyLastState.streamFilename }) : {};
    preferredSig = {
      ...(preferredSig || {}),
      ...hostParsed,
      filename: partyLastState.streamFilename || "",
      sizeBytes: Number(partyLastState.streamSizeBytes || 0)
    };
  }

  const onLateMerge = updatedList => {
    if (mySession !== playbackSessionId) return;
    allFoundStreams = updatedList;
    const freshQueue = isLive
      ? updatedList
      : updatedList.filter(s => !s._isUncached && isAutoPlayMkvEligible(s));
    // Keep already-tried / current streams at [0..streamIdx], and re-rank remaining unplayed candidates to match allFoundStreams
    const keepEnd = Math.min(autoPlayStreams.length, Math.max(0, streamIdx + 1));
    const head = autoPlayStreams.slice(0, keepEnd);
    const seenHead = new Set(head.map(s => s.url));
    const tail = freshQueue.filter(s => !seenHead.has(s.url));
    autoPlayStreams = [...head, ...tail];
    updateNextStreamButtonUI();
  };

  const cachedStream = !isLive ? getCachedStream(videoId) : null;
  const found = await fetchAndProcessStreams(type, videoId, isLive, preferredSig, streamFetchAbortController.signal, onLateMerge, preferredSource, cachedStream?._addon || "");
  if (mySession !== playbackSessionId) return;

  allFoundStreams = found;

  if (!isLive) {
    fetchIntroDbSegments(type, videoId, mySession);
    if (type === "series") {
      const seriesId = item._id || item.id || videoId.split(":")[0];
      loadSeriesContextForPlayer(seriesId, videoId);
    }
  }

  // Stream persistence: promote cached stream unless Prefer MP4 prefers a fresh MP4/HLS or preferred audio language changed
  const prefAudioNow = getPreferredAudioLang();
  const skipCachedForLangChange = Boolean(
    cachedStream?.audioLang &&
    prefAudioNow !== "any" &&
    cachedStream.audioLang !== prefAudioNow
  );
  const skipCachedMkvForAirplay = Boolean(
    isPreferMp4Enabled() &&
    cachedStream?._isConfirmedMkv &&
    allFoundStreams[0] &&
    !allFoundStreams[0]._isUncached &&
    (allFoundStreams[0]._container === "MP4" || allFoundStreams[0]._container === "HLS")
  );
  const skipCachedCorsBlockedMkv = Boolean(
    isDebridSafeMode() &&
    cachedStream?._isConfirmedMkv &&
    isSafeModeCorsBlockedHost(cachedStream.url)
  );
  if (cachedStream && !skipCachedMkvForAirplay && !skipCachedForLangChange && !skipCachedCorsBlockedMkv) {
    const matchIdx = findCachedStreamMatchIndex(allFoundStreams, cachedStream);
    if (matchIdx > 0) {
      const [matched] = allFoundStreams.splice(matchIdx, 1);
      allFoundStreams.unshift(matched);
    }
  }

  if (!allFoundStreams.length) {
    if (!isLive) fetchSubtitles(type, videoId, mySession);
    setLoaderStatus("No streams found.");
    return;
  }

  // Exclude uncached torrents and known Safe Mode CORS-blocked MKVs; allow MKVs when MSE/MMS is supported
  autoPlayStreams = isLive
    ? allFoundStreams.slice()
    : allFoundStreams.filter(s => !s._isUncached && isAutoPlayMkvEligible(s));

  if (!isLive) {
    const firstForSubs = autoPlayStreams[0] || allFoundStreams[0];
    fetchSubtitles(type, videoId, mySession, buildStreamSubExtras(firstForSubs));
  }

  if (!autoPlayStreams.length) {
    currentPlayingStream = allFoundStreams[0];
    const onlySafeModeBlockedMkv = isDebridSafeMode() && allFoundStreams.some(s => !s._isUncached && s._isConfirmedMkv && isSafeModeCorsBlockedHost(s.url));
    const hasOnlyUncached = allFoundStreams.every(s => s._isUncached || s._isConfirmedMkv);
    setLoaderStatus(onlySafeModeBlockedMkv
      ? "MKV streams on this host are blocked while Safe Mode is On. Turn off Safe Mode, pick another stream, or use External Player."
      : hasOnlyUncached
        ? "No ready streams found. Tap Menu → Show Streams or Open in External Player."
        : "Only MKV streams available. Tap Menu → Open in External Player.");
    return;
  }

  streamIdx = 0;
  loadStreamFromQueue(0);
}

function markDecoderRejectedStream(stream, extraBytes = 0) {
  if (!stream || playContext?.isLive) return;
  const s1 = Number(stream?._sizeBytes || stream?.behaviorHints?.videoSize || 0);
  const s2 = Number(extraBytes || activeMkvPlayer?.info?.contentLength || 0);
  if (s1 > 0) decoderRejectedSizes.add(s1);
  if (s2 > 0) decoderRejectedSizes.add(s2);
}

function openLiveExternalFallbackSheet() {
  if (!playContext?.isLive) return;
  const extName = { outplayer: "Outplayer", vlc: "VLC", infuse: "Infuse", vidhub: "VidHub" }[localStorage.getItem("alder_extPlayer") || "vlc"] || "External Player";
  const count = allFoundStreams.length;
  const primaryStream = currentPlayingStream || allFoundStreams[0] || null;

  openSheet("Live Stream Unavailable in Safari", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 14px;">All ${count} live feed${count === 1 ? "" : "s"} for this channel couldn't decode in Safari. Many IPTV channels still play cleanly in ${escHtml(extName)}.</p>`;

  if (primaryStream?.url) {
    const extBtn = document.createElement("button");
    extBtn.className = "btn-primary";
    extBtn.style.cssText = "width:100%; margin-bottom:10px;";
    extBtn.textContent = `Open in ${extName}`;
    extBtn.onclick = () => {
      closeSheet();
      openInExternalPlayer(primaryStream.url);
    };
    body.appendChild(extBtn);
  }

  if (count > 0) {
    const listBtn = document.createElement("button");
    listBtn.className = "btn-secondary";
    listBtn.style.cssText = "width:100%; margin-bottom:10px;";
    listBtn.textContent = `Show All Feeds (${count})`;
    listBtn.onclick = () => openShowStreamsSheet({ fromPlayerMenu: false });
    body.appendChild(listBtn);
  }

  const closeBtn = document.createElement("button");
  closeBtn.className = "btn-secondary";
  closeBtn.style.width = "100%";
  closeBtn.textContent = "Close Player";
  closeBtn.onclick = () => {
    closeSheet();
    closePlayer();
  };
  body.appendChild(closeBtn);
}

function loadStreamFromQueue(idx) {
  clearWatchdogs();
  clearTimeout(videoCheckTimer);
  playerOverlay.classList.remove("is-playing", "hud-hidden");

  // Skip duplicate files that failed LANGUAGE_MISMATCH or decoder/file errors, and MKVs on CORS-blocked hosts in Safe Mode
  while (idx < autoPlayStreams.length) {
    const cand = autoPlayStreams[idx];
    const candSize = Number(cand?._sizeBytes || cand?.behaviorHints?.videoSize || 0);
    const skipLangDup = !sessionIgnoreLangPref && langMismatchRejectedSizes.size > 0 && candSize > 0 && langMismatchRejectedSizes.has(candSize);
    const skipDecoderDup = !playContext?.isLive && decoderRejectedSizes.size > 0 && candSize > 0 && decoderRejectedSizes.has(candSize);
    const skipSafeCors = !playContext?.isLive && isDebridSafeMode() && cand?._isConfirmedMkv && isSafeModeCorsBlockedHost(cand.url);
    if (skipSafeCors) sessionPrunedSafeModeMkvs = true;
    if (skipDecoderDup) {
      console.log(`[Vanta] Skipping duplicate byte-size stream (${formatBytes(candSize)}) after decoder failure:`, cand._addon || "");
    }
    if (skipLangDup || skipDecoderDup || skipSafeCors) {
      idx++;
      streamIdx = idx;
    } else {
      break;
    }
  }

  if (idx >= autoPlayStreams.length) {
    // Foreign-film / anime fallback: if every stream skipped due to LANGUAGE_MISMATCH, play the best one in its original language
    if (langMismatchCandidate) {
      const fallbackStream = langMismatchCandidate;
      langMismatchCandidate = null;
      sessionIgnoreLangPref = true;
      currentStreamAudioIsForeign = true;
      notifyLanguageFallbackIfNeeded(true);
      const fbIdx = autoPlayStreams.findIndex(s => s.url === fallbackStream.url);
      streamIdx = fbIdx >= 0 ? fbIdx : autoPlayStreams.length;
      playSpecificStream(fallbackStream, "Loading original audio...", true, { ignoreLangPref: true, keepPaused: keepPausedOnSwitch });
      return;
    }
    currentPlayingStream = allFoundStreams[0] || null;
    if (playContext?.isLive) {
      allLiveStreamsFailed = true;
      setLoaderStatus(`All ${allFoundStreams.length} live feed${allFoundStreams.length === 1 ? "" : "s"} failed in Safari. Tap Open in External Player.`);
      openLiveExternalFallbackSheet();
      return;
    }
    setLoaderStatus(streamQueueHadTimeout
      ? "Stream timed out on a slow connection. Try again or tap Menu → Show Streams."
      : sessionHadPlayableStream
        ? (sessionPrunedSafeModeMkvs
            ? "No more playable streams in queue (Safe Mode skipped CORS-blocked MKVs). Tap Menu → Show Streams or External Player."
            : "No more playable streams in queue. Tap Menu → Show Streams or Open in External Player.")
        : sessionPrunedSafeModeMkvs
          ? "No playable streams left (Safe Mode skipped CORS-blocked MKVs). Tap Menu → Show Streams or External Player."
          : "No playable streams found. Tap Menu → Show Streams or Open in External Player.");
    return;
  }

  playSpecificStream(autoPlayStreams[idx], "Loading...", true, { keepPaused: keepPausedOnSwitch, ignoreLangPref: sessionIgnoreLangPref });
}

async function playSpecificStream(stream, statusMsg, allowAutoFailover, streamOpts = {}) {
  const mySession = playContext?.sessionId || playbackSessionId;
  const myAttempt = ++streamAttemptId;
  playbackStarted = false;
  currentStreamIgnoreLang = Boolean(streamOpts.ignoreLangPref);
  if (partyRoom && partyIsHost && !playContext?.isLive && !partyApplyingRemote && !partyStagedStart && (playerOverlay.classList.contains("is-playing") || pendingResumeSeconds > 0)) {
    const switchT = Number.isFinite(video.currentTime) && video.currentTime > 1 ? video.currentTime : (resumeSeconds || pendingResumeSeconds || 0);
    broadcastPartyState(true, { loading: false, pausedOverride: true, timeOverride: switchT, actionType: "paused" });
  }
  if (partyRoom && !partyIsHost && partyLastState?.loading) {
    partyReadyVideoId = "";
    publishPartySelfProfile(false);
  }
  hidePartySyncOverlay(false);
  clearWatchdogs();
  stopNativeStallWatchdog();
  clearTimeout(videoCheckTimer);
  clearSubtitles();
  await destroyMkvPlayer();
  if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
  video.pause();
  video.removeAttribute("src");
  video.load();
  manualStreamMode = !allowAutoFailover;
  currentPlayingStream = stream;
  currentStreamSizeText = stream._sizeText || "";
  updateNextStreamButtonUI();
  updatePlayerHudMeta(Boolean(stream._isConfirmedMkv && isMkvWasmSupported()));
  resetPlayerScrubberUI();
  playerOverlay.classList.remove("is-playing", "hud-hidden");
  setLoaderStatus(statusMsg || "Loading...");

  if (!currentStreamSizeText && !playContext?.isLive) {
    mediaFetch(stream.url, { method: "HEAD" }).then(r => {
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
      const len = Number(r.headers.get("Content-Length") || 0);
      if (len > MIN_VALID_DOWNLOAD_BYTES) currentStreamSizeText = formatBytes(len);
    }).catch(() => {});
  }

  if (stream._isConfirmedMkv && isMkvWasmSupported()) {
    const loadCtrl = new AbortController();
    mkvLoadAbortController = loadCtrl;
    const mkvStartAt = (!playContext?.isLive && resumeSeconds > 2) ? resumeSeconds : 0;
    const streamSizeBytes = Number(stream._sizeBytes || stream.behaviorHints?.videoSize || 0);
    const isLargeRemuxColdSeek = Boolean(mkvStartAt > 2 && streamSizeBytes >= 35 * 1073741824);
    const airplayFallback = (!playContext?.isLive && !playContext?.isOffline) ? findAirplayFallbackStream(allFoundStreams) : null;
    updatePlayerHudMeta(true, Boolean(airplayFallback));
    if (airplayFallback) {
      console.log(`[Vanta] Dual-source AirPlay fallback ready (${airplayFallback.stream._resText} ${airplayFallback.stream._container} via ${airplayFallback.stream._addon})`);
    }
    const armMkvPreWatchdog = (phase = "probe") => {
      clearWatchdogs();
      const timeoutMs = allowAutoFailover
        ? (playContext?.isLive
          ? LIVE_FAILOVER_MS
          : ((phase === "first-fragment" && isLargeRemuxColdSeek) ? 22000 : FAILOVER_MS))
        : MANUAL_HARD_TIMEOUT_MS;
      if (!allowAutoFailover) {
        watchdogNoticeTimer = setTimeout(() => {
          if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
          if (video.readyState < 2 && !playerOverlay.classList.contains("is-playing")) {
            setLoaderStatus("Taking longer than usual… still trying");
          }
        }, MANUAL_SOFT_NOTICE_MS);
      }
      watchdog = setTimeout(() => {
        if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
        if (video.readyState < 2 && !playerOverlay.classList.contains("is-playing")) {
          clearWatchdogs();
          streamQueueHadTimeout = true;
          try { loadCtrl.abort(); } catch (e) {}
          if (allowAutoFailover) {
            console.warn(`[Vanta] MKV ${phase} timed out after ${timeoutMs}ms — trying next stream`);
            setLoaderStatus("Loading...");
            tryNextStream();
          } else {
            console.warn(`[Vanta] MKV manual ${phase} timed out after ${timeoutMs}ms`);
            setLoaderStatus("Stream timed out. Try another stream or External Player.");
          }
        }
      }, timeoutMs);
    };
    armMkvPreWatchdog("probe");
    try {
      const { createMkvPlayer } = await getMkvEngine();
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId || loadCtrl.signal.aborted) return;
      const proxy = localStorage.getItem("alder_proxy") || DEFAULT_PROXY;
      const player = await createMkvPlayer(video, {
        url: stream.url,
        signal: loadCtrl.signal,
        proxyUrl: isDebridSafeMode() ? "" : proxy,
        knownLength: stream.behaviorHints?.videoSize || 0,
        probeTimeoutMs: allowAutoFailover ? 0 : MANUAL_HARD_TIMEOUT_MS,
        preferredLang: streamOpts.ignoreLangPref ? "any" : getPreferredAudioLang(),
        onLanguageMismatch: (allowAutoFailover && !streamOpts.ignoreLangPref && getPreferredAudioLang() !== "any") ? (() => {}) : null,
        airplayFallbackUrl: airplayFallback?.url || "",
        airplayFallbackType: airplayFallback?.type || "",
        onInitDone: () => {
          if (myAttempt === streamAttemptId && mySession === playbackSessionId) armMkvPreWatchdog("first-fragment");
        },
        startAt: mkvStartAt,
        onChapters: ({ segments }) => {
          if (myAttempt === streamAttemptId && mySession === playbackSessionId) applyMkvSkipSegments(segments);
        },
        onVideoHash: ({ videoHash, videoSize }) => {
          if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
          if (!playContext || playContext.isLive || playContext.isOffline) return;
          fetchSubtitles(playContext.type, playContext.videoId, mySession, {
            videoHash,
            videoSize: videoSize || stream._sizeBytes || stream.behaviorHints?.videoSize || 0,
            filename: extractStreamFilename(stream),
            allowAutoUpgrade: true
          });
        },
        onStatus: msg => { if (myAttempt === streamAttemptId && mySession === playbackSessionId) setLoaderStatus(msg); },
        onError: err => {
          if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
          if (err?.code === "WASM_SEEK_CRASH") { handleMkvSeekCrash(false); return; }
          if (err?.name !== "InvalidStateError") console.warn("MKV runtime error:", err);
        }
      });
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId || loadCtrl.signal.aborted) {
        try { await player.destroy(); } catch (e) {}
        return;
      }
      if (mkvLoadAbortController === loadCtrl) mkvLoadAbortController = null;
      clearWatchdogs();
      const mkvDur = Number(player?.info?.duration || 0);
      const isShortSampleMkv = Boolean(
        allowAutoFailover &&
        !playContext?.isLive &&
        mkvDur > 0 &&
        (mkvDur < MIN_VALID_DURATION_SEC || (mkvStartAt > 300 && mkvDur < Math.min(600, mkvStartAt * 0.5)))
      );
      if (isShortSampleMkv) {
        console.warn(`[Vanta] Skipping short MKV sample/trailer clip (dur=${Math.round(mkvDur)}s vs resume=${Math.round(mkvStartAt)}s)`);
        try { await player.destroy(); } catch (e) {}
        if (myAttempt === streamAttemptId && mySession === playbackSessionId) {
          setLoaderStatus("Loading...");
          tryNextStream();
        }
        return;
      }
      if (mkvStartAt > 2) {
        pendingResumeSeconds = mkvStartAt;
        resumeSeconds = 0;
      }
      activeMkvPlayer = player;
      detectForeignAudioAndMaybeAutoSubs();
      setLoaderStatus("Loading...");
      const postTimeoutMs = allowAutoFailover ? (playContext?.isLive ? LIVE_FAILOVER_MS : FAILOVER_MS) : MANUAL_HARD_TIMEOUT_MS;
      if (!allowAutoFailover) {
        watchdogNoticeTimer = setTimeout(() => {
          if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
          if (video.readyState < 2 && !playerOverlay.classList.contains("is-playing")) {
            setLoaderStatus("Taking longer than usual… still trying");
          }
        }, MANUAL_SOFT_NOTICE_MS);
      }
      watchdog = setTimeout(() => {
        if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
        if (video.readyState < 2 && !playerOverlay.classList.contains("is-playing")) {
          clearWatchdogs();
          streamQueueHadTimeout = true;
          if (allowAutoFailover) {
            if (video.readyState === 1) {
              markDecoderRejectedStream(stream, activeMkvPlayer?.info?.contentLength || 0);
            }
            console.warn("[Vanta] MKV stalled at readyState=" + video.readyState + " — trying next stream");
            setLoaderStatus("Loading...");
            tryNextStream();
          } else {
            console.warn("[Vanta] MKV manual stream stalled at readyState=" + video.readyState);
            setLoaderStatus("Stream timed out. Try another stream or External Player.");
          }
        }
      }, postTimeoutMs);
      const holdPaused = Boolean((streamOpts.keepPaused || keepPausedOnSwitch) && !playContext?.isLive);
      const hostStagedHold = Boolean(partyRoom && partyIsHost && partyStagedStart && !playContext?.isLive);
      const guestHoldForHost = Boolean(partyRoom && !partyIsHost && partyLastState && (partyLastState.loading || partyLastState.paused));
      if (guestHoldForHost || hostStagedHold || holdPaused) {
        video.pause();
        if (hostStagedHold || (guestHoldForHost && partyLastState?.loading)) {
          showPartyReadyCheck();
        } else if (guestHoldForHost) {
          showPartySyncOverlay(partyAllowGuestControls ? "Paused — Tap Play to Resume" : "Paused by Host");
        }
        const revealHeld = () => {
          if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
          revealPlayingVideo();
          syncHudScrubberNow();
          playerOverlay.classList.remove("hud-hidden");
          updatePlayPauseIcon();
          if (hostStagedHold) {
            markLocalPartyReady();
          } else if (guestHoldForHost && partyLastState?.loading) {
            renderPartyReadyCheck();
          }
        };
        if (video.readyState >= 2) revealHeld();
        else {
          video.addEventListener("loadeddata", revealHeld, { once: true });
          video.addEventListener("canplay", revealHeld, { once: true });
        }
      } else {
        video.play().catch(() => {
          if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
          if (partyRoom && !partyIsHost && partyLastState && !partyLastState.paused && !partyLastState.loading) {
            showPartySyncOverlay();
          }
          if (video.readyState >= 2) {
            playerOverlay.classList.add("is-playing");
            playerOverlay.classList.remove("hud-hidden");
            updatePlayPauseIcon();
          } else {
            video.addEventListener("canplay", () => {
              if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
              playerOverlay.classList.add("is-playing");
              playerOverlay.classList.remove("hud-hidden");
              updatePlayPauseIcon();
            }, { once: true });
          }
        });
      }
      return;
    } catch (err) {
      if (mkvLoadAbortController === loadCtrl) mkvLoadAbortController = null;
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId || err?.name === "AbortError" || loadCtrl.signal.aborted) return;
      console.error("[Vanta MKV] Failed:", err?.code || err?.name, err?.message || err);
      await destroyMkvPlayer();
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
      const reason = err?.code || err?.message || "unknown";
      if (isDebridSafeMode() && (err?.code === "SAFE_MODE_CORS_BLOCKED" || err?.code === "SAFE_MODE_PROBE_BLOCKED")) {
        sessionPrunedSafeModeMkvs = true;
        const blockedHost = markSafeModeCorsBlockedHost(stream.url);
        if (err?.blockedHost) markSafeModeCorsBlockedHost(err.blockedHost);
        if (allowAutoFailover && blockedHost) {
          const pruned = pruneSafeModeCorsBlockedMkvs(blockedHost);
          if (pruned > 0) {
            console.log(`[Vanta] Safe Mode CORS-blocked host ${blockedHost} — skipped ${pruned} remaining MKV${pruned === 1 ? "" : "s"}`);
          }
        }
      }
      if (allowAutoFailover) {
        if (err?.code === "UNSUPPORTED_CODEC") {
          markDecoderRejectedStream(stream, err?.contentLength || 0);
        }
        if (err?.code === "LANGUAGE_MISMATCH") {
          const rejLen = Number(err?.contentLength || 0);
          const rejHint = Number(stream?._sizeBytes || stream?.behaviorHints?.videoSize || 0);
          if (rejLen > 0) langMismatchRejectedSizes.add(rejLen);
          if (rejHint > 0) langMismatchRejectedSizes.add(rejHint);
          if (!langMismatchCandidate) langMismatchCandidate = stream;
          langMismatchAttempts++;
          if (langMismatchAttempts >= MAX_LANG_MISMATCH_ATTEMPTS) {
            const fallbackStream = langMismatchCandidate;
            langMismatchCandidate = null;
            sessionIgnoreLangPref = true;
            currentStreamAudioIsForeign = true;
            notifyLanguageFallbackIfNeeded(true);
            const fbIdx = autoPlayStreams.findIndex(s => s.url === fallbackStream.url);
            if (fbIdx >= 0) streamIdx = fbIdx;
            playSpecificStream(fallbackStream, "Loading original audio...", true, { ignoreLangPref: true, keepPaused: keepPausedOnSwitch });
            return;
          }
        }
        setLoaderStatus("Loading...");
        tryNextStream();
      } else {
        setLoaderStatus(err?.code === "UNSUPPORTED_CODEC"
          ? "This video's format isn't supported here. Try another stream or External Player."
          : err?.code === "QUOTA_EXCEEDED"
            ? "This file is too large to play in-app. Try a smaller stream or External Player."
            : (err?.code === "TRUNCATED_STREAM" || err?.code === "SHORT_READ_CLIP")
              ? "This source file is incomplete or still caching. Try another stream."
              : (err?.code === "SAFE_MODE_PROBE_BLOCKED" || err?.code === "SAFE_MODE_CORS_BLOCKED")
                ? "This stream is blocked while Safe Mode is On. Try another stream or External Player."
                : "This stream couldn't play here. Try another stream or External Player.");
      }
      return;
    }
  }

  const holdPausedNative = Boolean((streamOpts.keepPaused || keepPausedOnSwitch) && !playContext?.isLive);
  clearVideoSourcesOnly(video);
  video.disableRemotePlayback = false;
  if (holdPausedNative) video.preload = "auto";
  if (playContext?.isLive && !stream._useLiveProxy && shouldPreProxyLiveStream(stream)) {
    stream._useLiveProxy = true;
    stream._retriedViaLiveProxy = true;
    console.log("[Vanta] Live stream using HLS proxy upfront:", stream._addon || "");
  }
  video.src = getEffectiveNativeStreamUrl(stream);
  video.load();
  if (!playContext?.isOffline) startNativeStallWatchdog();

  if (!playContext?.isLive && !playContext?.isOffline) {
    const baseExtras = buildStreamSubExtras(stream);
    if (baseExtras.filename || baseExtras.videoSize) {
      fetchSubtitles(playContext.type, playContext.videoId, mySession, baseExtras);
    }
    if (stream._container === "MP4") {
      computeDirectMp4OpenSubtitlesHash(stream.url, baseExtras.videoSize).then(res => {
        if (!res?.videoHash || myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
        if (!playContext || playContext.isLive || playContext.isOffline) return;
        fetchSubtitles(playContext.type, playContext.videoId, mySession, {
          videoHash: res.videoHash,
          videoSize: res.videoSize || baseExtras.videoSize || 0,
          filename: baseExtras.filename || "",
          allowAutoUpgrade: true
        });
      }).catch(() => {});
    }
  }

  if (allowAutoFailover) {
    const timeoutMs = playContext?.isLive ? LIVE_FAILOVER_MS : FAILOVER_MS;
    let nativeGraceUsed = false;
    const onNativeAutoTimeout = () => {
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
      if (!nativeGraceUsed && !playContext?.isLive && video.readyState >= 1 && !playerOverlay.classList.contains("is-playing")) {
        nativeGraceUsed = true;
        console.log(`[Vanta] Native stream metadata loaded (rs=${video.readyState}, t=${Math.round(video.currentTime || 0)}s) — granting +8s grace`);
        watchdog = setTimeout(onNativeAutoTimeout, 8000);
        return;
      }
      clearWatchdogs();
      streamQueueHadTimeout = true;
      console.warn("[Vanta] Stream timed out after", nativeGraceUsed ? (timeoutMs + 8000) : timeoutMs, "ms:", stream._container, stream._resText, stream._addon);
      setLoaderStatus("Loading...");
      tryNextStream();
    };
    watchdog = setTimeout(onNativeAutoTimeout, timeoutMs);
  } else {
    watchdogNoticeTimer = setTimeout(() => {
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
      if (video.readyState < 2 && !playerOverlay.classList.contains("is-playing")) {
        setLoaderStatus("Taking longer than usual… still trying");
      }
    }, MANUAL_SOFT_NOTICE_MS);
    watchdog = setTimeout(() => {
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
      if (video.readyState < 2 && !playerOverlay.classList.contains("is-playing")) {
        clearWatchdogs();
        streamQueueHadTimeout = true;
        console.warn("[Vanta] Manual stream timed out after", MANUAL_HARD_TIMEOUT_MS, "ms:", stream._container, stream._resText, stream._addon);
        video.pause();
        video.removeAttribute("src");
        video.load();
        setLoaderStatus("Stream timed out. Try another stream or External Player.");
      }
    }, MANUAL_HARD_TIMEOUT_MS);
  }

  const hostStagedNative = Boolean(partyRoom && partyIsHost && partyStagedStart && !playContext?.isLive);
  const guestHoldNative = Boolean(partyRoom && !partyIsHost && partyLastState && (partyLastState.loading || partyLastState.paused));
  if (guestHoldNative || hostStagedNative || holdPausedNative) {
    video.pause();
    if (hostStagedNative || (guestHoldNative && partyLastState?.loading)) {
      showPartyReadyCheck();
    } else if (guestHoldNative) {
      showPartySyncOverlay(partyAllowGuestControls ? "Paused — Tap Play to Resume" : "Paused by Host");
    }
    const revealPausedNative = () => {
      if (myAttempt !== streamAttemptId || mySession !== playbackSessionId) return;
      revealPlayingVideo();
      syncHudScrubberNow();
      playerOverlay.classList.remove("hud-hidden");
      updatePlayPauseIcon();
      if (hostStagedNative) {
        markLocalPartyReady();
      } else if (guestHoldNative && partyLastState?.loading) {
        renderPartyReadyCheck();
      }
    };
    if (video.readyState >= 2) revealPausedNative();
    else {
      video.addEventListener("loadeddata", revealPausedNative, { once: true });
      video.addEventListener("canplay", revealPausedNative, { once: true });
    }
  } else {
    video.play().catch(() => {});
  }
}

function updateNextStreamButtonUI() {
  const btn = document.getElementById("hudNextStreamBtn");
  if (!btn) return;
  const canSkip = Boolean(
    playContext && !playContext.isOffline &&
    (autoPlayStreams.length > 1 || allFoundStreams.length > 1)
  );
  btn.classList.toggle("hidden", !canSkip);
}

function tryNextStream() {
  if (video.currentTime > 5 && Number.isFinite(video.duration) && video.duration >= MIN_VALID_DURATION_SEC) {
    resumeSeconds = Math.floor(video.currentTime);
    pendingResumeSeconds = resumeSeconds;
  } else if (resumeSeconds <= 0 && pendingResumeSeconds > 0) {
    resumeSeconds = pendingResumeSeconds;
  }
  streamIdx++;
  loadStreamFromQueue(streamIdx);
}

function hasActiveStreamFilters() {
  return (
    activeStreamFilters.res !== "all" ||
    activeStreamFilters.size !== "all" ||
    activeStreamFilters.lang !== "all" ||
    activeStreamFilters.sort !== "best"
  );
}

function getIndexedFilteredStreams(sourceList = allFoundStreams, filters = activeStreamFilters) {
  const f = filters || activeStreamFilters;
  const GB = 1073741824;
  const multiLangRe = /(\bmulti\b|\bdual[\s.-]?audio\b|\bdual\b)/i;
  const getResBucket = s => {
    const r = String(s._resText || "").toUpperCase();
    if (r === "2160P" || r === "4K") return "4K";
    if (r === "1080P") return "1080p";
    if (r === "720P") return "720p";
    if (r === "480P") return "480p";
    return "Other";
  };
  const getSizeBucket = bytes => {
    if (!bytes || bytes <= 0) return "";
    if (bytes < 2 * GB) return "lt2";
    if (bytes < 6 * GB) return "2to6";
    if (bytes < 15 * GB) return "6to15";
    return "15plus";
  };

  const indexed = (sourceList || []).map((s, origIdx) => {
    const hay = `${s.name || ""} ${s.title || ""} ${s.description || ""} ${s._filename || ""}`;
    const langs = new Set();
    for (const l of LANGUAGE_LIST) {
      if (l.streamRe && l.streamRe.test(hay)) langs.add(l.code);
    }
    if (multiLangRe.test(hay)) langs.add("multi");
    return {
      s,
      origIdx,
      resBucket: getResBucket(s),
      sizeBucket: getSizeBucket(s._sizeBytes || 0),
      langs
    };
  });

  let filtered = indexed.filter(x => {
    if (f.res !== "all" && x.resBucket !== f.res) return false;
    if (f.size !== "all" && x.sizeBucket !== f.size) return false;
    if (f.lang !== "all" && !x.langs.has(f.lang)) return false;
    return true;
  });

  if (f.sort === "small") {
    filtered = filtered.slice().sort((a, b) => {
      const sa = a.s._sizeBytes || Number.MAX_SAFE_INTEGER;
      const sb = b.s._sizeBytes || Number.MAX_SAFE_INTEGER;
      return sa - sb || a.origIdx - b.origIdx;
    });
  } else if (f.sort === "large") {
    filtered = filtered.slice().sort((a, b) => {
      const sa = a.s._sizeBytes || -1;
      const sb = b.s._sizeBytes || -1;
      return sb - sa || a.origIdx - b.origIdx;
    });
  }

  const isFiltered = f.res !== "all" || f.size !== "all" || f.lang !== "all";
  return { indexed, filtered, isFiltered };
}

function skipToNextStream() {
  if (!playContext || playContext.isOffline) return;
  const usingFilters = hasActiveStreamFilters();
  if (playContext.isLive && allLiveStreamsFailed && !usingFilters) {
    openLiveExternalFallbackSheet();
    return;
  }
  let pool = [];
  if (usingFilters) {
    const matched = getIndexedFilteredStreams(allFoundStreams).filtered.map(x => x.s);
    const playable = playContext.isLive
      ? matched
      : matched.filter(s => !s._isUncached && (!s._isConfirmedMkv || isMkvWasmSupported()));
    pool = playable.length ? playable : matched;
    if (!pool.length) {
      showToast("No streams match your active filters");
      return;
    }
    if (pool.length === 1 && currentPlayingStream && pool[0].url === currentPlayingStream.url) {
      showToast("Only 1 stream matches your active filters");
      return;
    }
  } else {
    pool = autoPlayStreams.length ? autoPlayStreams : allFoundStreams;
    if (pool.length <= 1) {
      showToast("No other streams available");
      return;
    }
  }
  langMismatchAttempts = 0;
  langMismatchCandidate = null;
  const shouldKeepPaused = Boolean(
    !playContext.isLive &&
    video.paused &&
    (playerOverlay.classList.contains("is-playing") || keepPausedOnSwitch)
  );
  keepPausedOnSwitch = shouldKeepPaused;
  if (video.currentTime > 0.5 && Number.isFinite(video.duration) && video.duration >= MIN_VALID_DURATION_SEC) {
    resumeSeconds = shouldKeepPaused ? Number(video.currentTime.toFixed(2)) : Math.floor(video.currentTime);
    pendingResumeSeconds = resumeSeconds;
  } else if (resumeSeconds <= 0 && pendingResumeSeconds > 0) {
    resumeSeconds = pendingResumeSeconds;
  }
  const curIdx = currentPlayingStream ? pool.findIndex(s => s.url === currentPlayingStream.url) : (usingFilters ? -1 : streamIdx);
  let nextIdx = (curIdx >= 0 ? curIdx : (usingFilters ? -1 : streamIdx)) + 1;
  let wrapped = false;
  if (nextIdx >= pool.length) {
    nextIdx = 0;
    wrapped = true;
  }
  if (usingFilters) {
    const chosen = pool[nextIdx];
    const qIdx = autoPlayStreams.findIndex(x => x.url === chosen.url);
    if (qIdx >= 0) streamIdx = qIdx;
    showToast(wrapped ? "Wrapped to first filtered stream" : `Trying filtered stream ${nextIdx + 1} of ${pool.length}`, 1800);
    playSpecificStream(chosen, "Loading...", false, { keepPaused: shouldKeepPaused });
    return;
  }
  streamIdx = nextIdx;
  if (autoPlayStreams.length) {
    showToast(wrapped ? "Wrapped to first stream" : `Trying stream ${nextIdx + 1} of ${autoPlayStreams.length}`, 1800);
    loadStreamFromQueue(nextIdx);
  } else {
    playSpecificStream(pool[nextIdx], "Loading...", false, { keepPaused: shouldKeepPaused });
  }
}

// --- Unified Player Menu ---
function openUnifiedPlayerMenu() {
  clearTimeout(hudTimer);
  sheetOpenedFromPlayerMenu = false;
  const body = document.getElementById("sheetBody");
  openSheet("Player Menu", "");
  body.innerHTML = "";

  const extName = { outplayer: "Outplayer", vlc: "VLC", infuse: "Infuse", vidhub: "VidHub" }[localStorage.getItem("alder_extPlayer") || "vlc"];

  // Active stream summary strip
  const summaryParts = [];
  if (playContext?.isOffline) {
    summaryParts.push("Offline", activeMkvPlayer ? "MKV" : "MP4");
    if (playContext.offlineRecord?.sizeBytes) summaryParts.push(formatBytes(playContext.offlineRecord.sizeBytes));
  } else if (currentPlayingStream) {
    const resLabel = currentPlayingStream._resText === "2160P" ? "4K" : (currentPlayingStream._resText || "HD");
    summaryParts.push(resLabel);
    if (currentPlayingStream._hdrTag) summaryParts.push(currentPlayingStream._hdrTag);
    if (currentStreamSizeText || currentPlayingStream._sizeText) summaryParts.push(currentStreamSizeText || currentPlayingStream._sizeText);
    if (currentPlayingStream._container && currentPlayingStream._container !== "STREAM") summaryParts.push(currentPlayingStream._container);
    if (currentPlayingStream._addon) summaryParts.push(currentPlayingStream._addon);
  }
  if (summaryParts.length) {
    const strip = document.createElement("div");
    strip.className = "pm-stream-strip";
    strip.innerHTML = `<span style="display:inline-flex; align-items:center; gap:8px; min-width:0; overflow:hidden; text-overflow:ellipsis;"><span class="pm-stream-strip-dot"></span><span>${escHtml(summaryParts.join(" · "))}</span></span>`;
    body.appendChild(strip);
  }

  const addSection = (title) => {
    const lbl = document.createElement("div");
    lbl.className = "pm-section-label";
    lbl.textContent = title;
    body.appendChild(lbl);
  };

  const iconSvg = (paths) => `<svg class="pm-row-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const ICONS = {
    audio: iconSvg(`<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>`),
    subs: iconSvg(`<rect x="2" y="5" width="20" height="14" rx="2"></rect><line x1="6" y1="13" x2="10" y2="13"></line><line x1="12" y1="13" x2="18" y2="13"></line><line x1="6" y1="16" x2="14" y2="16"></line>`),
    speed: iconSvg(`<circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15.5 14"></polyline>`),
    party: iconSvg(`<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path>`),
    streams: iconSvg(`<line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line>`),
    download: iconSvg(`<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>`),
    external: iconSvg(`<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line>`)
  };

  const addItem = (iconHtml, label, sub, onClick) => {
    const btn = document.createElement("button");
    btn.className = "sheet-option";
    btn.innerHTML = `
      <div class="pm-row-left">${iconHtml}<div class="sheet-option-main">${escHtml(label)}</div></div>
      <span style="font-size:0.78rem; color:var(--muted); font-weight:600; flex-shrink:0;">${escHtml(sub || "")}</span>
    `;
    btn.onclick = onClick;
    body.appendChild(btn);
  };

  // Section 1: Playback
  addSection("Playback");
  const mkvTracks = activeMkvPlayer?.getAudioTracks ? activeMkvPlayer.getAudioTracks() : [];
  const trackCount = mkvTracks.length > 0 ? mkvTracks.length : (video.audioTracks ? video.audioTracks.length : 0);
  addItem(ICONS.audio, "Audio Language", trackCount > 1 ? `${trackCount} tracks` : "Default", () => openAudioSheet({ fromPlayerMenu: true }));
  addItem(ICONS.subs, "Subtitles", activeSubLabel, () => openSubtitlesSheet({ fromPlayerMenu: true }));

  // Inline speed chips (locked to 1x during Watch Party for both host and guests)
  if (!playContext?.isLive && !partyRoom) {
    const speeds = [0.75, 1, 1.25, 1.5, 1.75, 2];
    const curRate = Number(video.playbackRate || 1);
    const speedBox = document.createElement("div");
    speedBox.className = "pm-speed-block";
    speedBox.innerHTML = `
      <div class="pm-speed-head">
        <div class="pm-row-left">${ICONS.speed}<div class="sheet-option-main">Playback Speed</div></div>
        <span id="pmSpeedVal" style="font-size:0.78rem; color:var(--muted); font-weight:600;">${curRate === 1 ? "1×" : curRate + "×"}</span>
      </div>
      <div class="pm-speed-pills"></div>
    `;
    const pillsWrap = speedBox.querySelector(".pm-speed-pills");
    speeds.forEach(rate => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `pm-speed-chip${Math.abs(curRate - rate) < 0.01 ? " active" : ""}`;
      chip.textContent = `${rate}×`;
      chip.onclick = () => {
        video.playbackRate = rate;
        updateMediaSessionPosition();
        pillsWrap.querySelectorAll(".pm-speed-chip").forEach(c => c.classList.remove("active"));
        chip.classList.add("active");
        const valEl = speedBox.querySelector("#pmSpeedVal");
        if (valEl) valEl.textContent = `${rate}×`;
        showToast(`Speed: ${rate}×`, 1200);
      };
      pillsWrap.appendChild(chip);
    });
    body.appendChild(speedBox);
  }

  addItem(ICONS.party, "Watch Party", partyRoom ? `${partyCode} • ${partyPeerCount > 0 ? (partyPeerCount + 1) + " watching" : "Waiting"}` : "Off", () => openWatchPartySheet({ fromPlayerMenu: true }));

  // Section 2: Stream & Actions
  if (!playContext?.isOffline) {
    addSection("Stream & Actions");
    addItem(ICONS.streams, "Show Streams", `${allFoundStreams.length} found`, () => openShowStreamsSheet({ fromPlayerMenu: true }));

    if (!playContext?.isLive && currentPlayingStream) {
      const dlLoc = getDownloadLocation();
      const dlLabel = currentStreamSizeText ? `Download (${currentStreamSizeText})` : "Download";
      addItem(ICONS.download, dlLabel, dlLoc === "vlc" ? "VLC" : "Vanta", () => {
        closeSheet();
        if (dlLoc === "vlc") {
          downloadInVlc(currentPlayingStream.url);
        } else {
          const showName = playContext.type === "series" ? (playContext.item?.name || "") : "";
          const epTag = playContext.type === "series" ? formatDownloadEpTag(playContext.videoId, playContext.title) : "";
          const epNums = epTag.match(/^S(\d+)E(\d+)$/);
          const dlTitle = (showName && epNums) ? `${showName} (${epNums[1]}×${epNums[2]})` : playContext.title;
          startInAppDownload(currentPlayingStream.url, playContext.videoId, dlTitle, playContext.item?.poster || "", currentStreamSizeText, showName, playContext.type, {
            isMkv: Boolean(currentPlayingStream._isConfirmedMkv),
            knownTotal: currentPlayingStream.behaviorHints?.videoSize || 0,
            episodeName: playContext.type === "series" ? (playContext.title || "") : ""
          });
        }
      });
    }

    if (currentPlayingStream) {
      addItem(ICONS.external, "Open in External Player", extName, () => {
        closeSheet();
        openInExternalPlayer(currentPlayingStream.url);
      });
    }
  }
}

function openPlaybackSpeedSheet() {
  const body = document.getElementById("sheetBody");
  openSheet("Playback Speed", "");
  body.innerHTML = "";
  const speeds = [0.75, 1, 1.25, 1.5, 1.75, 2];
  const curRate = Number(video.playbackRate || 1);
  speeds.forEach(rate => {
    const btn = document.createElement("button");
    btn.className = "sheet-option";
    const active = Math.abs(curRate - rate) < 0.01;
    btn.innerHTML = `
      <div class="sheet-option-main">${rate === 1 ? "1× (Normal)" : `${rate}×`}</div>
      <span style="color:var(--progress); font-weight:700;">${active ? "✓" : ""}</span>
    `;
    btn.onclick = () => {
      video.playbackRate = rate;
      updateMediaSessionPosition();
      closeSheet();
      showToast(`Speed: ${rate}×`, 1400);
      scheduleHudHide();
    };
    body.appendChild(btn);
  });
}

function openShowStreamsSheet(opts = null) {
  const body = document.getElementById("sheetBody");
  const titleEl = document.getElementById("sheetTitle");
  openSheet(`Available Streams (${allFoundStreams.length})`, "", { ...resolvePlayerMenuBackOpts(opts), tall: true });
  body.innerHTML = "";

  if (!allFoundStreams.length) {
    body.innerHTML = `<p style="color:var(--muted);">No streams available.</p>`;
    return;
  }

  const { indexed } = getIndexedFilteredStreams(allFoundStreams);

  if (allFoundStreams.length > 1) {
    const filterRow = document.createElement("div");
    filterRow.className = "stream-filter-row";

    const makeSelect = (options, initialVal, onChange) => {
      const sel = document.createElement("select");
      sel.className = "stream-filter-select";
      options.forEach(([val, label]) => {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = label;
        sel.appendChild(opt);
      });
      if (options.some(([val]) => val === initialVal)) {
        sel.value = initialVal;
      }
      sel.classList.toggle("is-active", sel.value !== options[0][0]);
      sel.onchange = () => {
        sel.classList.toggle("is-active", sel.value !== options[0][0]);
        onChange(sel.value);
      };
      return sel;
    };

    // Resolution dropdown (only show buckets present)
    const resOrder = ["4K", "1080p", "720p", "480p", "Other"];
    const presentRes = resOrder.filter(r => indexed.some(x => x.resBucket === r));
    let resSel = null;
    if (presentRes.length > 1) {
      if (activeStreamFilters.res !== "all" && !presentRes.includes(activeStreamFilters.res)) {
        activeStreamFilters.res = "all";
      }
      resSel = makeSelect(
        [["all", "Res: All"], ...presentRes.map(r => [r, r])],
        activeStreamFilters.res,
        v => { activeStreamFilters.res = v; applyFiltersAndRender(); }
      );
      filterRow.appendChild(resSel);
    } else {
      activeStreamFilters.res = "all";
    }

    // Size Range dropdown (only show ranges present)
    const sizeDefs = [
      ["lt2", "< 2 GB"],
      ["2to6", "2–6 GB"],
      ["6to15", "6–15 GB"],
      ["15plus", "15 GB+"]
    ];
    const presentSizes = sizeDefs.filter(([k]) => indexed.some(x => x.sizeBucket === k));
    let sizeSel = null;
    if (presentSizes.length > 1) {
      if (activeStreamFilters.size !== "all" && !presentSizes.some(([k]) => k === activeStreamFilters.size)) {
        activeStreamFilters.size = "all";
      }
      sizeSel = makeSelect(
        [["all", "Size: Any"], ...presentSizes],
        activeStreamFilters.size,
        v => { activeStreamFilters.size = v; applyFiltersAndRender(); }
      );
      filterRow.appendChild(sizeSel);
    } else {
      activeStreamFilters.size = "all";
    }

    // Language dropdown (only show tagged languages present)
    const langOpts = [];
    if (indexed.some(x => x.langs.has("multi"))) langOpts.push(["multi", "Multi / Dual"]);
    for (const l of LANGUAGE_LIST) {
      if (l.streamRe && indexed.some(x => x.langs.has(l.code))) {
        langOpts.push([l.code, l.name]);
      }
    }
    let langSel = null;
    if (langOpts.length > 0) {
      if (activeStreamFilters.lang !== "all" && !langOpts.some(([k]) => k === activeStreamFilters.lang)) {
        activeStreamFilters.lang = "all";
      }
      langSel = makeSelect(
        [["all", "Lang: All"], ...langOpts],
        activeStreamFilters.lang,
        v => { activeStreamFilters.lang = v; applyFiltersAndRender(); }
      );
      filterRow.appendChild(langSel);
    } else {
      activeStreamFilters.lang = "all";
    }

    // Sort dropdown
    const hasSizes = indexed.some(x => (x.s._sizeBytes || 0) > 0);
    let sortSel = null;
    if (hasSizes) {
      sortSel = makeSelect(
        [["best", "Sort: Best"], ["small", "Smallest"], ["large", "Largest"]],
        activeStreamFilters.sort,
        v => { activeStreamFilters.sort = v; applyFiltersAndRender(); }
      );
      filterRow.appendChild(sortSel);
    } else {
      activeStreamFilters.sort = "best";
    }

    if (filterRow.childElementCount > 0) {
      body.appendChild(filterRow);
    }

    body._resetStreamFilters = () => {
      activeStreamFilters = { res: "all", size: "all", lang: "all", sort: "best" };
      [resSel, sizeSel, langSel, sortSel].forEach(sel => {
        if (!sel) return;
        sel.selectedIndex = 0;
        sel.classList.remove("is-active");
      });
      applyFiltersAndRender();
    };
  }

  const PAGE_SIZE = 40;
  let activeList = indexed;
  let renderedCount = 0;
  const listWrap = document.createElement("div");
  body.appendChild(listWrap);

  const moreBtn = document.createElement("button");
  moreBtn.className = "btn-secondary";
  moreBtn.style.cssText = "width:100%; margin-top:6px;";
  body.appendChild(moreBtn);

  const renderNextBatch = () => {
    const nextEnd = Math.min(activeList.length, renderedCount + PAGE_SIZE);
    const extNameShort = { outplayer: "Outplayer", vlc: "VLC", infuse: "Infuse", vidhub: "VidHub" }[localStorage.getItem("alder_extPlayer") || "vlc"] || "External";
    for (let i = renderedCount; i < nextEnd; i++) {
      const { s, origIdx } = activeList[i];
      const isLiveRow = Boolean(playContext?.isLive);
      const btn = document.createElement(isLiveRow ? "div" : "button");
      if (isLiveRow) { btn.setAttribute("role", "button"); btn.tabIndex = 0; }
      const isCurrent = currentPlayingStream && currentPlayingStream.url === s.url;
      btn.className = isCurrent ? "sheet-option active-stream" : "sheet-option";
      const shortName = (s._filename || s.title || s.name || "").split("\n")[0].slice(0, 58);
      const rightPlayHtml = isCurrent
        ? `<span class="stream-playing-pill">● Playing</span>`
        : `<span style="color:var(--progress); font-weight:700; display:inline-flex; align-items:center;">${INLINE_PLAY_SVG}</span>`;
      btn.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div class="sheet-option-main">#${origIdx + 1} · ${escHtml(s._resText)}${s._hdrTag ? " • " + escHtml(s._hdrTag) : ""} • ${escHtml(s._sizeText || "—")} • ${escHtml(s._container)}${s._isCached ? " ⚡" : ""}</div>
          <div class="sheet-option-sub">${escHtml(s._addon)}${shortName ? " — " + escHtml(shortName) : ""}</div>
        </div>
        <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
          ${isLiveRow && s.url ? `<button type="button" class="stream-ext-btn" style="padding:5px 9px; border-radius:8px; border:1px solid var(--border); background:rgba(255,255,255,0.08); color:#e2e8f0; font-size:0.74rem; font-weight:600; cursor:pointer;">${escHtml(extNameShort)}</button>` : ""}
          ${rightPlayHtml}
        </div>
      `;
      const extRowBtn = btn.querySelector(".stream-ext-btn");
      if (extRowBtn) {
        extRowBtn.onclick = e => {
          e.stopPropagation();
          closeSheet();
          openInExternalPlayer(s.url);
        };
      }
      btn.onclick = () => {
        closeSheet();
        const shouldKeepPaused = Boolean(
          !playContext?.isLive &&
          video.paused &&
          (playerOverlay.classList.contains("is-playing") || keepPausedOnSwitch)
        );
        keepPausedOnSwitch = shouldKeepPaused;
        if (video.currentTime > 0.5) {
          resumeSeconds = shouldKeepPaused ? Number(video.currentTime.toFixed(2)) : Math.floor(video.currentTime);
          pendingResumeSeconds = resumeSeconds;
        } else if (resumeSeconds <= 0 && pendingResumeSeconds > 0) {
          resumeSeconds = pendingResumeSeconds;
        }
        const qIdx = autoPlayStreams.findIndex(x => x.url === s.url);
        if (qIdx >= 0) streamIdx = qIdx;
        playSpecificStream(s, "Loading...", false, { keepPaused: shouldKeepPaused });
      };
      listWrap.appendChild(btn);
    }
    renderedCount = nextEnd;
    const remaining = activeList.length - renderedCount;
    if (remaining > 0) {
      moreBtn.textContent = `Show More (${remaining} remaining)`;
      moreBtn.classList.remove("hidden");
    } else {
      moreBtn.classList.add("hidden");
    }
  };

  const applyFiltersAndRender = () => {
    const { filtered, isFiltered } = getIndexedFilteredStreams(allFoundStreams);
    if (titleEl) {
      titleEl.textContent = isFiltered
        ? `Available Streams (${filtered.length} of ${allFoundStreams.length})`
        : `Available Streams (${allFoundStreams.length})`;
    }

    activeList = filtered;
    renderedCount = 0;
    listWrap.innerHTML = "";

    if (!activeList.length) {
      moreBtn.classList.add("hidden");
      const empty = document.createElement("div");
      empty.style.cssText = "text-align:center; padding:18px 8px 10px;";
      empty.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; margin:0 0 12px;">No streams match these filters.</p>`;
      const resetBtn = document.createElement("button");
      resetBtn.className = "btn-secondary";
      resetBtn.style.cssText = "padding:8px 16px; font-size:0.82rem;";
      resetBtn.textContent = "Reset Filters";
      resetBtn.onclick = () => body._resetStreamFilters?.();
      empty.appendChild(resetBtn);
      listWrap.appendChild(empty);
      return;
    }

    renderNextBatch();
  };

  moreBtn.onclick = renderNextBatch;
  applyFiltersAndRender();
}

function downloadInVlc(url) {
  if (!url) return;
  showToast("Opening VLC download prompt...");
  window.location.href = `vlc-x-callback://x-callback-url/download?url=${encodeURIComponent(url)}`;
}

function openInExternalPlayer(url) {
  const player = localStorage.getItem("alder_extPlayer") || "vlc";
  let targetHref = "";
  if (player === "outplayer") targetHref = `outplayer://${url}`;
  else if (player === "vlc") targetHref = `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(url)}`;
  else if (player === "infuse") targetHref = `infuse://x-callback-url/play?url=${encodeURIComponent(url)}`;
  else if (player === "vidhub") targetHref = `open-vidhub://x-callback-url/play?url=${encodeURIComponent(url)}`;

  // Cleanly tear down the active MKV/in-app player before handing off so background fetching stops immediately
  // (invoked without awaiting so iOS Safari preserves the synchronous user gesture for custom URL schemes)
  closePlayer().catch(() => {});
  if (targetHref) window.location.href = targetHref;
}

// --- Embedded Audio Tracks (MP4/HLS Native + MKV WASM) ---
function openAudioSheet(opts = null) {
  const body = document.getElementById("sheetBody");
  openSheet("Audio Tracks", "", resolvePlayerMenuBackOpts(opts));
  body.innerHTML = "";

  const mkvTracks = activeMkvPlayer?.getAudioTracks ? activeMkvPlayer.getAudioTracks() : [];
  if (mkvTracks.length > 1) {
    mkvTracks.forEach((t, idx) => {
      const displayLabel = formatAudioTrackLabel(t, idx);
      const btn = document.createElement("button");
      btn.className = t.active ? "sheet-option active-stream" : "sheet-option";
      btn.innerHTML = `
        <div class="sheet-option-main">${escHtml(displayLabel)}</div>
        ${t.active ? `<span class="stream-playing-pill">● Active</span>` : ""}
      `;
      btn.onclick = async () => {
        closeSheet();
        if (t.active) return;
        showToast(`Switching audio to ${displayLabel}...`, 2200);
        const ok = await activeMkvPlayer.switchAudioTrack(t.index);
        if (!ok) showToast("Could not switch audio track.");
      };
      body.appendChild(btn);
    });
    return;
  }

  const tracks = video.audioTracks;
  if (tracks && tracks.length > 1) {
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      const displayLabel = formatAudioTrackLabel(t, i);
      const btn = document.createElement("button");
      btn.className = t.enabled ? "sheet-option active-stream" : "sheet-option";
      btn.innerHTML = `
        <div class="sheet-option-main">${escHtml(displayLabel)}</div>
        ${t.enabled ? `<span class="stream-playing-pill">● Active</span>` : ""}
      `;
      btn.onclick = () => {
        for (let j = 0; j < tracks.length; j++) tracks[j].enabled = (j === i);
        closeSheet();
      };
      body.appendChild(btn);
    }
  } else {
    body.innerHTML = `
      <p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 12px;">
        This stream only contains a single audio track. To watch in another language, pick a different source from <strong>Show Streams</strong>.
      </p>
    `;
    if (!playContext?.isOffline && allFoundStreams.length > 1) {
      const btn = document.createElement("button");
      btn.className = "sheet-option";
      btn.innerHTML = `<div class="sheet-option-main">Open Show Streams</div>`;
      btn.onclick = openShowStreamsSheet;
      body.appendChild(btn);
    }
  }
}

// --- Centered Embedded & Stremio Subtitles ---
function getPreferredSubLangRegex() {
  return getLangRegex(getPreferredSubLang());
}

function detectSubtitleBadges(sub) {
  const hay = `${sub.id || ""} ${sub.url || ""} ${sub.title || ""} ${sub.label || ""}`;
  const badges = [];
  if (sub._isSyncAddon || /\bsynced\b|\bsub[\s._-]?sync\b/i.test(hay)) badges.push("Synced");
  if (/\b(sdh|hi|hearing[\s._-]?impaired|cc)\b/i.test(hay)) badges.push("SDH");
  if (/\bforced\b/i.test(hay)) badges.push("Forced");
  return badges;
}

function notifyLanguageFallbackIfNeeded(force = false) {
  if (!playContext || playContext.isLive || playContext.isOffline) return;
  const prefAudio = getPreferredAudioLang();
  if (prefAudio === "any") return;
  const sid = playContext.sessionId || playbackSessionId;
  if (langFallbackNotifiedSession === sid) return;
  const prefName = getLanguageName(prefAudio);
  if (force || currentStreamAudioIsForeign) {
    langFallbackNotifiedSession = sid;
    showToast(`No ${prefName} audio found — playing original audio`, 3600);
  }
}

function enforceSingleNativeAudioTrack(preferredIdx = -1) {
  if (activeMkvPlayer) return;
  const tracks = video.audioTracks;
  if (!tracks || tracks.length <= 1) return;
  let targetIdx = (preferredIdx >= 0 && preferredIdx < tracks.length) ? preferredIdx : -1;
  if (targetIdx === -1) {
    let enabledCount = 0;
    let firstEnabledIdx = -1;
    for (let i = 0; i < tracks.length; i++) {
      if (tracks[i].enabled) {
        enabledCount++;
        if (firstEnabledIdx === -1) firstEnabledIdx = i;
      }
    }
    if (enabledCount <= 1) return;
    targetIdx = firstEnabledIdx >= 0 ? firstEnabledIdx : 0;
  }
  for (let j = 0; j < tracks.length; j++) {
    try { tracks[j].enabled = (j === targetIdx); } catch (e) {}
  }
}

function autoSelectNativeAudioTrack() {
  if (activeMkvPlayer) return { matched: false, mismatch: false };
  const tracks = video.audioTracks;
  if (!tracks || !tracks.length) return { matched: false, mismatch: false };
  const prefAudio = getPreferredAudioLang();
  if (prefAudio === "any") {
    enforceSingleNativeAudioTrack();
    return { matched: true, mismatch: false };
  }

  const prefRe = getLangRegex(prefAudio);
  const prefObj = LANGUAGE_LIST.find(l => l.code === prefAudio);
  const prefName = getLanguageName(prefAudio).toLowerCase();
  let matchIdx = -1;
  let hasUntagged = false;

  for (let i = 0; i < tracks.length; i++) {
    const tr = tracks[i];
    const norm = normalizeLangCode(tr.language || "");
    const lbl = String(tr.label || "").trim().toLowerCase();
    const langMatches = norm !== "und" && prefRe.test(norm);
    const labelMatches = Boolean(lbl && ((prefObj?.streamRe && prefObj.streamRe.test(lbl)) || (prefName && lbl.includes(prefName))));
    if (langMatches || labelMatches) {
      matchIdx = i;
      break;
    }
    if (norm === "und" && !lbl) hasUntagged = true;
  }

  if (matchIdx !== -1) {
    enforceSingleNativeAudioTrack(matchIdx);
    currentStreamAudioIsForeign = false;
    return { matched: true, mismatch: false };
  }

  enforceSingleNativeAudioTrack();
  return { matched: false, mismatch: !hasUntagged };
}

function detectForeignAudioAndMaybeAutoSubs() {
  const prefAudio = getPreferredAudioLang();
  if (prefAudio === "any") return;
  const prefRe = getLangRegex(prefAudio);
  const mkvTracks = activeMkvPlayer?.getAudioTracks ? activeMkvPlayer.getAudioTracks() : [];
  const activeMkv = mkvTracks.find(t => t.active);
  let checkedTrackLang = false;
  if (activeMkv && activeMkv.lang && normalizeLangCode(activeMkv.lang) !== "und") {
    currentStreamAudioIsForeign = !prefRe.test(normalizeLangCode(activeMkv.lang));
    checkedTrackLang = true;
  } else if (video.audioTracks && video.audioTracks.length) {
    const nativeRes = autoSelectNativeAudioTrack();
    if (nativeRes.matched) {
      currentStreamAudioIsForeign = false;
      checkedTrackLang = true;
    } else {
      for (let i = 0; i < video.audioTracks.length; i++) {
        const tr = video.audioTracks[i];
        if (tr.enabled && tr.language && normalizeLangCode(tr.language) !== "und") {
          currentStreamAudioIsForeign = !prefRe.test(normalizeLangCode(tr.language));
          checkedTrackLang = true;
          break;
        }
      }
    }
  }
  if (!checkedTrackLang && prefAudio !== "eng" && currentPlayingStream && !currentPlayingStream._matchesPrefLang) {
    currentStreamAudioIsForeign = true;
  }
  if (currentStreamAudioIsForeign && prefAudio !== "eng") {
    notifyLanguageFallbackIfNeeded(false);
  }
  if (currentStreamAudioIsForeign && (localStorage.getItem("vanta_auto_subs") || "off") === "foreign") {
    maybeAutoLoadSubtitles(playContext?.sessionId || playbackSessionId);
  }
}

async function maybeAutoLoadSubtitles(sessionId = null) {
  const autoMode = localStorage.getItem("vanta_auto_subs") || "off";
  if (autoMode === "off" || userTouchedSubtitles || activeSubLabel !== "Off") return;
  if (autoMode === "foreign" && !currentStreamAudioIsForeign) return;

  const prefSub = getPreferredSubLang();
  const langRe = getLangRegex(prefSub);

  // Prefer embedded MKV text subtitles first if available
  const mkvSubs = Array.isArray(activeMkvPlayer?.subtitles) ? activeMkvPlayer.subtitles : [];
  if (mkvSubs.length) {
    const hit = prefSub === "any" ? mkvSubs[0] : mkvSubs.find(s => langRe.test(normalizeLangCode(s.lang || s.language || "")));
    if (hit && hit.cues?.length) {
      applyMkvEmbeddedSubtitle(hit, true);
      return;
    }
  }

  if (!availableSubtitles.length) return;
  const candidates = prefSub === "any"
    ? availableSubtitles.slice(0, 3)
    : availableSubtitles.filter(s => langRe.test(normalizeLangCode(s.lang || ""))).slice(0, 3);
  for (const sub of candidates) {
    if ((sessionId && sessionId !== playbackSessionId) || userTouchedSubtitles) break;
    const ok = await applyExternalSubtitle(sub, true, sessionId);
    if (ok) break;
  }
}

function extractStreamFilename(stream) {
  if (!stream || typeof stream !== "object") return "";
  const direct = String(stream._filename || stream.behaviorHints?.filename || "").trim();
  if (direct) return direct.split(/[\\/]/).pop().trim().slice(0, 180);
  if (stream.url) {
    try {
      const seg = decodeURIComponent(new URL(stream.url).pathname.split("/").pop() || "").trim();
      if (seg && /\.(mkv|mp4|m4v|avi|webm|mov|ts)$/i.test(seg)) return seg.slice(0, 180);
    } catch (e) {}
  }
  const firstLine = String(stream.title || stream.description || "").split(/\r?\n/)[0]?.trim() || "";
  if (firstLine && /\.(mkv|mp4|m4v|avi|webm)\b/i.test(firstLine)) {
    const m = firstLine.match(/([^\s/\\|]+?\.(?:mkv|mp4|m4v|avi|webm))/i);
    if (m) return m[1].slice(0, 180);
  }
  return firstLine.replace(/[^\w.\-\s()[\]]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function buildStreamSubExtras(stream) {
  if (!stream) return {};
  const filename = extractStreamFilename(stream);
  const videoSize = Number(stream._sizeBytes || stream.behaviorHints?.videoSize || 0) || 0;
  const videoHash = String(stream.behaviorHints?.videoHash || "").trim();
  return {
    ...(videoHash ? { videoHash } : {}),
    ...(videoSize > 0 ? { videoSize } : {}),
    ...(filename ? { filename } : {})
  };
}

function buildStremioSubtitleUrl(baseUrl, type, videoId, extras = null) {
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  const parts = [];
  if (extras?.videoHash) parts.push(`videoHash=${encodeURIComponent(String(extras.videoHash))}`);
  if (extras?.videoSize > 0) parts.push(`videoSize=${encodeURIComponent(String(Math.floor(extras.videoSize)))}`);
  if (extras?.filename) parts.push(`filename=${encodeURIComponent(String(extras.filename).slice(0, 180))}`);
  if (parts.length) {
    return `${cleanBase}/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(videoId)}/${parts.join("&")}.json`;
  }
  return `${cleanBase}/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(videoId)}.json`;
}

async function computeDirectMp4OpenSubtitlesHash(url, knownSize = 0) {
  const CHUNK = 65536;
  const MASK64 = 0xffffffffffffffffn;
  if (!url || typeof BigInt !== "function") return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const hRes = await mediaFetch(url, { headers: { Range: `bytes=0-${CHUNK - 1}` }, cache: "no-store", signal: ctrl.signal });
      if (hRes.status !== 206) { try { hRes.body?.cancel?.(); } catch {} return null; }
      const cr = hRes.headers.get("Content-Range") || "";
      const crMatch = cr.match(/\/(\d+)$/);
      const fileSize = crMatch ? Number(crMatch[1]) : Number(knownSize || 0);
      if (!Number.isFinite(fileSize) || fileSize < CHUNK) { try { hRes.body?.cancel?.(); } catch {} return null; }
      const headBuf = await hRes.arrayBuffer();
      if (headBuf.byteLength !== CHUNK) return null;

      const tailStart = fileSize - CHUNK;
      const tRes = await mediaFetch(url, { headers: { Range: `bytes=${tailStart}-${fileSize - 1}` }, cache: "no-store", signal: ctrl.signal });
      if (tRes.status !== 206) { try { tRes.body?.cancel?.(); } catch {} return null; }
      const tailBuf = await tRes.arrayBuffer();
      // EOF guard: only hash if exact 64 KB tail was returned
      if (tailBuf.byteLength !== CHUNK) return null;

      let hash = BigInt(Math.floor(fileSize)) & MASK64;
      const hDv = new DataView(headBuf);
      const tDv = new DataView(tailBuf);
      for (let i = 0; i < CHUNK; i += 8) {
        hash = (hash + hDv.getBigUint64(i, true)) & MASK64;
        hash = (hash + tDv.getBigUint64(i, true)) & MASK64;
      }
      const videoHash = hash.toString(16).padStart(16, "0");
      console.log(`[Subs] MP4 OpenSubtitles videoHash=${videoHash} (size=${fileSize})`);
      return { videoHash, videoSize: fileSize };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return null;
  }
}

function isSubtitlesSheetCurrentlyOpen() {
  const bd = document.getElementById("bottomSheet");
  const ttl = document.getElementById("sheetTitle");
  return Boolean(bd && !bd.classList.contains("hidden") && bd.classList.contains("is-open") && ttl?.textContent === "Subtitles");
}

async function fetchSubtitles(type, videoId, sessionId = null, metaExtras = null) {
  const extras = (metaExtras && typeof metaExtras === "object") ? metaExtras : {};
  const hasHash = Boolean(extras.videoHash);
  const hasExtras = Boolean(extras.videoHash || (extras.videoSize > 0) || extras.filename);
  const fetchKey = `${type}|${videoId}|${extras.videoHash || ""}|${extras.videoSize || 0}|${extras.filename || ""}`;
  if (fetchKey === currentSubFetchKey && availableSubtitles.length > 0 && currentSubPendingCount === 0) return;
  if (!hasHash && currentSubHasHashMatch && availableSubtitles.length > 0) return;
  currentSubFetchKey = fetchKey;

  const myFetchToken = ++currentSubFetchToken;
  const addons = getEffectiveSubtitleAddons();
  currentSubPendingCount = addons.length;
  const collectedByAddon = new Map();
  let filterInitialized = false;

  const fetchJsonWithTimeout = async (url, ms = 14000) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await proxiedFetch(url, { signal: ctrl.signal });
      if (!r.ok) return null;
      return await r.json();
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const mergeAndApplyIncremental = async (justArrivedSyncAddon = false) => {
    if (myFetchToken !== currentSubFetchToken) return;
    if (sessionId && sessionId !== playbackSessionId) return;

    const all = [];
    for (let i = 0; i < addons.length; i++) {
      const list = collectedByAddon.get(i);
      if (list?.length) all.push(...list);
    }

    const prefLang = getPreferredSubLang();
    const langRe = getPreferredSubLangRegex();

    // Sort first so deduplication preserves the highest-priority (synced / user-installed / hash-matched) source
    all.sort((a, b) => {
      const aMatch = (prefLang === "any" || langRe.test(a._normLang || a.lang || "")) ? 0 : 1;
      const bMatch = (prefLang === "any" || langRe.test(b._normLang || b.lang || "")) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      const aPrio = getSubtitlePriorityRank(a);
      const bPrio = getSubtitlePriorityRank(b);
      if (aPrio !== bPrio) return aPrio - bPrio;
      const aHash = a._hashMatched ? 0 : 1;
      const bHash = b._hashMatched ? 0 : 1;
      if (aHash !== bHash) return aHash - bHash;
      return (a._addonRank || 0) - (b._addonRank || 0);
    });

    const seenUrls = new Set();
    const deduped = [];
    for (const s of all) {
      if (!s.url || seenUrls.has(s.url)) continue;
      seenUrls.add(s.url);
      deduped.push(s);
      if (deduped.length >= 120) break;
    }

    availableSubtitles = deduped;

    if (hasHash && availableSubtitles.some(s => s._hashMatched)) {
      currentSubHasHashMatch = true;
    }

    if (!filterInitialized || activeSubLangFilter === "all") {
      if (prefLang !== "any" && availableSubtitles.some(s => s._normLang === prefLang)) {
        activeSubLangFilter = prefLang;
        filterInitialized = true;
      } else if (!filterInitialized) {
        activeSubLangFilter = "all";
      }
    }

    if (isSubtitlesSheetCurrentlyOpen()) {
      openSubtitlesSheet();
    }

    if (!userTouchedSubtitles && availableSubtitles.length > 0) {
      const autoMode = localStorage.getItem("vanta_auto_subs") || "off";
      const autoEligible = autoMode === "on" || (autoMode === "foreign" && currentStreamAudioIsForeign);
      if (autoEligible && activeSubLabel !== "Off") {
        const prefSub = getPreferredSubLang();
        const subLangRe = getLangRegex(prefSub);
        if (justArrivedSyncAddon && !activeSubIsSynced) {
          const bestSync = availableSubtitles.find(s =>
            getSubtitlePriorityRank(s) === 0 && (prefSub === "any" || subLangRe.test(normalizeLangCode(s.lang || "")))
          );
          if (bestSync && bestSync.url !== activeSubId) {
            await applyExternalSubtitle(bestSync, true, sessionId);
            return;
          }
        }
        if (extras.allowAutoUpgrade && hasHash && !activeSubIsSynced) {
          const bestHash = availableSubtitles.find(s =>
            s._hashMatched && (prefSub === "any" || subLangRe.test(normalizeLangCode(s.lang || "")))
          );
          if (bestHash && bestHash.url !== activeSubId) {
            await applyExternalSubtitle(bestHash, true, sessionId);
            return;
          }
        }
      }
      if (activeSubLabel === "Off") {
        await maybeAutoLoadSubtitles(sessionId);
      }
    }
  };

  await Promise.all(addons.map(async (a, addonIdx) => {
    const primaryUrl = hasExtras
      ? buildStremioSubtitleUrl(a.baseUrl, type, videoId, extras)
      : buildStremioSubtitleUrl(a.baseUrl, type, videoId, null);
    let subs = [];
    let matchedWithExtras = false;
    const timeoutMs = a._isSyncAddon ? 16000 : 10000;
    const d = await fetchJsonWithTimeout(primaryUrl, timeoutMs);
    if (Array.isArray(d?.subtitles) && d.subtitles.length) {
      subs = d.subtitles;
      matchedWithExtras = hasExtras;
    }
    if (!subs.length && hasExtras) {
      const d2 = await fetchJsonWithTimeout(buildStremioSubtitleUrl(a.baseUrl, type, videoId, null), 10000);
      if (Array.isArray(d2?.subtitles)) subs = d2.subtitles;
    }
    if (myFetchToken !== currentSubFetchToken) return;
    if (sessionId && sessionId !== playbackSessionId) return;

    const mapped = subs.filter(s => s && s.url).map((s, idx) => ({
      ...s,
      _source: a.name,
      _addonBaseUrl: a.baseUrl,
      _isFallback: Boolean(a._isFallback),
      _isSyncAddon: Boolean(a._isSyncAddon),
      _normLang: normalizeLangCode(s.lang || ""),
      _hashMatched: Boolean(hasHash && matchedWithExtras),
      _addonRank: idx
    }));
    collectedByAddon.set(addonIdx, mapped);
    currentSubPendingCount = Math.max(0, currentSubPendingCount - 1);
    await mergeAndApplyIncremental(Boolean(a._isSyncAddon && mapped.length > 0));
  }));

  if (myFetchToken === currentSubFetchToken) {
    currentSubPendingCount = 0;
    if (isSubtitlesSheetCurrentlyOpen()) openSubtitlesSheet();
  }
}

function stopSubtitleRaf() {
  if (subtitleRafId !== null) {
    cancelAnimationFrame(subtitleRafId);
    subtitleRafId = null;
  }
}

function startSubtitleRaf() {
  if (subtitleRafId !== null) return;
  if (!parsedSubCues.length || video.paused || video.ended || isNativeSubSurfaceActive() || playerOverlay.classList.contains("hidden")) return;
  const tick = () => {
    subtitleRafId = null;
    if (!parsedSubCues.length || video.paused || video.ended || isNativeSubSurfaceActive() || playerOverlay.classList.contains("hidden")) return;
    updateSubtitleOverlay();
    subtitleRafId = requestAnimationFrame(tick);
  };
  subtitleRafId = requestAnimationFrame(tick);
}

function clearSubtitles() {
  stopSubtitleRaf();
  cleanupPiPSubTrack();
  parsedSubCues = [];
  subtitleOffsetSec = 0;
  if (activeEmbeddedTrack) {
    activeEmbeddedTrack.oncuechange = null;
    activeEmbeddedTrack = null;
  }
  activeSubLabel = "Off";
  activeSubId = "";
  activeSubIsSynced = false;
  lastRenderedSubText = "";
  subWindowMinT = Infinity;
  subWindowMaxT = -Infinity;
  subWindowOffset = NaN;
  subWindowCuesRef = null;
  document.getElementById("subtitleOverlay").classList.add("hidden");
  document.getElementById("subtitleText").textContent = "";
  if (video.textTracks) {
    for (let i = 0; i < video.textTracks.length; i++) video.textTracks[i].mode = "disabled";
  }
}

function cleanCueText(raw) {
  return decodeHtmlEntities((raw || "")
    .replace(/\{\\[^}]+\}/g, "")
    .replace(/<[^>]+>/g, ""))
    .trim();
}

function parseTimestamp(str) {
  const clean = (str || "").trim().replace(",", ".");
  const parts = clean.split(":");
  if (parts.length === 3) return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  if (parts.length === 2) return Number(parts[0]) * 60 + Number(parts[1]);
  return Number(clean) || 0;
}

function parseSrtOrVtt(raw) {
  const cues = [];
  const blocks = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.trim().split("\n");
    const timeIdx = lines.findIndex(l => l.includes("-->"));
    if (timeIdx === -1) continue;
    const [startStr, endStr] = lines[timeIdx].split("-->");
    const text = cleanCueText(lines.slice(timeIdx + 1).join("\n"));
    const start = parseTimestamp(startStr);
    const end = parseTimestamp((endStr || "").trim().split(/\s+/)[0]);
    if (text && Number.isFinite(start) && Number.isFinite(end)) {
      cues.push({ start, end, text });
    }
  }
  return cues;
}

async function applyExternalSubtitle(sub, silent = false, sessionId = null) {
  if (!sub) { clearSubtitles(); return false; }
  const myApplyToken = ++currentSubApplyToken;
  const isSyncedTrack = getSubtitlePriorityRank(sub) === 0;
  const langLabel = getLanguageName(sub.lang || "On");
  let loadingToastTimer = null;

  if (!silent) {
    clearSubtitles();
    if (isSyncedTrack) {
      showToast(`Syncing ${langLabel} subtitles…`, 15000);
    } else {
      loadingToastTimer = setTimeout(() => {
        if (myApplyToken === currentSubApplyToken) {
          showToast(`Loading ${langLabel} subtitles…`, 10000);
        }
      }, 400);
    }
  }

  const ctrl = new AbortController();
  const timeoutMs = isSyncedTrack ? 28000 : 12000;
  const reqTimer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await proxiedFetch(sub.url, { signal: ctrl.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const text = await res.text();
    if (myApplyToken !== currentSubApplyToken) return false;
    if (sessionId && sessionId !== playbackSessionId) return false;
    if (silent && userTouchedSubtitles) return false;
    const cues = parseSrtOrVtt(text);
    if (!cues.length) {
      if (!silent) showToast("Subtitle file was empty or unsupported.");
      return false;
    }
    clearSubtitles();
    parsedSubCues = cues;
    activeSubId = sub.url || sub.id || "";
    activeSubLabel = langLabel;
    activeSubIsSynced = isSyncedTrack;
    if (isNativeSubSurfaceActive()) enableNativePiPSubtitles();
    else {
      updateSubtitleOverlay();
      startSubtitleRaf();
    }
    if (!silent) showToast(isSyncedTrack ? `Loaded synced ${activeSubLabel} subtitles` : `Loaded ${activeSubLabel} subtitles`);
    return true;
  } catch (e) {
    if (myApplyToken !== currentSubApplyToken) return false;
    if (!silent) {
      activeSubLabel = "Off";
      showToast(e?.name === "AbortError"
        ? "Subtitle sync timed out. Try another track from the list."
        : "Couldn't load that subtitle track. Try another one from the list.");
    }
    return false;
  } finally {
    clearTimeout(loadingToastTimer);
    clearTimeout(reqTimer);
  }
}

function applyEmbeddedSubtitle(track) {
  clearSubtitles();
  track.mode = "hidden";
  activeEmbeddedTrack = track;
  activeSubLabel = track.label || getLanguageName(track.language || "Embedded");
  track.oncuechange = () => updateSubtitleOverlay();
  updateSubtitleOverlay();
}

function applyMkvEmbeddedSubtitle(sub, silent = false) {
  clearSubtitles();
  if (!sub?.cues?.length) return;
  parsedSubCues = sub.cues;
  activeSubId = "mkv_" + (sub.id ?? sub.index ?? sub.label ?? "");
  activeSubLabel = sub.label || getLanguageName(sub.lang || sub.language || "Embedded");
  if (isNativeSubSurfaceActive()) enableNativePiPSubtitles();
  else {
    updateSubtitleOverlay();
    startSubtitleRaf();
  }
  if (!silent) showToast(`Loaded ${activeSubLabel} subtitles`);
}

function updateSubtitlePositionForVideoBox() {
  const overlay = document.getElementById("subtitleOverlay");
  if (!overlay) return;
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const cw = playerOverlay.clientWidth || window.innerWidth;
  const ch = playerOverlay.clientHeight || window.innerHeight;
  const isPortrait = ch > cw && !playerOverlay.classList.contains("force-landscape");

  if (!isPortrait || !vw || !vh || video.classList.contains("zoom-fill") || video.classList.contains("zoom-cinema")) {
    overlay.style.bottom = "";
    return;
  }

  const renderedH = Math.min(ch, cw * (vh / vw));
  const letterboxBottom = Math.max(0, (ch - renderedH) / 2);
  const posPref = localStorage.getItem("alder_sub_pos") || "bottom";
  const extraLift = posPref === "raised" ? 42 : 14;
  overlay.style.bottom = `${Math.round(letterboxBottom + extraLift)}px`;
}

function updateSubtitleOverlay() {
  const wrap = subtitleOverlayEl;
  const textEl = subtitleTextEl;
  if (!wrap || !textEl) return;
  if (isNativeSubSurfaceActive()) {
    if (lastRenderedSubText !== "") { lastRenderedSubText = ""; wrap.classList.add("hidden"); }
    return;
  }

  let nextText = "";
  if (activeEmbeddedTrack) {
    const cues = activeEmbeddedTrack.activeCues;
    if (cues && cues.length > 0) {
      nextText = Array.from(cues).map(c => cleanCueText(c.text)).filter(Boolean).join("\n");
    }
  } else if (parsedSubCues.length) {
    const t = video.currentTime;
    if (subWindowCuesRef === parsedSubCues && subWindowOffset === subtitleOffsetSec && t >= subWindowMinT && t <= subWindowMaxT) {
      return;
    }
    const off = subtitleOffsetSec;
    let winMin = -Infinity;
    let winMax = Infinity;
    let firstText = "";
    let multiTexts = null;
    for (let i = 0; i < parsedSubCues.length; i++) {
      const c = parsedSubCues[i];
      const s = c.start + off;
      const e = c.end + off;
      if (t < s) {
        if (s < winMax) winMax = s;
      } else if (t > e) {
        if (e > winMin) winMin = e;
      } else {
        if (s > winMin) winMin = s;
        if (e < winMax) winMax = e;
        const txt = c.text;
        if (txt) {
          if (!firstText) {
            firstText = txt;
          } else if (txt !== firstText) {
            if (!multiTexts) multiTexts = [firstText];
            if (!multiTexts.includes(txt)) multiTexts.push(txt);
          }
        }
      }
    }
    subWindowCuesRef = parsedSubCues;
    subWindowOffset = off;
    subWindowMinT = winMin;
    subWindowMaxT = winMax;
    nextText = multiTexts ? multiTexts.join("\n") : firstText;
  }

  if (nextText === lastRenderedSubText) return;
  lastRenderedSubText = nextText;
  if (nextText) {
    textEl.textContent = nextText;
    wrap.classList.remove("hidden");
  } else {
    wrap.classList.add("hidden");
  }
}

function adjustSubtitleOffset(delta) {
  subtitleOffsetSec = delta === 0 ? 0 : Math.round((subtitleOffsetSec + delta) * 10) / 10;
  const lbl = document.getElementById("subOffsetValue");
  if (lbl) lbl.textContent = `${subtitleOffsetSec >= 0 ? "+" : ""}${subtitleOffsetSec.toFixed(1)}s`;
  if (isNativeSubSurfaceActive()) enableNativePiPSubtitles();
  else updateSubtitleOverlay();
}

function applyOfflineSubtitle(sub, silent = false) {
  clearSubtitles();
  if (!sub?.cues?.length) return;
  parsedSubCues = sub.cues;
  activeSubLabel = sub.lang || "OFF";
  updateSubtitleOverlay();
  startSubtitleRaf();
  if (!silent) showToast(`Loaded offline ${activeSubLabel} subtitles`);
}

function openSubtitlesSheet(opts = null) {
  const body = document.getElementById("sheetBody");
  openSheet("Subtitles", "", resolvePlayerMenuBackOpts(opts));
  body.innerHTML = "";

  if (parsedSubCues.length > 0) {
    const offsetBox = document.createElement("div");
    offsetBox.className = "sub-offset-box";
    offsetBox.style.cssText = "flex-direction:column; align-items:stretch; gap:8px;";
    const formatted = `${subtitleOffsetSec >= 0 ? "+" : ""}${subtitleOffsetSec.toFixed(1)}s`;
    offsetBox.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
        <div class="sub-offset-label">Timing Offset: <strong id="subOffsetValue" style="color:var(--progress);">${formatted}</strong></div>
        <span style="font-size:0.7rem; color:var(--muted);">Earlier ← &nbsp; → Later</span>
      </div>
      <div class="sub-offset-btns" style="justify-content:space-between;">
        <button class="sub-offset-btn" style="flex:1;" onclick="adjustSubtitleOffset(-0.5)">-0.5s</button>
        <button class="sub-offset-btn" style="flex:1;" onclick="adjustSubtitleOffset(-0.2)">-0.2s</button>
        <button class="sub-offset-btn" style="flex:1;" onclick="adjustSubtitleOffset(0)">Reset</button>
        <button class="sub-offset-btn" style="flex:1;" onclick="adjustSubtitleOffset(0.2)">+0.2s</button>
        <button class="sub-offset-btn" style="flex:1;" onclick="adjustSubtitleOffset(0.5)">+0.5s</button>
      </div>
    `;
    body.appendChild(offsetBox);
  }

  const offBtn = document.createElement("button");
  offBtn.className = activeSubLabel === "Off" ? "sheet-option active-stream" : "sheet-option";
  offBtn.innerHTML = `<div class="sheet-option-main">Off</div>${activeSubLabel === "Off" ? `<span class="stream-playing-pill">● Active</span>` : ""}`;
  offBtn.onclick = () => { userTouchedSubtitles = true; clearSubtitles(); closeSheet(); };
  body.appendChild(offBtn);

  if (offlineSubtitles.length) {
    const lblOff = document.createElement("div");
    lblOff.className = "detail-label";
    lblOff.style.marginTop = "10px";
    lblOff.textContent = "Saved Offline Subtitles";
    body.appendChild(lblOff);

    offlineSubtitles.forEach((sub, idx) => {
      const isAct = parsedSubCues === sub.cues;
      const btn = document.createElement("button");
      btn.className = isAct ? "sheet-option active-stream" : "sheet-option";
      btn.innerHTML = `
        <div>
          <div class="sheet-option-main">${escHtml(getLanguageName(sub.lang || "SUB"))} #${idx + 1}</div>
          <div class="sheet-option-sub">${escHtml(sub.source || "Saved offline")} • ${sub.cues?.length || 0} cues</div>
        </div>
        ${isAct ? `<span class="stream-playing-pill">● Active</span>` : ""}
      `;
      btn.onclick = () => { userTouchedSubtitles = true; applyOfflineSubtitle(sub); closeSheet(); };
      body.appendChild(btn);
    });
  }

  const mkvSubs = Array.isArray(activeMkvPlayer?.subtitles) ? activeMkvPlayer.subtitles : [];
  if (mkvSubs.length) {
    const lblMkv = document.createElement("div");
    lblMkv.className = "detail-label";
    lblMkv.style.marginTop = "10px";
    lblMkv.textContent = "Embedded in MKV";
    body.appendChild(lblMkv);

    mkvSubs.forEach((sub, idx) => {
      const sid = "mkv_" + (sub.id ?? sub.index ?? sub.label ?? "");
      const isAct = activeSubId === sid;
      const btn = document.createElement("button");
      btn.className = isAct ? "sheet-option active-stream" : "sheet-option";
      btn.innerHTML = `
        <div>
          <div class="sheet-option-main">${escHtml(sub.label || getLanguageName(sub.lang || sub.language || `Track ${idx + 1}`))}</div>
          <div class="sheet-option-sub">Embedded • ${sub.cues?.length || 0} cues</div>
        </div>
        ${isAct ? `<span class="stream-playing-pill">● Active</span>` : ""}
      `;
      btn.onclick = () => { userTouchedSubtitles = true; applyMkvEmbeddedSubtitle(sub); closeSheet(); };
      body.appendChild(btn);
    });
  }

  if (video.textTracks && video.textTracks.length > 0) {
    const lbl = document.createElement("div");
    lbl.className = "detail-label";
    lbl.style.marginTop = "10px";
    lbl.textContent = "Embedded in Stream";
    body.appendChild(lbl);

    for (let i = 0; i < video.textTracks.length; i++) {
      const tr = video.textTracks[i];
      const isAct = activeEmbeddedTrack === tr;
      const btn = document.createElement("button");
      btn.className = isAct ? "sheet-option active-stream" : "sheet-option";
      btn.innerHTML = `<div class="sheet-option-main">${escHtml(tr.label || getLanguageName(tr.language || "Subtitle " + (i + 1)))}</div>${isAct ? `<span class="stream-playing-pill">● Active</span>` : ""}`;
      btn.onclick = () => { userTouchedSubtitles = true; applyEmbeddedSubtitle(tr); closeSheet(); };
      body.appendChild(btn);
    }
  }

  if (availableSubtitles.length || currentSubPendingCount > 0) {
    const lbl2 = document.createElement("div");
    lbl2.className = "detail-label";
    lbl2.style.marginTop = "10px";
    lbl2.textContent = currentSubPendingCount > 0
      ? `Online Subtitles (checking ${currentSubPendingCount} more…)`
      : "Online Subtitles";
    body.appendChild(lbl2);
  }
  if (availableSubtitles.length) {

    // Group language filter pills (Preferred language first, then other languages present)
    const prefSub = getPreferredSubLang();
    const langCodes = [];
    const seenLangs = new Set();
    availableSubtitles.forEach(s => {
      const code = s._normLang || normalizeLangCode(s.lang || "");
      if (!seenLangs.has(code)) { seenLangs.add(code); langCodes.push(code); }
    });
    langCodes.sort((a, b) => {
      if (a === prefSub) return -1;
      if (b === prefSub) return 1;
      return getLanguageName(a).localeCompare(getLanguageName(b));
    });

    const listWrap = document.createElement("div");

    const renderFilteredSubs = () => {
      listWrap.innerHTML = "";
      const filtered = activeSubLangFilter === "all"
        ? availableSubtitles
        : availableSubtitles.filter(s => (s._normLang || normalizeLangCode(s.lang || "")) === activeSubLangFilter);
      const perLangIdx = {};
      filtered.slice(0, 40).forEach(sub => {
        const code = sub._normLang || normalizeLangCode(sub.lang || "");
        perLangIdx[code] = (perLangIdx[code] || 0) + 1;
        const badges = detectSubtitleBadges(sub);
        const isAct = activeSubId && activeSubId === (sub.url || sub.id);
        const btn = document.createElement("button");
        btn.className = isAct ? "sheet-option active-stream" : "sheet-option";
        btn.innerHTML = `
          <div>
            <div class="sheet-option-main">${escHtml(getLanguageName(code))} #${perLangIdx[code]}${badges.map(b => `<span class="sub-tag-badge">${escHtml(b)}</span>`).join("")}</div>
            <div class="sheet-option-sub">${escHtml(sub._source || "Online")}</div>
          </div>
          ${isAct ? `<span class="stream-playing-pill">● Active</span>` : ""}
        `;
        btn.onclick = () => { userTouchedSubtitles = true; applyExternalSubtitle(sub); closeSheet(); };
        listWrap.appendChild(btn);
      });
    };

    if (langCodes.length > 1) {
      const pillBar = document.createElement("div");
      pillBar.className = "filter-row";
      pillBar.style.cssText = "padding:0 0 10px; gap:7px;";
      const pillChoices = ["all", ...langCodes];
      pillChoices.forEach(code => {
        const p = document.createElement("button");
        p.className = `pill-tab ${activeSubLangFilter === code ? "active" : ""}`;
        p.style.cssText = "padding:6px 12px; font-size:0.78rem;";
        p.textContent = code === "all" ? `All (${availableSubtitles.length})` : getLanguageName(code);
        p.onclick = () => {
          activeSubLangFilter = code;
          pillBar.querySelectorAll(".pill-tab").forEach(x => x.classList.remove("active"));
          p.classList.add("active");
          renderFilteredSubs();
        };
        pillBar.appendChild(p);
      });
      body.appendChild(pillBar);
    }

    body.appendChild(listWrap);
    renderFilteredSubs();
  }
}

// --- Video Events, Black-Screen Detection & Watch Progress Sync ---
video.addEventListener("loadedmetadata", () => {
  updateSubtitlePositionForVideoBox();
  if (video.textTracks) {
    for (let i = 0; i < video.textTracks.length; i++) {
      if (video.textTracks[i] !== activeEmbeddedTrack) video.textTracks[i].mode = "disabled";
    }
  }
  if (!activeMkvPlayer && (playContext?.isLive || playContext?.isOffline)) {
    enforceSingleNativeAudioTrack();
  }
  if (!activeMkvPlayer && !playContext?.isLive && !playContext?.isOffline) {
    const nativeAudioRes = autoSelectNativeAudioTrack();
    if (nativeAudioRes.mismatch && !manualStreamMode && !currentStreamIgnoreLang && getPreferredAudioLang() !== "any") {
      if (!langMismatchCandidate && currentPlayingStream) langMismatchCandidate = currentPlayingStream;
      langMismatchAttempts++;
      if (langMismatchAttempts < MAX_LANG_MISMATCH_ATTEMPTS && (streamIdx + 1) < autoPlayStreams.length) {
        clearWatchdogs();
        video.pause();
        setLoaderStatus("Loading...");
        tryNextStream();
        return;
      } else if (langMismatchCandidate) {
        currentStreamAudioIsForeign = true;
        notifyLanguageFallbackIfNeeded(true);
      }
    }
  }
  if (!activeMkvPlayer && !manualStreamMode && !playContext?.isOffline && !playContext?.isLive) {
    const expectedMinDur = Math.max(MIN_VALID_DURATION_SEC, (resumeSeconds > 300 ? Math.min(600, resumeSeconds * 0.5) : 0));
    if (Number.isFinite(video.duration) && video.duration > 0 && video.duration < expectedMinDur) {
      console.warn(`[Vanta] Skipping short native sample/trailer clip (dur=${Math.round(video.duration)}s vs expected>=${Math.round(expectedMinDur)}s)`);
      clearWatchdogs();
      video.pause();
      setLoaderStatus("Loading...");
      tryNextStream();
      return;
    }
  }
  if (!activeMkvPlayer && !playContext?.isLive) {
    if (resumeSeconds > 0 && video.currentTime < 2) {
      pendingResumeSeconds = resumeSeconds;
      video.currentTime = resumeSeconds;
      resumeSeconds = 0;
    } else if (keepPausedOnSwitch && video.readyState < 2 && video.currentTime === 0) {
      video.currentTime = 0.01;
    }
  }
});

function checkPartyDurationMismatch() {
  if (!partyRoom || partyIsHost || !partyLastState || !playContext || playContext.isLive || playContext.isOffline) return;
  if (partyLastState.videoId !== playContext.videoId) return;
  const hostDur = Number(partyLastState.duration || 0);
  const localDur = Number.isFinite(video.duration) ? video.duration : 0;
  if (hostDur < 60 || localDur < 60) return;
  if (Math.abs(localDur - hostDur) <= 15) return;
  const warnKey = `${playContext.videoId}|${currentPlayingStream?.url || ""}`;
  if (partyDurationWarnedKey === warnKey) return;
  partyDurationWarnedKey = warnKey;
  showToast(`Different video cut (${formatTime(localDur)} vs host ${formatTime(hostDur)}) — tap Next Stream to match`, 4500);
}

function revealPlayingVideo() {
  if (playContext?.sessionId && playContext.sessionId !== playbackSessionId) return;
  if (resumeSeconds > 0 && video.currentTime < 2 && !playContext?.isLive) {
    pendingResumeSeconds = resumeSeconds;
    video.currentTime = resumeSeconds;
    resumeSeconds = 0;
    return;
  }
  if (!playContext?.isLive && (video.seeking || (!activeMkvPlayer && pendingResumeSeconds > 2 && video.currentTime < 2))) {
    return;
  }
  sessionHadPlayableStream = true;
  clearTimeout(watchdog);
  clearTimeout(watchdogNoticeTimer);
  watchdog = null;
  watchdogNoticeTimer = null;
  if (video.currentTime > 2) {
    pendingResumeSeconds = 0;
  }
  if (partyRoom && !partyIsHost && partyLastState && !partyLastState.loading && !partyLastState.paused) {
    hidePartySyncOverlay(true);
  }
  const commitReveal = () => {
    cancelPendingFrameReveal();
    if (playContext?.sessionId && playContext.sessionId !== playbackSessionId) return;
    if (!playerOverlay.classList.contains("is-playing")) {
      playerOverlay.classList.add("is-playing");
      updatePlayPauseIcon();
      if (!activeMkvPlayer) detectForeignAudioAndMaybeAutoSubs();
      syncHudScrubberNow();
      if (video.paused) {
        playerOverlay.classList.remove("hud-hidden");
        clearTimeout(hudTimer);
      } else {
        scheduleHudHide();
      }
    }
    updateSubtitlePositionForVideoBox();
  };
  if (!playerOverlay.classList.contains("is-playing")) {
    if (activeMkvPlayer && !video.paused && typeof video.requestVideoFrameCallback === "function") {
      if (pendingFrameRevealId === null && !pendingFrameRevealTimer) {
        const revealAttempt = streamAttemptId;
        const revealSession = playbackSessionId;
        pendingFrameRevealId = video.requestVideoFrameCallback(() => {
          if (revealAttempt !== streamAttemptId || revealSession !== playbackSessionId) return;
          commitReveal();
        });
        pendingFrameRevealTimer = setTimeout(() => {
          if (revealAttempt !== streamAttemptId || revealSession !== playbackSessionId) return;
          commitReveal();
        }, 250);
      }
    } else {
      commitReveal();
    }
  } else {
    updateSubtitlePositionForVideoBox();
  }
  if (playContext && !playContext.isOffline) {
    if (currentPlayingStream && !playContext.isLive) {
      saveCachedStream(playContext.videoId, currentPlayingStream);
      if (playContext.type === "series") {
        const sId = playContext.item?._id || playContext.item?.id || playContext.videoId.split(":")[0];
        saveSeriesSignature(sId, currentPlayingStream);
      }
    }
    updateMediaSession(
      playContext.title,
      playContext.type === "series" ? (playContext.item?.name || "Vanta") : "Vanta",
      playContext.item?.poster || playContext.item?.background || ""
    );
    updateMediaSessionPosition();
  }
  checkPartyDurationMismatch();
}

video.addEventListener("canplay", () => {
  if (playContext?.sessionId && playContext.sessionId !== playbackSessionId) return;
  if (!activeMkvPlayer) enforceSingleNativeAudioTrack();
  if (!activeMkvPlayer && !manualStreamMode && !playContext?.isOffline && !playContext?.isLive && Number.isFinite(video.duration) && video.duration > 0 && video.duration < MIN_VALID_DURATION_SEC) return;
  revealPlayingVideo();
});

video.addEventListener("playing", () => {
  playbackStarted = true;
  if (playContext?.isLive) allLiveStreamsFailed = false;
  revealPlayingVideo();
  updateFloatingCTAs();
  if (playContext?.isOffline) return;
  clearTimeout(videoCheckTimer);

  // Live TV: startup-only dropped/frozen frame check with one silent pause/play decoder rescue
  if (playContext?.isLive) {
    if (liveQualityCheckedAttempt === streamAttemptId) return;
    liveQualityCheckedAttempt = streamAttemptId;
    const startAttempt = streamAttemptId;
    const startSession = playbackSessionId;
    const q0 = typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
    const baseDropped = q0 ? q0.droppedVideoFrames : 0;
    const baseTotal = q0 ? q0.totalVideoFrames : 0;
    const baseTime = video.currentTime || 0;
    videoCheckTimer = setTimeout(() => {
      if (startAttempt !== streamAttemptId || startSession !== playbackSessionId) return;
      if (!playContext?.isLive || video.paused || video.readyState < 2) return;
      const q1 = typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
      const dDropped = q1 ? Math.max(0, q1.droppedVideoFrames - baseDropped) : 0;
      const dTotal = q1 ? Math.max(0, q1.totalVideoFrames - baseTotal) : 0;
      const dt = (video.currentTime || 0) - baseTime;
      const mostlyDropped = dTotal >= 20 && (dDropped / dTotal) >= 0.95;
      const framesFrozen = dt >= 2.5 && dTotal === 0 && video.videoWidth > 0;
      const blackVideo = video.videoWidth === 0 && dTotal === 0;
      if (!mostlyDropped && !framesFrozen && !blackVideo) return;

      const failOrSkip = (dropN, totalN) => {
        console.warn(`[Vanta] Live stream video broken (drop=${dropN}/${totalN}, w=${video.videoWidth}) — ${manualStreamMode ? "manual mode" : "skipping"}`);
        if (manualStreamMode) {
          showToast("Live video isn't decoding in Safari — try Next Stream or External Player.", 3800);
          return;
        }
        video.pause();
        setLoaderStatus("Loading...");
        tryNextStream();
      };

      if (liveDecoderRescuedAttempt !== startAttempt) {
        liveDecoderRescuedAttempt = startAttempt;
        console.warn(`[Vanta] Live decoder stalled/dropped (drop=${dDropped}/${dTotal}, w=${video.videoWidth}) — trying silent pause/play rescue`);
        const rBaseDropped = q1 ? q1.droppedVideoFrames : 0;
        const rBaseTotal = q1 ? q1.totalVideoFrames : 0;
        const rBaseTime = video.currentTime || 0;
        video.pause();
        setTimeout(() => {
          if (startAttempt !== streamAttemptId || startSession !== playbackSessionId || !playContext?.isLive) return;
          video.play().catch(() => {});
          videoCheckTimer = setTimeout(() => {
            if (startAttempt !== streamAttemptId || startSession !== playbackSessionId) return;
            if (!playContext?.isLive || video.paused || video.readyState < 2) return;
            const q2 = typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
            const dDrop2 = q2 ? Math.max(0, q2.droppedVideoFrames - rBaseDropped) : 0;
            const dTot2 = q2 ? Math.max(0, q2.totalVideoFrames - rBaseTotal) : 0;
            const dt2 = (video.currentTime || 0) - rBaseTime;
            const stillDropped = dTot2 >= 15 && (dDrop2 / dTot2) >= 0.95;
            const stillFrozen = dt2 >= 2.0 && dTot2 === 0;
            const stillBlack = video.videoWidth === 0 && dTot2 === 0;
            if (stillDropped || stillFrozen || stillBlack) {
              failOrSkip(dDrop2, dTot2);
            }
          }, 3500);
        }, 120);
        return;
      }

      failOrSkip(dDropped, dTotal);
    }, 4500);
    return;
  }

  // VOD: auto-skip audio-only black-screen streams (unsupported video codec like hev1/AV1/DV)
  videoCheckTimer = setTimeout(() => {
    if (video.paused || video.readyState < 2) return;
    // Note: iOS Safari ManagedMediaSource reports totalVideoFrames === 0 even while rendering normally,
    // so rely on videoWidth === 0 to avoid false-positive stream skips.
    if (video.videoWidth === 0) {
      console.warn("[Vanta] Black screen (videoWidth=0) on:", currentPlayingStream?._container, currentPlayingStream?._filename || currentPlayingStream?.name);
      if (manualStreamMode) {
        showToast("Video format isn't supported (audio only) — try another stream or External Player.", 3800);
        return;
      }
      markDecoderRejectedStream(currentPlayingStream);
      video.pause();
      setLoaderStatus("Loading...");
      tryNextStream();
    }
  }, 4000);
});

video.addEventListener("play", () => { keepPausedOnSwitch = false; cancelAutoNext(); updatePlayPauseIcon(); updateMediaSessionPosition(); scheduleHudHide(); startSubtitleRaf(); });
video.addEventListener("seeked", () => { seekGuardUntil = 0; syncHudScrubberNow(); updateSubtitleOverlay(); if (playContext?.isLive) updateLiveBadgeState(); if (!playerOverlay.classList.contains("is-playing") && video.readyState >= 2) revealPlayingVideo(); });
video.addEventListener("pause", () => {
  stopSubtitleRaf();
  updatePlayPauseIcon();
  if (playContext?.isLive) updateLiveBadgeState();
  playerOverlay.classList.remove("hud-hidden");
  syncHudScrubberNow();
  clearTimeout(hudTimer);
  if (playContext?.isOffline) {
    saveOfflineProgress(playContext.videoId, video.currentTime, video.duration);
  } else {
    syncProgressToStremio(true);
  }
});

video.addEventListener("ended", () => {
  stopSubtitleRaf();
  updateFloatingCTAs();
  playerOverlay.classList.remove("hud-hidden");
  clearTimeout(hudTimer);
  if (playContext?.isOffline) {
    clearOfflineProgress(playContext.videoId);
    if (nextEpisodeObj?.isOffline) startAutoNextCountdown();
  } else {
    if (playContext?.type === "series" && playContext.videoId) {
      const sId = playContext.item?._id || playContext.item?.id || playContext.videoId.split(":")[0];
      markEpisodeWatchedLocally(sId, playContext.videoId);
    }
    syncProgressToStremio(true);
    startAutoNextCountdown();
  }
});

video.addEventListener("timeupdate", () => {
  if (!playerOverlay.classList.contains("is-playing") && video.currentTime > 0.1) {
    revealPlayingVideo();
  }
  updateSubtitleOverlay();
  updateFloatingCTAs();
  if (!playerOverlay.classList.contains("hud-hidden")) {
    syncHudScrubberNow();
    if (playContext?.isLive) updateLiveBadgeState();
  }
  const now = Date.now();
  if (playContext?.isOffline) {
    if (now - lastOfflineSaveMs > 5000 && video.currentTime > 5) {
      lastOfflineSaveMs = now;
      saveOfflineProgress(playContext.videoId, video.currentTime, video.duration);
    }
  } else if (now - lastSyncMs > 15000 && video.currentTime > 5) {
    syncProgressToStremio(false);
  }
});

video.addEventListener("error", () => {
  if (playContext?.sessionId && playContext.sessionId !== playbackSessionId) return;
  if (!video.getAttribute("src") && !video.querySelector("source")) return;
  const errCode = video.error?.code;
  const errMsg = video.error?.message || "";
  const wasMkv = Boolean(activeMkvPlayer);
  const errSec = Number.isFinite(video.currentTime) && video.currentTime > 1 ? Math.floor(video.currentTime) : 0;
  console.error("[Vanta Video Error]", { code: errCode, message: errMsg, container: currentPlayingStream?._container, addon: currentPlayingStream?._addon || "", live: Boolean(playContext?.isLive), isMkv: wasMkv, offline: Boolean(playContext?.isOffline), t: errSec });
  clearWatchdogs();
  clearTimeout(videoCheckTimer);

  if (wasMkv) destroyMkvPlayer();
  if (playContext?.isOffline) {
    playerOverlay.classList.remove("is-playing");
    if (wasMkv && errCode === 3 && playContext.offlineRecord) {
      clearOfflineProgress(playContext.videoId);
      const rec = playContext.offlineRecord;
      openSheet("Playback Decode Error", "");
      const body = document.getElementById("sheetBody");
      body.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 14px;">This video hit a playback error at ${formatTime(errSec)}. Saved resume progress was cleared so you won't get stuck.</p>`;
      if (errSec > 20) {
        const backSec = Math.max(0, errSec - 15);
        const backBtn = document.createElement("button");
        backBtn.className = "btn-primary";
        backBtn.style.cssText = "width:100%; margin-bottom:10px;";
        backBtn.textContent = `Resume 15s Earlier (${formatTime(backSec)})`;
        backBtn.onclick = () => { closeSheet(); playOfflineDownload(rec, { resumeOverrideSec: backSec }); };
        body.appendChild(backBtn);
      }
      const restartBtn = document.createElement("button");
      restartBtn.className = errSec > 20 ? "btn-secondary" : "btn-primary";
      restartBtn.style.cssText = "width:100%; margin-bottom:10px;";
      restartBtn.textContent = "Restart from 0:00";
      restartBtn.onclick = () => { closeSheet(); playOfflineDownload(rec, { resumeOverrideSec: 0 }); };
      body.appendChild(restartBtn);
      const closeBtn = document.createElement("button");
      closeBtn.className = "btn-secondary";
      closeBtn.style.width = "100%";
      closeBtn.textContent = "Close Player";
      closeBtn.onclick = () => { closeSheet(); closePlayer(); };
      body.appendChild(closeBtn);
      return;
    }
    setLoaderStatus(errCode === 3
      ? "This offline video couldn't be played here (unsupported video format)."
      : `Could not play this offline file (code ${errCode || "?"}).`);
    return;
  }
  if (playContext?.isLive && !wasMkv && errCode === 4 && currentPlayingStream && !currentPlayingStream._retriedViaLiveProxy) {
    const proxiedLiveUrl = getLiveStreamProxyUrl(currentPlayingStream);
    if (proxiedLiveUrl) {
      currentPlayingStream._retriedViaLiveProxy = true;
      currentPlayingStream._useLiveProxy = true;
      console.warn("[Vanta] Live stream failed natively (code 4) — retrying via HLS proxy:", currentPlayingStream._addon || "");
      playSpecificStream(currentPlayingStream, "Loading...", !manualStreamMode);
      return;
    }
  }
  if (!playContext?.isLive && !wasMkv && errCode === 4 && errSec === 0 && currentPlayingStream && currentPlayingStream._container === "STREAM" && !currentPlayingStream._retriedAsMkv && isMkvWasmSupported()) {
    currentPlayingStream._retriedAsMkv = true;
    console.warn("[Vanta] Unmarked STREAM failed natively (code 4) — retrying in MKV engine:", currentPlayingStream._addon || "");
    playSpecificStream({ ...currentPlayingStream, _isConfirmedMkv: true }, "Loading...", !manualStreamMode, { keepPaused: keepPausedOnSwitch });
    return;
  }
  if (!playContext?.isLive && wasMkv && errCode === 3 && currentPlayingStream && errSec > 10 && playerOverlay.classList.contains("is-playing")) {
    const nowMs = Date.now();
    const prevRec = playContext.mkvDecodeRecovery || null;
    const canRecover = !prevRec || prevRec.url !== currentPlayingStream.url || ((nowMs - prevRec.atMs) > 30000 && Math.abs(errSec - prevRec.sec) > 10);
    if (canRecover) {
      playContext.mkvDecodeRecovery = { url: currentPlayingStream.url, sec: errSec, atMs: nowMs };
      resumeSeconds = errSec;
      console.warn(`[Vanta] Online MKV decode error at ${formatTime(errSec)}; auto-recovering stream...`);
      showToast("Recovering playback...", 2000);
      playSpecificStream(currentPlayingStream, "Recovering playback...", !manualStreamMode);
      return;
    }
  }
  if (manualStreamMode) {
    playerOverlay.classList.remove("is-playing");
    setLoaderStatus("This stream couldn't play here. Try another stream or Open in External Player.");
    return;
  }
  if (!playContext?.isLive && errCode === 3 && currentPlayingStream) {
    markDecoderRejectedStream(currentPlayingStream);
  }
  setLoaderStatus("Loading...");
  tryNextStream();
});

async function syncProgressToStremio(force) {
  if (!playContext || playContext.isOffline || playContext.isLive || !video.duration || isNaN(video.duration) || video.duration < MIN_VALID_DURATION_SEC) return;
  if (!authKey && !navigator.onLine) return;
  if (!playerOverlay.classList.contains("is-playing")) return;
  if (!force && video.currentTime < 5) return;

  const id = playContext.item._id || playContext.item.id;
  const existing = libraryMap[id];
  if (video.currentTime < 5 && (existing?.state?.timeOffset || 0) > 5000 && !video.ended) return;

  lastSyncMs = Date.now();
  const nowIso = new Date().toISOString();
  const rawOffsetMs = Math.floor(video.currentTime * 1000);
  const durationMs = Math.floor(video.duration * 1000);
  let saveVideoId = playContext.videoId;
  let saveOffsetMs = rawOffsetMs;
  const pctWatched = durationMs > 0 ? (rawOffsetMs / durationMs) : 0;
  const isFinishedMovie = playContext.type === "movie" && (pctWatched >= 0.7 || video.ended);
  const isFinishedEp = playContext.type === "series" && durationMs > 0 && (pctWatched >= 0.85 || video.ended);
  let nextWatchedStr = existing?.state?.watched || "";

  if (isFinishedMovie && (pctWatched >= 0.9 || video.ended)) {
    saveOffsetMs = 0;
  }

  if (isFinishedEp) {
    markEpisodeWatchedLocally(id, playContext.videoId);
    if (nextEpisodeObj) {
      saveVideoId = nextEpisodeObj.id || `${id}:${nextEpisodeObj.season}:${nextEpisodeObj.episode}`;
      saveOffsetMs = 1000; // Keep series in Continue Watching queued at the start of the next episode
    } else {
      saveOffsetMs = 0;
    }
    const vidsForBitfield = activeSeriesVideos.length
      ? activeSeriesVideos
      : (currentDetailMeta && currentDetailMeta._id === id && Array.isArray(currentDetailMeta.videos) ? currentDetailMeta.videos : []);
    if (vidsForBitfield.length) {
      try {
        const merged = new Set(getLocalWatchedEpisodes(id));
        if (existing?.state?.watched) {
          const prevDecoded = await decodeStremioWatchedBitfield(existing.state.watched, id, vidsForBitfield);
          prevDecoded.forEach(epId => merged.add(epId));
        }
        merged.add(playContext.videoId);
        const encoded = await encodeStremioWatchedBitfield(merged, id, vidsForBitfield);
        if (encoded) nextWatchedStr = encoded;
      } catch (e) {}
    }
  }

  const inLib = isInLibrary(existing);
  const isInProgressCw = saveOffsetMs > 0 && durationMs > 0 && (saveOffsetMs / durationMs) < (playContext.type === "series" ? 0.85 : 0.7);
  const movieWatchedPatch = isFinishedMovie
    ? { flaggedWatched: 1, timesWatched: Math.max(1, Number(existing?.state?.timesWatched || 0)) }
    : (isInProgressCw ? { flaggedWatched: 0 } : {});
  const updatedItem = {
    _id: id, name: playContext.item.name, type: playContext.type,
    poster: playContext.item.poster || "", posterShape: "poster", background: playContext.item.background || "",
    removed: !inLib,
    temp: !inLib,
    _ctime: existing?._ctime || nowIso, _mtime: nowIso,
    state: {
      ...(existing?.state || {}),
      ...movieWatchedPatch,
      ...(nextWatchedStr ? { watched: nextWatchedStr } : {}),
      lastWatched: nowIso, timeOffset: saveOffsetMs, duration: durationMs,
      timeWatched: Math.max(existing?.state?.timeWatched || 0, rawOffsetMs),
      overallTimeWatched: Math.max(existing?.state?.overallTimeWatched || 0, rawOffsetMs),
      video_id: saveVideoId
    }
  };
  libraryMap[id] = updatedItem;
  if (!authKey) {
    saveLocalLibraryMap();
    renderContinueWatchingFromLibrary();
    return;
  }
  if (!navigator.onLine) return;
  try {
    await stremioPost("datastorePut", { authKey, collection: "libraryItem", changes: [updatedItem] });
  } catch (e) {}
}

video.addEventListener("webkitpresentationmodechanged", () => {
  handlePiPStateChange(video.webkitPresentationMode === "picture-in-picture");
});
video.addEventListener("webkitendfullscreen", () => {
  if (!isNativeSubSurfaceActive()) disableNativePiPSubtitles();
});
video.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", () => {
  handleAirPlayStateChange(Boolean(video.webkitCurrentPlaybackTargetIsWireless));
});
video.addEventListener("enterpictureinpicture", () => handlePiPStateChange(true));
video.addEventListener("leavepictureinpicture", () => handlePiPStateChange(false));

async function closePlayer() {
  playbackSessionId++;
  streamAttemptId++;
  playbackStarted = false;
  keepPausedOnSwitch = false;
  pendingResumeSeconds = 0;
  hidePartySyncOverlay(true);
  if (streamFetchAbortController) {
    try { streamFetchAbortController.abort(); } catch (e) {}
    streamFetchAbortController = null;
  }
  stopTelemetryLoop();
  stopSubtitleRaf();
  stopNativeStallWatchdog();
  clearWatchdogs();
  clearTimeout(videoCheckTimer);
  clearTimeout(hudTimer);
  if (isInPiP) {
    try {
      if (typeof video.webkitSetPresentationMode === "function") video.webkitSetPresentationMode("inline");
      else if (document.pictureInPictureElement) await document.exitPictureInPicture();
    } catch (e) {}
    handlePiPStateChange(false);
  }
  const closingCtx = playContext;
  if (closingCtx?.isOffline && !video.ended) {
    saveOfflineProgress(closingCtx.videoId, video.currentTime, video.duration);
  }
  if (partyRoom && !partyIsHost && closingCtx?.videoId) {
    partyDismissedVideoId = closingCtx.videoId;
  }
  if (partyRoom && partyIsHost && closingCtx && !closingCtx.isLive && !closingCtx.isOffline && closingCtx.videoId) {
    partyLastHostMedia = {
      item: closingCtx.item,
      type: closingCtx.type,
      videoId: closingCtx.videoId,
      title: closingCtx.title,
      time: Math.floor(Number.isFinite(video.currentTime) ? video.currentTime : 0),
      backdrop: closingCtx.item?.background || closingCtx.item?.poster || ""
    };
  }
  const syncPromise = syncProgressToStremio(true);
  playContext = null;
  currentPlayingStream = null;
  isAirPlaying = false;
  document.getElementById("airplayBtn")?.classList.remove("pip-active");
  await destroyMkvPlayer();
  video.pause();
  video.playbackRate = 1;
  clearVideoSourcesOnly(video);
  video.removeAttribute("src");
  video.load();
  clearSubtitles();
  hideFloatingCTAs();
  resetPlayerScrubberUI();
  if (closingCtx?.objectUrl) URL.revokeObjectURL(closingCtx.objectUrl);
  playerOverlay.classList.add("hidden");
  playerOverlay.classList.remove("is-playing", "hud-hidden");
  if (partyRoom) {
    partyReadyVideoId = "";
    partyStagedStart = false;
    publishPartySelfProfile(false);
    if (partyIsHost) broadcastPartyIdle();
  }
  syncBodyScrollLock();
  closeSheet();
  await syncPromise;
  if (closingCtx?.isOffline && activeTab === "downloads") renderDownloadsTab();
  if (!closingCtx?.isOffline && !closingCtx?.isLive) {
    renderContinueWatchingFromLibrary();
    if (navigator.onLine && authKey) refreshLibraryAndCWOnly();
  }
}

// --- Watch Party (Serverless WebRTC via Trystero) ---
const PARTY_APP_ID = "vantaapp.pages.dev/watch-party-v1";
const PARTY_DRIFT_SEC = 1.8;
const PARTY_RATE_DRIFT_SEC = 1.0;
const PARTY_HARD_SEEK_SEC = 5.0;
const PARTY_DISCONNECT_GRACE_MS = 60000;
let trysteroMod = null;
let trysteroLoadPromise = null;
const PARTY_NAME_KEY = "vanta_party_name";
const PARTY_DEVICE_ID_KEY = "vanta_party_device_id";
let partyRoom = null;
let partyState = null;
let partyPingState = null;
let partyChatState = null;
let partyLastChatId = "";
let partyActivePeers = new Set();
let partyDisconnectedPeers = new Map();
let partySendHello = null;
let partyCode = "";
let partyIsHost = false;
let partyHostEpoch = 0;
let partyAllowGuestControls = false;
let partySelfId = "";
let partyPeerCount = 0;
let partyPeerNames = new Map();
let partyJoinToastTimers = new Map();
let partyHeartbeatTimer = null;
let partyLastHeartbeatTime = null;
let partyApplyingRemote = false;
let partyLastState = null;
let partyLastAppliedSeq = 0;
let partyDismissedVideoId = "";
let partyLastHostMedia = null;
let partyRemoteUnlockTimer = null;
let partySuppressBroadcastUntil = 0;
let partyDriftResetTimer = null;
let partyFgResumeTimer = null;
let friendFgReconnectTimer = null;
let lastAppHiddenAt = 0;
let partyReadyVideoId = "";
let partyStagedStart = false;
let partyJoinedAt = 0;
let partyPeerSyncTimer = null;
let partySuppressJoinToastsUntil = 0;
let partyRecentPeerNames = new Map();
let partyDurationWarnedKey = "";
let partyLastAutoReconnectAt = 0;
let partyReconnectingRoom = false;
let partyLastPeerSeenAt = 0;
let partyLeaving = false;
let partySeekBroadcastTimer = null;
let partyDeferredSeekState = null;
let partyLocalSeekUntil = 0;
const partyPendingFriendReqs = new Map();

function markPartyLocalSeek(windowMs = 2500) {
  if (!partyRoom || (!partyIsHost && !partyAllowGuestControls)) return;
  partySuppressBroadcastUntil = 0;
  partyLocalSeekUntil = Date.now() + windowMs;
}

function extractTrysteroPeerId(p) {
  if (!p) return "";
  if (typeof p === "string") return p;
  if (typeof p === "object") return String(p.userId || p.peerId || p.id || "");
  return String(p);
}

function getPartyDisplayName() {
  try {
    return (localStorage.getItem(PARTY_NAME_KEY) || "").trim().slice(0, 24);
  } catch (e) { return ""; }
}

function getPartyDeviceId() {
  try {
    let id = localStorage.getItem(PARTY_DEVICE_ID_KEY);
    if (!id) {
      id = "d_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
      localStorage.setItem(PARTY_DEVICE_ID_KEY, id);
    }
    return id;
  } catch (e) {
    return "d_mem_" + Math.random().toString(36).slice(2, 10);
  }
}

function resetPartyPlaybackRate() {
  if (partyDriftResetTimer) { clearTimeout(partyDriftResetTimer); partyDriftResetTimer = null; }
  if (video && (video.playbackRate === 1.06 || video.playbackRate === 0.94)) {
    video.playbackRate = 1;
  }
}

function clearDisconnectedPartyPeer(peerId = "", deviceId = "", isHostFlag = false) {
  let cleared = false;
  for (const [k, entry] of Array.from(partyDisconnectedPeers.entries())) {
    const matchId = Boolean(peerId && k === peerId);
    const matchDev = Boolean(deviceId && entry.deviceId && entry.deviceId === deviceId);
    const matchHost = Boolean(isHostFlag && entry.isHost);
    if (matchId || matchDev || matchHost) {
      if (entry.timer) clearTimeout(entry.timer);
      partyDisconnectedPeers.delete(k);
      cleared = true;
    }
  }
  return cleared;
}

function clearAllDisconnectedPartyPeers() {
  for (const entry of partyDisconnectedPeers.values()) {
    if (entry?.timer) clearTimeout(entry.timer);
  }
  partyDisconnectedPeers.clear();
}

const partyIntentionallyLeftPeers = new Map();
let partyFriendReqState = null;
let partyKickState = null;
let partyLastFriendReqId = "";
let partyLastKickId = "";

function markPeerIntentionallyLeft(peerId, deviceId = "") {
  const now = Date.now();
  if (peerId) partyIntentionallyLeftPeers.set(peerId, now);
  if (deviceId) partyIntentionallyLeftPeers.set(`dev:${deviceId}`, now);
  for (const [k, t] of Array.from(partyIntentionallyLeftPeers.entries())) {
    if (now - t > 20000) partyIntentionallyLeftPeers.delete(k);
  }
}

function wasPeerIntentionallyLeft(peerId, deviceId = "") {
  const now = Date.now();
  const t1 = peerId ? partyIntentionallyLeftPeers.get(peerId) : 0;
  const t2 = deviceId ? partyIntentionallyLeftPeers.get(`dev:${deviceId}`) : 0;
  return Boolean((t1 && now - t1 < 15000) || (t2 && now - t2 < 15000));
}

function startPeerDisconnectGrace(peerId) {
  if (!partyRoom || !peerId || partyDisconnectedPeers.has(peerId)) return;
  const meta = partyPeerNames.get(peerId);
  if (wasPeerIntentionallyLeft(peerId, meta?.deviceId || "")) {
    appendPartyLog("GRACE", `Skipped grace for intentional leave peer=${peerId}`);
    prunePartyPeer(peerId);
    partyPeerCount = partyActivePeers.size;
    updatePartyHudBadge();
    refreshWatchPartySheetIfOpen();
    renderPartyReadyCheck();
    return;
  }
  const wasHost = Boolean(meta?.isHost || partyLastState?.hostId === peerId);
  // Ignore transient handshake drops for peers that never completed a profile exchange,
  // or stale peerIds whose deviceId is already connected under a newer peerId.
  const hasKnownIdentity = Boolean(meta && (meta.deviceId || meta.name || wasHost));
  const sameDeviceStillActive = Boolean(
    meta?.deviceId &&
    Array.from(partyActivePeers).some(otherId => otherId !== peerId && partyPeerNames.get(otherId)?.deviceId === meta.deviceId)
  );
  if (!hasKnownIdentity || sameDeviceStillActive) {
    prunePartyPeer(peerId);
    partyPeerCount = partyActivePeers.size;
    updatePartyHudBadge();
    refreshWatchPartySheetIfOpen();
    renderPartyReadyCheck();
    return;
  }
  const name = meta?.name || (wasHost ? "Host" : "Guest");
  const entry = {
    peerId,
    name,
    isHost: wasHost,
    deviceId: meta?.deviceId || "",
    friendSelfId: meta?.friendSelfId || "",
    readyFor: meta?.readyFor || "",
    joinedAt: meta?.joinedAt || meta?.ts || Date.now(),
    disconnectedAt: Date.now(),
    timer: null
  };
  partyRecentPeerNames.set(peerId, { name, leftAt: Date.now() });
  prunePartyPeer(peerId);
  appendPartyLog("GRACE", `Started 60s grace for ${name} (peer=${peerId} host=${wasHost})`);
  entry.timer = setTimeout(() => {
    const cur = partyDisconnectedPeers.get(peerId);
    if (!cur) return;
    partyDisconnectedPeers.delete(peerId);
    if (!partyRoom) return;
    prunePartyPeer(peerId);
    partyPeerCount = partyActivePeers.size;
    appendPartyLog("GRACE", `Expired 60s grace -> evicted ${cur.name} (peer=${peerId} host=${cur.isHost})`);
    if (partyIsHost && partyKickState) {
      try {
        partyKickState.set({
          id: `kick_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          targetPeerId: peerId,
          targetDeviceId: cur.deviceId || "",
          hostDeviceId: getPartyDeviceId(),
          reason: "timeout",
          ts: Date.now()
        });
      } catch (e) {}
    }
    if (cur.isHost && !partyIsHost) {
      electNextPartyHostIfHostLeft(peerId);
    }
    if (Date.now() >= partySuppressJoinToastsUntil) {
      showToast(`${cur.name} timed out and was removed from Watch Party`);
    }
    updatePartyHudBadge();
    refreshWatchPartySheetIfOpen();
    renderPartyReadyCheck();
  }, PARTY_DISCONNECT_GRACE_MS);
  partyDisconnectedPeers.set(peerId, entry);
  partyPeerCount = partyActivePeers.size;
  if (wasHost && !partyIsHost && !playerOverlay.classList.contains("hidden")) {
    resetPartyPlaybackRate();
    lockPartyRemoteApply(1200, false);
    if (!video.paused) video.pause();
    showPartySyncOverlay(partyAllowGuestControls ? "Host reconnecting — Tap Play to continue" : "Host reconnecting — paused");
  }
  updatePartyHudBadge();
  refreshWatchPartySheetIfOpen();
  renderPartyReadyCheck();
}

function prunePartyPeer(stalePeerId) {
  if (!stalePeerId) return;
  partyActivePeers.delete(stalePeerId);
  partyPeerNames.delete(stalePeerId);
  const t = partyJoinToastTimers.get(stalePeerId);
  if (t) { clearTimeout(t); partyJoinToastTimers.delete(stalePeerId); }
}

function applyPeerProfile(peerId, profile, fromStateOnly = false) {
  peerId = extractTrysteroPeerId(peerId);
  if (partyLeaving || !partyRoom || !peerId || peerId === partySelfId) return;
  if (!profile || typeof profile !== "object") return;
  const cleanName = String(profile.name || "").trim().slice(0, 24) || (profile.isHost ? "Host" : "Guest");
  const isHostFlag = Boolean(profile.isHost);
  const deviceId = String(profile.deviceId || "");
  const friendSelfId = String(profile.friendSelfId || "");
  const readyFor = String(profile.readyFor || "");
  const ts = Number(profile.ts) || Date.now();
  const joinedAt = Number(profile.joinedAt) || 0;
  const peerEpoch = Number(profile.hostEpoch) || 0;

  // When metadata arrives via partyState.senderId (which may differ from WebRTC peerId),
  // map it onto an existing active peer instead of creating a duplicate entry in partyActivePeers.
  let targetId = peerId;
  if (fromStateOnly && !partyActivePeers.has(targetId)) {
    let matched = "";
    if (deviceId) {
      for (const pid of partyActivePeers) {
        if (partyPeerNames.get(pid)?.deviceId === deviceId) { matched = pid; break; }
      }
    }
    if (!matched && isHostFlag) {
      for (const pid of partyActivePeers) {
        if (partyPeerNames.get(pid)?.isHost) { matched = pid; break; }
      }
    }
    if (!matched && partyActivePeers.size === 1) {
      matched = Array.from(partyActivePeers)[0];
    }
    if (!matched) {
      for (const pid of partyActivePeers) {
        if (!partyPeerNames.has(pid)) { matched = pid; break; }
      }
    }
    if (!matched) return;
    targetId = matched;
  }

  if (!partyActivePeers.has(targetId)) return;

  // Ghost-peer deduplication: if the same device (or a newer Host) reconnected under a new peerId,
  // prefer the live WebRTC peerId from getPeers() so the room count never shows a phantom Guest.
  let livePeerSet = null;
  if (typeof partyRoom.getPeers === "function") {
    try {
      const po = partyRoom.getPeers();
      if (po && typeof po === "object") livePeerSet = new Set(Object.keys(po));
    } catch (e) {}
  }
  let replacedGhost = false;
  for (const otherId of Array.from(partyActivePeers)) {
    if (otherId === targetId) continue;
    const otherInfo = partyPeerNames.get(otherId);
    const sameDevice = Boolean(deviceId && otherInfo?.deviceId && otherInfo.deviceId === deviceId);
    const duplicateHost = Boolean(isHostFlag && otherInfo?.isHost);
    if (sameDevice || duplicateHost) {
      const targetIsLive = Boolean(livePeerSet && livePeerSet.has(targetId));
      const otherIsLive = Boolean(livePeerSet && livePeerSet.has(otherId));
      const keepTarget = (targetIsLive !== otherIsLive) ? targetIsLive : ((otherInfo?.ts || 0) <= ts);
      if (keepTarget) {
        prunePartyPeer(otherId);
        replacedGhost = true;
      } else {
        prunePartyPeer(targetId);
        partyPeerCount = partyActivePeers.size;
        updatePartyHudBadge();
        refreshWatchPartySheetIfOpen();
        renderPartyReadyCheck();
        return;
      }
    }
  }

  const resumedFromGrace = clearDisconnectedPartyPeer(targetId, deviceId, isHostFlag);
  const prev = partyPeerNames.get(targetId);
  const hasExplicitReady = Object.prototype.hasOwnProperty.call(profile, "readyFor");
  const nextReady = hasExplicitReady ? readyFor : (prev?.readyFor || "");
  const nextJoinedAt = joinedAt || prev?.joinedAt || ts;
  const nextFriendSelfId = friendSelfId || prev?.friendSelfId || "";
  const changed = !prev || prev.name !== cleanName || prev.isHost !== isHostFlag || prev.deviceId !== deviceId || prev.friendSelfId !== nextFriendSelfId || prev.readyFor !== nextReady || replacedGhost || resumedFromGrace;
  partyPeerNames.set(targetId, { name: cleanName, isHost: isHostFlag, deviceId: deviceId || prev?.deviceId || "", friendSelfId: nextFriendSelfId, readyFor: nextReady, joinedAt: nextJoinedAt, hostEpoch: peerEpoch, ts });
  partyPeerCount = partyActivePeers.size;
  partyLastPeerSeenAt = Date.now();

  if (isHostFlag && !partyIsHost && peerEpoch > partyHostEpoch) {
    partyHostEpoch = peerEpoch;
  }

  // Dual-host conflict resolution: higher hostEpoch always wins (so a promoted/transferred host
  // beats a stale host returning after >60s); fall back to earlier joinedAt then lower deviceId.
  if (isHostFlag && partyIsHost) {
    const myJoined = partyJoinedAt || Date.now();
    const peerJoined = nextJoinedAt || ts;
    const peerWins = (peerEpoch !== partyHostEpoch)
      ? (peerEpoch > partyHostEpoch)
      : ((peerJoined < myJoined) || (peerJoined === myJoined && deviceId && deviceId < getPartyDeviceId()));
    appendPartyLog("HOST", `Dual-host conflict with ${cleanName} (peerEpoch=${peerEpoch} myEpoch=${partyHostEpoch} peerWins=${peerWins})`);
    if (peerWins) {
      partyIsHost = false;
      partyStagedStart = false;
      if (peerEpoch > partyHostEpoch) partyHostEpoch = peerEpoch;
      stopPartyHostHeartbeat();
      broadcastPartyHello();
      updatePartyHudBadge();
      refreshWatchPartySheetIfOpen();
    } else {
      const entryRef = partyPeerNames.get(targetId);
      if (entryRef) entryRef.isHost = false;
      broadcastPartyHello();
      if (hasActivePartyPlayer()) broadcastPartyState(true);
      else broadcastPartyIdle();
    }
  }

  const pendingTimer = partyJoinToastTimers.get(targetId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    partyJoinToastTimers.delete(targetId);
    const recentLeft = partyRecentPeerNames.get(targetId);
    const isReconnect = Boolean(
      replacedGhost ||
      resumedFromGrace ||
      Date.now() < partySuppressJoinToastsUntil ||
      (recentLeft && (Date.now() - recentLeft.leftAt) < 120000)
    );
    if (!isReconnect) {
      showToast(`${cleanName} joined the Watch Party (${partyPeerCount + 1} watching)`);
    }
  }
  if (changed) {
    updatePartyHudBadge();
    refreshWatchPartySheetIfOpen();
    renderPartyReadyCheck();
  }
}

function handleIncomingPartyPing(ping) {
  if (partyLeaving || !partyRoom || !ping || typeof ping !== "object") return;
  const pid = String(ping.peerId || "");
  const devId = String(ping.deviceId || "");
  if (!pid || pid === partySelfId || (devId && devId === getPartyDeviceId())) return;
  if (ping.leaving) {
    appendPartyLog("PEER", `Received leaving=true from ${ping.name || pid} (peer=${pid} dev=${devId} host=${Boolean(ping.isHost)})`);
    markPeerIntentionallyLeft(pid, devId);
    let removedAny = clearDisconnectedPartyPeer(pid, devId, Boolean(ping.isHost));
    let departedWasHost = Boolean(ping.isHost);
    if (partyActivePeers.has(pid)) {
      if (partyPeerNames.get(pid)?.isHost) departedWasHost = true;
      prunePartyPeer(pid);
      removedAny = true;
    }
    if (devId) {
      for (const otherId of Array.from(partyActivePeers)) {
        if (partyPeerNames.get(otherId)?.deviceId === devId) {
          if (partyPeerNames.get(otherId)?.isHost) departedWasHost = true;
          prunePartyPeer(otherId);
          removedAny = true;
        }
      }
    }
    if (removedAny) {
      partyPeerCount = partyActivePeers.size;
      if (partyActivePeers.size === 0 && partyDisconnectedPeers.size === 0) {
        partyLastPeerSeenAt = 0;
      }
      if (departedWasHost && !partyIsHost) {
        electNextPartyHostIfHostLeft(pid);
      }
      updatePartyHudBadge();
      refreshWatchPartySheetIfOpen();
      renderPartyReadyCheck();
    }
    return;
  }
  const isFreshPing = !ping.ts || Math.abs(Date.now() - Number(ping.ts)) < 20000;
  if (!partyActivePeers.has(pid) && isFreshPing) {
    let isLiveWebRtcPeer = false;
    try {
      const po = partyRoom.getPeers?.();
      if (po && typeof po === "object" && Object.prototype.hasOwnProperty.call(po, pid)) {
        isLiveWebRtcPeer = true;
      }
    } catch (e) {}
    const clearedGrace = clearDisconnectedPartyPeer(pid, devId, Boolean(ping.isHost));
    // Only add pid directly if it's a real WebRTC peerId or if we have 0 active peers and are restoring from grace.
    // Otherwise let applyPeerProfile(..., true) map it onto the existing live WebRTC peerId (prevents phantom Guest).
    if (isLiveWebRtcPeer || (partyActivePeers.size === 0 && clearedGrace)) {
      partyActivePeers.add(pid);
      partyPeerCount = partyActivePeers.size;
    }
  }
  applyPeerProfile(pid, ping, !partyActivePeers.has(pid));
}

function publishPartySelfProfile(removeSelf = false) {
  if (!partyPingState || !partyRoom || !partySelfId) return;
  try {
    partyPingState.set({
      peerId: partySelfId,
      deviceId: getPartyDeviceId(),
      friendSelfId: getFriendSelfId(),
      name: getPartyDisplayName() || (partyIsHost ? "Host" : "Guest"),
      isHost: Boolean(partyIsHost),
      hostEpoch: partyHostEpoch || 0,
      readyFor: removeSelf ? "" : (partyReadyVideoId || ""),
      joinedAt: partyJoinedAt || Date.now(),
      leaving: Boolean(removeSelf),
      ts: Date.now()
    });
  } catch (e) {}
}

function broadcastPartyHello(targetPeerId = null) {
  if (!partyRoom) return;
  publishPartySelfProfile(false);
  if (!partySendHello) return;
  const payload = {
    name: getPartyDisplayName() || (partyIsHost ? "Host" : "Guest"),
    isHost: Boolean(partyIsHost),
    hostEpoch: partyHostEpoch || 0,
    deviceId: getPartyDeviceId(),
    friendSelfId: getFriendSelfId(),
    readyFor: partyReadyVideoId || "",
    joinedAt: partyJoinedAt || Date.now(),
    ts: Date.now()
  };
  try {
    if (targetPeerId) partySendHello(payload, targetPeerId);
    else partySendHello(payload);
  } catch (e) {}
}

function markLocalPartyReady() {
  if (!partyRoom || !playContext?.videoId || playContext.isLive) return;
  if (partyReadyVideoId === playContext.videoId) {
    renderPartyReadyCheck();
    return;
  }
  partyReadyVideoId = playContext.videoId;
  broadcastPartyHello();
  if (partyIsHost && partyStagedStart) {
    broadcastPartyState(true, { loading: true, pausedOverride: true });
  }
  renderPartyReadyCheck();
}

function toggleGuestPartyReady() {
  if (!partyRoom || partyIsHost || !playContext?.videoId || playContext.isLive) return;
  const curVid = playContext.videoId;
  partyReadyVideoId = (partyReadyVideoId === curVid) ? "" : curVid;
  broadcastPartyHello();
  renderPartyReadyCheck();
  if (partyReadyVideoId === curVid) showToast("Marked as Ready ✓", 1600);
}

function renderPartyReadyCheck() {
  const overlay = document.getElementById("partySyncOverlay");
  const card = document.getElementById("partyReadyCard");
  const listEl = document.getElementById("partyReadyList");
  const titleEl = document.getElementById("partyReadyTitle");
  const guestReadyBtn = document.getElementById("partyGuestReadyBtn");
  const startBtn = document.getElementById("partyReadyStartBtn");
  if (!overlay || !card || !listEl || card.classList.contains("hidden")) return;
  if (!partyRoom || !playContext?.videoId) return;

  const curVid = playContext.videoId;
  const myName = getPartyDisplayName() || (partyIsHost ? "Host" : "Guest");
  const myLoaded = video.readyState >= 2;
  const myReady = partyIsHost ? (partyReadyVideoId === curVid || video.readyState >= 3) : (partyReadyVideoId === curVid);
  const myStatus = myReady ? "Ready ✓" : (myLoaded ? "Loaded" : "Loading…");
  const rows = [{ label: `${myName} (You${partyIsHost ? " · Host" : ""})`, ready: myReady, statusText: myStatus }];

  let allPeersReady = true;
  let hasHostInList = Boolean(partyIsHost);
  for (const pid of partyActivePeers) {
    const info = partyPeerNames.get(pid);
    let label = "Guest";
    if (info?.name) {
      if (info.isHost) hasHostInList = true;
      const suffix = (info.isHost && info.name.toLowerCase() !== "host") ? " (Host)" : "";
      label = `${info.name}${suffix}`;
    } else if (!hasHostInList) {
      label = "Host";
      hasHostInList = true;
    }
    const isHostRow = Boolean(info?.isHost || label === "Host");
    const isReady = Boolean((info?.readyFor && info.readyFor === curVid) || (isHostRow && partyLastState?.hostReadyFor === curVid));
    if (!isReady) allPeersReady = false;
    rows.push({ label, ready: isReady, statusText: isReady ? "Ready ✓" : "Waiting…" });
  }
  for (const d of partyDisconnectedPeers.values()) {
    const suffix = (d.isHost && d.name.toLowerCase() !== "host") ? " (Host)" : "";
    allPeersReady = false;
    rows.push({ label: `${d.name}${suffix}`, ready: false, statusText: "Reconnecting…" });
  }

  const everyoneReady = myReady && allPeersReady;
  if (titleEl) {
    titleEl.textContent = partyIsHost
      ? (everyoneReady ? "Everyone Ready" : "Waiting for Watch Party")
      : (myReady ? "Waiting for Host to Start" : "Check Stream & Tap Ready");
  }
  listEl.innerHTML = rows.map(r => `
    <div class="party-ready-row">
      <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(r.label)}</span>
      <span class="party-ready-status ${r.ready ? "is-ready" : ""}">${escHtml(r.statusText)}</span>
    </div>
  `).join("");

  if (guestReadyBtn) {
    guestReadyBtn.classList.toggle("hidden", partyIsHost);
    if (!partyIsHost) {
      guestReadyBtn.textContent = myReady ? "Ready ✓ (Tap to Unready)" : (myLoaded ? "I'm Ready" : "Loading Stream…");
      guestReadyBtn.style.background = myReady ? "linear-gradient(135deg, #22c55e, #16a34a)" : "";
    }
  }

  if (startBtn) {
    startBtn.classList.toggle("hidden", !partyIsHost);
    if (partyIsHost) {
      startBtn.textContent = everyoneReady ? "Everyone Ready — Start" : "Start Now";
      startBtn.style.background = everyoneReady ? "linear-gradient(135deg, #22c55e, #16a34a)" : "";
    }
  }
}

function showPartyReadyCheck() {
  const overlay = document.getElementById("partySyncOverlay");
  const pill = document.getElementById("partySyncPillBtn");
  const card = document.getElementById("partyReadyCard");
  if (pill) pill.classList.add("hidden");
  if (card) card.classList.remove("hidden");
  if (overlay) overlay.classList.remove("hidden");
  renderPartyReadyCheck();
}

function startStagedWatchParty() {
  if (!partyRoom || !partyIsHost) return;
  partyStagedStart = false;
  hidePartySyncOverlay(true);
  broadcastPartyState(true, { loading: false, pausedOverride: false, actionType: "resumed" });
  video.play().catch(() => {});
}

function setPartyDisplayName(rawName) {
  const clean = String(rawName || "").trim().slice(0, 24);
  try {
    if (clean) localStorage.setItem(PARTY_NAME_KEY, clean);
    else localStorage.removeItem(PARTY_NAME_KEY);
  } catch (e) {}
  saveCurrentProfilePrefs();
  if (partyRoom) {
    broadcastPartyHello();
    try {
      if (partyIsHost) {
        if (hasActivePartyPlayer()) broadcastPartyState(true);
        else broadcastPartyIdle();
      }
    } catch (e) {}
  }
  return clean;
}

async function loadTrystero() {
  if (trysteroMod) return trysteroMod;
  if (!trysteroLoadPromise) {
    trysteroLoadPromise = (async () => {
      const localUrl = new URL("./trystero/trystero.min.mjs", window.location.href).href;
      const sources = [
        { label: "local", url: localUrl },
        { label: "cdn@0.27.0", url: "https://esm.run/trystero@0.27.0" }
      ];
      let lastErr = null;
      for (const src of sources) {
        try {
          const mod = await import(src.url);
          if (mod && typeof mod.joinRoom === "function") {
            trysteroMod = mod;
            appendPartyLog("SYS", `Loaded Trystero (${src.label})`);
            return trysteroMod;
          }
          throw new Error("Missing joinRoom export");
        } catch (err) {
          lastErr = err;
          appendPartyLog("WRN", `Trystero load failed (${src.label}): ${err?.message || err}`);
        }
      }
      trysteroLoadPromise = null;
      throw lastErr || new Error("TRYSTERO_LOAD_FAILED");
    })();
  }
  return trysteroLoadPromise;
}

function generatePartyCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  if (window.crypto?.getRandomValues) {
    const bytes = new Uint8Array(6);
    window.crypto.getRandomValues(bytes);
    for (let i = 0; i < 6; i++) out += chars[bytes[i] % chars.length];
    return out;
  }
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function showPartySyncOverlay(label = "Tap to Sync & Play") {
  const overlay = document.getElementById("partySyncOverlay");
  const pill = document.getElementById("partySyncPillBtn");
  const card = document.getElementById("partyReadyCard");
  const lbl = document.getElementById("partySyncBtnLabel");
  if (card) card.classList.add("hidden");
  if (pill) {
    pill.classList.remove("hidden");
    pill.classList.toggle("is-action", /tap to sync|tap play/i.test(label));
  }
  if (lbl) lbl.textContent = label;
  if (overlay) overlay.classList.remove("hidden");
}

function isMkvActivelySeeking() {
  try { return Boolean(activeMkvPlayer?.getStats?.()?.seeking); } catch (e) { return false; }
}

function lockPartyRemoteApply(ms = 450, waitForSeek = false) {
  partyApplyingRemote = true;
  partySuppressBroadcastUntil = Math.max(partySuppressBroadcastUntil, Date.now() + ms);
  if (partyRemoteUnlockTimer) { clearTimeout(partyRemoteUnlockTimer); partyRemoteUnlockTimer = null; }
  const unlock = () => {
    if (partyRemoteUnlockTimer) { clearTimeout(partyRemoteUnlockTimer); partyRemoteUnlockTimer = null; }
    partyApplyingRemote = false;
    partySuppressBroadcastUntil = Math.max(partySuppressBroadcastUntil, Date.now() + (waitForSeek ? 900 : 500));
  };
  if (waitForSeek) {
    const onSettled = () => {
      video.removeEventListener("seeked", onSettled);
      video.removeEventListener("playing", onSettled);
      setTimeout(unlock, 650);
    };
    video.addEventListener("seeked", onSettled, { once: true });
    video.addEventListener("playing", onSettled, { once: true });
    partyRemoteUnlockTimer = setTimeout(() => {
      video.removeEventListener("seeked", onSettled);
      video.removeEventListener("playing", onSettled);
      unlock();
    }, Math.max(ms, 7000));
  } else {
    partyRemoteUnlockTimer = setTimeout(unlock, ms);
  }
}

function startPartyHostHeartbeat() {
  if (partyHeartbeatTimer) { clearInterval(partyHeartbeatTimer); partyHeartbeatTimer = null; }
  partyHeartbeatTimer = setInterval(() => {
    if (!partyIsHost || !partyRoom || video.paused || !hasActivePartyPlayer()) return;
    if (partyApplyingRemote || video.seeking || isMkvActivelySeeking() || Date.now() < partyLocalSeekUntil) return;
    if (video.readyState < 3) return; // Stall-safe: do not broadcast while buffering/stalled
    const nowT = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    if (partyLastHeartbeatTime !== null && Math.abs(nowT - partyLastHeartbeatTime) < 0.25) return;
    partyLastHeartbeatTime = nowT;
    broadcastPartyState(false);
  }, 4000);
}

function stopPartyHostHeartbeat() {
  if (partyHeartbeatTimer) { clearInterval(partyHeartbeatTimer); partyHeartbeatTimer = null; }
}

function promoteToPartyHost(toastMsg = "You are now the Watch Party host", forcedEpoch = 0) {
  if (!partyRoom) return;
  partyIsHost = true;
  partyHostEpoch = Math.max(Date.now(), (partyHostEpoch || 0) + 1, Number(forcedEpoch) || 0);
  if (partyActivePeers.size === 0 && partyDisconnectedPeers.size === 0) {
    partyLastPeerSeenAt = 0;
  }
  for (const [pid, info] of partyPeerNames.entries()) {
    if (info?.isHost) partyPeerNames.set(pid, { ...info, isHost: false });
  }
  startPartyHostHeartbeat();
  broadcastPartyHello();
  if (hasActivePartyPlayer()) {
    hidePartySyncOverlay(true);
    broadcastPartyState(true);
  } else {
    broadcastPartyIdle();
  }
  updatePartyHudBadge();
  refreshWatchPartySheetIfOpen();
  renderPartyReadyCheck();
  if (toastMsg) showToast(toastMsg, 3200);
}

function electNextPartyHostIfHostLeft(departedPeerId = "") {
  if (!partyRoom || partyIsHost) return;
  const candidates = [{ peerId: partySelfId, joinedAt: partyJoinedAt || Number.MAX_SAFE_INTEGER }];
  for (const pid of partyActivePeers) {
    if (pid === departedPeerId) continue;
    const info = partyPeerNames.get(pid);
    candidates.push({ peerId: pid, joinedAt: info?.joinedAt || info?.ts || Number.MAX_SAFE_INTEGER });
  }
  candidates.sort((a, b) => (a.joinedAt - b.joinedAt) || String(a.peerId).localeCompare(String(b.peerId)));
  if (candidates[0]?.peerId === partySelfId) {
    promoteToPartyHost("Host left — you are now the host");
  }
}

function openConfirmMakeHostSheet(targetPeerId, targetLabel) {
  if (!partyRoom || !partyIsHost || !targetPeerId || !partyActivePeers.has(targetPeerId)) return;
  openSheet("Transfer Host", "", { backLabel: "Back", onBack: openWatchPartySheet });
  const body = document.getElementById("sheetBody");
  body.innerHTML = `<p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 14px;">Make <strong>${escHtml(targetLabel)}</strong> the Watch Party host? You will become a guest.</p>`;
  const confirmBtn = document.createElement("button");
  confirmBtn.className = "btn-primary";
  confirmBtn.style.cssText = "width:100%; margin-bottom:10px;";
  confirmBtn.textContent = `Make ${targetLabel} Host`;
  confirmBtn.onclick = () => {
    transferPartyHostTo(targetPeerId);
    openWatchPartySheet();
  };
  body.appendChild(confirmBtn);
  const backBtn = document.createElement("button");
  backBtn.className = "btn-secondary";
  backBtn.style.width = "100%";
  backBtn.textContent = "Cancel";
  backBtn.onclick = openWatchPartySheet;
  body.appendChild(backBtn);
}

function transferPartyHostTo(targetPeerId) {
  if (!partyRoom || !partyIsHost || !targetPeerId || !partyActivePeers.has(targetPeerId)) return;
  const targetInfo = partyPeerNames.get(targetPeerId);
  const targetName = targetInfo?.name || "Guest";
  const myName = getPartyDisplayName() || "Host";
  partyIsHost = false;
  partyStagedStart = false;
  stopPartyHostHeartbeat();
  if (targetInfo) {
    partyPeerNames.set(targetPeerId, { ...targetInfo, isHost: true });
  }
  const nextSeq = Math.max(Date.now(), (partyLastState?.seq || 0) + 1);
  const nextEpoch = Math.max(Date.now(), (partyHostEpoch || 0) + 1);
  partyHostEpoch = nextEpoch;
  const base = hasActivePartyPlayer() ? {
    type: playContext.type,
    videoId: playContext.videoId,
    title: playContext.title,
    backdropUrl: playContext.item?.background || playContext.item?.poster || "",
    item: playContext.item ? {
      _id: playContext.item._id || playContext.item.id || playContext.videoId,
      name: playContext.item.name || playContext.title,
      type: playContext.type,
      poster: playContext.item.poster || "",
      background: playContext.item.background || ""
    } : null,
    paused: Boolean(video.paused),
    loading: false,
    time: Math.round((Number.isFinite(video.currentTime) ? video.currentTime : 0) * 100) / 100,
    duration: (Number.isFinite(video.duration) && video.duration > 30) ? Math.round(video.duration) : 0,
    streamFilename: currentPlayingStream?._filename || "",
    streamSizeBytes: Number(currentPlayingStream?._sizeBytes || 0)
  } : {
    type: "", videoId: "", title: "", backdropUrl: "", item: null, paused: true, loading: false, time: 0
  };
  const payload = {
    ...base,
    hostId: targetPeerId,
    hostDeviceId: targetInfo?.deviceId || "",
    hostEpoch: nextEpoch,
    senderId: partySelfId,
    allowGuestControls: partyAllowGuestControls,
    senderName: myName,
    senderDeviceId: getPartyDeviceId(),
    actionBy: myName,
    actionType: "hostTransfer",
    updatedAt: Date.now(),
    seq: nextSeq
  };
  partyLastState = payload;
  partyLastAppliedSeq = nextSeq;
  try { partyState?.set?.(payload); } catch (e) {}
  broadcastPartyHello();
  updatePartyHudBadge();
  showToast(`Transferred host to ${targetName}`, 2800);
  refreshWatchPartySheetIfOpen();
}

function syncLivePartyPeerCount(skipSheetRefresh = false) {
  if (!partyRoom) { partyPeerCount = 0; return 0; }
  let hostPruned = false;
  let changed = false;
  const newlyAdded = [];
  if (typeof partyRoom.getPeers === "function") {
    try {
      const peersObj = partyRoom.getPeers();
      if (peersObj && typeof peersObj === "object") {
        const liveSet = new Set(Object.keys(peersObj).filter(pid => pid && pid !== partySelfId));
        // Trystero's getPeers() keys are WebRTC peerIds whereas onUserJoin/onUserLeave use userIds.
        // Only adopt raw getPeers() keys when partyActivePeers is empty, and only expire peers when 0 live sockets remain.
        if (liveSet.size > 0 && partyActivePeers.size === 0) {
          for (const pid of liveSet) {
            partyActivePeers.add(pid);
            newlyAdded.push(pid);
            changed = true;
          }
        } else if (liveSet.size === 0 && partyActivePeers.size > 0) {
          for (const pid of Array.from(partyActivePeers)) {
            const info = partyPeerNames.get(pid);
            const lastSeenTs = info?.ts || 0;
            if (Date.now() - lastSeenTs > 10000) {
              startPeerDisconnectGrace(pid);
              changed = true;
            }
          }
        }
      }
    } catch (e) {}
  }
  partyPeerCount = partyActivePeers.size;
  // Re-announce our name/role to any reconnected peer so names don't revert to "Guest"
  if (newlyAdded.length) {
    newlyAdded.forEach(pid => {
      clearDisconnectedPartyPeer(pid);
      setTimeout(() => { if (partyRoom && partyActivePeers.has(pid)) broadcastPartyHello(pid); }, 300);
    });
  }
  updatePartyHudBadge();
  if (changed && !skipSheetRefresh) {
    refreshWatchPartySheetIfOpen();
    renderPartyReadyCheck();
  }
  if (partyActivePeers.size > 0) {
    partyLastPeerSeenAt = Date.now();
  }
  const hostNeedsStaleRefresh = Boolean(
    partyIsHost &&
    partyActivePeers.size === 0 &&
    partyDisconnectedPeers.size === 0 &&
    partyLastPeerSeenAt > 0 &&
    (Date.now() - partyLastPeerSeenAt) >= 30000 &&
    (Date.now() - partyLastPeerSeenAt) < 10 * 60 * 1000 &&
    (Date.now() - partyLastAutoReconnectAt) > 30000
  );
  let oldestGraceAt = Infinity;
  for (const d of partyDisconnectedPeers.values()) {
    if (d?.disconnectedAt && d.disconnectedAt < oldestGraceAt) oldestGraceAt = d.disconnectedAt;
  }
  const graceReadyForReconnect = Number.isFinite(oldestGraceAt) && (Date.now() - oldestGraceAt) >= 15000;
  if (!document.hidden && navigator.onLine && partyRoom && !partyReconnectingRoom &&
      ((partyActivePeers.size === 0 && partyDisconnectedPeers.size > 0 && graceReadyForReconnect && (Date.now() - partyLastAutoReconnectAt) > 15000) ||
       hostNeedsStaleRefresh)) {
    reconnectWatchPartyInPlace();
  }
  return partyPeerCount;
}

function hidePartySyncOverlay(force = false) {
  const overlay = document.getElementById("partySyncOverlay");
  const card = document.getElementById("partyReadyCard");
  if (!force && partyRoom && !partyIsHost && partyLastState && !partyLastState.loading && partyLastState.paused && !partyAllowGuestControls && !playerOverlay.classList.contains("hidden")) {
    showPartySyncOverlay("Paused by Host");
    return;
  }
  if (card) card.classList.add("hidden");
  if (overlay) overlay.classList.add("hidden");
}

function tapToSyncParty() {
  if (partyRoom && !partyIsHost && partyLastState?.loading) {
    return;
  }
  if (partyRoom && !partyIsHost && partyLastState?.paused && !partyAllowGuestControls) {
    return;
  }
  hidePartySyncOverlay(true);
  resetPartyPlaybackRate();
  if (partyLastState && partyLastState.videoId && Number.isFinite(video.duration)) {
    const targetTime = Math.min(video.duration, computePartyTargetTime(partyLastState));
    if (Math.abs((video.currentTime || 0) - targetTime) > PARTY_DRIFT_SEC) {
      lockPartyRemoteApply(4000, true);
      video.currentTime = targetTime;
    }
  }
  video.play().catch(() => {});
}

function refreshWatchPartySheetIfOpen() {
  if (partyLeaving) return;
  const bd = document.getElementById("bottomSheet");
  if (!bd || bd.classList.contains("hidden") || !bd.classList.contains("is-open")) return;
  if (document.getElementById("sheetTitle")?.textContent !== "Watch Party") return;
  const activeEl = document.activeElement;
  if (activeEl && (activeEl.id === "partyInRoomNameIn" || activeEl.id === "partyNameIn" || activeEl.id === "partyCodeIn" || activeEl.id === "partyQuickChatIn")) return;
  openWatchPartySheet({ isRefresh: true });
}

function updatePartyHudBadge() {
  const hudBtn = document.getElementById("hudPartyBtn");
  const hudLbl = document.getElementById("hudPartyLabel");
  const topBtn = document.getElementById("topPartyBtn");
  const topLbl = document.getElementById("topPartyLabel");
  const setSub = document.getElementById("settingsWatchPartySub");
  const setStatus = document.getElementById("settingsWatchPartyStatus");

  // Always keep the Watch Party pill visible while in an active room
  const reconnectingCount = partyDisconnectedPeers.size;
  const showPill = Boolean(partyRoom);
  const pillText = (partyPeerCount === 0 && reconnectingCount > 0)
    ? "Reconnecting…"
    : `${partyIsHost ? "Host" : "Party"} • ${partyPeerCount + 1}`;
  if (hudBtn && hudLbl) {
    hudBtn.classList.toggle("hidden", !showPill);
    if (showPill) hudLbl.textContent = pillText;
  }
  if (topBtn && topLbl) {
    topBtn.classList.toggle("hidden", !showPill);
    if (showPill) topLbl.textContent = pillText;
  }

  if (setSub && setStatus) {
    if (!partyRoom) {
      setSub.textContent = "Host or join a synced room";
      setStatus.textContent = "Open";
    } else if (partyPeerCount > 0) {
      setSub.textContent = `Room ${partyCode} • ${partyPeerCount + 1} watching`;
      setStatus.textContent = "Active";
    } else if (reconnectingCount > 0) {
      setSub.textContent = `Room ${partyCode} • Reconnecting…`;
      setStatus.textContent = "Active";
    } else {
      setSub.textContent = `Room ${partyCode} • Waiting for peers`;
      setStatus.textContent = "Open";
    }
  }
  syncPartyGuestControlsUI();
  updateSettingsSummaries();
}

function computePartyTargetTime(state) {
  if (!state) return 0;
  const refTs = state._receivedAt || state.updatedAt || Date.now();
  const elapsed = (state.paused || state.loading)
    ? 0
    : Math.min(10, Math.max(0, (Date.now() - refTs) / 1000));
  return Math.max(0, (state.time || 0) + elapsed);
}

function hasActivePartyPlayer() {
  return Boolean(playContext && !playContext.isLive && !playerOverlay.classList.contains("hidden"));
}

function broadcastPartyIdle() {
  if (!partyRoom || !partyState || !partyIsHost) return;
  const payload = {
    hostId: partySelfId,
    hostEpoch: partyHostEpoch || 0,
    senderId: partySelfId,
    allowGuestControls: partyAllowGuestControls,
    type: "",
    videoId: "",
    title: "",
    backdropUrl: "",
    item: null,
    paused: true,
    loading: false,
    time: 0,
    updatedAt: Date.now(),
    senderName: getPartyDisplayName() || "Host",
    senderDeviceId: getPartyDeviceId(),
    senderFriendSelfId: getFriendSelfId(),
    actionBy: "",
    actionType: "idle",
    seq: Math.max(Date.now(), (partyLastState?.seq || 0) + 1)
  };
  partyLastState = payload;
  partyLastAppliedSeq = payload.seq;
  try { partyState.set(payload); } catch (e) {}
}

function broadcastPartyState(force = false, opts = {}) {
  if (!partyRoom || !partyState) return;
  if (!partyIsHost && !partyAllowGuestControls) return;
  if (!hasActivePartyPlayer()) return;
  const curTime = opts.timeOverride != null
    ? Number(opts.timeOverride)
    : (Number.isFinite(video.currentTime) ? video.currentTime : 0);
  const isStagedLoading = opts.loading != null ? Boolean(opts.loading) : Boolean(partyIsHost && partyStagedStart);
  const isPaused = opts.pausedOverride != null ? Boolean(opts.pausedOverride) : (isStagedLoading ? true : Boolean(video.paused));
  const payload = {
    hostId: partyIsHost ? partySelfId : (partyLastState?.hostId || ""),
    hostEpoch: partyHostEpoch || Number(partyLastState?.hostEpoch || 0),
    senderId: partySelfId,
    allowGuestControls: partyIsHost ? partyAllowGuestControls : Boolean(partyLastState?.allowGuestControls),
    type: playContext.type,
    videoId: playContext.videoId,
    title: playContext.title,
    backdropUrl: playContext.item?.background || playContext.item?.poster || "",
    item: playContext.item ? {
      _id: playContext.item._id || playContext.item.id || playContext.videoId,
      name: playContext.item.name || playContext.title,
      type: playContext.type,
      poster: playContext.item.poster || "",
      background: playContext.item.background || ""
    } : null,
    paused: isPaused,
    loading: isStagedLoading,
    hostReadyFor: partyIsHost ? (partyReadyVideoId || "") : (partyLastState?.hostReadyFor || ""),
    time: Math.round(curTime * 100) / 100,
    duration: (Number.isFinite(video.duration) && video.duration > 30) ? Math.round(video.duration) : 0,
    streamFilename: currentPlayingStream?._filename || "",
    streamSizeBytes: Number(currentPlayingStream?._sizeBytes || 0),
    updatedAt: Date.now(),
    senderName: getPartyDisplayName() || (partyIsHost ? "Host" : "Guest"),
    senderDeviceId: getPartyDeviceId(),
    senderFriendSelfId: getFriendSelfId(),
    actionBy: opts.actionType ? (getPartyDisplayName() || (partyIsHost ? "Host" : "Guest")) : "",
    actionType: opts.actionType || "",
    seq: Math.max(Date.now(), (partyLastState?.seq || 0) + 1)
  };
  if (partyIsHost && playContext && !playContext.isLive && !playContext.isOffline) {
    partyLastHostMedia = {
      item: playContext.item,
      type: playContext.type,
      videoId: playContext.videoId,
      title: playContext.title,
      time: Math.floor(curTime),
      backdrop: playContext.item?.background || playContext.item?.poster || ""
    };
  }
  partyLastState = payload;
  partyLastAppliedSeq = payload.seq;
  try { partyState.set(payload); } catch (e) {}
}

function jumpToPartyTitle(state) {
  if (!state || !state.videoId) return;
  if (state.type === "offline") {
    showToast("Host is playing a local offline file — open the same file to sync.", 3600);
    return;
  }
  const targetTime = computePartyTargetTime(state);
  closeSheet();
  closeDetail();
  closeSeeAll();
  showToast(`Syncing to ${state.title || "Watch Party"}...`, 2400);
  const itemObj = state.item || { _id: state.videoId.split(":")[0], name: state.title || "Watch Party", type: state.type, background: state.backdropUrl || "" };
  partyApplyingRemote = true;
  try {
    startPlayback(itemObj, state.type || "movie", state.videoId, state.title || "Watch Party", Math.floor(targetTime), state.backdropUrl || "", false);
  } finally {
    setTimeout(() => { partyApplyingRemote = false; }, 500);
  }
}

function applyRemotePartyState(state, manualForce = false) {
  if (partyLeaving || !state || !partyRoom) return;
  if (!manualForce && state.senderId && state.senderId === partySelfId) return;

  // Handle explicit host transfer before guest-control guards (match by peerId OR deviceId)
  if (state.actionType === "hostTransfer" && (state.hostId || state.hostDeviceId)) {
    const isTargetMe = (state.hostId && state.hostId === partySelfId) ||
      (state.hostDeviceId && state.hostDeviceId === getPartyDeviceId());
    if (isTargetMe && !partyIsHost) {
      partyLastState = { ...state, _receivedAt: Date.now() };
      if (state.seq) partyLastAppliedSeq = state.seq;
      promoteToPartyHost(`${state.actionBy || "Host"} made you the host`, Number(state.hostEpoch || 0));
      return;
    }
    if (!isTargetMe && partyIsHost) {
      partyIsHost = false;
      partyStagedStart = false;
      if (Number(state.hostEpoch || 0) > partyHostEpoch) partyHostEpoch = Number(state.hostEpoch);
      stopPartyHostHeartbeat();
      broadcastPartyHello();
      updatePartyHudBadge();
      refreshWatchPartySheetIfOpen();
    }
  }

  // If a newer host epoch arrives from another host, yield immediately so two hosts never coexist
  const incomingEpoch = Number(state.hostEpoch || 0);
  if (partyIsHost && state.hostId && state.hostId !== partySelfId && incomingEpoch > partyHostEpoch) {
    partyIsHost = false;
    partyStagedStart = false;
    partyHostEpoch = incomingEpoch;
    stopPartyHostHeartbeat();
    broadcastPartyHello();
    updatePartyHudBadge();
    refreshWatchPartySheetIfOpen();
  } else if (!partyIsHost && incomingEpoch > partyHostEpoch) {
    partyHostEpoch = incomingEpoch;
  }

  // Host updates guest-control policy cleanly; guests adopt host's toggle
  if (!partyIsHost && typeof state.allowGuestControls === "boolean") {
    partyAllowGuestControls = state.allowGuestControls;
    syncPartyGuestControlsUI();
  }

  // If host receives an update while guest controls are disabled, ignore remote playback mutations
  if (partyIsHost && !partyAllowGuestControls && !manualForce) return;

  const stampedState = state._receivedAt ? state : { ...state, _receivedAt: Date.now() };
  const isNewAction = stampedState.seq && stampedState.seq !== partyLastAppliedSeq;
  partyLastState = stampedState;
  state = stampedState;
  if (state.seq) partyLastAppliedSeq = state.seq;

  if (state.senderId && state.senderName) {
    const isHostSender = state.senderId === state.hostId;
    const stateProfile = {
      name: state.senderName,
      isHost: isHostSender,
      deviceId: state.senderDeviceId || "",
      friendSelfId: state.senderFriendSelfId || "",
      ts: state.updatedAt || Date.now()
    };
    if (isHostSender && typeof state.hostReadyFor === "string") {
      stateProfile.readyFor = state.hostReadyFor;
    }
    applyPeerProfile(state.senderId, stateProfile, true);
  }

  // If host went idle (closed player), auto-pause guest so they don't drift ahead and rubber-band later
  if (!state.videoId) {
    partyDismissedVideoId = "";
    if (!partyIsHost && !playerOverlay.classList.contains("hidden")) {
      resetPartyPlaybackRate();
      lockPartyRemoteApply(1200, false);
      if (!video.paused) video.pause();
      showPartySyncOverlay(partyAllowGuestControls ? "Host left the player — Tap Play to continue" : "Host left the player — paused");
    }
    if (!document.getElementById("bottomSheet").classList.contains("hidden") &&
        document.getElementById("sheetTitle")?.textContent === "Watch Party") {
      openWatchPartySheet();
    }
    return;
  }

  const targetTime = computePartyTargetTime(state);
  const playerHidden = playerOverlay.classList.contains("hidden");

  // If host switched to a new movie/episode, clear old dismissed guard
  if (partyDismissedVideoId && partyDismissedVideoId !== state.videoId) {
    partyDismissedVideoId = "";
  }

  // Do not pull a guest back into a stream they just exited unless they tap Jump In / Resync
  if (!manualForce && !partyIsHost && playerHidden && partyDismissedVideoId === state.videoId) {
    return;
  }

  // Auto-load movie/episode when joining a room, when host switches episodes, or on manual resync
  if (manualForce || !playContext || playContext.videoId !== state.videoId || (playerHidden && !partyIsHost)) {
    if (!playContext || playContext.videoId !== state.videoId || playerHidden) {
      partyDismissedVideoId = "";
      jumpToPartyTitle(state);
      return;
    }
  }

  if (isNewAction && state.actionBy && state.actionType && state.actionType !== "loaded" && state.actionType !== "hostTransfer") {
    const verb = state.actionType === "paused" ? "paused" : state.actionType === "resumed" ? "resumed" : "jumped to";
    const suffix = state.actionType === "seeked" ? ` ${formatTime(targetTime)}` : ` at ${formatTime(targetTime)}`;
    showToast(`${state.actionBy} ${verb}${suffix}`, 2000);
  }

  if (state.loading) {
    resumeSeconds = Math.floor(targetTime);
    if (!partyIsHost) {
      partyApplyingRemote = true;
      try {
        if (!video.paused) video.pause();
        showPartyReadyCheck();
      } finally {
        setTimeout(() => { partyApplyingRemote = false; }, 350);
      }
    }
    return;
  }

  if (!state.paused) {
    hidePartySyncOverlay(true);
  } else if (!partyIsHost && !partyAllowGuestControls) {
    showPartySyncOverlay("Paused by Host");
  } else {
    hidePartySyncOverlay(true);
  }

  if (video.readyState < 1) {
    resumeSeconds = Math.floor(targetTime);
    return;
  }
  checkPartyDurationMismatch();

  const curT = video.currentTime || 0;
  const signedDrift = targetTime - curT;
  const drift = Math.abs(signedDrift);
  const isExplicitSeek = Boolean(manualForce || (isNewAction && state.actionType === "seeked"));

  if (state.paused) {
    resetPartyPlaybackRate();
    const willSeekPaused = Boolean(Number.isFinite(video.duration) && drift > 2.0);
    lockPartyRemoteApply(willSeekPaused ? 5000 : 600, willSeekPaused);
    if (!video.paused) video.pause();
    if (willSeekPaused) {
      video.currentTime = Math.min(video.duration, targetTime);
    }
    if (!partyIsHost && !partyAllowGuestControls) showPartySyncOverlay("Paused by Host");
    else hidePartySyncOverlay(true);
    return;
  }

  if (!manualForce && !isExplicitSeek && Date.now() < partyLocalSeekUntil) {
    return;
  }

  const seekThreshold = isExplicitSeek ? PARTY_DRIFT_SEC : PARTY_HARD_SEEK_SEC;
  const willSeek = Boolean(Number.isFinite(video.duration) && drift > seekThreshold);
  if (willSeek) {
    const busyBuffering = isMkvActivelySeeking() || (!isExplicitSeek && (video.seeking || video.readyState < 3));
    if (!manualForce && busyBuffering) {
      partyDeferredSeekState = state;
      return;
    }
    partyDeferredSeekState = null;
    resetPartyPlaybackRate();
    lockPartyRemoteApply(6000, true);
    video.currentTime = Math.min(video.duration, targetTime);
  } else if (!isExplicitSeek && drift >= PARTY_RATE_DRIFT_SEC && !video.paused && video.readyState >= 3) {
    // Gentle micro-sync via playbackRate (0.94x / 1.06x) instead of hard-seeking on heartbeats
    const nudgeRate = signedDrift > 0 ? 1.06 : 0.94;
    if (video.playbackRate !== nudgeRate) video.playbackRate = nudgeRate;
    if (partyDriftResetTimer) clearTimeout(partyDriftResetTimer);
    partyDriftResetTimer = setTimeout(() => {
      partyDriftResetTimer = null;
      if (video.playbackRate === 1.06 || video.playbackRate === 0.94) video.playbackRate = 1;
    }, 4500);
  } else if (drift < 0.75) {
    resetPartyPlaybackRate();
  }

  if (video.paused) {
    if (!willSeek) lockPartyRemoteApply(1200, false);
    video.play().then(() => {
      hidePartySyncOverlay(true);
    }).catch(() => {
      showPartySyncOverlay("Tap to Sync & Play");
    });
  }
}

async function reconnectWatchPartyInPlace() {
  if (!partyRoom || !partyCode || !navigator.onLine || partyReconnectingRoom) return;
  partyReconnectingRoom = true;
  partyLastAutoReconnectAt = Date.now();
  const saved = {
    code: partyCode,
    isHost: partyIsHost,
    joinedAt: partyJoinedAt || Date.now(),
    hostEpoch: partyHostEpoch || 0,
    allowGuestControls: partyAllowGuestControls,
    stagedStart: partyStagedStart,
    readyVideoId: partyReadyVideoId,
    lastHostMedia: partyLastHostMedia
  };
  try {
    await joinWatchParty(saved.code, saved.isHost, { reconnect: true, saved });
  } finally {
    partyReconnectingRoom = false;
  }
}

async function joinWatchParty(code, asHost = false, opts = {}) {
  const isReconnect = Boolean(opts && opts.reconnect);
  const saved = opts?.saved || null;
  const cleanCode = String(code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleanCode.length < 4) {
    if (!isReconnect) showToast("Enter a valid room code.");
    return;
  }
  if (!navigator.onLine) {
    if (!isReconnect) showToast("Watch Party requires an internet connection.");
    return;
  }

  if (!isReconnect && partyRoom && partyCode === cleanCode) {
    showToast(`Already in room ${cleanCode}`);
    refreshWatchPartySheetIfOpen();
    return;
  }

  if (!isReconnect) {
    markAllFriendInvitesForRoomExpired(cleanCode);
    dismissFriendBannerIfMatches({ roomCode: cleanCode });
  }

  if (isReconnect) {
    stopPartyHostHeartbeat();
    if (partyPeerSyncTimer) { clearInterval(partyPeerSyncTimer); partyPeerSyncTimer = null; }
    const oldRoom = partyRoom;
    partyRoom = null;
    if (oldRoom) {
      try { await oldRoom.leave(); } catch (e) {}
    }
    partySuppressJoinToastsUntil = Date.now() + 6000;
  } else {
    await leaveWatchParty(true);
    partySuppressJoinToastsUntil = Date.now() + 3500;
    showToast(asHost ? `Starting party ${cleanCode}...` : `Joining party ${cleanCode}...`, 2200);
  }

  try {
    const { joinRoom } = await loadTrystero();
    if (video && video.playbackRate !== 1) {
      video.playbackRate = 1;
      updateMediaSessionPosition();
    }
    partyRoom = joinRoom({ appId: PARTY_APP_ID, identity: "none" }, cleanCode);
    partyCode = cleanCode;
    partyIsHost = isReconnect && saved ? saved.isHost : asHost;
    partyJoinedAt = isReconnect && saved ? saved.joinedAt : Date.now();
    partyHostEpoch = isReconnect && saved ? saved.hostEpoch : (asHost ? Date.now() : 0);
    partyAllowGuestControls = isReconnect && saved ? saved.allowGuestControls : false;
    partyPeerCount = 0;
    partyPeerNames = new Map();
    partyActivePeers = new Set();
    if (!isReconnect) {
      clearAllDisconnectedPartyPeers();
      partyLastAppliedSeq = 0;
      partyDismissedVideoId = "";
    } else if (saved) {
      partyStagedStart = saved.stagedStart;
      partyReadyVideoId = saved.readyVideoId;
      partyLastHostMedia = saved.lastHostMedia;
    }
    partyLastHeartbeatTime = null;

    const selfInfo = await partyRoom.getSelf();
    partySelfId = selfInfo?.userId || selfInfo?.peerId || ("u_" + Math.random().toString(36).slice(2, 8));

    partyState = partyRoom.makeState("party", null);
    partyState.onChange(next => {
      if (next) applyRemotePartyState({ ...next, _receivedAt: Date.now() });
    });

    partyPingState = partyRoom.makeState("ping", null);
    partyPingState.onChange(ping => {
      if (ping) handleIncomingPartyPing(ping);
    });
    const existingPing = partyPingState.get?.();
    if (existingPing) handleIncomingPartyPing(existingPing);
    publishPartySelfProfile(false);

    partyChatState = partyRoom.makeState("chat", null);
    partyLastChatId = "";
    partyChatState.onChange(data => {
      if (!data || !data.text) return;
      if (data.senderId && data.senderId === partySelfId) return;
      if (data.deviceId && data.deviceId === getPartyDeviceId()) return;
      const cid = String(data.id || `${data.senderId || ""}_${data.ts || 0}`);
      if (cid === partyLastChatId) return;
      if (data.ts && Math.abs(Date.now() - Number(data.ts)) > 15000) return;
      partyLastChatId = cid;
      const who = String(data.name || partyPeerNames.get(data.senderId)?.name || "Guest").trim().slice(0, 24);
      const msg = String(data.text || "").trim().slice(0, 120);
      if (msg) showToast(`${who}: ${msg}`, 3600);
    });

    partyFriendReqState = partyRoom.makeState("freq", null);
    partyLastFriendReqId = "";
    partyFriendReqState.onChange(data => {
      if (!data || typeof data !== "object") return;
      handleIncomingPartyFriendReq(data, data.senderId || "");
    });

    partyKickState = partyRoom.makeState("kick", null);
    partyLastKickId = "";
    partyKickState.onChange(data => {
      if (!data || typeof data !== "object") return;
      handleIncomingPartyKick(data);
    });

    partySendHello = null;
    partySendFriendReq = null;
    if (typeof partyRoom.makeAction === "function") {
      try {
        const [sendHello, onHello] = partyRoom.makeAction("hello");
        partySendHello = sendHello;
        onHello((data, peerId) => {
          if (!peerId || !data) return;
          applyPeerProfile(peerId, data);
        });
      } catch (e) {}
      try {
        const [sendFriendReq, onFriendReq] = partyRoom.makeAction("friendReq");
        partySendFriendReq = sendFriendReq;
        onFriendReq((data, peerId) => {
          if (!peerId || !data) return;
          handleIncomingPartyFriendReq(data, peerId);
        });
      } catch (e) {}
    }

    appendPartyLog("ROOM", `Joined ${cleanCode} as ${partyIsHost ? "HOST" : "GUEST"} (self=${partySelfId} reconnect=${isReconnect} makeAction=${typeof partyRoom.makeAction === "function"})`);

    partyRoom.onUserJoin(rawPeer => {
      const peerId = extractTrysteroPeerId(rawPeer);
      if (partyLeaving || !peerId || peerId === partySelfId) return;
      partyIntentionallyLeftPeers.delete(peerId);
      const wasInGrace = clearDisconnectedPartyPeer(peerId);
      appendPartyLog("PEER", `onUserJoin peer=${peerId} wasInGrace=${wasInGrace}`);
      partyActivePeers.add(peerId);
      partyPeerCount = partyActivePeers.size;
      updatePartyHudBadge();
      const curPing = partyPingState?.get?.();
      if (curPing) handleIncomingPartyPing(curPing);
      // Announce identity promptly and retry twice so both sides complete hello before any transient drop
      const d1 = partyIsHost ? 50 : 150;
      const d2 = partyIsHost ? 500 : 750;
      const d3 = partyIsHost ? 1400 : 1750;
      setTimeout(() => { if (partyRoom) broadcastPartyHello(peerId); }, d1);
      setTimeout(() => { if (partyRoom) broadcastPartyHello(peerId); }, d2);
      setTimeout(() => { if (partyRoom) broadcastPartyHello(peerId); }, d3);
      const recentLeft = partyRecentPeerNames.get(peerId);
      const suppressJoin = wasInGrace || Date.now() < partySuppressJoinToastsUntil || Boolean(recentLeft && (Date.now() - recentLeft.leftAt) < 120000);
      if (recentLeft && !partyPeerNames.has(peerId) && recentLeft.name && recentLeft.name !== "Guest") {
        partyPeerNames.set(peerId, { name: recentLeft.name, isHost: false, deviceId: "", readyFor: "", ts: Date.now() });
      }
      const known = partyPeerNames.get(peerId)?.name;
      if (!suppressJoin) {
        if (known) {
          showToast(`${known} joined the Watch Party (${partyPeerCount + 1} watching)`);
        } else {
          // Wait for a verified hello profile before showing a join toast (prevents phantom "Guest joined" toasts)
          const t = setTimeout(() => {
            partyJoinToastTimers.delete(peerId);
          }, 5000);
          partyJoinToastTimers.set(peerId, t);
        }
      }
      if (partyIsHost) {
        if (hasActivePartyPlayer()) broadcastPartyState(true);
        else broadcastPartyIdle();
      }
      refreshWatchPartySheetIfOpen();
    });

    partyRoom.onUserLeave(rawPeer => {
      const peerId = extractTrysteroPeerId(rawPeer);
      if (partyLeaving || !peerId) return;
      appendPartyLog("PEER", `onUserLeave peer=${peerId} active=${partyActivePeers.has(peerId)}`);
      if (!partyActivePeers.has(peerId)) return;
      startPeerDisconnectGrace(peerId);
    });

    partyRoom.onError(err => {
      appendPartyLog("ERR", `Trystero error: ${err?.code || ""} ${err?.message || err}`);
      console.warn("[Party] Trystero error:", err?.code || "", err?.message || err);
    });

    if (partyPeerSyncTimer) clearInterval(partyPeerSyncTimer);
    partyPeerSyncTimer = setInterval(() => {
      if (!partyRoom || document.hidden) return;
      syncLivePartyPeerCount();
    }, 5000);

    if (partyIsHost) {
      if (hasActivePartyPlayer()) broadcastPartyState(true);
      else broadcastPartyIdle();
      startPartyHostHeartbeat();
    } else {
      const existing = partyState.get?.();
      if (existing) applyRemotePartyState({ ...existing, _receivedAt: Date.now() });
    }

    updatePartyHudBadge();
    if (!document.getElementById("bottomSheet").classList.contains("hidden")) {
      openWatchPartySheet();
    }
  } catch (err) {
    console.error("[Party] Failed to join:", err);
    await leaveWatchParty(true);
    showToast("Could not connect to Watch Party. Check your connection and try again.");
  }
}

async function leaveWatchParty(silent = false) {
  if (partyLeaving) return;
  partyLeaving = true;
  if (partySeekBroadcastTimer) { clearTimeout(partySeekBroadcastTimer); partySeekBroadcastTimer = null; }
  partyDeferredSeekState = null;
  partyLocalSeekUntil = 0;
  try {
  const leavingCode = partyCode;
  const wasHostLeaving = Boolean(partyIsHost);
  if (partyRoom) appendPartyLog("ROOM", `Leaving ${leavingCode} (silent=${silent} host=${partyIsHost})`);
  if (partyRoom && wasHostLeaving && leavingCode) {
    broadcastInviteCancelForRoom(leavingCode);
  }
  stopPartyHostHeartbeat();
  if (partyPeerSyncTimer) { clearInterval(partyPeerSyncTimer); partyPeerSyncTimer = null; }
  if (partyFgResumeTimer) { clearTimeout(partyFgResumeTimer); partyFgResumeTimer = null; }
  resetPartyPlaybackRate();
  const roomToLeave = partyRoom;
  if (roomToLeave) {
    publishPartySelfProfile(true);
    // Give WebRTC data channels a brief moment to flush leaving=true so peers don't enter 60s Reconnecting
    await new Promise(r => setTimeout(r, 180));
  }
  hidePartySyncOverlay(true);
  if (roomToLeave) {
    try { await roomToLeave.leave(); } catch (e) {}
  }
  for (const t of partyJoinToastTimers.values()) clearTimeout(t);
  partyJoinToastTimers.clear();
  partyIntentionallyLeftPeers.clear();
  clearAllDisconnectedPartyPeers();
  partyRoom = null;
  partyState = null;
  partyPingState = null;
  partyChatState = null;
  partyFriendReqState = null;
  partyKickState = null;
  partyLastChatId = "";
  partyLastFriendReqId = "";
  partyLastKickId = "";
  partyActivePeers = new Set();
  partySendHello = null;
  partySendFriendReq = null;
  partyCode = "";
  partySelfId = "";
  partyIsHost = false;
  partyHostEpoch = 0;
  partyAllowGuestControls = false;
  partyPeerCount = 0;
  partyPeerNames = new Map();
  partyRecentPeerNames = new Map();
  partySuppressJoinToastsUntil = 0;
  partyDurationWarnedKey = "";
  partyLastAutoReconnectAt = 0;
  partyReconnectingRoom = false;
  partyLastPeerSeenAt = 0;
  partyReadyVideoId = "";
  partyStagedStart = false;
  partyLastHeartbeatTime = null;
  partyLastState = null;
  partyLastAppliedSeq = 0;
  partyDismissedVideoId = "";
  updatePartyHudBadge();
  if (!silent) showToast("Left Watch Party");
  } finally {
    partyLeaving = false;
  }
}

function getPartyShareUrl() {
  return `${window.location.origin}${window.location.pathname}#party=${encodeURIComponent(partyCode)}`;
}

function sendWatchPartyChat(rawText) {
  if (!partyRoom || !partyChatState) return false;
  const text = String(rawText || "").trim().slice(0, 120);
  if (!text) return false;
  if (partyPeerCount === 0) {
    showToast("No one else is connected yet.");
    return false;
  }
  const name = getPartyDisplayName() || (partyIsHost ? "Host" : "Guest");
  const id = `${partySelfId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  partyLastChatId = id;
  try {
    partyChatState.set({ id, senderId: partySelfId, deviceId: getPartyDeviceId(), name, text, ts: Date.now() });
  } catch (e) {}
  showToast(`Sent: ${text}`, 1800);
  return true;
}

async function copyWatchPartyCode() {
  if (!partyCode) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(partyCode);
      showToast(`Room code ${partyCode} copied`);
      return;
    }
  } catch (e) {}
  showToast(`Room code: ${partyCode}`, 3600);
}

async function shareWatchPartyInvite() {
  if (!partyCode) return;
  const msg = `Join my Vanta Watch Party! Open Vanta → Watch Party and enter code: ${partyCode}`;
  if (navigator.share) {
    try {
      await navigator.share({ title: `Vanta Watch Party (${partyCode})`, text: msg });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(msg);
      showToast(`Invite message copied (Code: ${partyCode})`);
      return;
    }
  } catch (e) {}
  showToast(`Room code: ${partyCode}`, 3600);
}

function openWatchPartySheet(opts = null) {
  clearTimeout(hudTimer);
  if (!opts?.isRefresh && navigator.onLine) reannounceOfflineFriends();
  const body = document.getElementById("sheetBody");
  openSheet("Watch Party", "", resolvePlayerMenuBackOpts(opts));
  body.innerHTML = "";
  renderPendingFriendRequestsInSheet(body);

  if (partyRoom) {
    syncLivePartyPeerCount(true);
    const reconnectingCount = partyDisconnectedPeers.size;
    const peerText = partyPeerCount > 0
      ? `${partyPeerCount + 1} watching • Synced${reconnectingCount > 0 ? ` (${reconnectingCount} reconnecting…)` : ""}`
      : (reconnectingCount > 0
        ? "Reconnecting… (60s grace window)"
        : "Waiting for others to join...");
    const info = document.createElement("div");
    info.style.cssText = "background:rgba(99,102,241,0.14); border:1px solid rgba(167,139,250,0.35); border-radius:14px; padding:14px; margin-bottom:12px;";
    info.innerHTML = `
      <div style="font-size:0.76rem; color:var(--muted); font-weight:600;">ROOM CODE (${partyIsHost ? "HOST" : "GUEST"})</div>
      <div style="font-size:1.5rem; font-weight:800; letter-spacing:0.14em; margin:4px 0 6px;">${escHtml(partyCode)}</div>
      <div style="font-size:0.82rem; color:#cbd5e1;">${escHtml(peerText)}</div>
    `;
    body.appendChild(info);

    // In Room participant list (strictly driven by partyActivePeers; single Host invariant + star highlight for Friends)
    const myName = getPartyDisplayName() || (partyIsHost ? "Host" : "Guest");
    const rosterEntries = [{ pid: partySelfId, label: `${myName} (You${partyIsHost ? " · Host" : ""})`, canPromote: false, isFriend: false }];
    let hasHostEntry = Boolean(partyIsHost);
    const inRoomFriendSecrets = new Set();
    for (const pid of partyActivePeers) {
      const p = partyPeerNames.get(pid);
      const peerIsHost = Boolean(!partyIsHost && !hasHostEntry && p?.isHost);
      let label = "Guest";
      if (p?.name) {
        if (peerIsHost) hasHostEntry = true;
        const suffix = (peerIsHost && p.name.toLowerCase() !== "host") ? " (Host)" : "";
        label = `${p.name}${suffix}`;
      } else if (!hasHostEntry) {
        label = "Host";
        hasHostEntry = true;
      }
      const matchedFriend = findFriendByDeviceId(p?.deviceId, p?.friendSelfId);
      if (matchedFriend?.secret) inRoomFriendSecrets.add(matchedFriend.secret);
      rosterEntries.push({
        pid,
        label,
        canPromote: Boolean(partyIsHost && !peerIsHost),
        isFriend: Boolean(matchedFriend)
      });
    }

    const rosterBox = document.createElement("div");
    rosterBox.style.cssText = "background:rgba(255,255,255,0.04); border:1px solid var(--border); border-radius:12px; padding:10px 12px; margin-bottom:12px;";
    for (const d of partyDisconnectedPeers.values()) {
      const showHostBit = Boolean(!hasHostEntry && d.isHost && d.name.toLowerCase() !== "host");
      if (showHostBit) hasHostEntry = true;
      const roleBit = showHostBit ? " · Host" : "";
      rosterEntries.push({ pid: d.peerId, label: `${d.name}${roleBit} (Reconnecting…)`, canPromote: false, reconnecting: true, isFriend: Boolean(findFriendByDeviceId(d.deviceId, d.friendSelfId)) });
    }
    const rosterTitle = document.createElement("div");
    rosterTitle.style.cssText = "font-size:0.72rem; color:var(--muted); font-weight:600; margin-bottom:7px;";
    rosterTitle.textContent = `IN ROOM (${partyPeerCount + partyDisconnectedPeers.size + 1})`;
    rosterBox.appendChild(rosterTitle);

    const pillsWrap = document.createElement("div");
    pillsWrap.style.cssText = "display:flex; flex-wrap:wrap; gap:6px;";
    rosterEntries.forEach(entry => {
      const isOtherActive = Boolean(entry.pid && entry.pid !== partySelfId && !entry.reconnecting && partyActivePeers.has(entry.pid));
      if (isOtherActive) {
        const pillBtn = document.createElement("button");
        pillBtn.type = "button";
        pillBtn.style.cssText = entry.isFriend
          ? "background:rgba(250,204,21,0.16); border:1px solid rgba(250,204,21,0.52); color:#fef08a; font-size:0.76rem; font-weight:600; padding:5px 10px; border-radius:999px; cursor:pointer; display:inline-flex; align-items:center; gap:5px;"
          : "background:rgba(99,102,241,0.22); border:1px solid rgba(167,139,250,0.45); color:#e2e8f0; font-size:0.76rem; font-weight:600; padding:5px 10px; border-radius:999px; cursor:pointer; display:inline-flex; align-items:center; gap:5px;";
        pillBtn.innerHTML = `${entry.isFriend ? `<span style="color:#facc15;">★</span>` : ""}<span>${escHtml(entry.label)}</span><span style="opacity:0.7; font-size:0.7rem;">▾</span>`;
        pillBtn.onclick = () => openPartyParticipantSheet(entry.pid, entry.label, entry.canPromote);
        pillsWrap.appendChild(pillBtn);
      } else {
        const span = document.createElement("span");
        span.style.cssText = entry.reconnecting
          ? "background:rgba(245,158,11,0.14); border:1px solid rgba(245,158,11,0.38); color:#fde68a; font-size:0.76rem; font-weight:600; padding:5px 10px; border-radius:999px;"
          : "background:rgba(99,102,241,0.18); border:1px solid rgba(167,139,250,0.3); color:#e2e8f0; font-size:0.76rem; font-weight:600; padding:5px 10px; border-radius:999px;";
        span.textContent = entry.label;
        pillsWrap.appendChild(span);
      }
    });
    rosterBox.appendChild(pillsWrap);
    if (rosterEntries.some(r => r.pid && r.pid !== partySelfId && !r.reconnecting)) {
      const hint = document.createElement("div");
      hint.style.cssText = "font-size:0.7rem; color:var(--muted); margin-top:7px;";
      hint.textContent = partyIsHost
        ? "Tap a participant to friend, message, make host, or kick."
        : "Tap a participant to add as friend or message.";
      rosterBox.appendChild(hint);
    }
    body.appendChild(rosterBox);

    // Quick Chat (ephemeral presets + custom short message)
    const chatBox = document.createElement("div");
    chatBox.style.cssText = "background:rgba(255,255,255,0.04); border:1px solid var(--border); border-radius:12px; padding:10px 12px; margin-bottom:12px;";
    const chatTitle = document.createElement("div");
    chatTitle.style.cssText = "font-size:0.72rem; color:var(--muted); font-weight:600; margin-bottom:7px;";
    chatTitle.textContent = "QUICK CHAT";
    chatBox.appendChild(chatTitle);

    const presets = ["Hold on, pause!", "Buffering…", "Back in a sec", "Rewind a bit", "Ready!"];
    const chipsWrap = document.createElement("div");
    chipsWrap.className = "party-chat-chips";
    presets.forEach(txt => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "party-chat-chip";
      chip.textContent = txt;
      chip.onclick = () => sendWatchPartyChat(txt);
      chipsWrap.appendChild(chip);
    });
    chatBox.appendChild(chipsWrap);

    const chatInputRow = document.createElement("div");
    chatInputRow.className = "custom-addon-add-row";
    chatInputRow.style.marginBottom = "0";
    chatInputRow.innerHTML = `
      <input id="partyQuickChatIn" type="text" maxlength="100" placeholder="Send a quick message..." style="width:100%; padding:8px 11px; border-radius:10px; border:1px solid var(--border); background:rgba(8,9,16,0.85); color:var(--text); font-size:0.84rem; outline:none;" />
      <button type="button" class="btn-secondary" id="partyQuickChatSendBtn" style="padding:0 13px; font-size:0.8rem;">Send</button>
    `;
    const sendCustom = () => {
      const inp = chatInputRow.querySelector("#partyQuickChatIn");
      const val = (inp?.value || "").trim();
      if (!val) return;
      if (sendWatchPartyChat(val) && inp) inp.value = "";
    };
    chatInputRow.querySelector("#partyQuickChatSendBtn").onclick = sendCustom;
    chatInputRow.querySelector("#partyQuickChatIn").onkeydown = e => {
      if (e.key === "Enter") { e.preventDefault(); sendCustom(); }
    };
    chatBox.appendChild(chatInputRow);
    body.appendChild(chatBox);

    if (partyLastState?.videoId && partyLastState?.title) {
      const nowWatching = document.createElement("div");
      nowWatching.style.cssText = "background:rgba(255,255,255,0.05); border:1px solid var(--border); border-radius:12px; padding:11px 13px; margin-bottom:12px; display:flex; align-items:center; justify-content:space-between; gap:10px;";
      const liveTime = formatTime(computePartyTargetTime(partyLastState));
      const statusLabel = partyLastState.loading ? "Loading" : (partyLastState.paused ? "Paused" : "Playing");
      nowWatching.innerHTML = `
        <div style="min-width:0;">
          <div style="font-size:0.72rem; color:var(--muted); font-weight:600;">NOW WATCHING</div>
          <div style="font-size:0.88rem; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(partyLastState.title)}</div>
          <div style="font-size:0.75rem; color:var(--progress);">${escHtml(statusLabel)} • ${escHtml(liveTime)}</div>
        </div>
      `;
      if (!partyIsHost) {
        const jumpBtn = document.createElement("button");
        jumpBtn.className = "btn-secondary";
        jumpBtn.style.cssText = "padding:8px 12px; font-size:0.78rem; flex-shrink:0;";
        const sameOpen = !playerOverlay.classList.contains("hidden") && playContext?.videoId === partyLastState.videoId;
        jumpBtn.textContent = sameOpen ? "Resync" : "Jump In";
        jumpBtn.onclick = () => {
          closeSheet();
          applyRemotePartyState(partyLastState, true);
        };
        nowWatching.appendChild(jumpBtn);
      }
      body.appendChild(nowWatching);
    } else if (partyIsHost && partyLastHostMedia?.videoId && !hasActivePartyPlayer()) {
      const resumeBox = document.createElement("div");
      resumeBox.style.cssText = "background:rgba(255,255,255,0.05); border:1px solid var(--border); border-radius:12px; padding:11px 13px; margin-bottom:12px; display:flex; align-items:center; justify-content:space-between; gap:10px;";
      resumeBox.innerHTML = `
        <div style="min-width:0;">
          <div style="font-size:0.72rem; color:var(--muted); font-weight:600;">QUICK RESUME</div>
          <div style="font-size:0.88rem; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(partyLastHostMedia.title)}</div>
          <div style="font-size:0.75rem; color:var(--progress);">Resume at ${escHtml(formatTime(partyLastHostMedia.time || 0))}</div>
        </div>
      `;
      const resBtn = document.createElement("button");
      resBtn.className = "btn-primary";
      resBtn.style.cssText = "padding:8px 13px; font-size:0.78rem; flex-shrink:0;";
      resBtn.textContent = "Resume";
      resBtn.onclick = () => {
        const m = partyLastHostMedia;
        closeSheet();
        startPlayback(m.item, m.type, m.videoId, m.title, m.time || 0, m.backdrop || "", false);
      };
      resumeBox.appendChild(resBtn);
      body.appendChild(resumeBox);
    } else if (!partyIsHost) {
      const waitingBox = document.createElement("div");
      waitingBox.style.cssText = "background:rgba(255,255,255,0.04); border:1px solid var(--border); border-radius:12px; padding:11px 13px; margin-bottom:12px;";
      waitingBox.innerHTML = `
        <div style="font-size:0.72rem; color:var(--muted); font-weight:600;">STATUS</div>
        <div style="font-size:0.85rem; color:#cbd5e1; margin-top:2px;">Waiting for host to pick a title...</div>
      `;
      body.appendChild(waitingBox);
    }

    const inRoomNameRow = document.createElement("div");
    inRoomNameRow.className = "custom-addon-add-row";
    inRoomNameRow.style.marginBottom = "10px";
    inRoomNameRow.innerHTML = `
      <input id="partyInRoomNameIn" type="text" maxlength="24" value="${escHtml(getPartyDisplayName())}" placeholder="Your display name" style="width:100%; padding:9px 12px; border-radius:12px; border:1px solid var(--border); background:rgba(8,9,16,0.85); color:var(--text); font-size:0.85rem; outline:none;" />
      <button class="btn-secondary" id="partyInRoomSaveBtn" style="padding:0 14px; font-size:0.82rem;">Save</button>
    `;
    inRoomNameRow.querySelector("#partyInRoomSaveBtn").onclick = () => {
      const saved = setPartyDisplayName(inRoomNameRow.querySelector("#partyInRoomNameIn").value);
      showToast(saved ? `Display name set to ${saved}` : "Display name cleared");
      openWatchPartySheet();
    };
    body.appendChild(inRoomNameRow);

    const btnRow = document.createElement("div");
    btnRow.style.cssText = "display:flex; gap:10px; margin-bottom:10px;";
    const copyCodeBtn = document.createElement("button");
    copyCodeBtn.className = "btn-secondary";
    copyCodeBtn.style.flex = "1";
    copyCodeBtn.textContent = "Copy Code";
    copyCodeBtn.onclick = copyWatchPartyCode;
    const shareBtn = document.createElement("button");
    shareBtn.className = "btn-primary";
    shareBtn.style.flex = "1.3";
    shareBtn.textContent = "Share Invite";
    shareBtn.onclick = shareWatchPartyInvite;
    btnRow.appendChild(copyCodeBtn);
    btnRow.appendChild(shareBtn);
    body.appendChild(btnRow);

    if (partyIsHost) {
      const ctrlToggle = document.createElement("button");
      ctrlToggle.className = "sheet-option";
      ctrlToggle.innerHTML = `
        <div>
          <div class="sheet-option-main">Playback Controls</div>
          <div class="sheet-option-sub">${partyAllowGuestControls ? "Everyone can pause, play &amp; seek" : "Host only (guests auto-sync)"}</div>
        </div>
        <span style="font-size:0.8rem; color:var(--progress); font-weight:700;">${partyAllowGuestControls ? "Everyone" : "Host Only"}</span>
      `;
      ctrlToggle.onclick = () => {
        partyAllowGuestControls = !partyAllowGuestControls;
        if (hasActivePartyPlayer()) broadcastPartyState(true);
        else broadcastPartyIdle();
        openWatchPartySheet();
      };
      body.appendChild(ctrlToggle);
    }

    renderFriendsSectionInSheet(body, true, inRoomFriendSecrets);

    const leaveBtn = document.createElement("button");
    leaveBtn.className = "btn-secondary";
    leaveBtn.style.cssText = "width:100%; color:var(--danger); margin-top:2px;";
    leaveBtn.textContent = "Leave Watch Party";
    leaveBtn.onclick = async () => {
      closeSheet();
      await leaveWatchParty();
    };
    body.appendChild(leaveBtn);
    return;
  }

  const nameRow = document.createElement("div");
  nameRow.className = "custom-addon-add-row";
  nameRow.style.marginBottom = "12px";
  const curName = getPartyDisplayName();
  nameRow.innerHTML = `
    <input id="partyNameIn" type="text" maxlength="24" value="${escHtml(curName)}" placeholder="Your name (optional, e.g. Alex)" style="width:100%; padding:10px 12px; border-radius:12px; border:1px solid var(--border); background:rgba(8,9,16,0.85); color:var(--text); font-size:0.88rem; outline:none;" />
    <button class="btn-secondary" id="partySaveNameBtn" style="padding:0 14px;">Save</button>
  `;
  nameRow.querySelector("#partySaveNameBtn").onclick = () => {
    const saved = setPartyDisplayName(nameRow.querySelector("#partyNameIn").value);
    showToast(saved ? `Display name set to ${saved}` : "Display name cleared");
  };
  body.appendChild(nameRow);

  const desc = document.createElement("p");
  desc.style.cssText = "color:var(--muted); font-size:0.84rem; line-height:1.45; margin:0 0 14px;";
  desc.textContent = "Watch together remotely in sync. Enter a room code to jump straight to the host's movie or episode — each person streams independently so one slow connection won't buffer the group.";
  body.appendChild(desc);

  const hostBtn = document.createElement("button");
  hostBtn.className = "btn-primary";
  hostBtn.style.cssText = "width:100%; margin-bottom:14px;";
  hostBtn.textContent = "Host New Watch Party";
  hostBtn.onclick = () => {
    setPartyDisplayName(nameRow.querySelector("#partyNameIn").value);
    joinWatchParty(generatePartyCode(), true);
  };
  body.appendChild(hostBtn);

  const joinRow = document.createElement("div");
  joinRow.className = "custom-addon-add-row";
  joinRow.innerHTML = `
    <input id="partyCodeIn" type="text" maxlength="10" placeholder="Enter room code (e.g. V7K2P9)" style="width:100%; padding:11px 12px; border-radius:12px; border:1px solid var(--border); background:rgba(8,9,16,0.85); color:var(--text); font-size:0.92rem; text-transform:uppercase; letter-spacing:0.08em; outline:none;" onkeydown="if(event.key==='Enter'){event.preventDefault(); document.getElementById('partyJoinBtn')?.click();}" />
    <button class="btn-secondary" id="partyJoinBtn" style="padding:0 18px;">Join</button>
  `;
  joinRow.querySelector("#partyJoinBtn").onclick = () => {
    setPartyDisplayName(nameRow.querySelector("#partyNameIn").value);
    const val = joinRow.querySelector("#partyCodeIn").value;
    joinWatchParty(val, false);
  };
  body.appendChild(joinRow);
  renderFriendsSectionInSheet(body, false);
}

// Hook intentional play/pause/seek into Watch Party sync (never stalls/buffering)
video.addEventListener("canplay", () => {
  if (partyRoom && playContext?.videoId && !playContext.isLive) {
    if (partyIsHost) markLocalPartyReady();
    else renderPartyReadyCheck();
  }
});
video.addEventListener("playing", () => {
  if (partyRoom && !partyIsHost && partyLastState && (partyLastState.loading || (partyLastState.paused && !partyAllowGuestControls))) {
    partyApplyingRemote = true;
    try {
      video.pause();
      if (partyLastState.loading) showPartyReadyCheck();
      else showPartySyncOverlay("Paused by Host");
    } finally {
      setTimeout(() => { partyApplyingRemote = false; }, 350);
    }
    return;
  }
  if (partyIsHost && partyStagedStart) partyStagedStart = false;
  hidePartySyncOverlay();
  if (partyRoom && !partyApplyingRemote && (partyIsHost || partyAllowGuestControls)) {
    if (partyLastState?.loading || partyLastState?.paused) {
      broadcastPartyState(true, { loading: false, pausedOverride: false, actionType: "resumed" });
    }
  }
});
video.addEventListener("play", () => {
  if (partyRoom && !partyIsHost && partyLastState && (partyLastState.loading || (partyLastState.paused && !partyAllowGuestControls))) {
    return;
  }
  if (partyIsHost && partyStagedStart) partyStagedStart = false;
  hidePartySyncOverlay();
  if (partyRoom && !partyApplyingRemote && Date.now() > partySuppressBroadcastUntil && (partyIsHost || partyAllowGuestControls)) {
    if (video.readyState >= 2 && playerOverlay.classList.contains("is-playing")) {
      broadcastPartyState(true, { loading: false, pausedOverride: false, actionType: "resumed" });
    }
  }
});
video.addEventListener("pause", () => {
  if (partyRoom && !partyApplyingRemote && Date.now() > partySuppressBroadcastUntil && !video.ended && (partyIsHost || partyAllowGuestControls)) {
    if (playerOverlay.classList.contains("is-playing") && !video.seeking && !isMkvActivelySeeking() && video.readyState >= 2) {
      broadcastPartyState(true, { loading: false, pausedOverride: true, actionType: "paused" });
    }
  }
});
function flushDeferredPartySeek() {
  if (!partyDeferredSeekState || !partyRoom || partyIsHost || partyLeaving) return;
  if (isMkvActivelySeeking() || video.seeking || video.readyState < 3) return;
  if (Date.now() < partyLocalSeekUntil) return;
  const deferred = partyDeferredSeekState;
  partyDeferredSeekState = null;
  setTimeout(() => {
    if (partyRoom && !partyIsHost && !partyLeaving && !isMkvActivelySeeking() && !video.seeking && video.readyState >= 3) {
      applyRemotePartyState({ ...deferred, _receivedAt: Date.now() }, false);
    }
  }, 150);
}
video.addEventListener("canplay", flushDeferredPartySeek);
video.addEventListener("playing", flushDeferredPartySeek);
video.addEventListener("seeked", () => {
  flushDeferredPartySeek();
  if (partyRoom && !partyApplyingRemote && Date.now() > partySuppressBroadcastUntil && (partyIsHost || partyAllowGuestControls)) {
    if (playerOverlay.classList.contains("is-playing") && !isMkvActivelySeeking()) {
      if (partySeekBroadcastTimer) clearTimeout(partySeekBroadcastTimer);
      partySeekBroadcastTimer = setTimeout(() => {
        partySeekBroadcastTimer = null;
        partyLocalSeekUntil = 0;
        if (partyRoom && !partyLeaving && !partyApplyingRemote && playerOverlay.classList.contains("is-playing") && !isMkvActivelySeeking()) {
          broadcastPartyState(true, {
            pausedOverride: Boolean(video.paused),
            actionType: "seeked"
          });
        }
      }, 400);
    }
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    lastAppHiddenAt = Date.now();
    if (partyFgResumeTimer) { clearTimeout(partyFgResumeTimer); partyFgResumeTimer = null; }
    if (friendFgReconnectTimer) { clearTimeout(friendFgReconnectTimer); friendFgReconnectTimer = null; }
    return;
  }
  const hiddenDurationMs = lastAppHiddenAt ? (Date.now() - lastAppHiddenAt) : 0;
  lastAppHiddenAt = 0;
  if (navigator.onLine) {
    if (friendFgReconnectTimer) clearTimeout(friendFgReconnectTimer);
    friendFgReconnectTimer = setTimeout(() => {
      friendFgReconnectTimer = null;
      if (!document.hidden && navigator.onLine) {
        syncFriendRooms(hiddenDurationMs > 3000);
      }
    }, 1200);
  }
  if (!partyRoom) return;
  partySuppressJoinToastsUntil = Date.now() + 4500;
  syncLivePartyPeerCount();
  const latestPing = partyPingState?.get?.();
  if (latestPing) handleIncomingPartyPing(latestPing);
  broadcastPartyHello();
  refreshWatchPartySheetIfOpen();

  // Delay playback state sync after foreground return so iOS finishes waking the hardware decoder & WebRTC socket
  if (partyFgResumeTimer) clearTimeout(partyFgResumeTimer);
  partyFgResumeTimer = setTimeout(() => {
    partyFgResumeTimer = null;
    if (!partyRoom || document.hidden) return;
    syncLivePartyPeerCount();
    if (partyActivePeers.size === 0 && (partyDisconnectedPeers.size > 0 || !partyIsHost) &&
        navigator.onLine && !partyReconnectingRoom && (Date.now() - partyLastAutoReconnectAt) > 15000) {
      reconnectWatchPartyInPlace();
      return;
    }
    broadcastPartyHello();
    if (partyIsHost) {
      if (hasActivePartyPlayer()) {
        if (video.paused || video.readyState >= 3) {
          broadcastPartyState(true);
        } else {
          const onReady = () => {
            if (partyRoom && partyIsHost && hasActivePartyPlayer()) broadcastPartyState(true);
          };
          video.addEventListener("playing", onReady, { once: true });
        }
      } else {
        broadcastPartyIdle();
      }
    } else {
      const latest = partyState?.get?.();
      if (latest) applyRemotePartyState({ ...latest, _receivedAt: Date.now() });
    }
    refreshWatchPartySheetIfOpen();
    setTimeout(() => {
      if (partyRoom && !document.hidden) broadcastPartyHello();
    }, 2000);
  }, 1500);
});


// --- One-Tap Setup Link Builder & Importer (#setup=...) ---
function encodeSetupPayload(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeSetupPayload(raw) {
  const val = String(raw || "").trim();
  if (!val) return null;
  // Also support bare proxy URL like #setup=https://my-worker.workers.dev
  if (/^https?:\/\//i.test(val)) {
    return { v: 1, proxy: normalizeProxyUrl(val) };
  }
  try {
    const padded = val.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((val.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return (parsed && typeof parsed === "object") ? parsed : null;
  } catch (e) {
    return null;
  }
}

function extractSetupTokenFromInput(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  const hashMatch = raw.match(/#setup=([^&\s]+)/i) || raw.match(/(?:^|[?&])setup=([^&#\s]+)/i);
  if (hashMatch) {
    try { return decodeURIComponent(hashMatch[1]); } catch (e) { return hashMatch[1]; }
  }
  return raw;
}

function isStandalonePwa() {
  return Boolean(window.navigator.standalone || window.matchMedia?.("(display-mode: standalone)")?.matches);
}

// --- Serverless Watch Party Friends, Invites & Messaging (Trystero) ---
const PARTY_FRIENDS_KEY = "vanta_party_friends_v1";
const PARTY_FRIENDS_BY_PROFILE_KEY = "vanta_party_friends_by_profile_v1";
const PARTY_FRIEND_SELF_IDS_KEY = "vanta_friend_self_ids_v1";
const PARTY_FRIEND_MSGS_KEY = "vanta_friend_msgs_v1";
let partySendFriendReq = null;
const friendRooms = new Map();
const friendUnreadCounts = new Map();
let activeFriendChatSecret = "";

function getActiveFriendScopeKey() {
  if (!authKey) return "local";
  return activeProfile?.id ? String(activeProfile.id) : "master";
}

function getMasterFriendScopeKey() {
  const master = cachedAccountProfiles.find(p => p && p.isMaster);
  if (master?.id) return String(master.id);
  if (activeProfile?.id && activeProfile.isMaster) return String(activeProfile.id);
  return authKey ? "master" : "local";
}

function loadFriendsByProfileMap() {
  try {
    const raw = localStorage.getItem(PARTY_FRIENDS_BY_PROFILE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
  } catch (e) { return {}; }
}

function saveFriendsByProfileMap(map) {
  try {
    localStorage.setItem(PARTY_FRIENDS_BY_PROFILE_KEY, JSON.stringify(map || {}));
  } catch (e) {}
}

function loadFriendSelfIdsMap() {
  try {
    const raw = localStorage.getItem(PARTY_FRIEND_SELF_IDS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed : {};
  } catch (e) { return {}; }
}

function saveFriendSelfIdsMap(map) {
  try {
    localStorage.setItem(PARTY_FRIEND_SELF_IDS_KEY, JSON.stringify(map || {}));
  } catch (e) {}
}

function getFriendSelfId(scopeKey = getActiveFriendScopeKey()) {
  const scope = String(scopeKey || "local");
  const map = loadFriendSelfIdsMap();
  if (map[scope] && typeof map[scope] === "string") return map[scope];
  const generated = "fs_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  map[scope] = generated;
  saveFriendSelfIdsMap(map);
  if (scope !== "local" && (masterAuthKey || authKey)) {
    schedulePushVantaCloudConfig();
  }
  return generated;
}

function getSyncableFriendsByProfile() {
  const map = loadFriendsByProfileMap();
  const out = {};
  Object.entries(map).forEach(([scope, arr]) => {
    if (!scope || scope === "local" || !Array.isArray(arr)) return;
    out[scope] = arr
      .filter(f => f && f.secret && f.name)
      .slice(0, 20)
      .map(f => ({
        deviceId: String(f.deviceId || ""),
        friendId: String(f.friendId || ""),
        name: String(f.name || "Friend").trim().slice(0, 24),
        secret: String(f.secret),
        addedAt: Number(f.addedAt) || Date.now()
      }));
  });
  return out;
}

function getSyncableFriendSelfIds() {
  const map = loadFriendSelfIdsMap();
  const out = {};
  Object.entries(map).forEach(([scope, val]) => {
    if (!scope || scope === "local" || typeof val !== "string" || !val) return;
    out[scope] = val;
  });
  return out;
}

function mergeFriendSelfIdsFromCloud(cloudIds) {
  if (!cloudIds || typeof cloudIds !== "object") return false;
  const map = loadFriendSelfIdsMap();
  let changed = false;
  Object.entries(cloudIds).forEach(([scope, val]) => {
    if (!scope || scope === "local" || typeof val !== "string" || !val) return;
    if (map[scope] !== val) {
      map[scope] = val;
      changed = true;
    }
  });
  if (changed) saveFriendSelfIdsMap(map);
  return changed;
}

function normalizeFriendEntry(f) {
  if (!f || !f.secret || !f.name) return null;
  return {
    deviceId: String(f.deviceId || ""),
    friendId: String(f.friendId || ""),
    name: String(f.name || "Friend").trim().slice(0, 24),
    secret: String(f.secret),
    addedAt: Number(f.addedAt) || Date.now()
  };
}

function loadWatchPartyFriends(scopeKey = getActiveFriendScopeKey()) {
  const scope = String(scopeKey || "local");
  const mySelfId = loadFriendSelfIdsMap()[scope] || "";
  const map = loadFriendsByProfileMap();
  if (Array.isArray(map[scope])) {
    return map[scope].filter(f => f && f.secret && f.name && (!mySelfId || !f.friendId || f.friendId !== mySelfId));
  }
  // One-time migration from legacy flat PARTY_FRIENDS_KEY into master/local scope
  const canMigrateLegacy = scope === "local" || scope === "master" || (activeProfile?.id === scope && activeProfile.isMaster);
  if (canMigrateLegacy) {
    try {
      const legacyRaw = localStorage.getItem(PARTY_FRIENDS_KEY);
      if (legacyRaw) {
        const parsed = JSON.parse(legacyRaw);
        if (Array.isArray(parsed) && parsed.length) {
          const clean = parsed.map(normalizeFriendEntry).filter(Boolean).slice(0, 20);
          map[scope] = clean;
          saveFriendsByProfileMap(map);
          localStorage.removeItem(PARTY_FRIENDS_KEY);
          return clean;
        }
      }
    } catch (e) {}
  }
  return [];
}

function saveWatchPartyFriends(list, scopeKey = getActiveFriendScopeKey()) {
  const scope = String(scopeKey || "local");
  const map = loadFriendsByProfileMap();
  map[scope] = (list || []).map(normalizeFriendEntry).filter(Boolean).slice(0, 20);
  saveFriendsByProfileMap(map);
}

function mergeWatchPartyFriendsForScope(scopeKey, incomingList) {
  if (!Array.isArray(incomingList) || !incomingList.length) return false;
  const cur = loadWatchPartyFriends(scopeKey);
  const bySecret = new Map(cur.map(f => [f.secret, f]));
  let changed = false;
  incomingList.forEach(raw => {
    const f = normalizeFriendEntry(raw);
    if (!f) return;
    const prev = bySecret.get(f.secret);
    if (!prev) {
      bySecret.set(f.secret, f);
      changed = true;
    } else {
      if (f.name && f.name !== prev.name && f.addedAt > (prev.addedAt || 0)) {
        prev.name = f.name;
        changed = true;
      }
      if (f.friendId && !prev.friendId) {
        prev.friendId = f.friendId;
        changed = true;
      }
    }
  });
  if (changed) saveWatchPartyFriends(Array.from(bySecret.values()), scopeKey);
  return changed;
}

function applyCloudFriendsByProfile(cloudMap, replaceExisting = false) {
  if (!cloudMap || typeof cloudMap !== "object") return false;
  const localMap = loadFriendsByProfileMap();
  let changed = false;
  Object.entries(cloudMap).forEach(([scope, arr]) => {
    if (!scope || scope === "local" || !Array.isArray(arr)) return;
    if (replaceExisting) {
      const clean = arr.map(normalizeFriendEntry).filter(Boolean).slice(0, 20);
      const prevJson = JSON.stringify(localMap[scope] || []);
      const nextJson = JSON.stringify(clean);
      if (prevJson !== nextJson) {
        localMap[scope] = clean;
        changed = true;
      }
    } else {
      if (mergeWatchPartyFriendsForScope(scope, arr)) changed = true;
    }
  });
  if (replaceExisting && changed) saveFriendsByProfileMap(localMap);
  return changed;
}

function findFriendByDeviceId(deviceId, friendId = "") {
  if (!deviceId && !friendId) return null;
  const mySelfId = getFriendSelfId();
  if (friendId && friendId === mySelfId) return null;
  const list = loadWatchPartyFriends();
  if (friendId) {
    const exact = list.find(f => f.friendId && f.friendId === friendId);
    if (exact) return exact;
    if (deviceId) return list.find(f => !f.friendId && f.deviceId && f.deviceId === deviceId) || null;
    return null;
  }
  return list.find(f => !f.friendId && f.deviceId && f.deviceId === deviceId) ||
    list.find(f => f.deviceId && f.deviceId === deviceId) || null;
}

function findFriendBySecret(secret) {
  if (!secret) return null;
  return loadWatchPartyFriends().find(f => f.secret === secret) || null;
}

function addOrUpdateFriendRecord({ deviceId = "", friendId = "", name = "Friend", secret }) {
  if (!secret) return null;
  if (friendId && friendId === getFriendSelfId()) return null;
  const list = loadWatchPartyFriends();
  const cleanName = String(name || "Friend").trim().slice(0, 24) || "Friend";
  const idx = list.findIndex(f =>
    f.secret === secret ||
    (friendId && f.friendId && f.friendId === friendId) ||
    (!friendId && deviceId && !f.friendId && f.deviceId === deviceId)
  );
  const rec = {
    deviceId: String(deviceId || ""),
    friendId: String(friendId || ""),
    name: cleanName,
    secret: String(secret),
    addedAt: Date.now()
  };
  if (idx >= 0) list[idx] = rec;
  else list.unshift(rec);
  saveWatchPartyFriends(list);
  schedulePushVantaCloudConfig();
  syncFriendRooms();
  return rec;
}

function getFriendMsgBucketKey(secret, scopeKey = getActiveFriendScopeKey()) {
  return `${scopeKey}:${secret}`;
}

function getFriendMessagesForSecret(secret, scopeKey = getActiveFriendScopeKey()) {
  const all = loadAllFriendMessages();
  const scopedKey = getFriendMsgBucketKey(secret, scopeKey);
  if (Array.isArray(all[scopedKey])) return all[scopedKey];
  if (Array.isArray(all[secret])) return all[secret];
  return [];
}

function removeFriendRecord(secret) {
  const scope = getActiveFriendScopeKey();
  const list = loadWatchPartyFriends(scope).filter(f => f.secret !== secret);
  saveWatchPartyFriends(list, scope);
  friendUnreadCounts.delete(secret);
  const slot = friendRooms.get(secret);
  if (slot) {
    try { slot.sendLeaving?.(); } catch (e) {}
    const roomToLeave = slot.room;
    friendRooms.delete(secret);
    setTimeout(() => { try { roomToLeave?.leave?.(); } catch (e) {} }, 120);
  }
  const allMsgs = loadAllFriendMessages();
  const scopedKey = getFriendMsgBucketKey(secret, scope);
  let msgsChanged = false;
  if (allMsgs[scopedKey]) { delete allMsgs[scopedKey]; msgsChanged = true; }
  if (allMsgs[secret]) { delete allMsgs[secret]; msgsChanged = true; }
  if (msgsChanged) saveAllFriendMessages(allMsgs);
  schedulePushVantaCloudConfig();
  updateWatchPartyFriendsBadge();
}

function leaveAllFriendRooms() {
  for (const [, slot] of Array.from(friendRooms.entries())) {
    try { slot.room?.leave?.(); } catch (e) {}
  }
  friendRooms.clear();
  friendUnreadCounts.clear();
  activeFriendChatSecret = "";
  updateWatchPartyFriendsBadge();
}

function loadAllFriendMessages() {
  try {
    const raw = localStorage.getItem(PARTY_FRIEND_MSGS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return (parsed && typeof parsed === "object") ? parsed : {};
  } catch (e) { return {}; }
}

function saveAllFriendMessages(map) {
  try { localStorage.setItem(PARTY_FRIEND_MSGS_KEY, JSON.stringify(map || {})); } catch (e) {}
}

function appendFriendMessage(secret, entry, scopeKey = getActiveFriendScopeKey()) {
  if (!secret || !entry) return;
  const map = loadAllFriendMessages();
  const key = getFriendMsgBucketKey(secret, scopeKey);
  const arr = Array.isArray(map[key]) ? map[key] : (Array.isArray(map[secret]) ? map[secret].slice() : []);
  if (entry.id && arr.some(m => m.id === entry.id)) return;
  arr.push(entry);
  map[key] = arr.slice(-30);
  if (map[secret]) delete map[secret];
  saveAllFriendMessages(map);
}

function getTotalFriendUnreadCount() {
  let sum = 0;
  for (const n of friendUnreadCounts.values()) sum += (n || 0);
  return sum;
}

function updateWatchPartyFriendsBadge() {
  const unread = getTotalFriendUnreadCount();
  const statusEl = document.getElementById("settingsWatchPartyStatus");
  if (statusEl && !partyRoom) {
    const onlineCount = Array.from(friendRooms.values()).filter(s => s.verifiedPeers.size > 0).length;
    if (unread > 0) statusEl.textContent = `${unread} new`;
    else if (onlineCount > 0) statusEl.textContent = `${onlineCount} online`;
    else statusEl.textContent = "Open";
  }
}

function isFriendOnline(secret) {
  return Boolean(friendRooms.get(secret)?.verifiedPeers?.size > 0);
}

function dismissFriendBannerIfMatches({ secret = "", roomCode = "" } = {}) {
  const el = document.getElementById("friendActionBanner");
  if (!el || el.classList.contains("hidden") || !activeFriendBannerMeta) return;
  const matchSecret = Boolean(secret && activeFriendBannerMeta.secret === secret);
  const matchRoom = Boolean(roomCode && activeFriendBannerMeta.roomCode && activeFriendBannerMeta.roomCode === String(roomCode).toUpperCase());
  if (matchSecret || matchRoom) {
    el.classList.add("hidden");
    clearTimeout(el._hideTimer);
    activeFriendBannerMeta = null;
  }
}

function markFriendInvitesExpired(secret, roomCode = "", onlyMine = false) {
  if (!secret) return false;
  const scopeKey = getActiveFriendScopeKey();
  const map = loadAllFriendMessages();
  const key = getFriendMsgBucketKey(secret, scopeKey);
  const arr = Array.isArray(map[key]) ? map[key] : (Array.isArray(map[secret]) ? map[secret] : null);
  if (!arr || !arr.length) return false;
  const targetCode = roomCode ? String(roomCode).toUpperCase() : "";
  let changed = false;
  arr.forEach(m => {
    if (!m || !m.inviteCode) return;
    if (onlyMine && m.from !== "me") return;
    if (!onlyMine && roomCode && m.inviteCode !== targetCode) return;
    if (!onlyMine && !roomCode && m.from !== "them") return;
    if (!m.inviteExpired || m.pending) {
      m.inviteExpired = true;
      m.pending = false;
      changed = true;
    }
  });
  if (changed) {
    map[key] = arr;
    if (map[secret] && key !== secret) delete map[secret];
    saveAllFriendMessages(map);
    refreshFriendUIIfOpen(secret);
  }
  return changed;
}

function markAllFriendInvitesForRoomExpired(roomCode) {
  const code = String(roomCode || "").toUpperCase();
  if (!code) return;
  const friends = loadWatchPartyFriends();
  friends.forEach(f => {
    if (f?.secret) markFriendInvitesExpired(f.secret, code, false);
  });
}

function broadcastInviteCancelForRoom(roomCode) {
  const code = String(roomCode || "").toUpperCase();
  if (!code) return;
  const friends = loadWatchPartyFriends();
  const myName = getPartyDisplayName() || activeProfile?.name || "Friend";
  friends.forEach(f => {
    if (!f?.secret) return;
    markFriendInvitesExpired(f.secret, code, true);
    const slot = friendRooms.get(f.secret);
    if (slot?.sendDm && slot.verifiedPeers.size > 0) {
      try {
        slot.sendDm({
          id: `invc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: "invite_cancel",
          senderId: slot.selfId || "",
          name: myName,
          deviceId: getPartyDeviceId(),
          friendSelfId: slot.myFriendSelfId || getFriendSelfId(),
          roomCode: code,
          ts: Date.now()
        }, Array.from(slot.verifiedPeers));
      } catch (e) {}
    }
  });
}

function flushPendingFriendMessages(secret, slot) {
  if (!secret || !slot?.sendDm || slot.verifiedPeers.size === 0) return;
  const scopeKey = slot.scopeKey || getActiveFriendScopeKey();
  const map = loadAllFriendMessages();
  const key = getFriendMsgBucketKey(secret, scopeKey);
  const arr = Array.isArray(map[key]) ? map[key] : (Array.isArray(map[secret]) ? map[secret] : null);
  if (!arr || !arr.length) return;
  const pendingItems = arr.filter(m => m && m.from === "me" && m.pending);
  if (!pendingItems.length) return;

  const targetPids = Array.from(slot.verifiedPeers);
  const friend = findFriendBySecret(secret);
  let sentCount = 0;
  let expiredCount = 0;

  pendingItems.forEach((m, idx) => {
    if (m.inviteCode) {
      const stillInRoom = Boolean(partyRoom && partyCode && partyCode === m.inviteCode);
      if (!stillInRoom) {
        m.pending = false;
        m.inviteExpired = true;
        expiredCount++;
        return;
      }
      const payload = {
        id: m.id || `inv_${m.ts || Date.now()}_${idx}`,
        type: "invite",
        senderId: slot.selfId || "",
        name: m.name || getPartyDisplayName() || activeProfile?.name || "Friend",
        deviceId: getPartyDeviceId(),
        friendSelfId: slot.myFriendSelfId || getFriendSelfId(scopeKey),
        roomCode: m.inviteCode,
        title: m.inviteTitle || "",
        text: m.text || `Invited to Watch Party (${m.inviteCode})`,
        ts: Date.now(),
        queued: true
      };
      setTimeout(() => {
        try { slot.sendDm(payload, targetPids); } catch (e) {}
      }, sentCount * 140);
      m.pending = false;
      sentCount++;
      return;
    }

    const payload = {
      id: m.id || `dm_${m.ts || Date.now()}_${idx}`,
      type: "msg",
      senderId: slot.selfId || "",
      name: m.name || getPartyDisplayName() || activeProfile?.name || "Me",
      deviceId: getPartyDeviceId(),
      friendSelfId: slot.myFriendSelfId || getFriendSelfId(scopeKey),
      text: m.text || "",
      ts: Number(m.ts) || Date.now(),
      queued: true
    };
    setTimeout(() => {
      try { slot.sendDm(payload, targetPids); } catch (e) {}
    }, sentCount * 140);
    m.pending = false;
    sentCount++;
  });

  if (sentCount > 0 || expiredCount > 0) {
    map[key] = arr;
    if (map[secret] && key !== secret) delete map[secret];
    saveAllFriendMessages(map);
    if (sentCount > 0) {
      appendPartyLog("FRIENDS", `Delivered ${sentCount} queued item(s) to ${friend?.name || secret.slice(-4)}`);
    }
    if (expiredCount > 0) {
      appendPartyLog("FRIENDS", `Cleared ${expiredCount} stale queued invite(s) for ${friend?.name || secret.slice(-4)}`);
    }
    refreshFriendUIIfOpen(secret);
  }
}

function reannounceOfflineFriends() {
  if (!navigator.onLine) return;
  const scopeKey = getActiveFriendScopeKey();
  const friends = loadWatchPartyFriends(scopeKey);
  if (!friends.length) return;
  if (friends.some(f => !friendRooms.has(f.secret))) {
    syncFriendRooms();
    return;
  }
  for (const [, slot] of friendRooms.entries()) {
    if (slot.verifiedPeers.size > 0) continue;
    slot.checkExistingPeers?.();
    slot.sendMyHello?.();
  }
}

async function syncFriendRooms(forceReconnect = false) {
  if (!navigator.onLine) return;
  const scopeKey = getActiveFriendScopeKey();
  const myFriendSelfId = getFriendSelfId(scopeKey);
  const friends = loadWatchPartyFriends(scopeKey).slice(0, 20);
  const validSecrets = new Set(friends.map(f => f.secret));

  for (const [sec, slot] of Array.from(friendRooms.entries())) {
    const isStaleOnResume = Boolean(forceReconnect && slot.verifiedPeers.size === 0);
    if (forceReconnect || isStaleOnResume || !validSecrets.has(sec) || slot.scopeKey !== scopeKey || slot.myFriendSelfId !== myFriendSelfId) {
      try { slot.room?.leave?.(); } catch (e) {}
      friendRooms.delete(sec);
    }
  }
  if (!friends.length) { updateWatchPartyFriendsBadge(); return; }

  let joinRoomFn = null;
  try {
    const mod = await loadTrystero();
    joinRoomFn = mod?.joinRoom;
  } catch (e) { return; }
  if (typeof joinRoomFn !== "function") return;
  if (scopeKey !== getActiveFriendScopeKey()) return;

  for (const friend of friends) {
    if (friendRooms.has(friend.secret)) continue;
    try {
      const room = joinRoomFn({ appId: PARTY_APP_ID, identity: "none" }, `vfriend_${friend.secret}`);
      const secTail = String(friend.secret || "").slice(-4);
      const slot = {
        room,
        sendDm: null,
        sendHello: null,
        sendMyHello: null,
        sendLeaving: null,
        checkExistingPeers: null,
        peers: new Set(),
        verifiedPeers: new Set(),
        selfId: "",
        scopeKey,
        myFriendSelfId
      };
      friendRooms.set(friend.secret, slot);
      appendPartyLog("FRIENDS", `Joined channel for ${friend.name} (sec=…${secTail} makeAction=${typeof room.makeAction === "function"} makeState=${typeof room.makeState === "function"})`);

      const handleHello = (data, peerId, fromAction = false) => {
        if (!data || typeof data !== "object") return;
        const pid = String(peerId || data.peerId || "");
        if (!pid || (slot.selfId && pid === slot.selfId)) return;
        if (data.deviceId && data.deviceId === getPartyDeviceId()) return;
        if (data.friendSelfId && data.friendSelfId === myFriendSelfId) {
          appendPartyLog("FRIENDS", `Ignored own device in ${friend.name}'s channel (peer=${pid})`);
          slot.verifiedPeers.delete(pid);
          updateWatchPartyFriendsBadge();
          refreshFriendUIIfOpen(friend.secret);
          return;
        }
        if (data.leaving === true || data.type === "leaving") {
          slot.peers.delete(pid);
          const removed = slot.verifiedPeers.delete(pid);
          if (removed || slot.verifiedPeers.size > 0 && slot.peers.size === 0) {
            if (slot.peers.size === 0) slot.verifiedPeers.clear();
            appendPartyLog("FRIENDS", `${friend.name} signaled offline/removed (peer=${pid})`);
            markFriendInvitesExpired(friend.secret);
            dismissFriendBannerIfMatches({ secret: friend.secret });
            updateWatchPartyFriendsBadge();
            refreshFriendUIIfOpen(friend.secret);
          }
          return;
        }
        if (data.ts && Math.abs(Date.now() - Number(data.ts)) > 25000) return;
        if (fromAction) {
          slot.peers.add(pid);
        } else if (!slot.peers.has(pid)) {
          return;
        }
        const wasOnline = slot.verifiedPeers.size > 0;
        slot.verifiedPeers.add(pid);
        if (data.friendSelfId) {
          const curList = loadWatchPartyFriends(scopeKey);
          const hit = curList.find(x => x.secret === friend.secret);
          if (hit && !hit.friendId) {
            hit.friendId = String(data.friendSelfId);
            saveWatchPartyFriends(curList, scopeKey);
          }
        }
        if (!wasOnline) {
          appendPartyLog("FRIENDS", `${friend.name} verified ONLINE (peer=${pid})`);
          updateWatchPartyFriendsBadge();
          refreshFriendUIIfOpen(friend.secret);
        }
        if (!data.reply) {
          sendMyHello(pid, true);
        }
        flushPendingFriendMessages(friend.secret, slot);
      };

      const seenDmIds = new Set();
      const handleDm = (data, peerId, fromAction = false) => {
        if (!data || typeof data !== "object") return;
        if (data.deviceId && data.deviceId === getPartyDeviceId()) return;
        if (data.friendSelfId && data.friendSelfId === myFriendSelfId) return;
        const maxAgeMs = data.queued ? (7 * 24 * 60 * 60 * 1000) : 30000;
        if (data.ts && Math.abs(Date.now() - Number(data.ts)) > maxAgeMs) return;
        const dmKey = String(data.id || `${data.type || ""}_${data.ts || 0}_${data.text || data.roomCode || ""}`);
        if (seenDmIds.has(dmKey)) return;
        seenDmIds.add(dmKey);
        if (seenDmIds.size > 60) {
          const firstKey = seenDmIds.values().next().value;
          seenDmIds.delete(firstKey);
        }
        if (data.id && getFriendMessagesForSecret(friend.secret, scopeKey).some(m => m && m.id === data.id)) return;
        const pid = String(peerId || data.senderId || "");
        const wasOnline = slot.verifiedPeers.size > 0;
        if (pid && fromAction) {
          slot.peers.add(pid);
          slot.verifiedPeers.add(pid);
        } else if (pid && slot.peers.has(pid)) {
          slot.verifiedPeers.add(pid);
        }
        if (!wasOnline && slot.verifiedPeers.size > 0) {
          appendPartyLog("FRIENDS", `${friend.name} verified ONLINE via DM (peer=${pid})`);
          updateWatchPartyFriendsBadge();
          flushPendingFriendMessages(friend.secret, slot);
        }
        handleIncomingFriendDm(friend.secret, data);
      };

      const processHelloState = val => {
        if (!val || typeof val !== "object") return;
        if (val.friendSelfId || val.peerId) {
          handleHello(val, val.peerId || "", false);
          return;
        }
        Object.values(val).forEach(entry => {
          if (entry && typeof entry === "object") handleHello(entry, entry.peerId || "", false);
        });
      };

      const processDmState = val => {
        if (!val || typeof val !== "object") return;
        if (val.type || val.text || val.roomCode) {
          handleDm(val, val.senderId || "", false);
          return;
        }
        Object.values(val).forEach(entry => {
          if (entry && typeof entry === "object") handleDm(entry, entry.senderId || "", false);
        });
      };

      let actionSendHello = null;
      let actionSendDm = null;
      if (typeof room.makeAction === "function") {
        try {
          const [sHello, onHello] = room.makeAction("fhello");
          actionSendHello = sHello;
          onHello((data, peerId) => handleHello(data, extractTrysteroPeerId(peerId), true));
        } catch (e) {}
        try {
          const [sDm, onDm] = room.makeAction("fdm");
          actionSendDm = sDm;
          onDm((data, peerId) => handleDm(data, extractTrysteroPeerId(peerId), true));
        } catch (e) {}
      }

      let stateSendHello = null;
      let stateSendDm = null;
      if (typeof room.makeState === "function") {
        // Only fall back to makeState for presence when makeAction is unavailable (prevents stale ghost resurrection)
        if (!actionSendHello) {
          try {
            const helloState = room.makeState("fhello", {});
            helloState.onChange(processHelloState);
            stateSendHello = payload => {
              try {
                const prev = helloState.get?.();
                const base = (prev && typeof prev === "object" && !prev.friendSelfId && !prev.peerId) ? prev : {};
                helloState.set({ ...base, [myFriendSelfId]: payload });
              } catch (e) {}
            };
          } catch (e) {}
        }

        if (!actionSendDm) {
          try {
            const dmState = room.makeState("dm", {});
            dmState.onChange(processDmState);
            stateSendDm = payload => {
              try {
                const prev = dmState.get?.();
                const base = (prev && typeof prev === "object" && !prev.type && !prev.text && !prev.roomCode) ? prev : {};
                dmState.set({ ...base, [myFriendSelfId]: payload });
              } catch (e) {}
            };
          } catch (e) {}
        }
      }

      const sendHelloFn = (payload, targetPid = null) => {
        if (actionSendHello) {
          try { actionSendHello(payload, targetPid || undefined); } catch (e) {}
        } else if (stateSendHello) {
          stateSendHello(payload);
        }
      };

      slot.sendDm = (payload, targetPids = null) => {
        if (actionSendDm) {
          try { actionSendDm(payload, (Array.isArray(targetPids) && targetPids.length) ? targetPids : undefined); } catch (e) {}
        } else if (stateSendDm) {
          stateSendDm(payload);
        }
      };

      slot.sendHello = sendHelloFn;
      const sendMyHello = (targetPid = null, isReply = false) => {
        sendHelloFn({
          peerId: slot.selfId || "",
          friendSelfId: myFriendSelfId,
          deviceId: getPartyDeviceId(),
          name: getPartyDisplayName() || activeProfile?.name || "",
          reply: Boolean(isReply),
          ts: Date.now()
        }, targetPid);
      };
      slot.sendMyHello = sendMyHello;
      slot.sendLeaving = () => {
        sendHelloFn({
          type: "leaving",
          leaving: true,
          peerId: slot.selfId || "",
          friendSelfId: myFriendSelfId,
          deviceId: getPartyDeviceId(),
          ts: Date.now()
        });
      };

      const checkExistingPeers = () => {
        if (typeof room.getPeers !== "function") return;
        try {
          const rawPeers = room.getPeers();
          const handlePeerMap = pMap => {
            if (!pMap || typeof pMap !== "object") return;
            const ids = Array.isArray(pMap) ? pMap.map(extractTrysteroPeerId) : Object.keys(pMap);
            ids.forEach(pid => {
              if (!pid || pid === slot.selfId) return;
              if (!slot.peers.has(pid)) {
                slot.peers.add(pid);
                appendPartyLog("FRIENDS", `Found existing peer in ${friend.name}'s channel (peer=${pid})`);
              }
              if (!slot.verifiedPeers.has(pid)) sendMyHello(pid, false);
            });
          };
          if (typeof rawPeers?.then === "function") rawPeers.then(handlePeerMap).catch(() => {});
          else handlePeerMap(rawPeers);
        } catch (e) {}
      };
      slot.checkExistingPeers = checkExistingPeers;

      room.getSelf?.().then(s => {
        slot.selfId = s?.userId || s?.peerId || "";
        sendMyHello(null, false);
        checkExistingPeers();
      }).catch(() => {});
      setTimeout(() => {
        if (friendRooms.get(friend.secret) === slot && slot.verifiedPeers.size === 0) {
          checkExistingPeers();
          sendMyHello(null, false);
        }
      }, 950);

      room.onUserJoin(rawPid => {
        const pid = extractTrysteroPeerId(rawPid);
        if (!pid || pid === slot.selfId) return;
        slot.peers.add(pid);
        appendPartyLog("FRIENDS", `onUserJoin ${friend.name} (peer=${pid} sec=…${secTail})`);
        sendMyHello(pid, false);
        // Unconditional retry so the remote peer always receives our hello even if we verified them first
        setTimeout(() => {
          if (friendRooms.get(friend.secret) === slot && slot.peers.has(pid)) {
            sendMyHello(pid, false);
          }
        }, 450);
        setTimeout(() => {
          if (friendRooms.get(friend.secret) === slot && slot.peers.has(pid) && !slot.verifiedPeers.has(pid)) {
            sendMyHello(pid, false);
          }
        }, 1400);
      });

      room.onUserLeave(rawPid => {
        const pid = extractTrysteroPeerId(rawPid);
        if (!pid) return;
        slot.peers.delete(pid);
        let removed = slot.verifiedPeers.delete(pid);
        if (slot.peers.size === 0 && slot.verifiedPeers.size > 0) {
          slot.verifiedPeers.clear();
          removed = true;
        }
        if (removed) {
          appendPartyLog("FRIENDS", `${friend.name} went offline (peer=${pid})`);
          markFriendInvitesExpired(friend.secret);
          dismissFriendBannerIfMatches({ secret: friend.secret });
          updateWatchPartyFriendsBadge();
          refreshFriendUIIfOpen(friend.secret);
        }
      });
    } catch (e) {
      appendPartyLog("ERR", `Friend channel join failed (${friend.name}): ${e?.message || e}`);
      console.warn("[Friends] Could not join friend channel:", e?.message || e);
    }
  }
  updateWatchPartyFriendsBadge();
}

function refreshFriendUIIfOpen(secret = "") {
  const bd = document.getElementById("bottomSheet");
  if (!bd || bd.classList.contains("hidden") || !bd.classList.contains("is-open")) return;
  const title = document.getElementById("sheetTitle")?.textContent || "";
  if (title === "Watch Party") {
    openWatchPartySheet({ isRefresh: true });
  } else if (activeFriendChatSecret && (!secret || activeFriendChatSecret === secret)) {
    const f = findFriendBySecret(activeFriendChatSecret);
    if (f) openFriendChatSheet(f.secret, { isRefresh: true });
  }
}

function handleIncomingFriendDm(secret, data) {
  if (data?.type === "invite_cancel") {
    const cancelCode = String(data.roomCode || "").toUpperCase();
    markFriendInvitesExpired(secret, cancelCode, false);
    dismissFriendBannerIfMatches({ secret, roomCode: cancelCode });
    appendPartyLog("FRIENDS", `Cleared cancelled invite for room ${cancelCode || "?"}`);
    return;
  }
  const friend = findFriendBySecret(secret);
  const senderName = String(data.name || friend?.name || "Friend").trim().slice(0, 24);
  if (friend && senderName && senderName !== friend.name) {
    const list = loadWatchPartyFriends();
    const hit = list.find(x => x.secret === secret);
    if (hit) { hit.name = senderName; saveWatchPartyFriends(list); }
  }
  const msgEntry = {
    id: String(data.id || `m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
    from: "them",
    name: senderName,
    text: String(data.text || "").trim().slice(0, 200),
    ts: Number(data.ts) || Date.now(),
    ...(data.type === "invite" && data.roomCode ? {
      inviteCode: String(data.roomCode).toUpperCase().slice(0, 12),
      inviteTitle: String(data.title || "").slice(0, 80)
    } : {})
  };
  appendFriendMessage(secret, msgEntry);

  const bd = document.getElementById("bottomSheet");
  const chatSheetOpen = Boolean(
    activeFriendChatSecret === secret &&
    bd && !bd.classList.contains("hidden") && bd.classList.contains("is-open")
  );
  if (!chatSheetOpen) {
    friendUnreadCounts.set(secret, (friendUnreadCounts.get(secret) || 0) + 1);
    updateWatchPartyFriendsBadge();
  } else {
    openFriendChatSheet(secret, { isRefresh: true });
  }

  if (data.type === "invite" && msgEntry.inviteCode) {
    if (partyRoom && partyCode === msgEntry.inviteCode) return;
    showFriendFloatingBanner({
      title: `${senderName} invited you to Watch Party`,
      sub: msgEntry.inviteTitle ? `Watching: ${msgEntry.inviteTitle}` : `Room ${msgEntry.inviteCode}`,
      actionLabel: "Join",
      meta: { type: "invite", secret, roomCode: msgEntry.inviteCode },
      onAccept: () => {
        markFriendInvitesExpired(secret, msgEntry.inviteCode, false);
        closeSheet();
        joinWatchParty(msgEntry.inviteCode, false);
      }
    });
  } else if (!chatSheetOpen && msgEntry.text) {
    showToast(`${senderName}: ${msgEntry.text}`, 3800);
  }
}

function showFriendFloatingBanner({ title, sub = "", actionLabel = "Accept", onAccept, meta = null }) {
  activeFriendBannerMeta = meta || null;
  let el = document.getElementById("friendActionBanner");
  if (!el) {
    el = document.createElement("div");
    el.id = "friendActionBanner";
    el.style.cssText = "position:fixed; top:calc(74px + env(safe-area-inset-top)); left:12px; right:12px; max-width:460px; margin:0 auto; z-index:9950; background:rgba(19,22,38,0.96); backdrop-filter:blur(16px); -webkit-backdrop-filter:blur(16px); border:1px solid rgba(167,139,250,0.45); border-radius:16px; padding:12px 14px; box-shadow:0 12px 32px rgba(0,0,0,0.55); display:flex; align-items:center; justify-content:space-between; gap:10px;";
    document.body.appendChild(el);
  }
  clearTimeout(el._hideTimer);
  el.innerHTML = `
    <div style="min-width:0; flex:1;">
      <div style="font-size:0.86rem; font-weight:700; color:#fff; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(title)}</div>
      ${sub ? `<div style="font-size:0.76rem; color:#cbd5e1; margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(sub)}</div>` : ""}
    </div>
    <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
      <button id="friendBannerAcceptBtn" type="button" class="btn-primary" style="padding:7px 13px; font-size:0.8rem;">${escHtml(actionLabel)}</button>
      <button id="friendBannerCloseBtn" type="button" class="btn-secondary" style="padding:7px 10px; font-size:0.8rem;">✕</button>
    </div>
  `;
  el.classList.remove("hidden");
  el.querySelector("#friendBannerAcceptBtn").onclick = () => {
    el.classList.add("hidden");
    clearTimeout(el._hideTimer);
    activeFriendBannerMeta = null;
    if (onAccept) onAccept();
  };
  el.querySelector("#friendBannerCloseBtn").onclick = () => {
    el.classList.add("hidden");
    clearTimeout(el._hideTimer);
    activeFriendBannerMeta = null;
  };
  el._hideTimer = setTimeout(() => { el.classList.add("hidden"); activeFriendBannerMeta = null; }, 18000);
}

function sendFriendRequestToPeer(peerId) {
  if (!partyRoom || (!partyFriendReqState && !partySendFriendReq) || !peerId) {
    appendPartyLog("FRIENDS", `sendFriendRequestToPeer failed: room=${Boolean(partyRoom)} state=${Boolean(partyFriendReqState)} action=${Boolean(partySendFriendReq)} peer=${peerId}`);
    showToast("Could not send friend request right now.");
    return;
  }
  const peerInfo = partyPeerNames.get(peerId);
  const myName = getPartyDisplayName() || activeProfile?.name || (partyIsHost ? "Host" : "Guest");
  const secret = "vf_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-6);
  const payload = {
    id: `freq_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: "req",
    secret,
    senderId: partySelfId,
    targetPeerId: peerId,
    targetDeviceId: peerInfo?.deviceId || "",
    deviceId: getPartyDeviceId(),
    friendSelfId: getFriendSelfId(),
    name: myName,
    ts: Date.now()
  };
  try {
    if (partyFriendReqState) partyFriendReqState.set(payload);
    else partySendFriendReq(payload, peerId);
    appendPartyLog("FRIENDS", `Sent friend request to ${peerInfo?.name || peerId} (targetDev=${peerInfo?.deviceId || "-"})`);
    showToast(`Friend request sent to ${peerInfo?.name || "participant"}!`);
  } catch (e) {
    appendPartyLog("ERR", `sendFriendRequestToPeer exception: ${e?.message || e}`);
    showToast("Could not send friend request.");
  }
}

function handleIncomingPartyFriendReq(data, peerId) {
  if (!data || typeof data !== "object" || !data.secret) return;
  if (data.deviceId && data.deviceId === getPartyDeviceId()) return;
  if (data.senderId && data.senderId === partySelfId) return;
  if (data.ts && Math.abs(Date.now() - Number(data.ts)) > 25000) return;
  const isForMe = Boolean(
    (!data.targetPeerId && !data.targetDeviceId) ||
    (data.targetPeerId && data.targetPeerId === partySelfId) ||
    (data.targetDeviceId && data.targetDeviceId === getPartyDeviceId())
  );
  if (!isForMe) return;
  const reqId = String(data.id || `${data.type}_${data.secret}_${data.ts || 0}`);
  if (reqId === partyLastFriendReqId) return;
  partyLastFriendReqId = reqId;

  const senderPid = String(peerId || data.senderId || "");
  const senderName = String(data.name || partyPeerNames.get(senderPid)?.name || "Friend").trim().slice(0, 24);
  appendPartyLog("FRIENDS", `Incoming friend ${data.type} from ${senderName} (dev=${data.deviceId || "-"})`);

  if (data.friendSelfId && data.friendSelfId === getFriendSelfId()) {
    appendPartyLog("FRIENDS", `Blocked self-profile friend ${data.type} (same fSelf=${data.friendSelfId})`);
    showToast("Can't add your own profile as a friend.", 3200);
    return;
  }

  if (data.type === "req") {
    const reqObj = {
      secret: data.secret,
      senderPid,
      senderName,
      deviceId: data.deviceId || "",
      friendSelfId: data.friendSelfId || "",
      ts: Date.now()
    };
    partyPendingFriendReqs.set(data.secret, reqObj);
    refreshWatchPartySheetIfOpen();
    showFriendFloatingBanner({
      title: `${senderName} wants to add you as a friend`,
      sub: "Invite each other to Watch Parties & chat anytime",
      actionLabel: "Accept",
      onAccept: () => acceptPendingFriendRequest(data.secret)
    });
  } else if (data.type === "accept") {
    const saved = addOrUpdateFriendRecord({ deviceId: data.deviceId || "", friendId: data.friendSelfId || "", name: senderName, secret: data.secret });
    if (!saved) {
      showToast("Can't add your own profile as a friend.", 3200);
      return;
    }
    showToast(`${senderName} accepted your friend request!`);
    refreshFriendUIIfOpen();
  }
}

function kickPartyPeer(targetPeerId, reason = "kicked") {
  if (!partyRoom || !partyIsHost || !targetPeerId) return;
  const peerInfo = partyPeerNames.get(targetPeerId);
  const name = peerInfo?.name || "Guest";
  const targetDev = peerInfo?.deviceId || "";
  appendPartyLog("KICK", `Host kicking ${name} (peer=${targetPeerId} dev=${targetDev} reason=${reason})`);
  markPeerIntentionallyLeft(targetPeerId, targetDev);
  clearDisconnectedPartyPeer(targetPeerId, targetDev, false);
  prunePartyPeer(targetPeerId);
  partyPeerCount = partyActivePeers.size;
  if (partyKickState) {
    try {
      partyKickState.set({
        id: `kick_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        targetPeerId,
        targetDeviceId: targetDev,
        hostDeviceId: getPartyDeviceId(),
        reason,
        ts: Date.now()
      });
    } catch (e) {}
  }
  updatePartyHudBadge();
  renderPartyReadyCheck();
  showToast(`Removed ${name} from Watch Party`);
  openWatchPartySheet();
}

function handleIncomingPartyKick(data) {
  if (!partyRoom || !data || typeof data !== "object") return;
  if (data.hostDeviceId && data.hostDeviceId === getPartyDeviceId()) return;
  if (data.ts && Math.abs(Date.now() - Number(data.ts)) > 20000) return;
  const kid = String(data.id || `${data.targetPeerId || ""}_${data.ts || 0}`);
  if (kid === partyLastKickId) return;
  const targetsMe = Boolean(
    (data.targetPeerId && data.targetPeerId === partySelfId) ||
    (data.targetDeviceId && data.targetDeviceId === getPartyDeviceId())
  );
  if (!targetsMe) return;
  partyLastKickId = kid;
  appendPartyLog("KICK", `Received kick (reason=${data.reason || "kicked"}) -> leaving room`);
  const msg = data.reason === "timeout"
    ? "Disconnected from Watch Party after 60s timeout."
    : "You were removed from the Watch Party by the host.";
  closeSheet();
  leaveWatchParty(true).then(() => showToast(msg, 3600));
}

function openPartyParticipantSheet(targetPeerId, targetLabel, canPromote = false) {
  if (!partyRoom || !targetPeerId || !partyActivePeers.has(targetPeerId)) return;
  const peerInfo = partyPeerNames.get(targetPeerId);
  const cleanName = peerInfo?.name || targetLabel || "Guest";
  const existingFriend = findFriendByDeviceId(peerInfo?.deviceId, peerInfo?.friendSelfId);

  openSheet(existingFriend ? `★ ${cleanName}` : cleanName, "", { backLabel: "Back", onBack: openWatchPartySheet });
  const body = document.getElementById("sheetBody");
  body.innerHTML = "";

  if (existingFriend) {
    const msgBtn = document.createElement("button");
    msgBtn.className = "btn-primary";
    msgBtn.style.cssText = "width:100%; margin-bottom:10px;";
    msgBtn.textContent = `Message ${existingFriend.name}`;
    msgBtn.onclick = () => openFriendChatSheet(existingFriend.secret);
    body.appendChild(msgBtn);
  } else {
    const addBtn = document.createElement("button");
    addBtn.className = "btn-primary";
    addBtn.style.cssText = "width:100%; margin-bottom:10px;";
    addBtn.textContent = `Add ${cleanName} as Friend`;
    addBtn.onclick = () => {
      sendFriendRequestToPeer(targetPeerId);
      openWatchPartySheet();
    };
    body.appendChild(addBtn);
  }

  if (canPromote && partyIsHost) {
    const hostBtn = document.createElement("button");
    hostBtn.className = "btn-secondary";
    hostBtn.style.cssText = "width:100%; margin-bottom:10px;";
    hostBtn.textContent = `Make ${cleanName} Host`;
    hostBtn.onclick = () => openConfirmMakeHostSheet(targetPeerId, targetLabel);
    body.appendChild(hostBtn);

    const kickBtn = document.createElement("button");
    kickBtn.className = "btn-secondary";
    kickBtn.style.cssText = "width:100%; margin-bottom:10px; color:var(--danger);";
    kickBtn.textContent = `Kick ${cleanName}`;
    kickBtn.onclick = () => kickPartyPeer(targetPeerId, "kicked");
    body.appendChild(kickBtn);
  }

  const backBtn = document.createElement("button");
  backBtn.className = "btn-secondary";
  backBtn.style.width = "100%";
  backBtn.textContent = "Back";
  backBtn.onclick = openWatchPartySheet;
  body.appendChild(backBtn);
}

async function sendWatchPartyInviteToFriend(secret) {
  const friend = findFriendBySecret(secret);
  if (!friend) return;
  if (!partyRoom) {
    await joinWatchParty(generatePartyCode(), true);
  }
  if (!partyCode) return;
  await syncFriendRooms();
  const slot = friendRooms.get(secret);
  const myName = getPartyDisplayName() || activeProfile?.name || "Friend";
  const mediaTitle = hasActivePartyPlayer() ? (playContext?.title || "") : (partyLastState?.title || "");
  const payload = {
    id: `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: "invite",
    senderId: slot?.selfId || "",
    name: myName,
    deviceId: getPartyDeviceId(),
    friendSelfId: getFriendSelfId(),
    roomCode: partyCode,
    title: mediaTitle,
    text: mediaTitle ? `Invited to Watch Party: ${mediaTitle} (${partyCode})` : `Invited to Watch Party (${partyCode})`,
    ts: Date.now()
  };
  const isLiveInvite = Boolean(slot?.sendDm && slot.verifiedPeers.size > 0);
  appendFriendMessage(secret, {
    id: payload.id, from: "me", name: myName, text: payload.text, ts: payload.ts,
    inviteCode: partyCode, inviteTitle: mediaTitle,
    ...(isLiveInvite ? {} : { pending: true })
  });
  if (isLiveInvite) {
    try {
      slot.sendDm(payload, Array.from(slot.verifiedPeers));
      appendPartyLog("FRIENDS", `Sent invite to ${friend.name} for room ${partyCode}`);
      showToast(`Invited ${friend.name} to room ${partyCode}!`);
      refreshFriendUIIfOpen(secret);
      return;
    } catch (e) {}
  }
  appendPartyLog("FRIENDS", `Invite queued locally (pending) — ${friend.name} offline (room=${partyCode})`);
  showToast(`${friend.name} is offline — invite queued while you're in ${partyCode}.`, 3400);
  refreshFriendUIIfOpen(secret);
}

function sendDirectMessageToFriend(secret, text) {
  const clean = String(text || "").trim().slice(0, 200);
  if (!clean) return false;
  const friend = findFriendBySecret(secret);
  if (!friend) return false;
  const slot = friendRooms.get(secret);
  const myName = getPartyDisplayName() || activeProfile?.name || "Me";
  const payload = {
    id: `dm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: "msg",
    senderId: slot?.selfId || "",
    name: myName,
    deviceId: getPartyDeviceId(),
    friendSelfId: getFriendSelfId(),
    text: clean,
    ts: Date.now()
  };
  const isLive = Boolean(slot?.sendDm && slot.verifiedPeers.size > 0);
  appendFriendMessage(secret, { id: payload.id, from: "me", name: myName, text: clean, ts: payload.ts, ...(isLive ? {} : { pending: true }) });
  if (isLive) {
    try { slot.sendDm(payload, Array.from(slot.verifiedPeers)); } catch (e) {}
  } else {
    appendPartyLog("FRIENDS", `Queued offline DM for ${friend.name}`);
    showToast(`${friend.name} is offline — queued until both are online.`, 2800);
  }
  return true;
}

function acceptPendingFriendRequest(secret) {
  const req = partyPendingFriendReqs.get(secret);
  if (!req) return;
  partyPendingFriendReqs.delete(secret);
  const saved = addOrUpdateFriendRecord({ deviceId: req.deviceId || "", friendId: req.friendSelfId || "", name: req.senderName, secret: req.secret });
  if (!saved) {
    appendPartyLog("FRIENDS", `Blocked accepting self-profile friend request from ${req.senderName}`);
    showToast("Can't add your own profile as a friend.", 3200);
    refreshWatchPartySheetIfOpen();
    return;
  }
  const myName = getPartyDisplayName() || activeProfile?.name || (partyIsHost ? "Host" : "Guest");
  const acceptPayload = {
    id: `facc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: "accept",
    secret: req.secret,
    senderId: partySelfId,
    targetPeerId: req.senderPid,
    targetDeviceId: req.deviceId || "",
    deviceId: getPartyDeviceId(),
    friendSelfId: getFriendSelfId(),
    name: myName,
    ts: Date.now()
  };
  try {
    if (partyFriendReqState) partyFriendReqState.set(acceptPayload);
    else partySendFriendReq?.(acceptPayload, req.senderPid);
  } catch (e) {}
  appendPartyLog("FRIENDS", `Accepted friend request from ${req.senderName}`);
  showToast(`Added ${req.senderName} to Friends!`);
  refreshWatchPartySheetIfOpen();
}

function renderPendingFriendRequestsInSheet(body) {
  if (!partyPendingFriendReqs.size) return;
  const box = document.createElement("div");
  box.style.cssText = "background:rgba(167,139,250,0.12); border:1px solid rgba(167,139,250,0.38); border-radius:12px; padding:10px 12px; margin:0 0 12px;";
  const header = document.createElement("div");
  header.style.cssText = "font-size:0.72rem; color:#c4b5fd; font-weight:700; margin-bottom:7px;";
  header.textContent = `PENDING FRIEND REQUESTS (${partyPendingFriendReqs.size})`;
  box.appendChild(header);

  let idx = 0;
  for (const req of partyPendingFriendReqs.values()) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 0;" + (idx > 0 ? " border-top:1px solid rgba(255,255,255,0.08);" : "");
    row.innerHTML = `
      <div style="font-size:0.84rem; font-weight:600; color:#f8fafc; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escHtml(req.senderName)}</div>
      <div style="display:flex; gap:6px; flex-shrink:0;">
        <button type="button" class="btn-primary req-acc-btn" style="padding:5px 11px; font-size:0.75rem;">Accept</button>
        <button type="button" class="btn-secondary req-dis-btn" style="padding:5px 9px; font-size:0.75rem;">✕</button>
      </div>
    `;
    row.querySelector(".req-acc-btn").onclick = () => acceptPendingFriendRequest(req.secret);
    row.querySelector(".req-dis-btn").onclick = () => {
      partyPendingFriendReqs.delete(req.secret);
      openWatchPartySheet();
    };
    box.appendChild(row);
    idx++;
  }
  body.appendChild(box);
}

function renderFriendsSectionInSheet(body, inRoom = false, excludeSecrets = null) {
  const allFriends = loadWatchPartyFriends();
  const friends = (inRoom && excludeSecrets && excludeSecrets.size > 0)
    ? allFriends.filter(f => !excludeSecrets.has(f.secret))
    : allFriends;
  if (inRoom && !friends.length) return;

  const box = document.createElement("div");
  box.style.cssText = "background:rgba(255,255,255,0.04); border:1px solid var(--border); border-radius:12px; padding:10px 12px; margin:12px 0;";
  const header = document.createElement("div");
  header.style.cssText = "display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;";
  header.innerHTML = `<span style="font-size:0.72rem; color:var(--muted); font-weight:600;">${inRoom ? "INVITE FRIENDS" : `FRIENDS (${friends.length})`}</span>`;
  box.appendChild(header);

  if (!friends.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "font-size:0.78rem; color:var(--muted); line-height:1.4;";
    empty.textContent = "Join a Watch Party and tap a participant's name to add them here for 1-tap invites & messages.";
    box.appendChild(empty);
    body.appendChild(box);
    return;
  }

  friends.forEach((f, idx) => {
    const online = isFriendOnline(f.secret);
    const unread = friendUnreadCounts.get(f.secret) || 0;
    const row = document.createElement("div");
    row.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 0; border-top:1px solid rgba(255,255,255,0.06);";
    if (idx === 0) row.style.borderTop = "none";
    const statusDot = online ? "#4ade80" : "#64748b";
    row.innerHTML = `
      <div style="display:flex; align-items:center; gap:9px; min-width:0; flex:1;">
        <div style="position:relative; flex-shrink:0;">
          ${buildProfileAvatarHtml({ id: f.deviceId || f.secret, name: f.name }, 32, idx, false)}
          <span style="position:absolute; right:-1px; bottom:-1px; width:10px; height:10px; border-radius:50%; background:${statusDot}; border:2px solid #141726;"></span>
        </div>
        <div style="min-width:0;">
          <div style="font-size:0.84rem; font-weight:600; color:#f1f5f9; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escHtml(f.name)}${unread > 0 ? ` <span class="sub-tag-badge">${unread}</span>` : ""}</div>
          <div style="font-size:0.72rem; color:${online ? "#4ade80" : "var(--muted)"};">${online ? "Online" : "Offline"}</div>
        </div>
      </div>
      <div style="display:flex; gap:6px; flex-shrink:0;">
        <button type="button" class="btn-secondary friend-chat-btn" style="padding:6px 10px; font-size:0.75rem;">Chat</button>
        <button type="button" class="btn-primary friend-inv-btn" style="padding:6px 10px; font-size:0.75rem;">Invite</button>
      </div>
    `;
    row.querySelector(".friend-chat-btn").onclick = () => openFriendChatSheet(f.secret);
    row.querySelector(".friend-inv-btn").onclick = () => sendWatchPartyInviteToFriend(f.secret);
    box.appendChild(row);
  });
  body.appendChild(box);
}

function openFriendChatSheet(secret, opts = null) {
  const friend = findFriendBySecret(secret);
  if (!friend) { openWatchPartySheet(); return; }
  activeFriendChatSecret = secret;
  friendUnreadCounts.set(secret, 0);
  updateWatchPartyFriendsBadge();

  const online = isFriendOnline(secret);
  if (!opts?.isRefresh && !online && navigator.onLine) reannounceOfflineFriends();
  openSheet(friend.name, "", { backLabel: "Back", onBack: () => { activeFriendChatSecret = ""; openWatchPartySheet(); } });
  const body = document.getElementById("sheetBody");
  body.innerHTML = "";

  const topRow = document.createElement("div");
  topRow.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px;";
  topRow.innerHTML = `
    <span style="font-size:0.78rem; color:${online ? "#4ade80" : "var(--muted)"}; font-weight:600;">● ${online ? "Online in Vanta" : "Offline"}</span>
    <div style="display:flex; gap:6px;">
      <button id="friendChatBackBtn" type="button" class="btn-secondary" style="padding:6px 10px; font-size:0.75rem;">← Party</button>
      <button id="friendChatInviteBtn" type="button" class="btn-primary" style="padding:6px 10px; font-size:0.75rem;">Invite</button>
    </div>
  `;
  topRow.querySelector("#friendChatBackBtn").onclick = () => { activeFriendChatSecret = ""; openWatchPartySheet(); };
  topRow.querySelector("#friendChatInviteBtn").onclick = () => sendWatchPartyInviteToFriend(secret);
  body.appendChild(topRow);

  const msgs = getFriendMessagesForSecret(secret);
  const log = document.createElement("div");
  log.id = "friendChatLog";
  log.style.cssText = "background:rgba(8,9,16,0.7); border:1px solid var(--border); border-radius:12px; padding:10px; max-height:38vh; overflow-y:auto; display:flex; flex-direction:column; gap:8px; margin-bottom:10px;";
  if (!msgs.length) {
    log.innerHTML = `<div style="color:var(--muted); font-size:0.8rem; text-align:center; padding:14px 4px;">No messages yet. Say hi or send a Watch Party invite!</div>`;
  } else {
    msgs.forEach(m => {
      const mine = m.from === "me";
      const bubble = document.createElement("div");
      bubble.style.cssText = `align-self:${mine ? "flex-end" : "flex-start"}; max-width:85%; background:${mine ? "rgba(99,102,241,0.3)" : "rgba(255,255,255,0.07)"}; border:1px solid ${mine ? "rgba(167,139,250,0.4)" : "var(--border)"}; border-radius:12px; padding:8px 11px; font-size:0.83rem; color:#f1f5f9;`;
      bubble.innerHTML = `<div>${escHtml(m.text)}</div>${mine && m.pending ? `<div style="font-size:0.68rem; color:var(--muted); margin-top:3px;">Pending · sends when online</div>` : ""}`;
      if (m.inviteCode && !mine) {
        const inThisRoom = Boolean(partyRoom && partyCode === m.inviteCode);
        const isExpired = Boolean(m.inviteExpired || (m.ts && (Date.now() - Number(m.ts)) > 30 * 60 * 1000));
        const jBtn = document.createElement("button");
        jBtn.type = "button";
        jBtn.className = (inThisRoom || isExpired) ? "btn-secondary" : "btn-primary";
        jBtn.style.cssText = "margin-top:6px; padding:5px 10px; font-size:0.74rem; width:100%;" + (isExpired && !inThisRoom ? " opacity:0.65;" : "");
        if (inThisRoom) {
          jBtn.textContent = `In Room ${m.inviteCode}`;
          jBtn.disabled = true;
        } else if (isExpired) {
          jBtn.textContent = `Invite Expired (${m.inviteCode})`;
          jBtn.disabled = true;
        } else {
          jBtn.textContent = `Join Room ${m.inviteCode}`;
          jBtn.onclick = () => {
            markFriendInvitesExpired(secret, m.inviteCode, false);
            activeFriendChatSecret = "";
            closeSheet();
            joinWatchParty(m.inviteCode, false);
          };
        }
        bubble.appendChild(jBtn);
      }
      log.appendChild(bubble);
    });
  }
  body.appendChild(log);
  setTimeout(() => { log.scrollTop = log.scrollHeight; }, 20);

  const inputRow = document.createElement("div");
  inputRow.className = "custom-addon-add-row";
  inputRow.style.marginBottom = "10px";
  inputRow.innerHTML = `
    <input id="friendDmInput" type="text" maxlength="200" placeholder="Message ${escHtml(friend.name)}..." style="width:100%; padding:10px 12px; border-radius:12px; border:1px solid var(--border); background:rgba(8,9,16,0.85); color:var(--text); font-size:0.86rem; outline:none;" />
    <button id="friendDmSendBtn" type="button" class="btn-primary" style="padding:0 14px; font-size:0.82rem;">Send</button>
  `;
  const doSend = () => {
    const inp = inputRow.querySelector("#friendDmInput");
    const val = (inp?.value || "").trim();
    if (!val) return;
    if (sendDirectMessageToFriend(secret, val)) {
      openFriendChatSheet(secret);
    }
  };
  inputRow.querySelector("#friendDmSendBtn").onclick = doSend;
  inputRow.querySelector("#friendDmInput").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); doSend(); } };
  body.appendChild(inputRow);

  const rmBtn = document.createElement("button");
  rmBtn.type = "button";
  rmBtn.className = "btn-secondary";
  rmBtn.style.cssText = "width:100%; color:var(--danger); font-size:0.8rem; padding:8px;";
  rmBtn.textContent = `Remove ${friend.name}`;
  rmBtn.onclick = () => {
    removeFriendRecord(secret);
    activeFriendChatSecret = "";
    showToast(`Removed ${friend.name} from Friends`);
    openWatchPartySheet();
  };
  body.appendChild(rmBtn);
}

let qrModPromise = null;
async function renderSetupQrCode(canvas, text) {
  if (!canvas || !text || !navigator.onLine) return false;
  try {
    if (!qrModPromise) {
      qrModPromise = import("https://esm.run/qrcode").catch(() => import("https://esm.sh/qrcode"));
    }
    const mod = await qrModPromise;
    const QR = mod?.default || mod;
    if (typeof QR?.toCanvas !== "function") return false;
    await QR.toCanvas(canvas, text, {
      width: 184,
      margin: 1,
      errorCorrectionLevel: "L",
      color: { dark: "#0b0c16", light: "#ffffff" }
    });
    return true;
  } catch (e) {
    qrModPromise = null;
    return false;
  }
}

function openSetupLinkBuilder() {
  openSheet("Create Setup Link", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = "";

  const curProxy = (localStorage.getItem("alder_proxy") || DEFAULT_PROXY || "").trim();
  const curTmdb = (localStorage.getItem("vanta_tmdb_key") || DEFAULT_TMDB_KEY || "").trim();
  const curRes = localStorage.getItem("alder_res") || "1080p";
  const curSize = localStorage.getItem("vanta_stream_size") || "balanced";
  const curLang = getPreferredAudioLang();
  const curSubLang = getPreferredSubLang();
  const curAutoNext = localStorage.getItem("vanta_autonext_sec") ?? "5";
  const curAutoSubs = localStorage.getItem("vanta_auto_subs") || "off";
  const curAddonMode = getCustomAddonMode();
  const savedAddons = loadCustomAddonStore();

  const intro = document.createElement("p");
  intro.style.cssText = "color:var(--muted); font-size:0.82rem; line-height:1.42; margin:0 0 12px;";
  intro.textContent = "Choose what to bundle into a one-tap link. Edit any field below to override it just for this link without changing your own Settings.";
  body.appendChild(intro);

  // 1. CORS Proxy URL
  const proxyCard = document.createElement("div");
  proxyCard.className = "setup-card";
  proxyCard.innerHTML = `
    <label class="setup-check-row">
      <input id="sbIncProxy" type="checkbox" ${curProxy ? "checked" : ""} />
      <span>CORS Proxy URL</span>
    </label>
    <div id="sbProxyBody" class="setup-sub-body ${curProxy ? "" : "hidden"}">
      <input id="sbProxyIn" class="setup-input" type="url" value="${escHtml(curProxy)}" placeholder="https://your-worker.workers.dev" />
    </div>
  `;
  body.appendChild(proxyCard);

  // 2. TMDb API Key
  const tmdbCard = document.createElement("div");
  tmdbCard.className = "setup-card";
  tmdbCard.innerHTML = `
    <label class="setup-check-row">
      <input id="sbIncTmdb" type="checkbox" ${curTmdb ? "checked" : ""} />
      <span>TMDb API Key (Content Ratings)</span>
    </label>
    <div id="sbTmdbBody" class="setup-sub-body ${curTmdb ? "" : "hidden"}">
      <input id="sbTmdbIn" class="setup-input" type="text" value="${escHtml(curTmdb)}" placeholder="Optional TMDb API key" />
    </div>
  `;
  body.appendChild(tmdbCard);

  // 3. Debrid Safe Mode
  const safeCard = document.createElement("div");
  safeCard.className = "setup-card";
  safeCard.innerHTML = `
    <label class="setup-check-row">
      <input id="sbIncSafe" type="checkbox" checked />
      <span>Debrid Safe Mode</span>
    </label>
    <div id="sbSafeBody" class="setup-sub-body">
      <select id="sbSafeVal" class="setup-select">
        <option value="on" selected>On — Direct IP only (Recommended for Real-Debrid / AllDebrid)</option>
        <option value="off">Off — Allow proxy fallback for MKVs &amp; downloads</option>
      </select>
    </div>
  `;
  body.appendChild(safeCard);

  // 4. Playback & Subtitle Defaults
  const pbCard = document.createElement("div");
  pbCard.className = "setup-card";
  pbCard.innerHTML = `
    <label class="setup-check-row">
      <input id="sbIncPlayback" type="checkbox" checked />
      <span>Playback &amp; Subtitle Defaults</span>
    </label>
    <div id="sbPlaybackBody" class="setup-sub-body">
      <div class="setup-grid-2">
        <div>
          <span class="setup-mini-label">Resolution</span>
          <select id="sbResVal" class="setup-select">
            <option value="1080p" ${curRes === "1080p" ? "selected" : ""}>1080p</option>
            <option value="2160p" ${curRes === "2160p" ? "selected" : ""}>4K / 2160p</option>
            <option value="720p" ${curRes === "720p" ? "selected" : ""}>720p</option>
          </select>
        </div>
        <div>
          <span class="setup-mini-label">Stream Size</span>
          <select id="sbSizeVal" class="setup-select">
            <option value="balanced" ${curSize === "balanced" ? "selected" : ""}>Balanced</option>
            <option value="saver" ${curSize === "saver" ? "selected" : ""}>Data Saver</option>
            <option value="max" ${curSize === "max" ? "selected" : ""}>Max Quality</option>
          </select>
        </div>
        <div>
          <span class="setup-mini-label">Audio Language</span>
          <select id="sbLangVal" class="setup-select">
            ${LANGUAGE_LIST.map(l => `<option value="${l.code}" ${curLang === l.code ? "selected" : ""}>${escHtml(l.name)}</option>`).join("")}
          </select>
        </div>
        <div>
          <span class="setup-mini-label">Subtitle Language</span>
          <select id="sbSubLangVal" class="setup-select">
            ${LANGUAGE_LIST.map(l => `<option value="${l.code}" ${curSubLang === l.code ? "selected" : ""}>${escHtml(l.name)}</option>`).join("")}
          </select>
        </div>
        <div>
          <span class="setup-mini-label">Auto-Load Subtitles</span>
          <select id="sbAutoSubsVal" class="setup-select">
            <option value="off" ${curAutoSubs === "off" ? "selected" : ""}>Manual</option>
            <option value="foreign" ${curAutoSubs === "foreign" ? "selected" : ""}>Foreign Audio Only</option>
            <option value="on" ${curAutoSubs === "on" ? "selected" : ""}>Always Auto-Load</option>
          </select>
        </div>
        <div>
          <span class="setup-mini-label">Auto-Next Episode</span>
          <select id="sbAutoNextVal" class="setup-select">
            <option value="5" ${String(curAutoNext) === "5" ? "selected" : ""}>5 seconds</option>
            <option value="3" ${String(curAutoNext) === "3" ? "selected" : ""}>3 seconds</option>
            <option value="10" ${String(curAutoNext) === "10" ? "selected" : ""}>10 seconds</option>
            <option value="15" ${String(curAutoNext) === "15" ? "selected" : ""}>15 seconds</option>
            <option value="0" ${String(curAutoNext) === "0" ? "selected" : ""}>Off</option>
          </select>
        </div>
      </div>
    </div>
  `;
  body.appendChild(pbCard);

  // 5. Custom Stream Add-ons
  const addonCard = document.createElement("div");
  addonCard.className = "setup-card";
  const existingAddonsHtml = savedAddons.length
    ? savedAddons.map((a, idx) => `
        <label class="setup-check-row" style="font-size:0.8rem; font-weight:500; margin-bottom:6px;">
          <input class="sbAddonChk" type="checkbox" value="${escHtml(a.manifestUrl || (a.baseUrl + "/manifest.json"))}" data-name="${escHtml(a.name || "")}" checked />
          <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escHtml(a.name || a.baseUrl)}</span>
        </label>
      `).join("")
    : `<div style="font-size:0.76rem; color:var(--muted); margin-bottom:7px;">No saved custom add-ons yet — you can paste one below just for this link.</div>`;
  addonCard.innerHTML = `
    <label class="setup-check-row">
      <input id="sbIncAddons" type="checkbox" />
      <span>Custom Stream Add-ons</span>
    </label>
    <div id="sbAddonsBody" class="setup-sub-body hidden">
      <div class="setup-note-warn">Heads up: Add-on URLs (like Torrentio/Comet) often embed your Debrid API key. Only share with trusted people on multi-IP services.</div>
      ${existingAddonsHtml}
      <span class="setup-mini-label">Add different / extra add-on URLs for this link (optional)</span>
      <textarea id="sbExtraAddonsIn" class="setup-input" rows="2" placeholder="Paste https:// or stremio://.../manifest.json (one per line)"></textarea>
      <span class="setup-mini-label">Add-on Mode</span>
      <select id="sbAddonModeVal" class="setup-select">
        <option value="merge" ${curAddonMode === "merge" ? "selected" : ""}>Combine with Account</option>
        <option value="override" ${curAddonMode === "override" ? "selected" : ""}>Vanta Custom Only</option>
      </select>
    </div>
  `;
  body.appendChild(addonCard);

  // 6. Stremio Account (My Account OR Different Account override)
  const acctCard = document.createElement("div");
  acctCard.className = "setup-card";
  acctCard.innerHTML = `
    <label class="setup-check-row">
      <input id="sbIncAcct" type="checkbox" />
      <span>Stremio Account</span>
    </label>
    <div id="sbAcctBody" class="setup-sub-body hidden">
      <div class="setup-note-warn">Shares library, add-ons &amp; watch history. Your password is never placed in the link — only the Stremio authKey is encoded.</div>
      <span class="setup-mini-label">Account Source</span>
      <select id="sbAcctSource" class="setup-select">
        ${authKey ? `<option value="mine">My Current Account (${escHtml(userEmail || "Signed in")})</option>` : ""}
        <option value="other_login" ${authKey ? "" : "selected"}>Different Account (Email &amp; Password)</option>
        <option value="other_key">Different Account (Auth Key)</option>
      </select>
      <div id="sbOtherLoginFields" class="${authKey ? "hidden" : ""}">
        <input id="sbOtherEmail" class="setup-input" type="email" placeholder="Friend account email (won't sign you out)" />
        <input id="sbOtherPass" class="setup-input" type="password" placeholder="Friend account password (used once to fetch authKey)" />
      </div>
      <div id="sbOtherKeyFields" class="hidden">
        <input id="sbOtherKey" class="setup-input" type="password" placeholder="Paste Stremio authKey" />
        <input id="sbOtherKeyLabel" class="setup-input" type="text" placeholder="Optional label (e.g. Friends Account)" />
      </div>
    </div>
  `;
  body.appendChild(acctCard);

  // Error / Result containers
  const errEl = document.createElement("div");
  errEl.id = "sbErr";
  errEl.style.cssText = "color:var(--danger); font-size:0.8rem; margin-bottom:10px;";
  body.appendChild(errEl);

  const genBtn = document.createElement("button");
  genBtn.id = "sbGenBtn";
  genBtn.className = "btn-primary";
  genBtn.style.cssText = "width:100%; margin-bottom:10px;";
  genBtn.textContent = "Generate Setup Link";
  body.appendChild(genBtn);

  const outBox = document.createElement("div");
  outBox.id = "sbOutBox";
  outBox.className = "setup-card hidden";
  outBox.style.borderColor = "rgba(56, 189, 248, 0.4)";
  outBox.innerHTML = `
    <span class="setup-mini-label" style="color:var(--progress);">Your One-Tap Setup Link</span>
    <div id="sbQrWrap" class="hidden" style="display:flex; flex-direction:column; align-items:center; margin:6px 0 12px;">
      <div style="background:#ffffff; padding:10px; border-radius:14px; display:inline-flex; box-shadow:0 8px 24px rgba(0,0,0,0.35);">
        <canvas id="sbQrCanvas" width="184" height="184" style="display:block;"></canvas>
      </div>
      <div style="font-size:0.72rem; color:var(--muted); margin-top:6px;">Scan with iPhone or iPad camera to import</div>
    </div>
    <textarea id="sbOutUrl" class="setup-input" rows="3" readonly style="font-size:0.74rem; color:#cbd5e1; word-break:break-all;"></textarea>
    <div style="display:flex; gap:8px; margin-top:4px;">
      <button id="sbShareBtn" class="btn-primary" style="flex:1; padding:10px 12px; font-size:0.86rem;">Share</button>
      <button id="sbCopyBtn" class="btn-secondary" style="flex:1; padding:10px 12px; font-size:0.86rem;">Copy Link</button>
    </div>
    <div style="font-size:0.73rem; color:var(--muted); margin-top:8px; line-height:1.38;">
      Tip: Friends on iPhone can open this link in Safari, or install Vanta to their Home Screen first and paste it under <strong>Settings → App &amp; Sharing → Import Setup Link</strong>.
    </div>
  `;
  body.appendChild(outBox);

  // Toggle section bodies
  const bindToggle = (chkId, bodyId) => {
    const chk = document.getElementById(chkId);
    const b = document.getElementById(bodyId);
    if (chk && b) chk.onchange = () => b.classList.toggle("hidden", !chk.checked);
  };
  bindToggle("sbIncProxy", "sbProxyBody");
  bindToggle("sbIncTmdb", "sbTmdbBody");
  bindToggle("sbIncSafe", "sbSafeBody");
  bindToggle("sbIncPlayback", "sbPlaybackBody");
  bindToggle("sbIncAddons", "sbAddonsBody");
  bindToggle("sbIncAcct", "sbAcctBody");

  const acctSrc = document.getElementById("sbAcctSource");
  const updateAcctFields = () => {
    const v = acctSrc.value;
    document.getElementById("sbOtherLoginFields").classList.toggle("hidden", v !== "other_login");
    document.getElementById("sbOtherKeyFields").classList.toggle("hidden", v !== "other_key");
  };
  acctSrc.onchange = updateAcctFields;
  updateAcctFields();

  genBtn.onclick = async () => {
    errEl.textContent = "";
    outBox.classList.add("hidden");
    const payload = { v: 1 };

    if (document.getElementById("sbIncProxy").checked) {
      const rawP = document.getElementById("sbProxyIn").value.trim();
      if (rawP) {
        if (/manifest\.json/i.test(rawP) || /^stremio:\/\//i.test(rawP)) {
          errEl.textContent = "CORS Proxy URL looks like a Stremio add-on URL. Paste add-ons in the Custom Stream Add-ons section instead.";
          return;
        }
        if (!/^https?:\/\//i.test(rawP)) {
          errEl.textContent = "CORS Proxy URL must start with https:// or http://.";
          return;
        }
        payload.proxy = normalizeProxyUrl(rawP);
      }
    }

    if (document.getElementById("sbIncTmdb").checked) {
      const tmdbVal = document.getElementById("sbTmdbIn").value.trim();
      if (tmdbVal) payload.tmdb = tmdbVal;
    }

    if (document.getElementById("sbIncSafe").checked) {
      payload.safe = document.getElementById("sbSafeVal").value === "off" ? "off" : "on";
    }

    if (document.getElementById("sbIncPlayback").checked) {
      payload.res = document.getElementById("sbResVal").value;
      payload.size = document.getElementById("sbSizeVal").value;
      payload.lang = document.getElementById("sbLangVal").value;
      payload.subLang = document.getElementById("sbSubLangVal").value;
      payload.autoSubs = document.getElementById("sbAutoSubsVal").value;
      payload.autoNext = document.getElementById("sbAutoNextVal").value;
    }

    if (document.getElementById("sbIncAddons").checked) {
      const chosenUrls = [];
      const seen = new Set();
      body.querySelectorAll(".sbAddonChk:checked").forEach(el => {
        const norm = normalizeAddonUrl(el.value);
        if (norm && !seen.has(norm.baseUrl)) {
          seen.add(norm.baseUrl);
          chosenUrls.push(norm.manifestUrl);
        }
      });
      const extraRaw = document.getElementById("sbExtraAddonsIn").value.trim();
      if (extraRaw) {
        extraRaw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean).forEach(line => {
          const norm = normalizeAddonUrl(line);
          if (norm && !seen.has(norm.baseUrl)) {
            seen.add(norm.baseUrl);
            chosenUrls.push(norm.manifestUrl);
          }
        });
      }
      if (chosenUrls.length) {
        payload.addons = chosenUrls;
        payload.addonMode = document.getElementById("sbAddonModeVal").value;
      }
    }

    if (document.getElementById("sbIncAcct").checked) {
      const mode = acctSrc.value;
      if (mode === "mine") {
        if (!authKey) { errEl.textContent = "You are not signed in to a Stremio account."; return; }
        payload.authKey = authKey;
        payload.email = userEmail || "Shared Account";
      } else if (mode === "other_login") {
        const em = document.getElementById("sbOtherEmail").value.trim();
        const pw = document.getElementById("sbOtherPass").value;
        if (!em || !pw) { errEl.textContent = "Enter the other Stremio account's email and password."; return; }
        genBtn.disabled = true;
        genBtn.textContent = "Fetching authKey...";
        try {
          const res = await stremioPost("login", { type: "Login", email: em, password: pw });
          if (!res?.authKey) throw new Error("No authKey returned by Stremio.");
          payload.authKey = res.authKey;
          payload.email = em;
        } catch (e) {
          errEl.textContent = "Could not sign into that Stremio account: " + (e?.message || "Invalid credentials");
          genBtn.disabled = false;
          genBtn.textContent = "Generate Setup Link";
          return;
        }
        genBtn.disabled = false;
        genBtn.textContent = "Generate Setup Link";
      } else if (mode === "other_key") {
        const k = document.getElementById("sbOtherKey").value.trim();
        const lbl = document.getElementById("sbOtherKeyLabel").value.trim();
        if (!k) { errEl.textContent = "Paste a Stremio authKey."; return; }
        payload.authKey = k;
        payload.email = lbl || "Shared Account";
      }
    }

    if (Object.keys(payload).length <= 1) {
      errEl.textContent = "Select at least one setting with a value to include.";
      return;
    }

    const token = encodeSetupPayload(payload);
    const fullUrl = `${getAppShareUrl()}#setup=${token}`;
    document.getElementById("sbOutUrl").value = fullUrl;
    outBox.classList.remove("hidden");
    const qrWrap = document.getElementById("sbQrWrap");
    const qrCanvas = document.getElementById("sbQrCanvas");
    if (qrWrap && qrCanvas) {
      qrWrap.classList.add("hidden");
      renderSetupQrCode(qrCanvas, fullUrl).then(ok => {
        if (ok) qrWrap.classList.remove("hidden");
      });
    }
    setTimeout(() => outBox.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);

    document.getElementById("sbCopyBtn").onclick = async () => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(fullUrl);
          showToast("Setup link copied!");
          return;
        }
      } catch (e) {}
      document.getElementById("sbOutUrl").select();
      showToast("Tap Copy on the selected link.");
    };

    document.getElementById("sbShareBtn").onclick = async () => {
      if (navigator.share) {
        try {
          await navigator.share({ title: "Vanta Setup Link", text: "Open this link to configure Vanta", url: fullUrl });
          return;
        } catch (e) {
          if (e && e.name === "AbortError") return;
        }
      }
      document.getElementById("sbCopyBtn").click();
    };
  };
}

function openImportSetupSheet() {
  openSheet("Import Setup Link", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = `
    <p style="color:var(--muted); font-size:0.84rem; line-height:1.42; margin:0 0 12px;">
      Paste a Vanta setup link (<code>#setup=...</code>) shared by a friend to apply their proxy, add-ons, or defaults.
    </p>
    <textarea id="importSetupIn" class="setup-input" rows="3" placeholder="Paste full https://...#setup=... link here"></textarea>
    <div id="importSetupErr" style="color:var(--danger); font-size:0.8rem; margin:4px 0 10px;"></div>
    <button id="importSetupGoBtn" class="btn-primary" style="width:100%;">Preview Setup</button>
  `;
  document.getElementById("importSetupGoBtn").onclick = () => {
    const raw = document.getElementById("importSetupIn").value;
    const token = extractSetupTokenFromInput(raw);
    const cfg = decodeSetupPayload(token);
    if (!cfg) {
      document.getElementById("importSetupErr").textContent = "Could not read that setup link. Make sure you copied the full URL.";
      return;
    }
    showSetupImportConfirm(cfg, false);
  };
}

function showSetupImportConfirm(cfg, fromLaunch = false) {
  const items = [];
  if (cfg.proxy) items.push({ label: "CORS Proxy URL", val: cfg.proxy.replace(/^https?:\/\//i, "").slice(0, 44) });
  if (cfg.tmdb) items.push({ label: "TMDb API Key", val: "Included (US Content Ratings)" });
  if (cfg.safe === "on" || cfg.safe === "off") {
    items.push({ label: "Debrid Safe Mode", val: cfg.safe === "on" ? "On (Direct IP only)" : "Off (Proxy fallback allowed)" });
  }
  if (cfg.res || cfg.size || cfg.lang || cfg.autoSubs || cfg.autoNext != null) {
    const parts = [];
    if (cfg.res) parts.push(cfg.res === "2160p" ? "4K" : cfg.res);
    if (cfg.size) parts.push(cfg.size === "saver" ? "Data Saver" : cfg.size === "max" ? "Max Quality" : "Balanced");
    if (cfg.lang) parts.push(getLanguageName(cfg.lang));
    if (cfg.subLang && cfg.subLang !== cfg.lang) parts.push(`Subs: ${getLanguageName(cfg.subLang)}`);
    if (cfg.autoSubs === "on") parts.push("Auto Subs");
    else if (cfg.autoSubs === "foreign") parts.push("Foreign Subs");
    items.push({ label: "Playback Defaults", val: parts.join(" · ") || "Included" });
  }
  if (Array.isArray(cfg.addons) && cfg.addons.length) {
    items.push({ label: "Custom Stream Add-ons", val: `${cfg.addons.length} add-on${cfg.addons.length === 1 ? "" : "s"}${cfg.addonMode === "override" ? " (Vanta Only)" : ""}` });
  }
  if (cfg.authKey) {
    items.push({ label: "Stremio Account", val: cfg.email || "Shared Account" });
  }

  if (!items.length) {
    showToast("Setup link did not contain any valid settings.");
    return;
  }

  const ua = navigator.userAgent || "";
  const isIosSafariLaunch = fromLaunch &&
    (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) &&
    !isStandalonePwa();
  const canCloudSync = Boolean(navigator.onLine && (cfg.authKey || masterAuthKey || authKey));

  openSheet(isIosSafariLaunch ? "Install & Apply Vanta Setup" : "Apply Vanta Setup?", "");
  const body = document.getElementById("sheetBody");
  body.innerHTML = `
    ${isIosSafariLaunch ? (canCloudSync ? `
      <div class="setup-note-warn" style="margin-bottom:12px; background:rgba(56,189,248,0.12); border-color:rgba(56,189,248,0.35); color:#e0f2fe;">
        <strong>Auto-Sync via Stremio Account</strong><br/>
        <strong>1.</strong> Tap <strong>Apply &amp; Sync to Stremio</strong> below.<br/>
        <strong>2.</strong> Tap Safari's Share icon → <strong>Add to Home Screen</strong>.<br/>
        <strong>3.</strong> Open Vanta from your Home Screen and sign in — this setup will pull down automatically.
      </div>
    ` : `
      <div class="setup-note-warn" style="margin-bottom:12px;">
        <strong>Installing on iPhone / iPad?</strong><br/>
        iOS keeps Safari and Home Screen apps separate. Either sign into Stremio here first to auto-sync, or copy the link:<br/>
        <strong>1.</strong> Tap <strong>Copy Setup Link</strong> below.<br/>
        <strong>2.</strong> Tap Safari's Share icon → <strong>Add to Home Screen</strong>.<br/>
        <strong>3.</strong> Open Vanta → <strong>Settings → App &amp; Sharing → Import Setup Link</strong> and paste.
      </div>
    `) : `
      <p style="color:var(--muted); font-size:0.84rem; line-height:1.42; margin:0 0 12px;">
        Review the settings included in this setup link before applying them to this device:
      </p>
    `}
    <div class="setup-card" style="padding:4px 12px; margin-bottom:14px;">
      ${items.map(it => `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:9px 0; border-bottom:1px solid rgba(255,255,255,0.06);">
          <span style="font-size:0.83rem; font-weight:600; color:var(--text);">${escHtml(it.label)}</span>
          <span style="font-size:0.78rem; color:#a5b4fc; text-align:right; word-break:break-word;">${escHtml(it.val)}</span>
        </div>
      `).join("")}
    </div>
  `;

  const applyBtn = document.createElement("button");
  applyBtn.className = (!isIosSafariLaunch || canCloudSync) ? "btn-primary" : "btn-secondary";
  applyBtn.style.cssText = "width:100%; margin-bottom:8px;";
  applyBtn.textContent = isIosSafariLaunch
    ? (canCloudSync ? "Apply & Sync to Stremio" : "Apply in Safari Only")
    : (canCloudSync ? "Apply & Sync Setup" : "Apply Setup");
  applyBtn.onclick = async () => {
    applyBtn.disabled = true;
    applyBtn.textContent = canCloudSync ? "Applying & Syncing..." : "Applying...";
    await applySetupConfig(cfg, fromLaunch);
    closeSheet();
  };

  if (isIosSafariLaunch && !canCloudSync) {
    const copySetupBtn = document.createElement("button");
    copySetupBtn.className = "btn-primary";
    copySetupBtn.style.cssText = "width:100%; margin-bottom:8px;";
    copySetupBtn.textContent = "Copy Setup Link (For Home Screen App)";
    copySetupBtn.onclick = async () => {
      const curUrl = window.location.href;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(curUrl);
          showToast("Copied! Now Add to Home Screen, then paste in Settings → Import Setup Link.", 4200);
          return;
        }
      } catch (e) {}
      showToast("Copy the URL from Safari's address bar, then paste it in Settings → Import Setup Link.", 4200);
    };
    body.appendChild(copySetupBtn);
    body.appendChild(applyBtn);
  } else {
    body.appendChild(applyBtn);
    if (isIosSafariLaunch) {
      const copySetupBtn = document.createElement("button");
      copySetupBtn.className = "btn-secondary";
      copySetupBtn.style.cssText = "width:100%; margin-bottom:8px;";
      copySetupBtn.textContent = "Copy Setup Link (Manual Fallback)";
      copySetupBtn.onclick = async () => {
        const curUrl = window.location.href;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(curUrl);
            showToast("Setup link copied!", 2600);
            return;
          }
        } catch (e) {}
        showToast("Copy the URL from Safari's address bar.", 3000);
      };
      body.appendChild(copySetupBtn);
    }
  }

  const cancelBtn = document.createElement("button");
  cancelBtn.className = "btn-secondary";
  cancelBtn.style.width = "100%";
  cancelBtn.textContent = "Cancel";
  cancelBtn.onclick = () => {
    if (fromLaunch && isStandalonePwa()) {
      try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch (e) {}
    }
    closeSheet();
  };
  body.appendChild(cancelBtn);
}

async function applySetupConfig(cfg, fromLaunch = false) {
  if (cfg.proxy && /^https?:\/\//i.test(cfg.proxy) && !/manifest\.json/i.test(cfg.proxy)) {
    const normP = normalizeProxyUrl(cfg.proxy);
    localStorage.setItem("alder_proxy", normP);
    const el = document.getElementById("proxyIn");
    if (el) el.value = normP;
  }
  if (cfg.tmdb) {
    localStorage.setItem("vanta_tmdb_key", String(cfg.tmdb).trim());
    const el = document.getElementById("tmdbKeyIn");
    if (el) el.value = String(cfg.tmdb).trim();
  }
  if (cfg.safe === "on" || cfg.safe === "off") {
    localStorage.setItem("vanta_debrid_safe", cfg.safe);
    const el = document.getElementById("debridSafePref");
    if (el) el.checked = cfg.safe === "on";
  }
  if (cfg.res && ["1080p", "2160p", "720p"].includes(cfg.res)) {
    localStorage.setItem("alder_res", cfg.res);
    const el = document.getElementById("resPref");
    if (el) el.value = cfg.res;
  }
  if (cfg.size && ["balanced", "saver", "max"].includes(cfg.size)) {
    localStorage.setItem("vanta_stream_size", cfg.size);
    const el = document.getElementById("streamSizePref");
    if (el) el.value = cfg.size;
  }
  if (cfg.lang && VALID_LANG_CODES.has(cfg.lang)) {
    localStorage.setItem("alder_lang", cfg.lang);
    const el = document.getElementById("langPref");
    if (el) el.value = cfg.lang;
  }
  if (cfg.subLang && VALID_LANG_CODES.has(cfg.subLang)) {
    localStorage.setItem("vanta_sub_lang", cfg.subLang);
    const el = document.getElementById("subLangPref");
    if (el) el.value = cfg.subLang;
  }
  if (cfg.autoSubs === "on" || cfg.autoSubs === "off" || cfg.autoSubs === "foreign") {
    localStorage.setItem("vanta_auto_subs", cfg.autoSubs);
    const el = document.getElementById("autoSubPref");
    if (el) el.value = cfg.autoSubs;
  }
  if (cfg.autoNext != null && ["0", "3", "5", "10", "15"].includes(String(cfg.autoNext))) {
    localStorage.setItem("vanta_autonext_sec", String(cfg.autoNext));
    const el = document.getElementById("autoNextPref");
    if (el) el.value = String(cfg.autoNext);
  }
  if (cfg.addonMode === "merge" || cfg.addonMode === "override") {
    setCustomAddonMode(cfg.addonMode);
    const el = document.getElementById("customAddonModePref");
    if (el) el.value = cfg.addonMode;
  }

  if (Array.isArray(cfg.addons) && cfg.addons.length) {
    const existing = loadCustomAddonStore();
    const seen = new Set(existing.map(a => a.baseUrl));
    cfg.addons.forEach((rawUrl, idx) => {
      const norm = normalizeAddonUrl(rawUrl);
      if (!norm || seen.has(norm.baseUrl)) return;
      seen.add(norm.baseUrl);
      existing.push({
        name: fallbackAddonName(norm.baseUrl, existing.length + idx),
        baseUrl: norm.baseUrl,
        manifestUrl: norm.manifestUrl,
        types: ["movie", "series"],
        idPrefixes: ["tt"]
      });
    });
    saveCustomAddonStore(existing);
    renderCustomAddonsList();
    liveLoaded = false;
    ensureCustomAddonManifestsSynced().then(() => {
      renderCustomAddonsList();
      rebuildCatalogDefsWithCustom();
      refreshDiscoverControls(true);
      loadHomeCatalogRows();
      updateSettingsSummaries();
    }).catch(() => {});
  }

  if (activeProfile?.id) saveCurrentProfilePrefs(activeProfile.id);

  let syncedToCloud = false;
  if (cfg.authKey) {
    authKey = String(cfg.authKey).trim();
    masterAuthKey = authKey;
    userEmail = String(cfg.email || "Shared Account").trim();
    localStorage.setItem("stremio_authKey", authKey);
    localStorage.setItem(MASTER_AUTH_STORAGE_KEY, masterAuthKey);
    localStorage.setItem("stremio_email", userEmail);
    if (navigator.onLine) {
      await pushVantaCloudConfigNow();
      syncedToCloud = true;
    }
    updateAuthUI();
    if (navigator.onLine) await syncAccount();
  } else if (navigator.onLine && (masterAuthKey || authKey)) {
    await pushVantaCloudConfigNow();
    syncedToCloud = true;
  }

  updateSettingsSummaries();

  // Keep #setup= in Safari's URL bar so "Add to Home Screen" preserves it; strip it inside standalone PWA
  if (fromLaunch && isStandalonePwa()) {
    try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch (e) {}
  }

  const ua = navigator.userAgent || "";
  const isIosSafari = (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) && !isStandalonePwa();
  showToast(
    fromLaunch && isIosSafari
      ? (syncedToCloud
          ? "Synced to Stremio! Tap Share → Add to Home Screen, then sign in."
          : "Setup applied! Tap Share → Add to Home Screen to install Vanta.")
      : (syncedToCloud ? "Setup applied & synced to Stremio!" : "Setup applied cleanly!"),
    4200
  );
}

function checkSetupHashOnLaunch() {
  const m = (window.location.hash || "").match(/#setup=([^&]+)/i);
  if (!m) return false;
  let token = m[1];
  try { token = decodeURIComponent(token); } catch (e) {}
  const cfg = decodeSetupPayload(token);
  if (!cfg) return false;
  showSetupImportConfirm(cfg, true);
  return true;
}

// Auto-handle #party=CODE invite links
function checkPartyHashOnLaunch() {
  const m = (window.location.hash || "").match(/party=([A-Za-z0-9]{4,12})/);
  if (!m) return;
  const code = m[1].toUpperCase();
  try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch (e) {}
  openSheet("Join Watch Party?", "");
  const body = document.getElementById("sheetBody");
  const needsSignIn = !authKey && !loadCustomAddonStore().length;
  body.innerHTML = `
    <p style="color:var(--muted); font-size:0.86rem; line-height:1.45; margin:0 0 12px;">
      You were invited to Watch Party room <strong style="color:#fff;">${escHtml(code)}</strong>. Enter your name and tap Join to sync playback.
    </p>
    ${needsSignIn ? `<div style="background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.34); border-radius:12px; padding:10px 12px; margin-bottom:12px; font-size:0.8rem; color:#fde68a; line-height:1.4;">Tip: Sign in to your Stremio account under Settings first so your device can load streams when the host hits Play.</div>` : ""}
    <div style="margin-bottom:12px;">
      <input id="partyInviteNameIn" type="text" maxlength="24" value="${escHtml(getPartyDisplayName())}" placeholder="Your name (optional, e.g. Alex)" style="width:100%; padding:11px 12px; border-radius:12px; border:1px solid var(--border); background:rgba(8,9,16,0.85); color:var(--text); font-size:0.9rem; outline:none;" />
    </div>
  `;
  const joinBtn = document.createElement("button");
  joinBtn.className = "btn-primary";
  joinBtn.style.cssText = "width:100%; margin-bottom:10px;";
  joinBtn.textContent = `Join Room ${code}`;
  joinBtn.onclick = () => {
    const nameEl = document.getElementById("partyInviteNameIn");
    if (nameEl) setPartyDisplayName(nameEl.value);
    closeSheet();
    joinWatchParty(code, false);
  };
  body.appendChild(joinBtn);
  if (needsSignIn) {
    const signInBtn = document.createElement("button");
    signInBtn.className = "btn-secondary";
    signInBtn.style.cssText = "width:100%;";
    signInBtn.textContent = "Sign In to Stremio First";
    signInBtn.onclick = () => { closeSheet(); goToSignIn(); };
    body.appendChild(signInBtn);
  }
}

window.addEventListener("hashchange", () => {
  if (!checkSetupHashOnLaunch()) checkPartyHashOnLaunch();
});

init().then(() => {
  if (!checkSetupHashOnLaunch()) checkPartyHashOnLaunch();
});
