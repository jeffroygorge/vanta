// mkv-engine.js (v0.4.36 — Safe Mode CORS Fast-Fail + Oversized GOP Anti-Jump Staging)

const MEDIABUNNY_URLS = [
  new URL("./mediabunny/mediabunny.min.mjs", import.meta.url).href,
  "https://esm.run/mediabunny",
  "https://esm.sh/mediabunny"
];
const LIBAV_BASE = new URL("./libav/", import.meta.url).href;
const WORKER_URL = new URL("./libav/worker.js?v=zc1", import.meta.url).href;
const REMUXER_BUFFER_SIZE = 512 * 1024;  // 512 KB for libav-wasm fallback
const INIT_BLOCK_SIZE = 2 * 1024 * 1024; // 2 MB coalesced blocks during init() to eliminate overlapping tail reads
const MAX_INIT_CACHED_BLOCKS = 3;        // Up to 6 MB temporary init cache (cleared immediately once init finishes)
const PLAYBACK_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MB aligned blocks after init() to cut CDN & proxy request rate in half
const MAX_CACHED_BLOCKS = 4;                 // 4 x 4 MB = 16 MB LRU cache (flat RAM ceiling on iOS)
const RANGE_TIMEOUT_MS = 15000;          // 15s timeout per range fetch (headers + body)
const RANGE_MAX_RETRIES = 2;             // Up to 2 automatic retries on hung/dropped range requests
const RATE_LIMIT_MAX_RETRIES = 3;        // Up to 3 exponential-backoff retries on HTTP 429 rate limits
const FETCH_WORKER_RECYCLE_BYTES = 150 * 1024 * 1024; // Recycle disposable fetch Worker every 150 MB to release WebKit RAM
const MAX_BUFFERED_AHEAD_SEC = 14;       // Compact forward buffer to prevent iOS/iPadOS Jetsam OOM
const KEEP_BEHIND_SEC = 12;              // Keeps -10s rewinds instant while safely clearing completed 10s HEVC GOPs
const MAX_STARTUP_BYTES = 15 * 1024 * 1024; // Hard cap before playback starts to prevent iOS OOM
const PARSE_TIMEOUT_MS = 25000;          // Give large MKVs up to 25s to parse headers/Cues
const MB_FRAGMENT_DURATION_SEC = 2.0;    // ~2s fMP4 fragments from Mediabunny
const HEAVY_CHUNK_KB = 10000;            // >= 10 MB fragments (~40 Mbps+) use compact forward buffer + background staging
const STAGED_APPEND_AHEAD_SEC = 4.0;     // Append staged heavy chunk once <= 4s buffered ahead
const ULTRA_HEAVY_CHUNK_KB = 14000;      // >= 14 MB fragments (heavy remuxes / long GOPs) tighten eviction to stay under Safari's SourceBuffer quota
const GIANT_CHUNK_KB = 18000;            // >= 18 MB single-GOP fragments (e.g. 10s H.264 GOPs) defer append until near GOP end to prevent 3s Safari GC jumps
const ULTRA_HEAVY_KEEP_BEHIND_SEC = 2.0; // Clears completed prior GOPs before appending >= 14 MB fragments
const ULTRA_HEAVY_STAGED_AHEAD_SEC = 2.0; // Append staged >= 14 MB chunk once <= 2.0s buffered ahead
const GIANT_STAGED_AHEAD_SEC = 0.75;     // Append staged >= 18 MB (or GC-evicted) chunk right before GOP boundary (~0.75s left)
const SEEK_DEBOUNCE_MS = 250;            // Debounce rapid unbuffered scrubs so only the final target fetches

let mediabunnyModulePromise = null;
let libavIndexModulePromise = null;
const corsBlockedHosts = new Set();

export function isMkvWasmSupported() {
  return Boolean(window.ManagedMediaSource || window.MediaSource);
}

function clearVideoSourceChildren(videoEl) {
  if (!videoEl) return;
  try {
    videoEl.querySelectorAll("source").forEach(el => el.remove());
  } catch {}
}

function isMediaSourceAttached(videoEl, msObjectUrl) {
  if (!videoEl || !msObjectUrl) return false;
  if (videoEl.src === msObjectUrl) return true;
  try {
    return Array.from(videoEl.querySelectorAll("source")).some(s => s.src === msObjectUrl);
  } catch {
    return false;
  }
}

function attachMediaSourceToVideo(videoEl, msObjectUrl, airplayUrl = "", airplayType = "") {
  clearVideoSourceChildren(videoEl);
  if (airplayUrl) {
    // WebKit ManagedMediaSource + AirPlay: omit video.src and mount <source> children so Safari
    // plays Source #1 (local ManagedMediaSource) and hands Source #2 (MP4/HLS) to AirPlay targets.
    videoEl.disableRemotePlayback = false;
    videoEl.removeAttribute("src");
    const msSrcEl = document.createElement("source");
    msSrcEl.type = "video/mp4";
    msSrcEl.src = msObjectUrl;
    const apSrcEl = document.createElement("source");
    apSrcEl.type = airplayType || (/\.m3u8(\?|$)/i.test(airplayUrl) ? "application/x-mpegURL" : "video/mp4");
    apSrcEl.src = airplayUrl;
    videoEl.appendChild(msSrcEl);
    videoEl.appendChild(apSrcEl);
    videoEl.load();
  } else {
    videoEl.disableRemotePlayback = true;
    videoEl.src = msObjectUrl;
  }
}

const OPENSUB_HASH_CHUNK = 65536;
const OPENSUB_MASK64 = 0xffffffffffffffffn;

export function computeOpenSubtitlesHashFromSlices(fileSize, head64K, tail64K) {
  if (!Number.isFinite(fileSize) || fileSize < OPENSUB_HASH_CHUNK) return "";
  const hView = head64K instanceof Uint8Array
    ? head64K
    : (head64K instanceof ArrayBuffer ? new Uint8Array(head64K) : null);
  const tView = tail64K instanceof Uint8Array
    ? tail64K
    : (tail64K instanceof ArrayBuffer ? new Uint8Array(tail64K) : null);
  if (!hView || !tView || hView.byteLength < OPENSUB_HASH_CHUNK || tView.byteLength < OPENSUB_HASH_CHUNK) {
    return "";
  }
  let hash = BigInt(Math.floor(fileSize)) & OPENSUB_MASK64;
  const hDv = new DataView(hView.buffer, hView.byteOffset, OPENSUB_HASH_CHUNK);
  const tDv = new DataView(tView.buffer, tView.byteOffset, OPENSUB_HASH_CHUNK);
  for (let i = 0; i < OPENSUB_HASH_CHUNK; i += 8) {
    hash = (hash + hDv.getBigUint64(i, true)) & OPENSUB_MASK64;
    hash = (hash + tDv.getBigUint64(i, true)) & OPENSUB_MASK64;
  }
  return hash.toString(16).padStart(16, "0");
}

function withTimeout(promise, ms, code = "PARSE_TIMEOUT") {
  let timer = null;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(code);
        err.code = code;
        reject(err);
      }, ms);
    })
  ]);
}

function cancelBody(res) {
  try {
    const p = res?.body?.cancel?.();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {}
}

function langRegexFor(pref) {
  switch (pref) {
    case "eng": return /^(eng|en)\b/i;
    case "spa": return /^(spa|esp|es|lat|latam)\b/i;
    case "fre": return /^(fre|fra|fr|vf|vff|vfi)\b/i;
    case "ger": return /^(ger|deu|de)\b/i;
    case "ita": return /^(ita|it)\b/i;
    case "por": return /^(por|pt|pob|pb|pt-br)\b/i;
    case "jpn": return /^(jpn|ja|jp)\b/i;
    case "kor": return /^(kor|ko|kr)\b/i;
    case "zho": return /^(zho|chi|zh|chs|cht|cmn)\b/i;
    case "hin": return /^(hin|hi)\b/i;
    case "rus": return /^(rus|ru)\b/i;
    case "ara": return /^(ara|ar)\b/i;
    case "dut": return /^(dut|nld|nl)\b/i;
    case "pol": return /^(pol|pl)\b/i;
    case "tur": return /^(tur|tr)\b/i;
    case "swe": return /^(swe|sv)\b/i;
    default: return null;
  }
}

async function loadMediabunny() {
  if (!mediabunnyModulePromise) {
    mediabunnyModulePromise = (async () => {
      let lastErr = null;
      const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      const urls = isOffline ? MEDIABUNNY_URLS.slice(0, 1) : MEDIABUNNY_URLS;
      for (const modUrl of urls) {
        try {
          const mod = await withTimeout(import(modUrl), 12000, "MB_IMPORT_TIMEOUT");
          if (mod && mod.Input && mod.Output && mod.Mp4OutputFormat) return mod;
        } catch (err) {
          lastErr = err;
          console.warn(`[MKV:MB] Failed loading ${modUrl}:`, err?.message || err);
        }
      }
      mediabunnyModulePromise = null;
      const err = new Error(`MB_IMPORT_FAILED: ${lastErr?.message || "unable to load mediabunny"}`);
      err.code = "MB_IMPORT_FAILED";
      throw err;
    })();
  }
  return mediabunnyModulePromise;
}

async function loadLibavIndex() {
  if (!libavIndexModulePromise) {
    libavIndexModulePromise = import("./libav/index.js");
  }
  return libavIndexModulePromise;
}

function fallbackAudioCodecString(codec) {
  switch (codec) {
    case "aac": return "mp4a.40.2";
    case "ac3": return "ac-3";
    case "eac3": return "ec-3";
    case "flac": return "flac";
    case "opus": return "opus";
    default: return "";
  }
}

function concatUint8Arrays(chunks) {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

/**
 * Incremental top-level ISO BMFF (MP4) box boundary tracker.
 * Lets us know the exact moment a `moov` or `mdat` box finishes writing to StreamTarget,
 * even if a large box spans multiple WritableStream chunks.
 */
function createMp4BoxTracker() {
  let headerBuf = new Uint8Array(16);
  let headerLen = 0;
  let needHeaderLen = 8;
  let remainingBody = 0;
  let curType = "";
  let completedMoov = 0;
  let completedMdat = 0;

  const feed = (u8) => {
    let pos = 0;
    const len = u8.byteLength;
    while (pos < len) {
      if (remainingBody > 0) {
        const take = Math.min(remainingBody, len - pos);
        remainingBody -= take;
        pos += take;
        if (remainingBody === 0) {
          if (curType === "moov") completedMoov++;
          else if (curType === "mdat") completedMdat++;
          curType = "";
        }
        continue;
      }

      const need = needHeaderLen - headerLen;
      const take = Math.min(need, len - pos);
      headerBuf.set(u8.subarray(pos, pos + take), headerLen);
      headerLen += take;
      pos += take;

      if (headerLen < needHeaderLen) break;

      const dv = new DataView(headerBuf.buffer, headerBuf.byteOffset, 16);
      const size32 = dv.getUint32(0, false);
      if (size32 === 1 && needHeaderLen === 8) {
        needHeaderLen = 16;
        continue;
      }

      const type = String.fromCharCode(headerBuf[4], headerBuf[5], headerBuf[6], headerBuf[7]);
      let boxSize = size32;
      if (size32 === 1) {
        const hi = dv.getUint32(8, false);
        const lo = dv.getUint32(12, false);
        boxSize = hi * 4294967296 + lo;
      }

      const hdrBytes = needHeaderLen;
      headerLen = 0;
      needHeaderLen = 8;

      if (boxSize === 0 || boxSize < hdrBytes) {
        // Open-ended or invalid box; bail cleanly
        remainingBody = 0;
        curType = "";
        break;
      }

      curType = type;
      remainingBody = boxSize - hdrBytes;
      if (remainingBody === 0) {
        if (curType === "moov") completedMoov++;
        else if (curType === "mdat") completedMdat++;
        curType = "";
      }
    }
  };

  return {
    feed,
    get completedMoov() { return completedMoov; },
    get completedMdat() { return completedMdat; },
    get inBox() { return remainingBody > 0 || headerLen > 0; }
  };
}

/**
 * Disposable inline Web Worker for bounded Range fetches.
 * Transfers ArrayBuffers back with zero-copy Transferable semantics and recycles
 * the Worker every FETCH_WORKER_RECYCLE_BYTES (150 MB) so iOS WebKit releases
 * any retained fetch()/response memory back to the OS.
 */
function createDisposableRangeFetcher(abortCtrl, contentLength) {
  let blobUrl = null;
  let active = null; // { worker, pending: Map, bytesRead: number, gen: number }
  const retiring = new Set();
  let nextReqId = 0;
  let workerGen = 0;
  let workerUnavailable = typeof Worker === "undefined" || typeof Blob === "undefined";

  const ensureBlobUrl = () => {
    if (blobUrl) return blobUrl;
    const workerSrc = `
      const inFlight = new Map();
      self.onmessage = async (e) => {
        const msg = e.data || {};
        if (msg.cmd === "abort") {
          const ctrl = inFlight.get(msg.id);
          if (ctrl) {
            inFlight.delete(msg.id);
            try { ctrl.abort(); } catch {}
          }
          return;
        }
        if (msg.cmd !== "fetch") return;
        const { id, url, start, end, expectedSize, contentLength, timeoutMs } = msg;
        const ctrl = new AbortController();
        inFlight.set(id, ctrl);
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try { ctrl.abort(); } catch {}
        }, timeoutMs || 10000);
        try {
          const res = await fetch(url, {
            headers: { Range: "bytes=" + start + "-" + end },
            cache: "no-store",
            signal: ctrl.signal
          });
          if (res.status === 200 && expectedSize < contentLength) {
            try { res.body?.cancel?.().catch(() => {}); } catch {}
            try { ctrl.abort(); } catch {}
            self.postMessage({ id, ok: false, code: "RANGE_NOT_SUPPORTED", message: "RANGE_NOT_SUPPORTED" });
            return;
          }
          if (res.status !== 206 && res.status !== 200) {
            const retryAfter = res.headers?.get?.("Retry-After") || "";
            try { res.body?.cancel?.().catch(() => {}); } catch {}
            try { ctrl.abort(); } catch {}
            self.postMessage({ id, ok: false, httpStatus: res.status, retryAfter, message: "HTTP " + res.status });
            return;
          }
          const buf = await res.arrayBuffer();
          self.postMessage({ id, ok: true, status: res.status, buf }, [buf]);
        } catch (err) {
          if (timedOut) {
            self.postMessage({ id, ok: false, code: "RANGE_TIMEOUT", message: "RANGE_TIMEOUT" });
          } else {
            self.postMessage({
              id,
              ok: false,
              name: err?.name || "Error",
              code: err?.code || "",
              message: err?.message || String(err)
            });
          }
        } finally {
          clearTimeout(timer);
          inFlight.delete(id);
        }
      };
    `;
    blobUrl = URL.createObjectURL(new Blob([workerSrc], { type: "application/javascript" }));
    return blobUrl;
  };

  const terminateSlot = (slot, reasonErr = null) => {
    if (!slot) return;
    retiring.delete(slot);
    if (active === slot) active = null;
    try { slot.worker.terminate(); } catch {}
    if (slot.pending.size) {
      const err = reasonErr || new DOMException("Aborted", "AbortError");
      for (const entry of slot.pending.values()) entry.reject(err);
      slot.pending.clear();
    }
  };

  const spawnSlot = () => {
    const worker = new Worker(ensureBlobUrl());
    const slot = { worker, pending: new Map(), bytesRead: 0, gen: ++workerGen };

    worker.onmessage = (e) => {
      const m = e.data || {};
      const entry = slot.pending.get(m.id);
      if (!entry) return;
      slot.pending.delete(m.id);

      if (m.ok) {
        const len = m.buf?.byteLength || 0;
        slot.bytesRead += len;
        entry.resolve({ status: m.status, buf: m.buf });
      } else {
        const err = m.name === "AbortError"
          ? new DOMException(m.message || "Aborted", "AbortError")
          : new Error(m.message || "WORKER_FETCH_ERROR");
        if (m.code) err.code = m.code;
        if (m.httpStatus) err.httpStatus = m.httpStatus;
        if (m.retryAfter) err.retryAfter = m.retryAfter;
        entry.reject(err);
      }

      if (retiring.has(slot) && slot.pending.size === 0) {
        console.log(`[MKV] Recycled fetch Worker #${slot.gen} after ${Math.round(slot.bytesRead / 1048576)} MB`);
        terminateSlot(slot);
      } else if (active === slot && slot.bytesRead >= FETCH_WORKER_RECYCLE_BYTES) {
        retiring.add(slot);
        active = null;
        if (slot.pending.size === 0) {
          console.log(`[MKV] Recycled fetch Worker #${slot.gen} after ${Math.round(slot.bytesRead / 1048576)} MB`);
          terminateSlot(slot);
        }
      }
    };

    worker.onerror = () => {
      terminateSlot(slot, new Error("FETCH_WORKER_ERROR"));
    };

    return slot;
  };

  const dispose = () => {
    terminateSlot(active);
    for (const s of Array.from(retiring)) terminateSlot(s);
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
  };

  const onParentAbort = () => dispose();
  abortCtrl.signal.addEventListener("abort", onParentAbort, { once: true });

  const fetchRange = (targetUrl, start, end, expectedSize, reqSignal = null) => {
    if (workerUnavailable) return null;
    if (abortCtrl.signal.aborted || reqSignal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }

    let slot = active;
    if (!slot) {
      try {
        slot = spawnSlot();
        active = slot;
      } catch (e) {
        workerUnavailable = true;
        return null;
      }
    }

    return new Promise((resolve, reject) => {
      const id = ++nextReqId;
      const cleanupListeners = () => {
        abortCtrl.signal.removeEventListener("abort", onAbort);
        if (reqSignal) reqSignal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanupListeners();
        if (slot.pending.delete(id)) {
          try { slot.worker.postMessage({ cmd: "abort", id }); } catch {}
          reject(new DOMException("Aborted", "AbortError"));
        }
      };
      abortCtrl.signal.addEventListener("abort", onAbort, { once: true });
      if (reqSignal) reqSignal.addEventListener("abort", onAbort, { once: true });
      slot.pending.set(id, {
        resolve: (val) => {
          cleanupListeners();
          resolve(val);
        },
        reject: (err) => {
          cleanupListeners();
          reject(err);
        }
      });
      try {
        slot.worker.postMessage({
          cmd: "fetch",
          id,
          url: targetUrl,
          start,
          end,
          expectedSize,
          contentLength,
          timeoutMs: RANGE_TIMEOUT_MS
        });
      } catch (postErr) {
        slot.pending.delete(id);
        abortCtrl.signal.removeEventListener("abort", onAbort);
        reject(postErr);
      }
    });
  };

  return { fetchRange, dispose };
}

/**
 * Creates a shared byte-range reader with:
 *   - Zero-body HEAD redirect resolution + synchronous XHR HEADERS_RECEIVED abort on HTTP 200
 *     (prevents Safari from buffering multi-GB files when a cross-origin 302 strips Range)
 *   - Clean draining of tiny 206 probes (zero AbortError noise)
 *   - Bounded fetch(..., { cache: "no-store" }) with 10s timeout + up to 2 retries
 *   - 256 KB coalesced blocks during init(), 2 MB aligned LRU blocks (16 MB cache) + 1-block prefetch during playback
 *   - Session memory for CORS-blocked hostnames to skip doomed direct probes
 */
async function createByteSource(opts, abortCtrl) {
  const {
    url = null,
    proxyUrl = "",
    knownLength = 0,
    probeTimeoutMs = 0,
    file = null,
    length: customLength = 0,
    read: customRead = null,
    onStatus = () => {}
  } = opts;
  const effectiveProbeTimeoutMs = (Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0) ? probeTimeoutMs : RANGE_TIMEOUT_MS;

  const tStart = performance.now();
  const initCache = new Map();
  const inFlightInitBlocks = new Map();
  const blockCache = new Map();
  const inFlightBlocks = new Map();
  let initDone = false;
  let prefetchPaused = false;
  let readAbortCtrl = new AbortController();
  let initReadCount = 0;
  let initBytesRead = 0;
  let lastReadInfo = "none";
  let totalBytesRead = 0;
  let inFlightReads = 0;
  let contentLength = 0;
  let rawReadFn = null;
  let tracksNetBytesDirectly = false;
  let disposableFetcher = null;
  let hashHead64K = null;
  let hashTail64K = null;
  let cachedOpenSubHash = "";
  let openSubHashPromise = null;

  const captureHashSlices = (start, view) => {
    if (!view || !view.byteLength || contentLength < OPENSUB_HASH_CHUNK) return;
    if (!hashHead64K && start === 0 && view.byteLength >= OPENSUB_HASH_CHUNK) {
      hashHead64K = view.slice(0, OPENSUB_HASH_CHUNK);
    }
    const tailStart = contentLength - OPENSUB_HASH_CHUNK;
    const endExcl = start + view.byteLength;
    if (!hashTail64K && start <= tailStart && endExcl >= contentLength) {
      const rel = tailStart - start;
      if (rel >= 0 && rel + OPENSUB_HASH_CHUNK <= view.byteLength) {
        hashTail64K = view.slice(rel, rel + OPENSUB_HASH_CHUNK);
      }
    }
  };

  if (file) {
    contentLength = file.size;
    rawReadFn = (offset, size) => file.slice(offset, offset + size).arrayBuffer();
    console.log("[MKV] Local file:", file.name, contentLength, "bytes");
  } else if (customRead && customLength > 0) {
    contentLength = customLength;
    rawReadFn = customRead;
  } else if (url) {
    onStatus("Loading...");
    tracksNetBytesDirectly = true;

    const parseContentRangeTotal = (cr) => {
      const m = String(cr || "").match(/\/(\d+)$/);
      return m ? Number(m[1]) : 0;
    };

    let mediaUrl = url;
    const getHostname = u => {
      try { return new URL(u).hostname.toLowerCase(); } catch { return ""; }
    };
    const isKnownCorsBlocked = u => {
      const h = getHostname(u);
      return Boolean(h && corsBlockedHosts.has(h));
    };
    const markCorsBlocked = u => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const h = getHostname(u);
      if (h) corsBlockedHosts.add(h);
    };
    let useProxy = Boolean(proxyUrl && isKnownCorsBlocked(mediaUrl));
    const buildUrl = target => (useProxy && proxyUrl) ? (proxyUrl + encodeURIComponent(target)) : target;

    // Zero-body HEAD probe via fetch (no abort after completion -> zero AbortError noise).
    const probeHeadOnce = async (targetUrl) => {
      if (abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
      const probeCtrl = new AbortController();
      let timedOut = false;
      const onParentAbort = () => probeCtrl.abort();
      abortCtrl.signal.addEventListener("abort", onParentAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        probeCtrl.abort();
      }, effectiveProbeTimeoutMs);

      try {
        const res = await fetch(targetUrl, {
          method: "HEAD",
          cache: "no-store",
          signal: probeCtrl.signal
        });
        return {
          status: res.status,
          url: res.url || targetUrl,
          redirected: Boolean(res.redirected),
          contentRange: res.headers.get("Content-Range") || "",
          contentLengthHeader: Number(res.headers.get("Content-Length") || 0) || 0,
          acceptRanges: (res.headers.get("Accept-Ranges") || "").toLowerCase()
        };
      } catch (err) {
        if (timedOut && !abortCtrl.signal.aborted) {
          const tErr = new Error("RANGE_TIMEOUT");
          tErr.code = "RANGE_TIMEOUT";
          throw tErr;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        abortCtrl.signal.removeEventListener("abort", onParentAbort);
      }
    };

    // Range GET probe via XMLHttpRequest:
    // - If a cross-origin 302 strips Range and returns HTTP 200 (or any non-206 status),
    //   synchronously calls xhr.abort() inside readyState === 2 (HEADERS_RECEIVED) BEFORE
    //   WebKit buffers any multi-GB response body.
    // - If status === 206 (tiny 1 KB / 1-byte range), drains cleanly to onload with zero AbortError.
    const probeGetViaXhr = (targetUrl, range) => new Promise((resolve, reject) => {
      if (abortCtrl.signal.aborted) {
        return reject(new DOMException("Aborted", "AbortError"));
      }
      const xhr = new XMLHttpRequest();
      let settled = false;

      const cleanup = () => {
        abortCtrl.signal.removeEventListener("abort", onParentAbort);
        xhr.onreadystatechange = null;
        xhr.onload = null;
        xhr.onerror = null;
        xhr.ontimeout = null;
        xhr.onabort = null;
      };

      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const buildInfo = () => {
        const finalUrl = xhr.responseURL || targetUrl;
        return {
          status: xhr.status,
          url: finalUrl,
          redirected: finalUrl !== targetUrl,
          contentRange: xhr.getResponseHeader("Content-Range") || "",
          contentLengthHeader: Number(xhr.getResponseHeader("Content-Length") || 0) || 0,
          acceptRanges: (xhr.getResponseHeader("Accept-Ranges") || "").toLowerCase()
        };
      };

      const onParentAbort = () => {
        try { xhr.abort(); } catch {}
        finishReject(new DOMException("Aborted", "AbortError"));
      };

      abortCtrl.signal.addEventListener("abort", onParentAbort, { once: true });

      xhr.open("GET", targetUrl, true);
      xhr.responseType = "arraybuffer";
      xhr.timeout = effectiveProbeTimeoutMs;
      if (range) xhr.setRequestHeader("Range", range);

      xhr.onreadystatechange = () => {
        if (settled) return;
        if (xhr.readyState === 2) {
          const status = xhr.status;
          if (status === 0) return; // CORS or network failure handled by onerror
          if (status !== 206) {
            const info = buildInfo();
            try { xhr.abort(); } catch {}
            finishResolve(info);
          }
        }
      };

      xhr.onload = () => {
        finishResolve(buildInfo());
      };

      xhr.ontimeout = () => {
        if (abortCtrl.signal.aborted) {
          return finishReject(new DOMException("Aborted", "AbortError"));
        }
        const tErr = new Error("RANGE_TIMEOUT");
        tErr.code = "RANGE_TIMEOUT";
        finishReject(tErr);
      };

      xhr.onerror = () => {
        if (abortCtrl.signal.aborted) {
          return finishReject(new DOMException("Aborted", "AbortError"));
        }
        finishReject(new Error("XHR_NETWORK_ERROR"));
      };

      xhr.onabort = () => {
        if (!settled) {
          finishReject(new DOMException("Aborted", "AbortError"));
        }
      };

      try {
        xhr.send();
      } catch (sendErr) {
        finishReject(sendErr);
      }
    });

    const probeOnce = async (targetUrl, { method = "GET", range = null } = {}) => {
      if (method === "HEAD") return probeHeadOnce(targetUrl);
      return probeGetViaXhr(targetUrl, range);
    };

    // Fast-fail in Safe Mode if the stream's hostname is already known to block CORS
    if (!proxyUrl && isKnownCorsBlocked(mediaUrl)) {
      const err = new Error("SAFE_MODE_CORS_BLOCKED");
      err.code = "SAFE_MODE_CORS_BLOCKED";
      err.blockedHost = getHostname(mediaUrl);
      throw err;
    }

    // Step 1: Resolve cross-origin 302 redirects with a zero-body HEAD request first (unless host already known CORS-blocked).
    let headLength = 0;
    if (!useProxy) {
      try {
        const headProbe = await probeOnce(mediaUrl, { method: "HEAD" });
        if (headProbe.url && headProbe.url !== mediaUrl) {
          mediaUrl = headProbe.url;
          console.log(`[MKV] HEAD resolved redirect to final CDN URL (status=${headProbe.status})`);
          if (proxyUrl && isKnownCorsBlocked(mediaUrl)) useProxy = true;
          else if (!proxyUrl && isKnownCorsBlocked(mediaUrl)) {
            const err = new Error("SAFE_MODE_CORS_BLOCKED");
            err.code = "SAFE_MODE_CORS_BLOCKED";
            err.blockedHost = getHostname(mediaUrl);
            throw err;
          }
        }
        if (headProbe.status >= 200 && headProbe.status < 300 && headProbe.contentLengthHeader > 1024) {
          headLength = headProbe.contentLengthHeader;
        }
      } catch (headErr) {
        if (headErr?.name === "AbortError" && abortCtrl.signal.aborted) throw headErr;
        if (proxyUrl && headErr?.code !== "RANGE_TIMEOUT") {
          markCorsBlocked(mediaUrl);
          useProxy = true;
        }
        console.log(`[MKV] HEAD probe skipped (${headErr?.code || headErr?.message})${useProxy ? " -> using proxy" : ""}`);
      }
    }

    // Step 2: Verify Range support on the resolved URL.
    let probe = null;
    if (useProxy) {
      probe = await probeOnce(buildUrl(mediaUrl), { method: "GET", range: "bytes=0-1023" });
    } else {
      try {
        probe = await probeOnce(mediaUrl, { method: "GET", range: "bytes=0-1023" });

        if (probe.url && probe.url !== mediaUrl) {
          mediaUrl = probe.url;
          if (proxyUrl && isKnownCorsBlocked(mediaUrl)) {
            useProxy = true;
            probe = await probeOnce(buildUrl(mediaUrl), { method: "GET", range: "bytes=0-1023" });
          } else if (probe.status === 200) {
            console.log("[MKV] Redirected to final CDN URL (aborted 200); re-probing with Range...");
            probe = await probeOnce(mediaUrl, { method: "GET", range: "bytes=0-1023" });
          }
        }
      } catch (directErr) {
        if (directErr?.name === "AbortError" && abortCtrl.signal.aborted) throw directErr;
        if (!proxyUrl) {
          markCorsBlocked(mediaUrl);
          const err = new Error("SAFE_MODE_CORS_BLOCKED");
          err.code = "SAFE_MODE_CORS_BLOCKED";
          err.blockedHost = getHostname(mediaUrl);
          throw err;
        }
        markCorsBlocked(mediaUrl);
        console.log("[MKV] Direct probe blocked (CORS/network); retrying via proxy...");
        useProxy = true;
        probe = await probeOnce(buildUrl(mediaUrl), { method: "GET", range: "bytes=0-1023" });
      }
    }

    if (probe.status === 200) {
      const err = new Error("RANGE_NOT_SUPPORTED");
      err.code = "RANGE_NOT_SUPPORTED";
      console.warn(`[MKV] Server ignored Range header even on final URL (HTTP 200, proxy=${useProxy}, redirected=${probe.redirected}, len=${probe.contentLengthHeader || "?"})`);
      throw err;
    }
    if (probe.status !== 206) {
      throw new Error(`HTTP ${probe.status}`);
    }

    contentLength = parseContentRangeTotal(probe.contentRange);
    let lengthSource = contentLength ? (useProxy ? "proxyContent-Range" : "Content-Range") : "";

    if (!contentLength && headLength > 1024) {
      contentLength = headLength;
      lengthSource = "HEAD";
    }

    if (!contentLength && Number.isFinite(knownLength) && knownLength > 1024) {
      contentLength = knownLength;
      lengthSource = "knownLength";
    }

    if (!contentLength && proxyUrl && !useProxy) {
      const proxyProbe = await probeOnce(proxyUrl + encodeURIComponent(mediaUrl), { method: "GET", range: "bytes=0-0" });
      if (proxyProbe.status === 206) {
        contentLength = parseContentRangeTotal(proxyProbe.contentRange);
        if (contentLength) lengthSource = "proxyProbe";
      }
    }

    console.log(`[MKV] Probe ok in ${Math.round(performance.now() - tStart)}ms | status=${probe.status} | proxy=${useProxy} | len=${contentLength} (${lengthSource || "none"})`);

    if (!contentLength) {
      const err = new Error(proxyUrl ? "PROBE_FAILED" : "SAFE_MODE_PROBE_BLOCKED");
      err.code = proxyUrl ? "PROBE_FAILED" : "SAFE_MODE_PROBE_BLOCKED";
      throw err;
    }

    disposableFetcher = createDisposableRangeFetcher(abortCtrl, contentLength);

    // Bounded range fetch via disposable Fetch Worker (recycles every 150 MB), with
    // transparent main-thread fetch fallback if Workers are unavailable.
    const fetchRangeOnce = async (targetUrl, start, end, expectedSize, reqSignal = null) => {
      if (abortCtrl.signal.aborted || reqSignal?.aborted) throw new DOMException("Aborted", "AbortError");
      const workerPromise = disposableFetcher.fetchRange(targetUrl, start, end, expectedSize, reqSignal);
      if (workerPromise) return workerPromise;

      const reqCtrl = new AbortController();
      let timedOut = false;
      const onParentAbort = () => reqCtrl.abort();
      abortCtrl.signal.addEventListener("abort", onParentAbort, { once: true });
      if (reqSignal) reqSignal.addEventListener("abort", onParentAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        reqCtrl.abort();
      }, RANGE_TIMEOUT_MS);

      try {
        const res = await fetch(targetUrl, {
          headers: { Range: `bytes=${start}-${end}` },
          cache: "no-store",
          signal: reqCtrl.signal
        });
        if (res.status === 200 && expectedSize < contentLength) {
          cancelBody(res);
          try { reqCtrl.abort(); } catch {}
          const err = new Error("RANGE_NOT_SUPPORTED");
          err.code = "RANGE_NOT_SUPPORTED";
          throw err;
        }
        if (res.status !== 206 && res.status !== 200) {
          const retryAfter = res.headers?.get?.("Retry-After") || "";
          cancelBody(res);
          try { reqCtrl.abort(); } catch {}
          const err = new Error(`HTTP ${res.status}`);
          err.httpStatus = res.status;
          if (retryAfter) err.retryAfter = retryAfter;
          throw err;
        }
        const buf = await res.arrayBuffer();
        return { status: res.status, buf };
      } catch (err) {
        if (timedOut && !abortCtrl.signal.aborted && !reqSignal?.aborted) {
          const tErr = new Error("RANGE_TIMEOUT");
          tErr.code = "RANGE_TIMEOUT";
          throw tErr;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        abortCtrl.signal.removeEventListener("abort", onParentAbort);
        if (reqSignal) reqSignal.removeEventListener("abort", onParentAbort);
      }
    };

    let rateLimitUntil = 0;
    const parseRetryAfterMs = (raw) => {
      if (!raw) return 0;
      const secs = Number(raw);
      if (Number.isFinite(secs) && secs > 0) return Math.min(15000, Math.round(secs * 1000));
      const dateMs = Date.parse(raw);
      if (Number.isFinite(dateMs)) {
        const diff = dateMs - Date.now();
        if (diff > 0) return Math.min(15000, diff);
      }
      return 0;
    };

    const sleepAbortable = (ms, reqSignal = null) => new Promise((resolve, reject) => {
      if (abortCtrl.signal.aborted || reqSignal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
      const cleanup = () => {
        abortCtrl.signal.removeEventListener("abort", onAb);
        if (reqSignal) reqSignal.removeEventListener("abort", onAb);
      };
      const onAb = () => { clearTimeout(t); cleanup(); reject(new DOMException("Aborted", "AbortError")); };
      const t = setTimeout(() => { cleanup(); resolve(); }, ms);
      abortCtrl.signal.addEventListener("abort", onAb, { once: true });
      if (reqSignal) reqSignal.addEventListener("abort", onAb, { once: true });
    });

    const fetchRangeBuffer = async (start, end, expectedSize, reqSignal = null) => {
      let lastErr = null;
      let rateLimitHits = 0;
      const maxAttempts = Math.max(RANGE_MAX_RETRIES, RATE_LIMIT_MAX_RETRIES);
      for (let attempt = 0; attempt <= maxAttempts; attempt++) {
        if (abortCtrl.signal.aborted || reqSignal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (rateLimitUntil > Date.now()) {
          await sleepAbortable(rateLimitUntil - Date.now(), reqSignal);
        }
        try {
          const res = await fetchRangeOnce(buildUrl(mediaUrl), start, end, expectedSize, reqSignal);
          if (res?.buf?.byteLength) totalBytesRead += res.buf.byteLength;
          return res;
        } catch (err) {
          if (abortCtrl.signal.aborted || reqSignal?.aborted || err?.name === "AbortError") throw err;
          if (err?.code === "RANGE_NOT_SUPPORTED") throw err;

          if (!useProxy && proxyUrl && err?.code !== "RANGE_TIMEOUT" && !err?.httpStatus) {
            markCorsBlocked(mediaUrl);
            console.log("[MKV] Direct range read failed (CORS); switching to proxy...");
            useProxy = true;
            try {
              const proxyRes = await fetchRangeOnce(buildUrl(mediaUrl), start, end, expectedSize, reqSignal);
              if (proxyRes?.buf?.byteLength) totalBytesRead += proxyRes.buf.byteLength;
              return proxyRes;
            } catch (proxyErr) {
              err = proxyErr;
              if (abortCtrl.signal.aborted || reqSignal?.aborted || err?.name === "AbortError") throw err;
              if (err?.code === "RANGE_NOT_SUPPORTED") throw err;
            }
          }

          if (err?.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 408 && err.httpStatus !== 429) {
            throw err;
          }

          lastErr = err;
          if (err?.httpStatus === 429) {
            rateLimitHits++;
            if (rateLimitHits <= RATE_LIMIT_MAX_RETRIES) {
              const hdrMs = parseRetryAfterMs(err.retryAfter);
              const expMs = 2000 * Math.pow(2, rateLimitHits - 1); // 2s -> 4s -> 8s
              const delayMs = Math.max(hdrMs, expMs);
              rateLimitUntil = Math.max(rateLimitUntil, Date.now() + delayMs);
              console.warn(`[MKV] Rate limited (HTTP 429) on bytes=${start}-${end}; backing off ${delayMs}ms (retry ${rateLimitHits}/${RATE_LIMIT_MAX_RETRIES})`);
              await sleepAbortable(delayMs, reqSignal);
              continue;
            }
            break;
          }

          if (attempt < RANGE_MAX_RETRIES) {
            const delayMs = 400 * (attempt + 1);
            console.warn(`[MKV] Range bytes=${start}-${end} failed (${err?.code || err?.message}); retry ${attempt + 1}/${RANGE_MAX_RETRIES} in ${delayMs}ms`);
            await sleepAbortable(delayMs, reqSignal);
            continue;
          }
          break;
        }
      }
      throw lastErr || new Error("RANGE_FETCH_FAILED");
    };

    const startBlockFetch = (blockIdx, reqSignal = readAbortCtrl.signal) => {
      if (blockCache.has(blockIdx)) {
        const hit = blockCache.get(blockIdx);
        blockCache.delete(blockIdx);
        blockCache.set(blockIdx, hit);
        return Promise.resolve(hit);
      }
      if (inFlightBlocks.has(blockIdx)) {
        return inFlightBlocks.get(blockIdx);
      }
      const start = blockIdx * PLAYBACK_BLOCK_SIZE;
      if (start >= contentLength) return Promise.resolve(new Uint8Array(0));
      const end = Math.min(contentLength - 1, start + PLAYBACK_BLOCK_SIZE - 1);
      const p = fetchRangeBuffer(start, end, end - start + 1, reqSignal)
        .then(({ buf }) => {
          const view = new Uint8Array(buf);
          if (!abortCtrl.signal.aborted && !reqSignal?.aborted) {
            blockCache.set(blockIdx, view);
            while (blockCache.size > MAX_CACHED_BLOCKS) {
              const oldestKey = blockCache.keys().next().value;
              blockCache.delete(oldestKey);
            }
          }
          return view;
        })
        .finally(() => {
          if (inFlightBlocks.get(blockIdx) === p) inFlightBlocks.delete(blockIdx);
        });
      inFlightBlocks.set(blockIdx, p);
      return p;
    };

    const prefetchBlock = (blockIdx) => {
      if (!initDone || prefetchPaused || abortCtrl.signal.aborted) return;
      if (Date.now() < rateLimitUntil) return;
      if (blockIdx < 0 || blockIdx * PLAYBACK_BLOCK_SIZE >= contentLength) return;
      if (blockCache.has(blockIdx) || inFlightBlocks.has(blockIdx)) return;
      if (inFlightBlocks.size >= 2) return;
      startBlockFetch(blockIdx).catch(() => {});
    };

    const fetchBlock = async (blockIdx, reqSignal = readAbortCtrl.signal) => {
      const p = startBlockFetch(blockIdx, reqSignal);
      if (reqSignal === readAbortCtrl.signal) prefetchBlock(blockIdx + 1);
      return p;
    };

    const fetchInitBlock = (blockIdx) => {
      if (initCache.has(blockIdx)) {
        const hit = initCache.get(blockIdx);
        initCache.delete(blockIdx);
        initCache.set(blockIdx, hit);
        return Promise.resolve(hit);
      }
      if (inFlightInitBlocks.has(blockIdx)) {
        return inFlightInitBlocks.get(blockIdx);
      }
      const start = blockIdx * INIT_BLOCK_SIZE;
      const end = Math.min(contentLength - 1, start + INIT_BLOCK_SIZE - 1);
      const expectedSize = end - start + 1;
      const rIdx = ++initReadCount;
      const rStart = performance.now();
      lastReadInfo = `#${rIdx} offset=${start} size=${expectedSize} (in-flight)`;
      if (rIdx <= 12 || rIdx % 10 === 0) {
        console.log(`[MKV init read #${rIdx}] req bytes=${start}-${end} (${Math.round(expectedSize / 1024)} KB)`);
      }
      const p = fetchRangeBuffer(start, end, expectedSize)
        .then(({ status, buf }) => {
          const dt = Math.round(performance.now() - rStart);
          initBytesRead += buf.byteLength;
          lastReadInfo = `#${rIdx} offset=${start} got=${buf.byteLength}/${expectedSize} status=${status} (${dt}ms)`;
          if (rIdx <= 12 || rIdx % 10 === 0 || dt > 1000) {
            console.log(`[MKV init read #${rIdx}] done ${buf.byteLength}B status=${status} in ${dt}ms`);
          }
          const view = new Uint8Array(buf);
          const isShortRead = view.byteLength < expectedSize;
          if (isShortRead && start === 0 && view.byteLength < 5 * 1024 * 1024 && contentLength > view.byteLength) {
            console.warn(`[MKV] Short header read (${view.byteLength}B / ${expectedSize}B, claimed len=${contentLength}) — rejecting truncated/error clip`);
            const shortErr = new Error(`SHORT_READ_CLIP: ${view.byteLength}B`);
            shortErr.code = "SHORT_READ_CLIP";
            throw shortErr;
          }
          if (!abortCtrl.signal.aborted && !isShortRead) {
            captureHashSlices(start, view);
          }
          if (!abortCtrl.signal.aborted && !initDone && !isShortRead) {
            initCache.set(blockIdx, view);
            while (initCache.size > MAX_INIT_CACHED_BLOCKS) {
              const oldestKey = initCache.keys().next().value;
              initCache.delete(oldestKey);
            }
          }
          return view;
        })
        .finally(() => {
          if (inFlightInitBlocks.get(blockIdx) === p) inFlightInitBlocks.delete(blockIdx);
        });
      inFlightInitBlocks.set(blockIdx, p);
      return p;
    };

    rawReadFn = async (offset, size, readOpts = null) => {
      const reqSignal = readOpts?.uncancelable ? null : readAbortCtrl.signal;
      if (abortCtrl.signal.aborted || reqSignal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (offset >= contentLength || size <= 0) return new ArrayBuffer(0);
      const end = Math.min(contentLength, offset + size);
      const actualSize = end - offset;

      // Coalesce init() probes & tail scans (up to 4 MB) into aligned 2 MB cached blocks
      if (!initDone && actualSize <= INIT_BLOCK_SIZE * 2) {
        const firstInitBlock = Math.floor(offset / INIT_BLOCK_SIZE);
        const lastInitBlock = Math.floor((end - 1) / INIT_BLOCK_SIZE);
        if (firstInitBlock === lastInitBlock) {
          const block = await fetchInitBlock(firstInitBlock);
          const relStart = offset - firstInitBlock * INIT_BLOCK_SIZE;
          return block.slice(relStart, relStart + actualSize).buffer;
        }
        const out = new Uint8Array(actualSize);
        let written = 0;
        for (let b = firstInitBlock; b <= lastInitBlock; b++) {
          const block = await fetchInitBlock(b);
          const blockStart = b * INIT_BLOCK_SIZE;
          const sliceStart = Math.max(0, offset - blockStart);
          const sliceEnd = Math.min(block.byteLength, end - blockStart);
          const part = block.subarray(sliceStart, sliceEnd);
          out.set(part, written);
          written += part.byteLength;
        }
        return out.buffer;
      }

      if (!initDone || actualSize > PLAYBACK_BLOCK_SIZE * 2) {
        const rIdx = !initDone ? ++initReadCount : 0;
        const rStart = performance.now();
        lastReadInfo = `#${rIdx} offset=${offset} size=${actualSize} (in-flight)`;
        if (!initDone && (rIdx <= 12 || rIdx % 10 === 0)) {
          console.log(`[MKV init read #${rIdx}] req bytes=${offset}-${end - 1} (${Math.round(actualSize / 1024)} KB)`);
        }
        const { status, buf } = await fetchRangeBuffer(offset, end - 1, actualSize, reqSignal);
        if (!abortCtrl.signal.aborted && buf.byteLength === actualSize) {
          captureHashSlices(offset, new Uint8Array(buf));
        }
        const dt = Math.round(performance.now() - rStart);
        if (!initDone) {
          initBytesRead += buf.byteLength;
          lastReadInfo = `#${rIdx} offset=${offset} got=${buf.byteLength}/${actualSize} status=${status} (${dt}ms)`;
          if (rIdx <= 12 || rIdx % 10 === 0 || dt > 1000) {
            console.log(`[MKV init read #${rIdx}] done ${buf.byteLength}B status=${status} in ${dt}ms`);
          }
        }
        return buf;
      }

      const firstBlock = Math.floor(offset / PLAYBACK_BLOCK_SIZE);
      const lastBlock = Math.floor((end - 1) / PLAYBACK_BLOCK_SIZE);

      if (firstBlock === lastBlock) {
        const block = await fetchBlock(firstBlock, reqSignal);
        const relStart = offset - firstBlock * PLAYBACK_BLOCK_SIZE;
        return block.slice(relStart, relStart + actualSize).buffer;
      }

      const out = new Uint8Array(actualSize);
      let written = 0;
      for (let b = firstBlock; b <= lastBlock; b++) {
        const block = await fetchBlock(b, reqSignal);
        const blockStart = b * PLAYBACK_BLOCK_SIZE;
        const sliceStart = Math.max(0, offset - blockStart);
        const sliceEnd = Math.min(block.byteLength, end - blockStart);
        const part = block.subarray(sliceStart, sliceEnd);
        out.set(part, written);
        written += part.byteLength;
      }
      return out.buffer;
    };
  } else {
    throw new Error("NO_SOURCE");
  }

  let head256KCache = null;
  let head256KPromise = null;

  const read = async (offset, size, readOpts = null) => {
    inFlightReads++;
    try {
      const buf = await rawReadFn(offset, size, readOpts);
      if (!tracksNetBytesDirectly && buf?.byteLength) totalBytesRead += buf.byteLength;
      return buf;
    } finally {
      inFlightReads = Math.max(0, inFlightReads - 1);
    }
  };

  const readHead256K = async () => {
    if (head256KCache) return head256KCache;
    if (head256KPromise) return head256KPromise;
    const headLen = Math.min(contentLength, 256 * 1024);
    if (headLen < 64) return null;
    head256KPromise = read(0, headLen)
      .then(buf => {
        const u8 = new Uint8Array(buf);
        if (!abortCtrl.signal.aborted && u8.byteLength >= 64) head256KCache = u8;
        return u8;
      })
      .finally(() => {
        head256KPromise = null;
      });
    return head256KPromise;
  };

  const clearHeadCache = () => {
    head256KCache = null;
    head256KPromise = null;
  };

  const clearHashCache = () => {
    hashHead64K = null;
    hashTail64K = null;
  };

  const computeOpenSubtitlesHash = () => {
    if (cachedOpenSubHash) return Promise.resolve(cachedOpenSubHash);
    if (openSubHashPromise) return openSubHashPromise;
    if (contentLength < OPENSUB_HASH_CHUNK) return Promise.resolve("");
    openSubHashPromise = (async () => {
      try {
        let head = hashHead64K;
        if (!head && head256KCache && head256KCache.byteLength >= OPENSUB_HASH_CHUNK) {
          head = head256KCache.subarray(0, OPENSUB_HASH_CHUNK);
        }
        if (!head) {
          const hBuf = await read(0, OPENSUB_HASH_CHUNK, { uncancelable: true });
          if (abortCtrl.signal.aborted || !hBuf || hBuf.byteLength < OPENSUB_HASH_CHUNK) return "";
          head = new Uint8Array(hBuf, 0, OPENSUB_HASH_CHUNK);
        }
        let tail = hashTail64K;
        if (!tail) {
          const tailStart = contentLength - OPENSUB_HASH_CHUNK;
          const tBuf = await read(tailStart, OPENSUB_HASH_CHUNK, { uncancelable: true });
          // EOF guard: only hash if the full final 64 KB was returned
          if (abortCtrl.signal.aborted || !tBuf || tBuf.byteLength !== OPENSUB_HASH_CHUNK) return "";
          tail = new Uint8Array(tBuf);
        }
        const hash = computeOpenSubtitlesHashFromSlices(contentLength, head, tail);
        if (hash) cachedOpenSubHash = hash;
        return hash;
      } catch {
        return "";
      } finally {
        clearHashCache();
      }
    })();
    return openSubHashPromise;
  };

  return {
    contentLength,
    file,
    tStart,
    read,
    readHead256K,
    clearHeadCache,
    clearHashCache,
    computeOpenSubtitlesHash,
    setInitDone(v) {
      initDone = Boolean(v);
      if (initDone) {
        initCache.clear();
        inFlightInitBlocks.clear();
      }
    },
    setPrefetchPaused(v) {
      prefetchPaused = Boolean(v);
    },
    cancelInFlightReads() {
      const prev = readAbortCtrl;
      readAbortCtrl = new AbortController();
      inFlightBlocks.clear();
      try { prev.abort(); } catch {}
    },
    resetForFallback() {
      // Preserve initCache so libav-wasm reuses the already-fetched 2 MB header & trailing Cues blocks
      initDone = false;
      prefetchPaused = false;
      inFlightInitBlocks.clear();
      blockCache.clear();
      inFlightBlocks.clear();
    },
    clearCache() {
      clearHeadCache();
      clearHashCache();
      initCache.clear();
      inFlightInitBlocks.clear();
      blockCache.clear();
      inFlightBlocks.clear();
      if (abortCtrl.signal.aborted) {
        try { disposableFetcher?.dispose?.(); } catch {}
      }
    },
    get initReadCount() { return initReadCount; },
    get initBytesRead() { return initBytesRead; },
    get lastReadInfo() { return lastReadInfo; },
    get totalBytesRead() { return totalBytesRead; },
    get inFlightReads() { return inFlightReads; },
    get cacheBlocks() { return blockCache.size; }
  };
}

/**
 * Pure-JS Mediabunny MKV -> fMP4 streaming player (no Worker, no 125 MB FFmpeg WASM heap).
 * Throws `{ code: "MB_FALLBACK", reason }` when codecs/container require libav-wasm transcoding.
 */
async function createMediabunnyMkvPlayer(videoEl, opts, byteSource, abortCtrl) {
  const {
    preferredLang = "eng",
    startAt = 0,
    probeTimeoutMs = 0,
    airplayFallbackUrl = "",
    airplayFallbackType = "",
    onLanguageMismatch = null,
    onInitDone = null,
    onStatus = () => {},
    onError = () => {}
  } = opts;
  const effectiveParseTimeoutMs = (Number.isFinite(probeTimeoutMs) && probeTimeoutMs > PARSE_TIMEOUT_MS) ? probeTimeoutMs : PARSE_TIMEOUT_MS;

  const MS = window.ManagedMediaSource || window.MediaSource;
  const mb = await loadMediabunny();

  let input = null;
  let mediaSource = null;
  let sourceBuffer = null;
  let msUrl = null;
  let videoTrack = null;
  let videoDecoderConfig = null;
  let videoCodecStr = "";
  let videoSink = null;

  let audioTracks = [];
  let activeAudioTrackObj = null;
  let activeAudioDecoderConfig = null;
  let activeAudioCodecStr = "";
  let activeAudioSink = null;
  let activeMime = "";
  let mediaDuration = NaN;

  // Active remux session state (rebuilt cleanly on unbuffered seek or audio switch)
  let output = null;
  let videoSource = null;
  let audioSource = null;
  let videoIter = null;
  let audioIter = null;
  let nextVideoPkt = null;
  let nextAudioPkt = null;
  let videoDone = false;
  let audioDone = false;
  let videoMetaSent = false;
  let audioMetaSent = false;
  let sessionBaseTs = 0;
  let outputChunks = [];
  let boxTracker = null;
  let lastWrittenPos = 0;
  let prevGopMaxVideoTs = -1;
  let curGopMaxVideoTs = -1;
  let lastAudioTs = -1;
  let audioSnapStepSec = 0;
  let audioSnapAltStepSec = 0;
  let audioClockAnchorSec = -1;
  let audioClockFrames = 0;
  let audioSnapVerified = false;
  let audioSnapDisabled = false;
  let audioSnapProbeCount = 0;
  let audioDiagLogged = false;
  let audioDiagDeltas = [];
  let audioDiagDurs = [];
  let audioDiagLastRawTs = -1;
  let audioDiagResets = 0;
  let audioGapFills = 0;
  let skippedRegressivePkts = 0;
  let pumpNeedsRecovery = false;
  let recoveringPump = false;

  let pumping = false;
  let pumpPromise = Promise.resolve();
  let seekPromise = Promise.resolve();
  let seekGen = 0;
  let seekDebounceTimer = null;
  let postSeekWatchTimer = null;
  let stagedFrag = null;
  let stopped = false;
  let seeking = false;
  let pumpChunkCount = 0;
  let startupBytesAppended = 0;
  let snappedToStart = false;
  let totalBytesAppended = 0;
  let evictCount = 0;
  let evictSecTotal = 0;
  let evictErrCount = 0;
  let lastEvictCutoff = 0;
  let coldSeekTarget = null;
  let lastChunkKB = 0;
  const recentChunkKBs = [];
  let safariGcEvictedActiveGop = false;
  let stagedWakeTimer = null;
  let quotaMaxAheadSec = MAX_BUFFERED_AHEAD_SEC;

  const recordChunkKB = (kb) => {
    lastChunkKB = kb;
    recentChunkKBs.push(kb);
    if (recentChunkKBs.length > 4) recentChunkKBs.shift();
  };

  const getRecentMaxChunkKB = () => {
    let m = lastChunkKB;
    for (let i = 0; i < recentChunkKBs.length; i++) {
      if (recentChunkKBs[i] > m) m = recentChunkKBs[i];
    }
    return m;
  };

  const getStagedAppendThresholdSec = (fragBytes = 0) => {
    const fragKB = fragBytes > 0 ? Math.round(fragBytes / 1024) : 0;
    const peakKB = Math.max(getRecentMaxChunkKB(), fragKB);
    if (safariGcEvictedActiveGop) return 0.55;
    if (peakKB >= GIANT_CHUNK_KB) return GIANT_STAGED_AHEAD_SEC;
    if (peakKB >= ULTRA_HEAVY_CHUNK_KB) return ULTRA_HEAVY_STAGED_AHEAD_SEC;
    return STAGED_APPEND_AHEAD_SEC;
  };

  const clearStagedWakeTimer = () => {
    if (stagedWakeTimer) {
      clearTimeout(stagedWakeTimer);
      stagedWakeTimer = null;
    }
  };

  const scheduleStagedWake = (aheadSec, thresholdSec) => {
    clearStagedWakeTimer();
    if (stopped || seeking || !stagedFrag || videoEl.paused) return;
    const waitSec = aheadSec - thresholdSec;
    if (waitSec <= 0.05) {
      stagedWakeTimer = setTimeout(() => {
        stagedWakeTimer = null;
        if (!stopped && !seeking && !pumping && stagedFrag && isMsOpen()) pump();
      }, 60);
    } else if (waitSec <= 3.0) {
      const delayMs = Math.max(80, Math.min(400, Math.round(waitSec * 1000)));
      stagedWakeTimer = setTimeout(() => {
        stagedWakeTimer = null;
        if (!stopped && !seeking && !pumping && stagedFrag && isMsOpen()) pump();
      }, delayMs);
    }
  };
  let lastFrameCheckVideoT = -1;
  let lastFrameCheckTotal = -1;
  let lastFreezeRecoverAt = 0;
  let lastGapRecoverT = -1;
  let lastGapRecoverAt = 0;
  let hiddenAtMs = 0;
  let needsBgResumeCheck = false;
  let bgResumeTimer = null;
  let seekResumeIntent = null;
  let isAirPlayWireless = Boolean(videoEl.webkitCurrentPlaybackTargetIsWireless);
  let wallStallT = -1;
  let wallStallSince = 0;
  let wallStallNudgedT = -1;
  let freezeWatchTimer = null;
  let waitingLogTimer = null;
  let waitingStartedAt = 0;

  const resetFrameFreezeWatch = () => {
    lastFrameCheckVideoT = -1;
    lastFrameCheckTotal = -1;
  };

  const formatBuffered = () => {
    const parts = [];
    for (let i = 0; i < videoEl.buffered.length; i++) {
      parts.push(`${videoEl.buffered.start(i).toFixed(2)}-${videoEl.buffered.end(i).toFixed(2)}s`);
    }
    return parts.length ? parts.join(", ") : "empty";
  };

  const bufferedAhead = () => {
    const t = videoEl.currentTime || 0;
    let cursor = t;
    let total = 0;
    for (let i = 0; i < videoEl.buffered.length; i++) {
      const s = videoEl.buffered.start(i);
      const e = videoEl.buffered.end(i);
      if (e <= cursor) continue;
      if (s > cursor + 0.08) break; // Unbuffered gap ahead of playhead
      total += e - Math.max(s, cursor);
      cursor = e;
    }
    return total;
  };

  const isMsOpen = () => !stopped && sourceBuffer && mediaSource && mediaSource.readyState === "open";
  const isMsUsable = () => !stopped && sourceBuffer && mediaSource && (mediaSource.readyState === "open" || mediaSource.readyState === "ended");

  const isTimeBuffered = (t) => {
    for (let i = 0; i < videoEl.buffered.length; i++) {
      const s = videoEl.buffered.start(i);
      const e = videoEl.buffered.end(i);
      if (t >= s - 0.05 && t <= e - 0.15) return true;
    }
    return false;
  };

  const waitUpdating = () => new Promise(resolve => {
    if (!sourceBuffer || !sourceBuffer.updating) return resolve();
    sourceBuffer.addEventListener("updateend", resolve, { once: true });
  });

  const evictBehind = async (forceEmergency = false, upcomingBytes = 0) => {
    if (!isMsOpen() || !videoEl.buffered.length) return;
    const curT = videoEl.currentTime || 0;
    const peakKB = Math.max(getRecentMaxChunkKB(), Math.round(upcomingBytes / 1024));
    const isUltraHeavy = peakKB >= ULTRA_HEAVY_CHUNK_KB;
    const isGiant = safariGcEvictedActiveGop || peakKB >= GIANT_CHUNK_KB;
    const keepSec = (forceEmergency || isGiant)
      ? 1.2
      : (isUltraHeavy ? ULTRA_HEAVY_KEEP_BEHIND_SEC : KEEP_BEHIND_SEC);
    const cutoff = Math.max(0, curT - keepSec);
    if (cutoff <= 2) return;
    const start = videoEl.buffered.start(0);
    const minMargin = (forceEmergency || isUltraHeavy) ? 0.35 : 2;
    const minStep = (forceEmergency || isUltraHeavy) ? 0.35 : 1.5;
    if (cutoff > start + minMargin && cutoff > lastEvictCutoff + minStep) {
      await waitUpdating();
      if (!isMsOpen()) return;
      const prevCutoff = Math.max(start, lastEvictCutoff);
      await new Promise((resolve, reject) => {
        const onEnd = () => {
          cleanup();
          evictCount++;
          evictSecTotal += Math.max(0, cutoff - prevCutoff);
          lastEvictCutoff = cutoff;
          resolve();
        };
        const onErr = e => { cleanup(); evictErrCount++; reject(e); };
        const cleanup = () => {
          sourceBuffer.removeEventListener("updateend", onEnd);
          sourceBuffer.removeEventListener("error", onErr);
        };
        sourceBuffer.addEventListener("updateend", onEnd);
        sourceBuffer.addEventListener("error", onErr);
        try {
          sourceBuffer.remove(0, cutoff);
        } catch {
          cleanup();
          evictErrCount++;
          resolve();
        }
      });
    }
  };

  const appendBuf = async (buf) => {
    if (!isMsUsable()) return;
    const view = buf instanceof Uint8Array
      ? buf
      : (ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf));
    if (!view.byteLength) return;

    const MAX_SLICE = 2 * 1024 * 1024;
    const appendSlice = async (slice) => {
      if (!isMsUsable()) return;
      await waitUpdating();
      if (!isMsUsable()) return;
      const doAppend = () => new Promise((resolve, reject) => {
        const onEnd = () => { cleanup(); resolve(); };
        const onErr = e => { cleanup(); reject(e); };
        const cleanup = () => {
          sourceBuffer.removeEventListener("updateend", onEnd);
          sourceBuffer.removeEventListener("error", onErr);
        };
        sourceBuffer.addEventListener("updateend", onEnd);
        sourceBuffer.addEventListener("error", onErr);
        try {
          sourceBuffer.appendBuffer(slice);
        } catch (syncErr) {
          cleanup();
          reject(syncErr);
        }
      });

      try {
        await doAppend();
      } catch (e) {
        if (e?.name === "QuotaExceededError" || e?.code === 22) {
          await evictBehind(true);
          try {
            await doAppend();
          } catch {
            const qErr = new Error("QUOTA_EXCEEDED");
            qErr.code = "QUOTA_EXCEEDED";
            throw qErr;
          }
        } else {
          throw e;
        }
      }
    };

    if (view.byteLength <= MAX_SLICE) {
      await appendSlice(view);
      totalBytesAppended += view.byteLength;
      recordChunkKB(Math.round(view.byteLength / 1024));
      return;
    }
    for (let off = 0; off < view.byteLength; off += MAX_SLICE) {
      if (stopped) return;
      const slice = view.subarray(off, Math.min(view.byteLength, off + MAX_SLICE));
      try {
        await appendSlice(slice);
      } catch (sliceErr) {
        if (sliceErr?.code === "QUOTA_EXCEEDED" && off > 0 && isMsOpen()) {
          try { sourceBuffer.abort(); } catch {}
        }
        throw sliceErr;
      }
      totalBytesAppended += slice.byteLength;
    }
    recordChunkKB(Math.round(view.byteLength / 1024));
  };

  const shiftPacket = (pkt, deltaSec) => {
    if (!deltaSec) return pkt;
    const nextTs = Math.max(0, pkt.timestamp - deltaSec);
    const dur = (Number.isFinite(pkt.duration) && pkt.duration >= 0) ? pkt.duration : 0;
    if (typeof pkt.clone === "function") {
      return pkt.clone({ timestamp: nextTs, duration: dur });
    }
    return new mb.EncodedPacket(pkt.data, pkt.type, nextTs, dur, pkt.sequenceNumber);
  };

  const closeRemuxSession = async () => {
    const vIt = videoIter;
    const aIt = audioIter;
    const out = output;
    videoIter = null;
    audioIter = null;
    output = null;
    videoSource = null;
    audioSource = null;
    nextVideoPkt = null;
    nextAudioPkt = null;
    videoDone = false;
    audioDone = false;
    videoMetaSent = false;
    audioMetaSent = false;
    outputChunks = [];
    stagedFrag = null;
    clearStagedWakeTimer();
    boxTracker = null;
    lastWrittenPos = 0;
    prevGopMaxVideoTs = -1;
    curGopMaxVideoTs = -1;
    lastAudioTs = -1;
    audioSnapStepSec = 0;
    audioSnapAltStepSec = 0;
    audioClockAnchorSec = -1;
    audioClockFrames = 0;
    audioSnapVerified = false;
    audioSnapDisabled = false;
    audioSnapProbeCount = 0;
    audioDiagLogged = false;
    audioDiagDeltas = [];
    audioDiagDurs = [];
    audioDiagLastRawTs = -1;
    audioDiagResets = 0;
    audioGapFills = 0;
    skippedRegressivePkts = 0;

    try { await vIt?.return?.(); } catch {}
    try { await aIt?.return?.(); } catch {}
    try { await out?.cancel?.(); } catch {}
  };

  const openRemuxSession = async (targetSec) => {
    await closeRemuxSession();
    if (stopped) return;

    const clampedTarget = (Number.isFinite(mediaDuration) && mediaDuration > 10 && targetSec > 0)
      ? Math.min(targetSec, mediaDuration - 2)
      : Math.max(0, targetSec || 0);

    if (clampedTarget > 0.1) {
      const keyPkt = (await videoSink.getKeyPacket(clampedTarget)) || (await videoSink.getFirstPacket());
      sessionBaseTs = keyPkt ? Math.max(0, keyPkt.timestamp) : 0;
      videoIter = keyPkt ? videoSink.packets(keyPkt) : videoSink.packets();

      if (activeAudioSink) {
        const aPkt = (await activeAudioSink.getPacket(sessionBaseTs)) || (await activeAudioSink.getFirstPacket());
        audioIter = aPkt ? activeAudioSink.packets(aPkt) : null;
      } else {
        audioIter = null;
      }
    } else {
      sessionBaseTs = 0;
      videoIter = videoSink.packets();
      audioIter = activeAudioSink ? activeAudioSink.packets() : null;
    }

    videoDone = !videoIter;
    audioDone = !audioIter;
    videoMetaSent = false;
    audioMetaSent = false;
    outputChunks = [];
    lastWrittenPos = 0;
    boxTracker = createMp4BoxTracker();

    const writable = new WritableStream({
      write(chunk) {
        const rawData = (chunk instanceof Uint8Array) ? chunk : (chunk?.type === "write" ? chunk.data : null);
        if (!rawData || !rawData.byteLength) return;
        const pos = (chunk && typeof chunk.position === "number") ? chunk.position : lastWrittenPos;
        if (pos < lastWrittenPos) return; // Ignore any backwards header patch during finalize
        lastWrittenPos = pos + rawData.byteLength;
        const copy = new Uint8Array(rawData.byteLength);
        copy.set(rawData);
        outputChunks.push(copy);
        boxTracker.feed(copy);
      }
    });

    const target = new mb.StreamTarget(writable);
    const format = new mb.Mp4OutputFormat({
      fastStart: "fragmented",
      minimumFragmentDuration: MB_FRAGMENT_DURATION_SEC
    });

    output = new mb.Output({ format, target });
    videoSource = new mb.EncodedVideoPacketSource(videoTrack.codec);
    output.addVideoTrack(videoSource);

    if (activeAudioTrackObj?.track) {
      audioSource = new mb.EncodedAudioPacketSource(activeAudioTrackObj.track.codec);
      output.addAudioTrack(audioSource);
      const aCodec = activeAudioTrackObj.track.codec;
      const aRate = Number(activeAudioDecoderConfig?.sampleRate || activeAudioTrackObj.track.sampleRate || 0);
      const frameSamples = aCodec === "aac" ? 1024 : aCodec === "mp3" ? 1152 : (aCodec === "ac3" || aCodec === "eac3") ? 1536 : 0;
      if (frameSamples > 0 && aRate > 0) {
        const msPerFrame = (frameSamples * 1000) / aRate;
        // Only enable snapping when the codec's exact frame length isn't a whole millisecond (Matroska 1ms rounding jitter)
        if (Math.abs(msPerFrame - Math.round(msPerFrame)) > 0.01) {
          audioSnapStepSec = frameSamples / aRate;
          if (aCodec === "aac") {
            const heMsPerFrame = (2048 * 1000) / aRate;
            if (Math.abs(heMsPerFrame - Math.round(heMsPerFrame)) > 0.01) {
              audioSnapAltStepSec = 2048 / aRate;
            }
          }
        }
      }
    }

    await output.start();
  };

  const peekVideo = async () => {
    while (!nextVideoPkt && !videoDone && videoIter && !stopped) {
      const r = await videoIter.next();
      if (r.done || !r.value) {
        videoDone = true;
        break;
      }
      // Drop pre-roll delta frames before the seek keyframe's PTS
      if (sessionBaseTs > 0 && r.value.timestamp < sessionBaseTs - 0.001 && r.value.type !== "key") {
        continue;
      }
      nextVideoPkt = r.value;
    }
  };

  const peekAudio = async () => {
    while (!nextAudioPkt && !audioDone && audioIter && !stopped) {
      const r = await audioIter.next();
      if (r.done || !r.value) {
        audioDone = true;
        break;
      }
      if (sessionBaseTs > 0 && r.value.timestamp < sessionBaseTs - 0.001) {
        continue;
      }
      nextAudioPkt = r.value;
    }
  };

  const readNextFragment = async (abortOnSeek = false, expectedSeekGen = null) => {
    if (!output || stopped) return { data: null, finished: true };
    const isSuperseded = () => (abortOnSeek && seeking) || (expectedSeekGen !== null && expectedSeekGen !== seekGen);
    const startMdats = boxTracker.completedMdat;
    let packetsFed = 0;

    while (!stopped && output && !isSuperseded()) {
      await peekVideo();
      if (stopped || isSuperseded()) return { data: null, finished: false };
      await peekAudio();
      if (stopped || isSuperseded()) return { data: null, finished: false };

      if (!nextVideoPkt && !nextAudioPkt) {
        try { await output.finalize(); } catch (e) {
          if (!stopped) console.warn("[MKV:MB] finalize warning:", e?.message || e);
        }
        const finalBytes = outputChunks.length ? concatUint8Arrays(outputChunks) : null;
        outputChunks = [];
        return { data: finalBytes, finished: true };
      }

      const pickVideo = !nextAudioPkt || (nextVideoPkt && nextVideoPkt.timestamp <= nextAudioPkt.timestamp);
      if (pickVideo) {
        const raw = nextVideoPkt;
        nextVideoPkt = null;
        const pkt = shiftPacket(raw, sessionBaseTs);
        if (pkt.type === "key" && curGopMaxVideoTs >= 0) {
          prevGopMaxVideoTs = Math.max(prevGopMaxVideoTs, curGopMaxVideoTs);
          curGopMaxVideoTs = -1;
        }
        if (prevGopMaxVideoTs >= 0 && pkt.timestamp < prevGopMaxVideoTs - 0.0005) {
          skippedRegressivePkts++;
          if (skippedRegressivePkts <= 3) {
            console.warn(`[MKV:MB] Skipping non-monotonic video packet (${pkt.timestamp.toFixed(3)}s < prev GOP max ${prevGopMaxVideoTs.toFixed(3)}s)`);
          }
          continue;
        }
        try {
          if (!videoMetaSent) {
            videoMetaSent = true;
            await videoSource.add(pkt, videoDecoderConfig ? { decoderConfig: videoDecoderConfig } : undefined);
          } else {
            await videoSource.add(pkt);
          }
          if (pkt.timestamp > curGopMaxVideoTs) curGopMaxVideoTs = pkt.timestamp;
        } catch (addErr) {
          if (/Timestamps cannot be smaller/i.test(String(addErr?.message || ""))) {
            skippedRegressivePkts++;
            if (skippedRegressivePkts <= 3) {
              console.warn(`[MKV:MB] Caught non-monotonic video packet (${pkt.timestamp.toFixed(3)}s):`, addErr.message);
            }
            continue;
          }
          throw addErr;
        }
      } else {
        const raw = nextAudioPkt;
        nextAudioPkt = null;
        let pkt = shiftPacket(raw, sessionBaseTs);
        if (!audioDiagLogged) {
          if (audioDiagLastRawTs >= 0) {
            audioDiagDeltas.push(Number(((pkt.timestamp - audioDiagLastRawTs) * 1000).toFixed(2)));
          }
          audioDiagLastRawTs = pkt.timestamp;
          audioDiagDurs.push(Number(((pkt.duration || 0) * 1000).toFixed(2)));
        }
        if (audioSnapStepSec > 0 && !audioSnapDisabled) {
          if (audioClockAnchorSec < 0) {
            audioClockAnchorSec = pkt.timestamp;
            audioClockFrames = 0;
          } else if (!audioSnapVerified) {
            const dt = pkt.timestamp - audioClockAnchorSec;
            if (Math.abs(dt - audioSnapStepSec) <= 0.003) {
              audioSnapVerified = true;
              audioClockFrames = 1;
              const snappedTs = audioClockAnchorSec + audioSnapStepSec;
              pkt = typeof pkt.clone === "function"
                ? pkt.clone({ timestamp: snappedTs, duration: audioSnapStepSec })
                : new mb.EncodedPacket(pkt.data, pkt.type, snappedTs, audioSnapStepSec, pkt.sequenceNumber);
            } else if (audioSnapAltStepSec > 0 && Math.abs(dt - audioSnapAltStepSec) <= 0.004) {
              audioSnapStepSec = audioSnapAltStepSec;
              audioSnapVerified = true;
              audioClockFrames = 1;
              const snappedTs = audioClockAnchorSec + audioSnapStepSec;
              pkt = typeof pkt.clone === "function"
                ? pkt.clone({ timestamp: snappedTs, duration: audioSnapStepSec })
                : new mb.EncodedPacket(pkt.data, pkt.type, snappedTs, audioSnapStepSec, pkt.sequenceNumber);
            } else {
              audioSnapProbeCount++;
              audioClockAnchorSec = pkt.timestamp;
              audioClockFrames = 0;
              if (audioSnapProbeCount >= 4) {
                audioSnapDisabled = true;
              }
            }
          } else {
            const expectedTs = audioClockAnchorSec + (audioClockFrames + 1) * audioSnapStepSec;
            if (Math.abs(pkt.timestamp - expectedTs) <= 0.025) {
              audioClockFrames++;
              pkt = typeof pkt.clone === "function"
                ? pkt.clone({ timestamp: expectedTs, duration: audioSnapStepSec })
                : new mb.EncodedPacket(pkt.data, pkt.type, expectedTs, audioSnapStepSec, pkt.sequenceNumber);
            } else {
              const gapSec = pkt.timestamp - expectedTs;
              const aCodec = activeAudioTrackObj?.track?.codec;
              const aRate = Number(activeAudioDecoderConfig?.sampleRate || activeAudioTrackObj?.track?.sampleRate || 0);
              const aCh = Number(activeAudioDecoderConfig?.numberOfChannels || activeAudioTrackObj?.track?.numberOfChannels || 0);
              const isAacLc1024 = aCodec === "aac" && aRate > 0 && Math.abs(audioSnapStepSec * aRate - 1024) < 2;
              const silentPayload = isAacLc1024
                ? (aCh === 2 ? new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]) : (aCh === 1 ? new Uint8Array([0x00, 0x00, 0x00, 0x07]) : null))
                : null;
              if (silentPayload && gapSec > 0.025 && gapSec <= 2.0) {
                const missingFrames = Math.max(1, Math.round(gapSec / audioSnapStepSec));
                for (let f = 0; f < missingFrames; f++) {
                  const fillTs = audioClockAnchorSec + (audioClockFrames + 1) * audioSnapStepSec;
                  audioClockFrames++;
                  const silentPkt = new mb.EncodedPacket(silentPayload, "key", fillTs, audioSnapStepSec);
                  if (!audioMetaSent) {
                    audioMetaSent = true;
                    await audioSource.add(silentPkt, activeAudioDecoderConfig ? { decoderConfig: activeAudioDecoderConfig } : undefined);
                  } else {
                    await audioSource.add(silentPkt);
                  }
                  lastAudioTs = fillTs;
                }
                const snappedAfterGap = audioClockAnchorSec + (audioClockFrames + 1) * audioSnapStepSec;
                audioClockFrames++;
                pkt = typeof pkt.clone === "function"
                  ? pkt.clone({ timestamp: snappedAfterGap, duration: audioSnapStepSec })
                  : new mb.EncodedPacket(pkt.data, pkt.type, snappedAfterGap, audioSnapStepSec, pkt.sequenceNumber);
                audioGapFills++;
                if (audioGapFills <= 8) {
                  console.log(`[MKV:AUDIO] filled gap #${audioGapFills} (${(gapSec * 1000).toFixed(1)}ms -> ${missingFrames} silent AAC frames)`);
                }
              } else {
                audioDiagResets++;
                if (audioDiagResets <= 5) {
                  console.warn(`[MKV:AUDIO] clock reset #${audioDiagResets} | raw=${pkt.timestamp.toFixed(3)}s exp=${expectedTs.toFixed(3)}s diff=${(gapSec * 1000).toFixed(1)}ms`);
                }
                audioClockAnchorSec = pkt.timestamp;
                audioClockFrames = 0;
              }
            }
          }
        }
        if (!audioDiagLogged && audioDiagDeltas.length >= 10) {
          audioDiagLogged = true;
          const desc = activeAudioDecoderConfig?.description;
          const ascBytes = desc ? new Uint8Array(desc.buffer || desc, desc.byteOffset || 0, Math.min(8, desc.byteLength || 0)) : null;
          const ascHex = ascBytes ? Array.from(ascBytes).map(b => b.toString(16).padStart(2, "0")).join("") : "none";
          const aRate = Number(activeAudioDecoderConfig?.sampleRate || activeAudioTrackObj?.track?.sampleRate || 0);
          const aCh = Number(activeAudioDecoderConfig?.numberOfChannels || activeAudioTrackObj?.track?.numberOfChannels || 0);
          const snapState = audioSnapVerified ? `on(${(audioSnapStepSec * 1000).toFixed(2)}ms)` : (audioSnapDisabled ? "disabled" : "off");
          console.log(`[MKV:AUDIO] codec=${activeAudioTrackObj?.track?.codec || "?"} rate=${aRate} ch=${aCh} asc=${ascHex} snap=${snapState} dts=[${audioDiagDeltas.join(",")}] durs=[${audioDiagDurs.slice(0, 6).join(",")}]`);
        }
        if (lastAudioTs >= 0 && pkt.timestamp < lastAudioTs - 0.005) {
          skippedRegressivePkts++;
          continue;
        }
        try {
          if (!audioMetaSent) {
            audioMetaSent = true;
            await audioSource.add(pkt, activeAudioDecoderConfig ? { decoderConfig: activeAudioDecoderConfig } : undefined);
          } else {
            await audioSource.add(pkt);
          }
          lastAudioTs = pkt.timestamp;
        } catch (addErr) {
          if (/Timestamps cannot be smaller/i.test(String(addErr?.message || ""))) {
            skippedRegressivePkts++;
            continue;
          }
          throw addErr;
        }
      }

      packetsFed++;
      if (boxTracker.completedMdat > startMdats && !boxTracker.inBox && outputChunks.length) {
        const data = concatUint8Arrays(outputChunks);
        outputChunks = [];
        return { data, finished: false };
      }

      // Safety valve for unusually long GOPs so memory stays bounded
      if (packetsFed >= 900 && outputChunks.length && !boxTracker.inBox) {
        const data = concatUint8Arrays(outputChunks);
        outputChunks = [];
        return { data, finished: false };
      }
    }

    return { data: null, finished: false };
  };

  const mountMediaSource = async (firstFragmentBytes, initialOffsetSec) => {
    if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
    lastEvictCutoff = 0;
    resetFrameFreezeWatch();
    mediaSource = new MS();
    if (msUrl) { URL.revokeObjectURL(msUrl); msUrl = null; }
    msUrl = URL.createObjectURL(mediaSource);

    const openPromise = new Promise((resolve, reject) => {
      const onAbortDuringOpen = () => reject(new DOMException("Aborted", "AbortError"));
      abortCtrl.signal.addEventListener("abort", onAbortDuringOpen, { once: true });
      mediaSource.addEventListener("sourceopen", async () => {
        abortCtrl.signal.removeEventListener("abort", onAbortDuringOpen);
        if (stopped || abortCtrl.signal.aborted) {
          return reject(new DOMException("Aborted", "AbortError"));
        }
        try {
          sourceBuffer = mediaSource.addSourceBuffer(activeMime);
          if (Number.isFinite(mediaDuration) && mediaDuration > 0) {
            mediaSource.duration = mediaDuration;
          }
          if (initialOffsetSec > 0) {
            sourceBuffer.timestampOffset = initialOffsetSec;
          }
          if (firstFragmentBytes?.byteLength) {
            await appendBuf(firstFragmentBytes);
          }
          resolve();
        } catch (e) {
          reject(e);
        }
      }, { once: true });
    });

    if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
    attachMediaSourceToVideo(videoEl, msUrl, airplayFallbackUrl, airplayFallbackType);
    await withTimeout(openPromise, 10000, "MSE_OPEN_TIMEOUT");
    if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const mountedMs = mediaSource;
    mountedMs.addEventListener("startstreaming", () => {
      if (stopped || mediaSource !== mountedMs || isAirPlayWireless) return;
      pump();
    });
    mountedMs.addEventListener("endstreaming", () => {
      if (stopped || mediaSource !== mountedMs) return;
      console.log(`[MKV:MB] ManagedMediaSource endstreaming (t=${(videoEl.currentTime || 0).toFixed(1)}s, ahead=${bufferedAhead().toFixed(1)}s, rs=${videoEl.readyState})`);
    });
    mountedMs.addEventListener("sourceclose", () => {
      if (stopped || seeking || mediaSource !== mountedMs) return;
      console.warn(`[MKV:MB] ManagedMediaSource sourceclose (t=${(videoEl.currentTime || 0).toFixed(1)}s, rs=${videoEl.readyState}, airplay=${isAirPlayWireless})`);
    });
  };

  const pump = () => {
    if (pumping || stopped || seeking || isAirPlayWireless || !output || !sourceBuffer) return;
    pumping = true;
    pumpPromise = (async () => {
      try {
        while (!stopped && !seeking && output && isMsOpen()) {
          await evictBehind();
          if (stopped || seeking || !isMsOpen()) break;
          const curT = videoEl.currentTime || 0;
          const ahead = bufferedAhead();
          const peakKB = getRecentMaxChunkKB();
          const isHeavy = peakKB >= HEAVY_CHUNK_KB;
          const isUltraHeavyCur = peakKB >= ULTRA_HEAVY_CHUNK_KB;
          const isGiantCur = safariGcEvictedActiveGop || peakKB >= GIANT_CHUNK_KB;
          const baseMaxAhead = isGiantCur ? 2 : (isUltraHeavyCur ? 5 : (isHeavy ? 8 : MAX_BUFFERED_AHEAD_SEC));
          const maxAhead = Math.min(baseMaxAhead, quotaMaxAheadSec);

          // Guard against unbuffered forward gaps: if SourceBuffer already has data well past currentTime while ahead is 0,
          // pumping further ahead can never fill the hole at currentTime -> recover or hop across immediately.
          if (videoEl.buffered.length > 0 && curT > 1) {
            const furthestEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
            if (ahead <= 0.12 && furthestEnd > curT + 0.5) {
              let nextRangeStart = null;
              for (let i = 0; i < videoEl.buffered.length; i++) {
                const s = videoEl.buffered.start(i);
                if (s > curT + 0.08) {
                  nextRangeStart = s;
                  break;
                }
              }
              if (nextRangeStart !== null) {
                const gapSec = nextRangeStart - curT;
                const recentlyRetriedHere = lastGapRecoverT >= 0 && Math.abs(curT - lastGapRecoverT) < 3.0 && (Date.now() - lastGapRecoverAt) < 15000;
                if (gapSec <= 2.5 || recentlyRetriedHere) {
                  console.warn(`[MKV:MB] Bridging unbuffered gap (${curT.toFixed(2)}s -> ${nextRangeStart.toFixed(2)}s, ${gapSec.toFixed(1)}s)`);
                  coldSeekTarget = nextRangeStart + 0.05;
                  videoEl.currentTime = coldSeekTarget;
                } else {
                  lastGapRecoverT = curT;
                  lastGapRecoverAt = Date.now();
                  console.warn(`[MKV:MB] Unbuffered gap at ${curT.toFixed(2)}s (next buffered=${nextRangeStart.toFixed(2)}s); remounting MediaSource to fill gap`);
                  setTimeout(() => recoverFromNetworkDrop(), 0);
                }
                break;
              }
            }
            // Absolute runaway-pump ceiling so pump() can never buffer minutes ahead of currentTime
            if ((furthestEnd - curT) > (maxAhead + 18)) break;
          }

          if (mediaSource && "streaming" in mediaSource && !mediaSource.streaming && ahead > Math.min(10, maxAhead)) break;

          // When a heavy chunk is already staged in JS RAM, wait until buffered ahead drops below threshold before appending
          const stagedAppendAhead = getStagedAppendThresholdSec(stagedFrag?.data?.byteLength || 0);
          if (stagedFrag) {
            if (ahead > stagedAppendAhead) {
              scheduleStagedWake(ahead, stagedAppendAhead);
              break;
            }
            clearStagedWakeTimer();
          } else if (ahead > maxAhead) {
            if (!isHeavy) break;
            // Heavy remux path: download + remux the next fragment in the background into stagedFrag instead of leaving the network idle
            if (videoEl.currentTime < 0.1 && startupBytesAppended >= MAX_STARTUP_BYTES) break;
            const nextFrag = await readNextFragment(true);
            if (stopped || seeking) break;
            if (!nextFrag.data?.byteLength && !nextFrag.finished) break;
            const nextStagedAhead = getStagedAppendThresholdSec(nextFrag.data?.byteLength || 0);
            const curAheadAfterRead = bufferedAhead();
            if (curAheadAfterRead > nextStagedAhead) {
              stagedFrag = nextFrag;
              scheduleStagedWake(curAheadAfterRead, nextStagedAhead);
              break;
            }
            // Buffer drained below threshold while downloading -> append immediately below
            stagedFrag = nextFrag;
          }

          if (!stagedFrag && videoEl.currentTime < 0.1 && startupBytesAppended >= MAX_STARTUP_BYTES) {
            if (videoEl.paused) break;
            console.warn(`[MKV:MB] Startup buffer cap hit (${Math.round(startupBytesAppended / 1048576)} MB) | buffered=${formatBuffered()} | readyState=${videoEl.readyState}`);
            await new Promise(r => setTimeout(r, 600));
            continue;
          }

          let frag;
          if (stagedFrag) {
            frag = stagedFrag;
            stagedFrag = null;
          } else {
            frag = await readNextFragment(true);
            if (stopped || seeking) break;
          }

          const { data, finished } = frag;
          if (data?.byteLength) {
            if (data.byteLength >= 10 * 1024 * 1024) {
              await evictBehind(false, data.byteLength);
              if (stopped || seeking || !isMsOpen()) break;
            }
            try {
              await appendBuf(data);
            } catch (appErr) {
              if (appErr?.code === "QUOTA_EXCEEDED" && isMsOpen() && bufferedAhead() >= 2.0) {
                stagedFrag = frag;
                quotaMaxAheadSec = Math.max(4, Math.min(quotaMaxAheadSec, Math.floor(bufferedAhead()) - 1));
                console.warn(`[MKV:MB] SourceBuffer quota reached (ahead=${bufferedAhead().toFixed(1)}s); deferring ${Math.round(data.byteLength / 1024)} KB fragment and capping maxAhead=${quotaMaxAheadSec}s`);
                break;
              }
              throw appErr;
            }
            pumpChunkCount++;
            if (videoEl.currentTime < 0.1) startupBytesAppended += data.byteLength;

            if (!snappedToStart && videoEl.buffered.length > 0) {
              const firstStart = videoEl.buffered.start(0);
              if (firstStart > 0.05 && videoEl.currentTime < firstStart) {
                console.log(`[MKV:MB] Snapping currentTime 0 -> ${firstStart.toFixed(2)}s`);
                videoEl.currentTime = firstStart;
              }
              snappedToStart = true;
            } else if (snappedToStart && videoEl.buffered.length > 0 && videoEl.currentTime > 1) {
              const firstStart = videoEl.buffered.start(0);
              if (videoEl.currentTime < firstStart - 0.5) {
                // Safari internal SourceBuffer GC evicted the active GOP behind currentTime
                safariGcEvictedActiveGop = true;
                const gap = firstStart - videoEl.currentTime;
                console.warn(`[MKV:MB] Safari GC evicted active GOP (t=${videoEl.currentTime.toFixed(2)}s < bufStart=${firstStart.toFixed(2)}s, gap=${gap.toFixed(1)}s); snapping to ${firstStart.toFixed(2)}s`);
                coldSeekTarget = firstStart + 0.05;
                videoEl.currentTime = coldSeekTarget;
              }
            }

            if (pumpChunkCount <= 2) {
              console.log(`[MKV:MB] Pump chunk #${pumpChunkCount} (${Math.round(data.byteLength / 1024)} KB) | buffered=${formatBuffered()} | readyState=${videoEl.readyState}`);
            }
          }

          if (finished) {
            if (isMsOpen()) {
              await waitUpdating();
              if (isMsOpen()) {
                try { mediaSource.endOfStream(); } catch {}
              }
            }
            break;
          }
        }
      } catch (e) {
        if (!stopped && !seeking && isMsOpen() && e?.name !== "InvalidStateError" && e?.name !== "AbortError" && e?.message !== "Cancelled") {
          pumpNeedsRecovery = true;
          console.error("[MKV:MB] Pump error (marked for recovery):", e?.message || e);
          onError(e);
        }
      } finally {
        pumping = false;
      }
    })();
  };

  const resetBufferAndSeek = async (targetSec, expectedSeekGen = null, resumeOverride = null) => {
    const isStale = () => stopped || !isMsUsable() || (expectedSeekGen !== null && expectedSeekGen !== seekGen);
    const shouldResume = typeof resumeOverride === "boolean" ? resumeOverride : !videoEl.paused;
    lastEvictCutoff = 0;
    resetFrameFreezeWatch();
    await waitUpdating();
    if (isStale()) return;

    const wasPaused = !shouldResume;
    try { sourceBuffer.abort(); } catch {}

    await openRemuxSession(targetSec);
    if (isStale()) return;

    const firstFrag = await readNextFragment(false, expectedSeekGen);
    if (isStale()) return;

    // Remount a fresh ManagedMediaSource on every unbuffered seek so Safari's HEVC decoder never stalls or leaves stale slivers
    await mountMediaSource(firstFrag.data, sessionBaseTs);
    if (isStale()) return;
    pumpChunkCount++;

    if (videoEl.buffered.length > 0) {
      const bStart = videoEl.buffered.start(0);
      const bEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
      const nextT = Math.max(bStart, Math.min(bEnd, targetSec));
      coldSeekTarget = nextT;
      videoEl.currentTime = nextT;
      // If the seek landed near the tail of the first GOP (< 3.5s ahead, e.g. Skip Intro),
      // immediately append one more fragment so Safari's decoder never freezes on resume —
      // EXCEPT on ultra-heavy 4K remuxes (>= 14 MB fragments), where blocking on a second ~30 MB
      // fragment doubles seek latency; let pump() stream it in the background while playback resumes.
      const isUltraHeavySeek = (firstFrag.data?.byteLength || 0) >= ULTRA_HEAVY_CHUNK_KB * 1024 || lastChunkKB >= ULTRA_HEAVY_CHUNK_KB;
      if (!firstFrag.finished && !isUltraHeavySeek && (bEnd - nextT) < 3.5) {
        const secondFrag = await readNextFragment(false, expectedSeekGen);
        if (!isStale() && secondFrag?.data?.byteLength && isMsOpen()) {
          await appendBuf(secondFrag.data);
          pumpChunkCount++;
        }
      }
    }
    if (!wasPaused && !isStale()) {
      const tryPlay = (tag) => {
        if (isStale()) return;
        const p = videoEl.play();
        if (p && typeof p.catch === "function") {
          p.catch(err => {
            if (!isStale()) {
              console.warn(`[MKV:MB] Post-seek play() rejected (${tag}): ${err?.name || ""} ${err?.message || err}`);
            }
          });
        }
      };
      const resumePlay = () => {
        if (!isStale() && videoEl.paused) tryPlay("canplay");
      };
      if (videoEl.readyState >= 3) {
        tryPlay("immediate");
      } else {
        videoEl.addEventListener("canplay", resumePlay, { once: true });
        tryPlay("initial");
      }

      if (postSeekWatchTimer) { clearTimeout(postSeekWatchTimer); postSeekWatchTimer = null; }
      const watchStartT = videoEl.currentTime || 0;
      const watchGen = expectedSeekGen;
      postSeekWatchTimer = setTimeout(() => {
        postSeekWatchTimer = null;
        if (stopped || (watchGen !== null && watchGen !== seekGen)) return;
        const curT = videoEl.currentTime || 0;
        const stalled = videoEl.paused || Math.abs(curT - watchStartT) < 0.05;
        if (!stalled) return;
        console.warn(`[MKV:MB] Post-seek stall detected (t=${curT.toFixed(2)}s, rs=${videoEl.readyState}, paused=${videoEl.paused}, buf=${formatBuffered()}); recovering...`);
        if (videoEl.buffered.length > 0) {
          const bStart = videoEl.buffered.start(0);
          const bEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
          if (videoEl.readyState < 3 && (curT - bStart) > 0.5) {
            // Safari stalled mid-GOP on a freshly mounted ManagedMediaSource -> step cleanly to keyframe start
            const keyT = Math.min(bEnd - 0.1, bStart + 0.05);
            console.warn(`[MKV:MB] Stepping back to keyframe start ${keyT.toFixed(2)}s to clear mid-GOP stall`);
            coldSeekTarget = keyT;
            videoEl.currentTime = keyT;
          } else if (curT + 0.1 < bEnd) {
            coldSeekTarget = curT + 0.06;
            videoEl.currentTime = coldSeekTarget;
          }
        }
        tryPlay("stall-recovery");
        if (!pumping && !seeking && isMsOpen()) pump();
      }, 1500);
    }
  };

  const onSeeking = () => {
    if (isAirPlayWireless || !isMsUsable()) return;
    const target = videoEl.currentTime;

    if (coldSeekTarget !== null && Math.abs(target - coldSeekTarget) < 0.35) {
      coldSeekTarget = null;
      if (!seeking && !pumping && bufferedAhead() < 12) pump();
      return;
    }
    coldSeekTarget = null;

    if (!seeking && isTimeBuffered(target)) {
      if (!pumping && bufferedAhead() < 12) pump();
      return;
    }

    // Capture pre-seek play/pause intent synchronously before debounce or MediaSource remount resets videoEl.paused
    if (!seeking || seekResumeIntent === null) {
      seekResumeIntent = !videoEl.paused;
    }
    const intendedResume = seekResumeIntent;
    const myGen = ++seekGen;
    seeking = true;
    byteSource.setPrefetchPaused(true);
    byteSource.cancelInFlightReads?.();
    if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
    seekDebounceTimer = setTimeout(() => {
      seekDebounceTimer = null;
      if (stopped || myGen !== seekGen || !isMsUsable()) return;
      const finalTarget = videoEl.currentTime;
      const prevSeek = seekPromise;
      seekPromise = (async () => {
        try {
          await Promise.allSettled([pumpPromise, prevSeek]);
          if (stopped || myGen !== seekGen || !isMsUsable()) return;
          const tSeek = performance.now();
          await resetBufferAndSeek(finalTarget, myGen, intendedResume);
          if (stopped || myGen !== seekGen) return;
          console.log(`[MKV:MB] Seeked to ${finalTarget.toFixed(1)}s (key=${sessionBaseTs.toFixed(2)}s) in ${Math.round(performance.now() - tSeek)}ms | buffered=${formatBuffered()}`);
        } catch (e) {
          if (!stopped && myGen === seekGen && e?.name !== "InvalidStateError" && e?.name !== "AbortError" && e?.message !== "Cancelled") {
            console.error("[MKV:MB] Seek error:", e?.message || e);
            onError(e);
          }
        } finally {
          if (myGen === seekGen) {
            byteSource.setPrefetchPaused(false);
            seeking = false;
            seekResumeIntent = null;
            if (!stopped && output && isMsOpen()) pump();
          }
        }
      })();
    }, SEEK_DEBOUNCE_MS);
  };

  const recoverFromNetworkDrop = async () => {
    if (recoveringPump || stopped || seeking || isAirPlayWireless || !isMsUsable()) return;
    if (!byteSource.file && typeof navigator !== "undefined" && navigator.onLine === false) return;
    const shouldResume = !videoEl.paused;
    recoveringPump = true;
    pumpNeedsRecovery = false;
    if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
    const myGen = ++seekGen;
    seeking = true;
    byteSource.setPrefetchPaused(true);
    byteSource.cancelInFlightReads?.();
    try {
      await Promise.allSettled([pumpPromise, seekPromise]);
      if (stopped || myGen !== seekGen || !isMsUsable()) return;
      const resumeAt = Math.max(0, videoEl.currentTime || 0);
      console.log(`[MKV:MB] Auto-recovering remux session at ${resumeAt.toFixed(1)}s after network drop...`);
      await resetBufferAndSeek(resumeAt, myGen, shouldResume);
      if (stopped || myGen !== seekGen) return;
      if (!videoEl.paused) videoEl.play().catch(() => {});
    } catch (e) {
      if (myGen === seekGen) {
        pumpNeedsRecovery = true;
        console.warn("[MKV:MB] Network recovery deferred:", e?.message || e);
      }
    } finally {
      recoveringPump = false;
      if (myGen === seekGen) {
        byteSource.setPrefetchPaused(false);
        seeking = false;
        if (!stopped && output && isMsOpen() && !pumpNeedsRecovery) pump();
      }
    }
  };

  const onOnline = () => {
    if (stopped) return;
    if (pumpNeedsRecovery) {
      recoverFromNetworkDrop();
    } else if (!pumping && !seeking && output && isMsOpen() && bufferedAhead() < 12) {
      pump();
    }
  };

  const clearBgResumeTimer = () => {
    if (bgResumeTimer) {
      clearTimeout(bgResumeTimer);
      bgResumeTimer = null;
    }
  };

  const scheduleBgResumeCheck = (reason = "foreground") => {
    clearBgResumeTimer();
    if (stopped || seeking || recoveringPump || document.hidden || videoEl.paused) return;
    const t0 = videoEl.currentTime || 0;
    const f0 = typeof videoEl.getVideoPlaybackQuality === "function"
      ? videoEl.getVideoPlaybackQuality()?.totalVideoFrames
      : undefined;
    bgResumeTimer = setTimeout(() => {
      bgResumeTimer = null;
      if (stopped || seeking || recoveringPump || document.hidden || videoEl.paused) return;
      if (!isMsUsable()) return;
      const ahead = bufferedAhead();
      if (ahead < 1.0) return;
      const t1 = videoEl.currentTime || 0;
      const f1 = typeof videoEl.getVideoPlaybackQuality === "function"
        ? videoEl.getVideoPlaybackQuality()?.totalVideoFrames
        : undefined;
      const timeStuck = Math.abs(t1 - t0) < 0.2;
      const framesStuck = Number.isFinite(f0) && Number.isFinite(f1) && f0 > 0 && f1 <= f0;
      if ((timeStuck || framesStuck) && (Date.now() - lastFreezeRecoverAt) > 6000) {
        lastFreezeRecoverAt = Date.now();
        needsBgResumeCheck = false;
        console.warn(`[MKV:MB] iOS background-resume decoder freeze (${reason}, t=${t1.toFixed(1)}s, ahead=${ahead.toFixed(1)}s); remounting MediaSource...`);
        recoverFromNetworkDrop();
      } else {
        needsBgResumeCheck = false;
      }
    }, 1300);
  };

  const onVisibilityChange = () => {
    if (stopped) return;
    if (document.hidden) {
      hiddenAtMs = Date.now();
      clearBgResumeTimer();
      return;
    }
    if (hiddenAtMs > 0) {
      hiddenAtMs = 0;
      needsBgResumeCheck = true;
      if (!videoEl.paused) {
        scheduleBgResumeCheck("visibilitychange");
      }
    }
  };

  const onPlayResumeCheck = () => {
    if (stopped || !needsBgResumeCheck) return;
    scheduleBgResumeCheck("play-after-bg");
  };

  const bridgeMicroGapIfStalled = (sourceTag = "waiting") => {
    if (stopped || seeking || recoveringPump || videoEl.paused || !isMsUsable()) return false;
    if (!videoEl.buffered.length) return false;
    const curT = videoEl.currentTime || 0;
    let nextRangeStart = null;
    for (let i = 0; i < videoEl.buffered.length; i++) {
      const s = videoEl.buffered.start(i);
      if (s > curT + 0.04) {
        nextRangeStart = s;
        break;
      }
    }
    if (nextRangeStart === null) return false;
    const gapSec = nextRangeStart - curT;
    if (gapSec >= 0.05 && gapSec <= 2.5 && bufferedAhead() <= 0.12) {
      const target = nextRangeStart + 0.05;
      console.warn(`[MKV:MB] Bridging micro-gap on ${sourceTag} (${curT.toFixed(2)}s -> ${target.toFixed(2)}s, gap=${Math.round(gapSec * 1000)}ms)`);
      coldSeekTarget = target;
      videoEl.currentTime = target;
      return true;
    }
    return false;
  };

  const clearWaitingLogTimer = () => {
    if (waitingLogTimer) { clearTimeout(waitingLogTimer); waitingLogTimer = null; }
    waitingStartedAt = 0;
  };

  const onWaiting = () => {
    if (stopped || seeking || isAirPlayWireless) return;
    if (!waitingLogTimer) {
      waitingStartedAt = Date.now();
      waitingLogTimer = setTimeout(() => {
        waitingLogTimer = null;
        if (stopped || seeking || isAirPlayWireless || videoEl.paused) return;
        const waitedMs = waitingStartedAt ? (Date.now() - waitingStartedAt) : 2500;
        console.warn(`[MKV:MB] Waiting stall (${waitedMs}ms at t=${(videoEl.currentTime || 0).toFixed(1)}s, rs=${videoEl.readyState}, buf=${formatBuffered()}, ahead=${bufferedAhead().toFixed(1)}s, pump=${pumping}, flt=${byteSource.inFlightReads}, ms=${mediaSource?.readyState || "none"}, stream=${mediaSource?.streaming})`);
      }, 2500);
    }
    if (bridgeMicroGapIfStalled("waiting")) return;
    if (!pumping && !pumpNeedsRecovery && isMsOpen() && bufferedAhead() < 12) pump();
  };

  const onAirPlayWirelessChange = () => {
    if (stopped) return;
    const nowWireless = Boolean(videoEl.webkitCurrentPlaybackTargetIsWireless);
    if (nowWireless === isAirPlayWireless) return;
    isAirPlayWireless = nowWireless;
    clearWaitingLogTimer();
    wallStallT = -1;
    wallStallSince = 0;
    if (isAirPlayWireless) {
      console.log(`[MKV:MB] AirPlay wireless active — pausing local MKV pump (t=${(videoEl.currentTime || 0).toFixed(1)}s)`);
      byteSource.setPrefetchPaused(true);
      byteSource.cancelInFlightReads?.();
    } else {
      console.log(`[MKV:MB] AirPlay wireless ended — resuming local MKV (t=${(videoEl.currentTime || 0).toFixed(1)}s, ms=${mediaSource?.readyState || "none"})`);
      byteSource.setPrefetchPaused(false);
      if (!videoEl.ended) {
        if (isMsOpen() && isTimeBuffered(videoEl.currentTime || 0)) {
          pump();
        } else {
          recoverFromNetworkDrop();
        }
      }
    }
  };

  const startWallClockFreezeWatchdog = () => {
    if (freezeWatchTimer) clearInterval(freezeWatchTimer);
    wallStallT = -1;
    wallStallSince = 0;
    wallStallNudgedT = -1;
    freezeWatchTimer = setInterval(() => {
      if (stopped) { clearInterval(freezeWatchTimer); freezeWatchTimer = null; return; }
      if (videoEl.paused || seeking || recoveringPump || isAirPlayWireless || document.hidden || videoEl.ended) {
        wallStallT = -1;
        wallStallSince = 0;
        return;
      }
      const curT = videoEl.currentTime || 0;
      if (wallStallT < 0 || Math.abs(curT - wallStallT) >= 0.15) {
        wallStallT = curT;
        wallStallSince = Date.now();
        return;
      }
      const stalledMs = Date.now() - wallStallSince;
      if (stalledMs < 4500) return;

      const ahead = bufferedAhead();
      console.warn(`[MKV:MB] Wall-clock stall (${stalledMs}ms at t=${curT.toFixed(1)}s, rs=${videoEl.readyState}, ms=${mediaSource?.readyState || "none"}, stream=${mediaSource?.streaming}, buf=${formatBuffered()}, ahead=${ahead.toFixed(1)}s, pump=${pumping}, flt=${byteSource.inFlightReads})`);
      wallStallSince = Date.now();

      if (ahead >= 1.5 && (Date.now() - lastFreezeRecoverAt) > 8000) {
        if (wallStallNudgedT < 0 || Math.abs(curT - wallStallNudgedT) >= 1.5) {
          wallStallNudgedT = curT;
          const nudged = curT + 0.08;
          console.warn(`[MKV:MB] Nudging stalled playhead ${curT.toFixed(2)}s -> ${nudged.toFixed(2)}s`);
          coldSeekTarget = nudged;
          try { videoEl.currentTime = nudged; } catch {}
          videoEl.play().catch(() => {});
        } else {
          lastFreezeRecoverAt = Date.now();
          wallStallNudgedT = -1;
          console.warn(`[MKV:MB] Nudge did not clear stall at ${curT.toFixed(1)}s — remounting MediaSource`);
          recoverFromNetworkDrop();
        }
      } else if (ahead < 1.5) {
        if (pumpNeedsRecovery) {
          recoverFromNetworkDrop();
        } else if (!pumping && isMsOpen()) {
          pump();
        }
      }
    }, 2000);
  };

  const onTimeUpdate = () => {
    clearWaitingLogTimer();
    if (isAirPlayWireless) return;
    if (coldSeekTarget !== null && Math.abs((videoEl.currentTime || 0) - coldSeekTarget) > 0.5) {
      coldSeekTarget = null;
    }
    if (videoEl.readyState < 3 && bridgeMicroGapIfStalled("timeupdate")) return;
    if (pumpNeedsRecovery && !recoveringPump && bufferedAhead() < 6 && (byteSource.file || typeof navigator === "undefined" || navigator.onLine !== false)) {
      recoverFromNetworkDrop();
      return;
    }
    if (!stopped && !seeking && !recoveringPump && !videoEl.paused && videoEl.readyState >= 3 && typeof videoEl.getVideoPlaybackQuality === "function") {
      const curT = videoEl.currentTime || 0;
      const totalFrames = videoEl.getVideoPlaybackQuality()?.totalVideoFrames;
      if (Number.isFinite(totalFrames)) {
        const dtVideo = curT - lastFrameCheckVideoT;
        if (lastFrameCheckVideoT < 0 || dtVideo < 0 || dtVideo > 6.0) {
          // Reset baseline on first check, rewind, or instant +10s tap
          lastFrameCheckVideoT = curT;
          lastFrameCheckTotal = totalFrames;
        } else if (totalFrames > lastFrameCheckTotal) {
          lastFrameCheckVideoT = curT;
          lastFrameCheckTotal = totalFrames;
        } else if (dtVideo >= 3.5 && (Date.now() - lastFreezeRecoverAt) > 10000) {
          lastFreezeRecoverAt = Date.now();
          resetFrameFreezeWatch();
          console.warn(`[MKV:MB] Video decoder frozen (t advanced 3.5s with frames stuck at ${totalFrames}); remounting MediaSource at ${curT.toFixed(1)}s`);
          recoverFromNetworkDrop();
          return;
        }
      }
    }
    const curAhead = bufferedAhead();
    const wakeAhead = stagedFrag
      ? getStagedAppendThresholdSec(stagedFrag.data?.byteLength || 0)
      : (getRecentMaxChunkKB() >= HEAVY_CHUNK_KB ? 8 : 12);
    if (!pumping && !stopped && !seeking && !pumpNeedsRecovery) {
      if (curAhead < wakeAhead) {
        pump();
      } else if (stagedFrag && curAhead <= wakeAhead + 3.0) {
        scheduleStagedWake(curAhead, wakeAhead);
      }
    }
  };

  const onExternalAbortMb = () => {
    stopped = true;
    pumping = false;
    seeking = false;
  };
  abortCtrl.signal.addEventListener("abort", onExternalAbortMb, { once: true });

  const destroy = async () => {
    stopped = true;
    pumping = false;
    seeking = false;
    seekResumeIntent = null;
    abortCtrl.signal.removeEventListener("abort", onExternalAbortMb);
    try { abortCtrl.abort(); } catch {}
    byteSource.clearCache();
    videoEl.removeEventListener("seeking", onSeeking);
    videoEl.removeEventListener("timeupdate", onTimeUpdate);
    videoEl.removeEventListener("waiting", onWaiting);
    videoEl.removeEventListener("playing", clearWaitingLogTimer);
    videoEl.removeEventListener("pause", clearWaitingLogTimer);
    videoEl.removeEventListener("play", onPlayResumeCheck);
    videoEl.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", onAirPlayWirelessChange);
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    clearBgResumeTimer();
    clearWaitingLogTimer();
    clearStagedWakeTimer();
    if (freezeWatchTimer) { clearInterval(freezeWatchTimer); freezeWatchTimer = null; }
    if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
    if (postSeekWatchTimer) { clearTimeout(postSeekWatchTimer); postSeekWatchTimer = null; }
    stagedFrag = null;
    seekGen++;
    try { await Promise.allSettled([pumpPromise, seekPromise]); } catch {}
    await closeRemuxSession();
    try { input?.dispose?.(); } catch {}
    input = null;
    if (msUrl) {
      if (isMediaSourceAttached(videoEl, msUrl)) {
        videoEl.pause();
        clearVideoSourceChildren(videoEl);
        videoEl.removeAttribute("src");
        videoEl.load();
      }
      URL.revokeObjectURL(msUrl);
      msUrl = null;
    }
    mediaSource = null;
    sourceBuffer = null;
  };

  try {
    onStatus("Loading...");
    const tMbInit = performance.now();

    const source = byteSource.file
      ? new mb.BlobSource(byteSource.file)
      : new mb.StreamSource({
          getSize: () => byteSource.contentLength,
          read: async (start, end) => {
            if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
            const s = Math.max(0, Number(start) || 0);
            const e = Math.min(byteSource.contentLength, Number(end) || 0);
            if (e <= s) return new Uint8Array(0);
            const buf = await byteSource.read(s, e - s);
            return new Uint8Array(buf);
          },
          maxCacheSize: 8 * 1024 * 1024,
          prefetchProfile: "none"
        });

    const formats = mb.MATROSKA
      ? [mb.MATROSKA, ...(mb.WEBM ? [mb.WEBM] : [])]
      : (mb.ALL_FORMATS || []);

    input = new mb.Input({ formats, source });

    const [primaryVideo, rawAudioTracks] = await withTimeout(
      Promise.all([
        input.getPrimaryVideoTrack(),
        input.getAudioTracks()
      ]),
      effectiveParseTimeoutMs,
      "PARSE_TIMEOUT"
    );

    let dur = await extractMkvHeaderDuration(byteSource);
    if (!Number.isFinite(dur) || dur <= 0) {
      dur = await withTimeout(input.computeDuration(), effectiveParseTimeoutMs, "PARSE_TIMEOUT");
    }

    mediaDuration = dur;
    videoTrack = primaryVideo;

    const probeFmt = new mb.Mp4OutputFormat({ fastStart: "fragmented" });
    const supportedVideoCodecs = typeof probeFmt.getSupportedVideoCodecs === "function"
      ? probeFmt.getSupportedVideoCodecs()
      : ["avc", "hevc", "vp9", "av1"];
    const supportedAudioCodecs = typeof probeFmt.getSupportedAudioCodecs === "function"
      ? probeFmt.getSupportedAudioCodecs()
      : ["aac", "mp3", "opus", "flac", "ac3", "eac3"];

    if (!videoTrack || !videoTrack.codec || !supportedVideoCodecs.includes(videoTrack.codec)) {
      const err = new Error(`Unsupported video codec for Mediabunny: ${videoTrack?.codec || "none"}`);
      err.code = "MB_FALLBACK";
      throw err;
    }

    videoDecoderConfig = await videoTrack.getDecoderConfig();
    videoCodecStr = (await videoTrack.getCodecParameterString()) || videoDecoderConfig?.codec || "";
    if (!videoDecoderConfig) {
      videoDecoderConfig = {
        codec: videoCodecStr,
        codedWidth: videoTrack.codedWidth || videoTrack.displayWidth || 1920,
        codedHeight: videoTrack.codedHeight || videoTrack.displayHeight || 1080
      };
    }

    if (!videoCodecStr || !MS.isTypeSupported(`video/mp4; codecs="${videoCodecStr}"`)) {
      const err = new Error(`Safari MSE rejected video codec: ${videoCodecStr || videoTrack.codec}`);
      err.code = "MB_FALLBACK";
      throw err;
    }

    // Build audio track inventory in parallel and verify Safari + Mp4OutputFormat passthrough compatibility
    audioTracks = await Promise.all((rawAudioTracks || []).map(async (tr, i) => {
      const lang = String(tr.languageCode || "und").trim().toLowerCase();
      const title = String(tr.name || "").trim();
      const codecParam = (await tr.getCodecParameterString().catch(() => null)) || fallbackAudioCodecString(tr.codec);
      const mp4Ok = Boolean(tr.codec && supportedAudioCodecs.includes(tr.codec));
      const mseOk = Boolean(mp4Ok && codecParam && MS.isTypeSupported(`video/mp4; codecs="${videoCodecStr}, ${codecParam}"`));
      const parts = [lang && lang !== "und" ? lang.toUpperCase() : `Track ${i + 1}`];
      if (title) parts.push(title);
      return {
        index: tr.id != null ? tr.id : i,
        streamPos: i,
        lang,
        label: parts.join(" • "),
        codec: tr.codec || "",
        codecParam,
        mp4Ok,
        mseOk,
        active: false,
        track: tr
      };
    }));

    if (audioTracks.length > 0) {
      const prefRe = langRegexFor(preferredLang);

      if (prefRe && typeof onLanguageMismatch === "function") {
        const hasAnyMatch = audioTracks.some(t => prefRe.test(t.lang));
        const hasUntagged = audioTracks.some(t => !t.lang || t.lang === "und" || t.lang === "unk" || t.lang === "unknown");
        if (!hasAnyMatch && !hasUntagged) {
          const langsFound = audioTracks.map(t => t.lang || "und").join(", ");
          console.warn(`[MKV:MB] Language mismatch (${preferredLang}): tracks=[${langsFound}]`);
          const mmErr = new Error(`LANGUAGE_MISMATCH: ${langsFound}`);
          mmErr.code = "LANGUAGE_MISMATCH";
          mmErr.contentLength = byteSource.contentLength;
          onLanguageMismatch(mmErr);
          await destroy();
          throw mmErr;
        }
      }

      // Prefer a track matching preferredLang that Safari + Mediabunny can pass through natively
      let chosen = null;
      if (prefRe) {
        chosen = audioTracks.find(t => prefRe.test(t.lang) && t.mseOk) || audioTracks.find(t => prefRe.test(t.lang));
      }
      if (!chosen) {
        chosen = audioTracks.find(t => t.mseOk) || audioTracks[0];
      }

      if (chosen && !chosen.mseOk) {
        const err = new Error(`Audio codec requires transcoding (${chosen.codec || "unknown"} / ${chosen.codecParam || "none"}, mp4Ok=${chosen.mp4Ok})`);
        err.code = "MB_FALLBACK";
        throw err;
      }

      activeAudioTrackObj = chosen;
      activeAudioTrackObj.active = true;
      activeAudioCodecStr = chosen.codecParam;
      activeAudioDecoderConfig = await chosen.track.getDecoderConfig().catch(() => null);
      if (!activeAudioDecoderConfig) {
        activeAudioDecoderConfig = {
          codec: activeAudioCodecStr,
          numberOfChannels: chosen.track.numberOfChannels || 2,
          sampleRate: chosen.track.sampleRate || 48000
        };
      }
      activeAudioSink = new mb.EncodedPacketSink(chosen.track);
    }

    activeMime = `video/mp4; codecs="${[videoCodecStr, activeAudioCodecStr].filter(Boolean).join(", ")}"`;
    if (!MS.isTypeSupported(activeMime)) {
      const err = new Error(`MSE unsupported MIME: ${activeMime}`);
      err.code = "MB_FALLBACK";
      throw err;
    }

    byteSource.setInitDone(true);
    if (typeof onInitDone === "function") onInitDone();
    console.log(`[MKV:MB] init() done in ${Math.round(performance.now() - tMbInit)}ms | reads=${byteSource.initReadCount} | bytes=${Math.round(byteSource.initBytesRead / 1024)} KB | dur=${Number.isFinite(mediaDuration) ? mediaDuration.toFixed(1) : "?"}s | MIME=${activeMime} | audioTracks=${audioTracks.length}`);

    videoSink = new mb.EncodedPacketSink(videoTrack);

    const initialStart = (Number.isFinite(startAt) && startAt > 2) ? startAt : 0;
    await openRemuxSession(initialStart);
    const firstFrag = await withTimeout(readNextFragment(), effectiveParseTimeoutMs, "PARSE_TIMEOUT");
    if (!firstFrag.data?.byteLength) {
      const err = new Error("Mediabunny produced empty initial fragment");
      err.code = "MB_FALLBACK";
      throw err;
    }

    await mountMediaSource(firstFrag.data, sessionBaseTs);
    pumpChunkCount++;
    startupBytesAppended += firstFrag.data.byteLength;
    console.log(`[MKV:MB] sourceopen + first fragment (${Math.round(firstFrag.data.byteLength / 1024)} KB) appended (total ${Math.round(performance.now() - byteSource.tStart)}ms) | baseTs=${sessionBaseTs.toFixed(2)}s | buffered=${formatBuffered()}`);

    if (initialStart > 2 && videoEl.buffered.length > 0) {
      snappedToStart = true;
      const bStart = videoEl.buffered.start(0);
      const bEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
      let targetTime = initialStart;
      if (targetTime < bStart || targetTime > bEnd) targetTime = bStart;
      coldSeekTarget = targetTime;
      videoEl.currentTime = targetTime;
      console.log(`[MKV:MB] Cold-seeked directly to ${targetTime.toFixed(2)}s (requested ${initialStart.toFixed(1)}s) | buffered=${formatBuffered()}`);
    } else if (videoEl.buffered.length > 0) {
      const firstStart = videoEl.buffered.start(0);
      if (firstStart > 0.05 && videoEl.currentTime < firstStart) {
        videoEl.currentTime = firstStart;
      }
      snappedToStart = true;
    }

    videoEl.addEventListener("seeking", onSeeking);
    videoEl.addEventListener("timeupdate", onTimeUpdate);
    videoEl.addEventListener("waiting", onWaiting);
    videoEl.addEventListener("playing", clearWaitingLogTimer);
    videoEl.addEventListener("pause", clearWaitingLogTimer);
    videoEl.addEventListener("play", onPlayResumeCheck);
    videoEl.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", onAirPlayWirelessChange);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    startWallClockFreezeWatchdog();
    if (!isAirPlayWireless) pump();

    const getAudioTracks = () => audioTracks.map(({ track, ...rest }) => ({
      ...rest,
      active: Boolean(activeAudioTrackObj && rest.index === activeAudioTrackObj.index)
    }));

    const switchAudioTrack = async (trackIndex) => {
      if (stopped || !input) return false;
      const target = audioTracks.find(t => t.index === trackIndex);
      if (!target || !target.mseOk) return false;
      if (activeAudioTrackObj && target.index === activeAudioTrackObj.index) return true;

      const wasPaused = videoEl.paused;
      const resumeAt = videoEl.currentTime || 0;
      if (seekDebounceTimer) { clearTimeout(seekDebounceTimer); seekDebounceTimer = null; }
      const myGen = ++seekGen;
      seeking = true;
      byteSource.setPrefetchPaused(true);
      byteSource.cancelInFlightReads?.();
      try {
        await Promise.allSettled([pumpPromise, seekPromise]);
        if (stopped || myGen !== seekGen) return false;
        activeAudioTrackObj = target;
        audioTracks.forEach(t => { t.active = (t.index === target.index); });
        activeAudioCodecStr = target.codecParam;
        activeAudioDecoderConfig = await target.track.getDecoderConfig().catch(() => null);
        if (!activeAudioDecoderConfig) {
          activeAudioDecoderConfig = {
            codec: activeAudioCodecStr,
            numberOfChannels: target.track.numberOfChannels || 2,
            sampleRate: target.track.sampleRate || 48000
          };
        }
        activeAudioSink = new mb.EncodedPacketSink(target.track);

        const nextMime = `video/mp4; codecs="${[videoCodecStr, activeAudioCodecStr].filter(Boolean).join(", ")}"`;
        if (nextMime !== activeMime) {
          // Codec changed (e.g. ec-3 -> aac): remount ManagedMediaSource with new MIME
          activeMime = nextMime;
          await openRemuxSession(resumeAt);
          const first = await readNextFragment();
          await mountMediaSource(first.data, sessionBaseTs);
          if (videoEl.buffered.length > 0) {
            const bStart = videoEl.buffered.start(0);
            const bEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
            videoEl.currentTime = Math.max(bStart, Math.min(bEnd, resumeAt));
          }
        } else {
          await resetBufferAndSeek(resumeAt, myGen, !wasPaused);
        }
        if (stopped || myGen !== seekGen) return false;

        if (!wasPaused) videoEl.play().catch(() => {});
        console.log(`[MKV:MB] Switched audio track to #${target.index} (${target.label}) at ${resumeAt.toFixed(1)}s`);
        return true;
      } catch (e) {
        console.error("[MKV:MB] Failed to switch audio track:", e);
        onError(e);
        return false;
      } finally {
        if (myGen === seekGen) {
          byteSource.setPrefetchPaused(false);
          seeking = false;
          if (!stopped && output && isMsOpen()) pump();
        }
      }
    };

    const getStats = () => ({
      engine: "mediabunny",
      t: Number((videoEl.currentTime || 0).toFixed(1)),
      rs: videoEl.readyState,
      buf: formatBuffered(),
      ahead: Number(bufferedAhead().toFixed(1)),
      chunks: pumpChunkCount,
      lastKB: lastChunkKB,
      wasmMB: 0,
      appendedMB: Number((totalBytesAppended / 1048576).toFixed(1)),
      readMB: Number((byteSource.totalBytesRead / 1048576).toFixed(1)),
      cacheBlocks: byteSource.cacheBlocks,
      inFlight: byteSource.inFlightReads,
      evicts: evictCount,
      evictSec: Number(evictSecTotal.toFixed(1)),
      evictErrs: evictErrCount,
      sbUpd: Boolean(sourceBuffer?.updating),
      pumping,
      seeking,
      msState: mediaSource?.readyState || "none",
      mime: activeMime
    });

    const info = {
      duration: mediaDuration,
      input: { duration: mediaDuration, videoMimeType: videoCodecStr, audioMimeType: activeAudioCodecStr },
      output: { duration: mediaDuration, videoMimeType: videoCodecStr, audioMimeType: activeAudioCodecStr }
    };

    return { destroy, info, subtitles: [], mime: activeMime, hasAirplayFallback: Boolean(airplayFallbackUrl), getAudioTracks, switchAudioTrack, getStats };
  } catch (err) {
    // Clean up Mediabunny resources without aborting the shared abortCtrl if createMkvPlayer() can fall back to libav-wasm
    const willFallback =
      !abortCtrl.signal.aborted &&
      err?.name !== "AbortError" &&
      err?.code !== "LANGUAGE_MISMATCH" &&
      err?.code !== "RANGE_NOT_SUPPORTED" &&
      err?.code !== "SHORT_READ_CLIP" &&
      err?.code !== "SAFE_MODE_CORS_BLOCKED" &&
      err?.code !== "SAFE_MODE_PROBE_BLOCKED";
    stopped = true;
    pumping = false;
    seeking = false;
    abortCtrl.signal.removeEventListener("abort", onExternalAbortMb);
    videoEl.removeEventListener("seeking", onSeeking);
    videoEl.removeEventListener("timeupdate", onTimeUpdate);
    videoEl.removeEventListener("waiting", onWaiting);
    videoEl.removeEventListener("playing", clearWaitingLogTimer);
    videoEl.removeEventListener("pause", clearWaitingLogTimer);
    videoEl.removeEventListener("play", onPlayResumeCheck);
    videoEl.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", onAirPlayWirelessChange);
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    clearBgResumeTimer();
    clearWaitingLogTimer();
    clearStagedWakeTimer();
    if (freezeWatchTimer) { clearInterval(freezeWatchTimer); freezeWatchTimer = null; }
    await closeRemuxSession();
    try { input?.dispose?.(); } catch {}
    input = null;
    if (msUrl) {
      if (isMediaSourceAttached(videoEl, msUrl)) {
        videoEl.pause();
        clearVideoSourceChildren(videoEl);
        videoEl.removeAttribute("src");
        videoEl.load();
      }
      URL.revokeObjectURL(msUrl);
      msUrl = null;
    }
    mediaSource = null;
    sourceBuffer = null;
    if (!willFallback) {
      try { abortCtrl.abort(); } catch {}
      byteSource.clearCache();
    }
    throw err;
  }
}

/**
 * Fallback libav-wasm MKV player (used only when Mediabunny declines a stream, e.g. DTS/TrueHD transcoding).
 */
async function createLibavMkvPlayer(videoEl, opts, byteSource, abortCtrl) {
  const {
    preferredLang = "eng",
    startAt = 0,
    probeTimeoutMs = 0,
    airplayFallbackUrl = "",
    airplayFallbackType = "",
    onLanguageMismatch = null,
    onInitDone = null,
    onStatus = () => {},
    onSubtitles = () => {},
    onError = () => {}
  } = opts;
  const effectiveParseTimeoutMs = (Number.isFinite(probeTimeoutMs) && probeTimeoutMs > PARSE_TIMEOUT_MS) ? probeTimeoutMs : PARSE_TIMEOUT_MS;

  const MS = window.ManagedMediaSource || window.MediaSource;
  const { makeRemuxer } = await loadLibavIndex();

  let remuxer = null;
  let mediaSource = null;
  let sourceBuffer = null;
  let msUrl = null;
  let pumping = false;
  let pumpPromise = Promise.resolve();
  let stopped = false;
  let seeking = false;
  let isAirPlayWireless = Boolean(videoEl.webkitCurrentPlaybackTargetIsWireless);

  let audioTracks = [];
  let activeAudioStreamIndex = null;

  const extractAudioTracks = (initObj) => {
    const rawStreams = Array.isArray(initObj?.audioStreams) ? initObj.audioStreams : [];
    return rawStreams.map((s, i) => {
      const idx = s?.streamIndex != null ? s.streamIndex : i;
      const lang = String(s?.language || "und").trim();
      const title = String(s?.title || "").trim();
      const parts = [lang && lang.toLowerCase() !== "und" ? lang.toUpperCase() : `Track ${i + 1}`];
      if (title) parts.push(title);
      return {
        index: idx,
        streamPos: i,
        lang: lang.toLowerCase(),
        label: parts.join(" • "),
        active: false
      };
    });
  };

  let pumpChunkCount = 0;
  let startupBytesAppended = 0;
  let snappedToStart = false;
  let totalBytesAppended = 0;
  let evictCount = 0;
  let evictSecTotal = 0;
  let evictErrCount = 0;
  let lastEvictCutoff = 0;
  let lastChunkKB = 0;
  let lastWasmMB = 0;

  const formatBuffered = () => {
    const parts = [];
    for (let i = 0; i < videoEl.buffered.length; i++) {
      parts.push(`${videoEl.buffered.start(i).toFixed(2)}-${videoEl.buffered.end(i).toFixed(2)}s`);
    }
    return parts.length ? parts.join(", ") : "empty";
  };

  const bufferedAhead = () => {
    const t = videoEl.currentTime || 0;
    let cursor = t;
    let total = 0;
    for (let i = 0; i < videoEl.buffered.length; i++) {
      const s = videoEl.buffered.start(i);
      const e = videoEl.buffered.end(i);
      if (e <= cursor) continue;
      if (s > cursor + 0.08) break; // Unbuffered gap ahead of playhead
      total += e - Math.max(s, cursor);
      cursor = e;
    }
    return total;
  };

  const waitUpdating = () => new Promise(resolve => {
    if (!sourceBuffer || !sourceBuffer.updating) return resolve();
    sourceBuffer.addEventListener("updateend", resolve, { once: true });
  });

  const isMsOpen = () => !stopped && sourceBuffer && mediaSource && mediaSource.readyState === "open";

  const evictBehind = async (forceEmergency = false, upcomingBytes = 0) => {
    if (!isMsOpen() || !videoEl.buffered.length) return;
    const curT = videoEl.currentTime || 0;
    const isUltraHeavy = lastChunkKB >= ULTRA_HEAVY_CHUNK_KB || upcomingBytes >= ULTRA_HEAVY_CHUNK_KB * 1024;
    const keepSec = forceEmergency
      ? 1.5
      : (isUltraHeavy ? ULTRA_HEAVY_KEEP_BEHIND_SEC : KEEP_BEHIND_SEC);
    const cutoff = Math.max(0, curT - keepSec);
    if (cutoff <= 2) return;
    const start = videoEl.buffered.start(0);
    const minMargin = (forceEmergency || isUltraHeavy) ? 0.35 : 2;
    const minStep = (forceEmergency || isUltraHeavy) ? 0.35 : 1.5;
    if (cutoff > start + minMargin && cutoff > lastEvictCutoff + minStep) {
      await waitUpdating();
      if (!isMsOpen()) return;
      const prevCutoff = Math.max(start, lastEvictCutoff);
      await new Promise((resolve, reject) => {
        const onEnd = () => {
          cleanup();
          evictCount++;
          evictSecTotal += Math.max(0, cutoff - prevCutoff);
          lastEvictCutoff = cutoff;
          resolve();
        };
        const onErr = e => { cleanup(); evictErrCount++; reject(e); };
        const cleanup = () => {
          sourceBuffer.removeEventListener("updateend", onEnd);
          sourceBuffer.removeEventListener("error", onErr);
        };
        sourceBuffer.addEventListener("updateend", onEnd);
        sourceBuffer.addEventListener("error", onErr);
        try {
          sourceBuffer.remove(0, cutoff);
        } catch {
          cleanup();
          evictErrCount++;
          resolve();
        }
      });
    }
  };

  const isWasmCrash = (err) => Boolean(
    err && (
      err.name === "RuntimeError" ||
      /RuntimeError|Out of bounds memory access|Unreachable code/i.test(String(err.message || err))
    )
  );

  const isTimeBuffered = (t) => {
    for (let i = 0; i < videoEl.buffered.length; i++) {
      const s = videoEl.buffered.start(i);
      const e = videoEl.buffered.end(i);
      if (t >= s - 0.05 && t <= e - 0.15) return true;
    }
    return false;
  };

  const handleWasmFatal = (err, context) => {
    if (stopped) return;
    stopped = true;
    pumping = false;
    seeking = false;
    console.error(`[MKV:LIBAV] Fatal WASM trap during ${context}; halting remuxer:`, err?.message || err);
    if (remuxer) {
      const r = remuxer;
      remuxer = null;
      try { r.destroy().catch(() => {}); } catch {}
    }
    const fatal = new Error("WASM_SEEK_CRASH");
    fatal.code = "WASM_SEEK_CRASH";
    fatal.cause = err;
    onError(fatal);
  };

  const appendBuf = async (buf) => {
    if (!isMsOpen()) return;
    const view = buf instanceof Uint8Array
      ? buf
      : (ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf));
    if (!view.byteLength) return;

    const MAX_SLICE = 2 * 1024 * 1024;
    const appendSlice = async (slice) => {
      if (!isMsOpen()) return;
      await waitUpdating();
      if (!isMsOpen()) return;
      const doAppend = () => new Promise((resolve, reject) => {
        const onEnd = () => { cleanup(); resolve(); };
        const onErr = e => { cleanup(); reject(e); };
        const cleanup = () => {
          sourceBuffer.removeEventListener("updateend", onEnd);
          sourceBuffer.removeEventListener("error", onErr);
        };
        sourceBuffer.addEventListener("updateend", onEnd);
        sourceBuffer.addEventListener("error", onErr);
        try {
          sourceBuffer.appendBuffer(slice);
        } catch (syncErr) {
          cleanup();
          reject(syncErr);
        }
      });

      try {
        await doAppend();
      } catch (e) {
        if (e?.name === "QuotaExceededError" || e?.code === 22) {
          await evictBehind(true);
          try {
            await doAppend();
          } catch {
            const qErr = new Error("QUOTA_EXCEEDED");
            qErr.code = "QUOTA_EXCEEDED";
            throw qErr;
          }
        } else {
          throw e;
        }
      }
    };

    if (view.byteLength <= MAX_SLICE) {
      await appendSlice(view);
      totalBytesAppended += view.byteLength;
      lastChunkKB = Math.round(view.byteLength / 1024);
      return;
    }
    for (let off = 0; off < view.byteLength; off += MAX_SLICE) {
      if (stopped) return;
      const slice = view.subarray(off, Math.min(view.byteLength, off + MAX_SLICE));
      try {
        await appendSlice(slice);
      } catch (sliceErr) {
        if (sliceErr?.code === "QUOTA_EXCEEDED" && off > 0 && isMsOpen()) {
          try { sourceBuffer.abort(); } catch {}
        }
        throw sliceErr;
      }
      totalBytesAppended += slice.byteLength;
    }
    lastChunkKB = Math.round(view.byteLength / 1024);
  };

  const pump = () => {
    if (pumping || stopped || seeking || isAirPlayWireless || !remuxer || !sourceBuffer) return;
    pumping = true;
    pumpPromise = (async () => {
      try {
        while (!stopped && !seeking && remuxer && isMsOpen()) {
          await evictBehind();
          if (stopped || seeking || !isMsOpen()) break;
          const ahead = bufferedAhead();
          if (mediaSource && "streaming" in mediaSource && !mediaSource.streaming && ahead > 10) break;
          if (ahead > MAX_BUFFERED_AHEAD_SEC) {
            break;
          }
          if (videoEl.currentTime < 0.1 && startupBytesAppended >= MAX_STARTUP_BYTES) {
            if (videoEl.paused) break;
            console.warn(`[MKV:LIBAV] Startup buffer cap hit (${Math.round(startupBytesAppended / 1048576)} MB) | buffered=${formatBuffered()} | readyState=${videoEl.readyState}`);
            await new Promise(r => setTimeout(r, 600));
            continue;
          }
          const chunk = await remuxer.read();
          if (Number.isFinite(chunk?.wasmMB)) lastWasmMB = chunk.wasmMB;
          if (stopped || seeking) break;
          if (chunk.data?.byteLength) {
            await appendBuf(chunk.data);
            pumpChunkCount++;
            if (videoEl.currentTime < 0.1) startupBytesAppended += chunk.data.byteLength;

            if (!snappedToStart && videoEl.buffered.length > 0) {
              const firstStart = videoEl.buffered.start(0);
              if (firstStart > 0.05 && videoEl.currentTime < firstStart) {
                console.log(`[MKV:LIBAV] Snapping currentTime 0 -> ${firstStart.toFixed(2)}s to skip leading gap`);
                videoEl.currentTime = firstStart;
              }
              snappedToStart = true;
            }

            if (pumpChunkCount <= 2) {
              console.log(`[MKV:LIBAV] Pump chunk #${pumpChunkCount} (${Math.round(chunk.data.byteLength / 1024)} KB) | buffered=${formatBuffered()} | readyState=${videoEl.readyState}`);
            }
          }
          if (chunk.finished) {
            if (isMsOpen()) {
              await waitUpdating();
              if (isMsOpen()) {
                try { mediaSource.endOfStream(); } catch {}
              }
            }
            break;
          }
        }
      } catch (e) {
        if (isWasmCrash(e)) {
          handleWasmFatal(e, "read");
        } else if (!stopped && !seeking && isMsOpen() && e?.name !== "InvalidStateError" && e?.name !== "AbortError" && e?.message !== "Cancelled") {
          onError(e);
        }
      } finally {
        pumping = false;
      }
    })();
  };

  const onSeeking = async () => {
    if (isAirPlayWireless || !remuxer || !isMsOpen()) return;
    const target = videoEl.currentTime;
    if (isTimeBuffered(target)) {
      if (!pumping && bufferedAhead() < 12) pump();
      return;
    }

    seeking = true;
    lastEvictCutoff = 0;
    try {
      await pumpPromise;
      if (!isMsOpen() || !remuxer) return;
      await waitUpdating();
      if (!isMsOpen() || !remuxer) return;
      const res = await remuxer.seek(target);
      if (Number.isFinite(res?.wasmMB)) lastWasmMB = res.wasmMB;
      if (res?.data?.byteLength && isMsOpen()) await appendBuf(res.data);
    } catch (e) {
      if (isWasmCrash(e)) {
        handleWasmFatal(e, `seek(${target.toFixed(1)}s)`);
      } else if (isMsOpen() && e?.name !== "InvalidStateError" && e?.name !== "AbortError" && e?.message !== "Cancelled") {
        onError(e);
      }
    } finally {
      seeking = false;
      if (!stopped && remuxer && isMsOpen()) pump();
    }
  };

  const onWaiting = () => {
    if (stopped || seeking || videoEl.paused || !isMsOpen() || !videoEl.buffered.length) return;
    const curT = videoEl.currentTime || 0;
    for (let i = 0; i < videoEl.buffered.length; i++) {
      const s = videoEl.buffered.start(i);
      if (s > curT + 0.04) {
        const gapSec = s - curT;
        if (gapSec >= 0.05 && gapSec <= 2.5 && bufferedAhead() <= 0.12) {
          console.warn(`[MKV:LIBAV] Bridging micro-gap on waiting (${curT.toFixed(2)}s -> ${(s + 0.05).toFixed(2)}s, gap=${Math.round(gapSec * 1000)}ms)`);
          videoEl.currentTime = s + 0.05;
          return;
        }
        break;
      }
    }
    if (!pumping && bufferedAhead() < 12) pump();
  };

  const onAirPlayWirelessChange = () => {
    if (stopped) return;
    const nowWireless = Boolean(videoEl.webkitCurrentPlaybackTargetIsWireless);
    if (nowWireless === isAirPlayWireless) return;
    isAirPlayWireless = nowWireless;
    if (isAirPlayWireless) {
      console.log(`[MKV:LIBAV] AirPlay wireless active — pausing local MKV pump`);
      byteSource.setPrefetchPaused(true);
      byteSource.cancelInFlightReads?.();
    } else {
      console.log(`[MKV:LIBAV] AirPlay wireless ended — resuming local MKV`);
      byteSource.setPrefetchPaused(false);
      if (!videoEl.ended && isMsOpen()) pump();
    }
  };

  const onTimeUpdate = () => {
    if (isAirPlayWireless) return;
    if (!pumping && !stopped && !seeking && bufferedAhead() < 12) pump();
  };

  const onExternalAbortLibav = () => {
    stopped = true;
    pumping = false;
    seeking = false;
  };
  abortCtrl.signal.addEventListener("abort", onExternalAbortLibav, { once: true });

  const destroy = async () => {
    stopped = true;
    pumping = false;
    seeking = false;
    abortCtrl.signal.removeEventListener("abort", onExternalAbortLibav);
    try { abortCtrl.abort(); } catch {}
    byteSource.clearCache();
    videoEl.removeEventListener("seeking", onSeeking);
    videoEl.removeEventListener("timeupdate", onTimeUpdate);
    videoEl.removeEventListener("waiting", onWaiting);
    videoEl.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", onAirPlayWirelessChange);
    try { await pumpPromise; } catch {}
    if (remuxer) {
      const r = remuxer;
      remuxer = null;
      try { await Promise.race([r.destroy(), new Promise(r2 => setTimeout(r2, 1500))]); } catch {}
    }
    if (msUrl) {
      if (isMediaSourceAttached(videoEl, msUrl)) {
        videoEl.pause();
        clearVideoSourceChildren(videoEl);
        videoEl.removeAttribute("src");
        videoEl.load();
      }
      URL.revokeObjectURL(msUrl);
      msUrl = null;
    }
    mediaSource = null;
    sourceBuffer = null;
  };

  try {
    onStatus("Loading...");
    const tRemux = performance.now();
    remuxer = await withTimeout(makeRemuxer({
      publicPath: LIBAV_BASE,
      workerUrl: WORKER_URL,
      workerOptions: { type: "module" },
      length: byteSource.contentLength,
      bufferSize: REMUXER_BUFFER_SIZE,
      read: byteSource.read
    }), effectiveParseTimeoutMs, "INIT_TIMEOUT");
    console.log(`[MKV:LIBAV] makeRemuxer ready in ${Math.round(performance.now() - tRemux)}ms`);

    const tInit = performance.now();
    let initRes = await withTimeout(remuxer.init(), effectiveParseTimeoutMs, "PARSE_TIMEOUT");
    if (Number.isFinite(initRes?.wasmMB)) lastWasmMB = initRes.wasmMB;
    console.log(`[MKV:LIBAV] init() done in ${Math.round(performance.now() - tInit)}ms`);

    audioTracks = extractAudioTracks(initRes);
    if (audioTracks.length > 0) {
      activeAudioStreamIndex = audioTracks[0].index;
      const prefRe = langRegexFor(preferredLang);
      if (prefRe && audioTracks.length > 1) {
        const curTrack = audioTracks[0];
        if (!prefRe.test(curTrack.lang)) {
          const match = audioTracks.find(t => prefRe.test(t.lang));
          if (match && match.index !== activeAudioStreamIndex) {
            try {
              try { await Promise.race([remuxer.destroy(), new Promise(r => setTimeout(r, 1200))]); } catch {}
              remuxer = await withTimeout(makeRemuxer({
                publicPath: LIBAV_BASE,
                workerUrl: WORKER_URL,
                workerOptions: { type: "module" },
                length: byteSource.contentLength,
                bufferSize: REMUXER_BUFFER_SIZE,
                read: byteSource.read,
                audioStreamIndex: match.index
              }), PARSE_TIMEOUT_MS, "INIT_TIMEOUT");
              const reinitRes = await withTimeout(remuxer.init(), PARSE_TIMEOUT_MS, "PARSE_TIMEOUT");
              if (Number.isFinite(reinitRes?.wasmMB)) lastWasmMB = reinitRes.wasmMB;
              if (reinitRes?.data?.byteLength) {
                initRes = reinitRes;
                activeAudioStreamIndex = match.index;
                console.log(`[MKV:LIBAV] Auto-selected audio track #${match.index} (${match.label})`);
              }
            } catch (e) {
              console.warn("[MKV:LIBAV] Auto audio switch skipped:", e?.message || e);
            }
          }
        }
      }
      audioTracks.forEach(t => { t.active = (t.index === activeAudioStreamIndex); });

      const prefReSkip = langRegexFor(preferredLang);
      if (prefReSkip && typeof onLanguageMismatch === "function") {
        const hasAnyMatch = audioTracks.some(t => prefReSkip.test(t.lang));
        const hasUntaggedTrack = audioTracks.some(t => !t.lang || t.lang === "und" || t.lang === "unk" || t.lang === "unknown");
        if (!hasAnyMatch && !hasUntaggedTrack) {
          const langsFound = audioTracks.map(t => t.lang || "und").join(", ");
          const mmErr = new Error(`LANGUAGE_MISMATCH: ${langsFound}`);
          mmErr.code = "LANGUAGE_MISMATCH";
          mmErr.contentLength = byteSource.contentLength;
          onLanguageMismatch(mmErr);
          await destroy();
          throw mmErr;
        }
      }
    }

    byteSource.setInitDone(true);
    if (typeof onInitDone === "function") onInitDone();

    const buildMime = (infoObj) => {
      const c = [infoObj?.output?.videoMimeType, infoObj?.output?.audioMimeType].filter(Boolean).join(", ");
      return `video/mp4; codecs="${c}"`;
    };

    const { data, info, subtitles, timestampOffset } = initRes;
    let activeMime = buildMime(info);
    console.log(`[MKV:LIBAV] Output MIME: ${activeMime} | supported=${MS.isTypeSupported(activeMime)} | audioTracks=${audioTracks.length}`);

    if (!MS.isTypeSupported(activeMime)) {
      const err = new Error(`UNSUPPORTED_CODEC: ${activeMime}`);
      err.code = "UNSUPPORTED_CODEC";
      err.mime = activeMime;
      throw err;
    }

    if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (subtitles?.length) onSubtitles(subtitles);

    mediaSource = new MS();
    msUrl = URL.createObjectURL(mediaSource);

    const openPromise = new Promise((resolve, reject) => {
      const onAbortDuringOpen = () => reject(new DOMException("Aborted", "AbortError"));
      abortCtrl.signal.addEventListener("abort", onAbortDuringOpen, { once: true });
      mediaSource.addEventListener("sourceopen", async () => {
        abortCtrl.signal.removeEventListener("abort", onAbortDuringOpen);
        if (stopped || abortCtrl.signal.aborted) {
          return reject(new DOMException("Aborted", "AbortError"));
        }
        try {
          sourceBuffer = mediaSource.addSourceBuffer(activeMime);
          const dur = info?.duration || info?.input?.duration || info?.output?.duration;
          if (Number.isFinite(dur) && dur > 0) mediaSource.duration = dur;
          if (Number.isFinite(timestampOffset)) sourceBuffer.timestampOffset = timestampOffset;
          await appendBuf(data);
          resolve();
        } catch (e) {
          reject(e);
        }
      }, { once: true });
    });

    if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
    attachMediaSourceToVideo(videoEl, msUrl, airplayFallbackUrl, airplayFallbackType);
    await withTimeout(openPromise, 10000, "MSE_OPEN_TIMEOUT");
    if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
    mediaSource.addEventListener("startstreaming", () => { if (!isAirPlayWireless) pump(); });

    if (Number.isFinite(startAt) && startAt > 2 && isMsOpen()) {
      try {
        const dur = mediaSource?.duration;
        const clampedStart = (Number.isFinite(dur) && dur > 10) ? Math.min(startAt, dur - 5) : startAt;
        const seekRes = await remuxer.seek(clampedStart);
        if (Number.isFinite(seekRes?.wasmMB)) lastWasmMB = seekRes.wasmMB;
        if (seekRes?.data?.byteLength && isMsOpen()) {
          await appendBuf(seekRes.data);
          snappedToStart = true;
          let targetTime = clampedStart;
          if (videoEl.buffered.length > 0) {
            const bStart = videoEl.buffered.start(0);
            const bEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
            if (targetTime < bStart || targetTime > bEnd) targetTime = bStart;
          }
          videoEl.currentTime = targetTime;
        }
      } catch (e) {
        if (isWasmCrash(e)) {
          handleWasmFatal(e, `cold-seek(${startAt.toFixed(1)}s)`);
          throw e;
        }
        console.warn("[MKV:LIBAV] Cold-seek failed, starting from 0:00:", e?.message || e);
      }
    }

    videoEl.addEventListener("seeking", onSeeking);
    videoEl.addEventListener("timeupdate", onTimeUpdate);
    videoEl.addEventListener("waiting", onWaiting);
    videoEl.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", onAirPlayWirelessChange);
    if (!isAirPlayWireless) pump();

    const getAudioTracks = () => audioTracks.map(t => ({ ...t, active: t.index === activeAudioStreamIndex }));

    const switchAudioTrack = async (trackIndex) => {
      if (stopped || !remuxer || typeof remuxer.setAudioStreamIndex !== "function") return false;
      const target = audioTracks.find(t => t.index === trackIndex);
      if (!target || target.index === activeAudioStreamIndex) return true;

      const wasPaused = videoEl.paused;
      const resumeAt = videoEl.currentTime || 0;
      seeking = true;
      lastEvictCutoff = 0;
      try {
        await pumpPromise;
        await waitUpdating();
        await remuxer.setAudioStreamIndex(target.index);
        activeAudioStreamIndex = target.index;
        audioTracks.forEach(t => { t.active = (t.index === activeAudioStreamIndex); });

        if (videoEl.buffered.length) {
          const bStart = videoEl.buffered.start(0);
          const bEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
          await waitUpdating();
          await new Promise((resolve, reject) => {
            sourceBuffer.addEventListener("updateend", resolve, { once: true });
            sourceBuffer.addEventListener("error", reject, { once: true });
            sourceBuffer.remove(bStart, bEnd);
          });
        }

        const seekRes = await remuxer.seek(resumeAt);
        if (seekRes?.data?.byteLength) await appendBuf(seekRes.data);
        if (!wasPaused) videoEl.play().catch(() => {});
        return true;
      } catch (e) {
        if (isWasmCrash(e)) handleWasmFatal(e, "switchAudioTrack");
        else onError(e);
        return false;
      } finally {
        seeking = false;
        if (!stopped && remuxer && isMsOpen()) pump();
      }
    };

    const getStats = () => ({
      engine: "libav",
      t: Number((videoEl.currentTime || 0).toFixed(1)),
      rs: videoEl.readyState,
      buf: formatBuffered(),
      ahead: Number(bufferedAhead().toFixed(1)),
      chunks: pumpChunkCount,
      lastKB: lastChunkKB,
      wasmMB: lastWasmMB,
      appendedMB: Number((totalBytesAppended / 1048576).toFixed(1)),
      readMB: Number((byteSource.totalBytesRead / 1048576).toFixed(1)),
      cacheBlocks: byteSource.cacheBlocks,
      inFlight: byteSource.inFlightReads,
      evicts: evictCount,
      evictSec: Number(evictSecTotal.toFixed(1)),
      evictErrs: evictErrCount,
      sbUpd: Boolean(sourceBuffer?.updating),
      pumping,
      seeking,
      msState: mediaSource?.readyState || "none",
      mime: activeMime
    });

    return { destroy, info, subtitles, mime: activeMime, hasAirplayFallback: Boolean(airplayFallbackUrl), getAudioTracks, switchAudioTrack, getStats };
  } catch (err) {
    if (!abortCtrl.signal.aborted && err?.name !== "AbortError") {
      console.error(`[MKV:LIBAV] Aborted (${err?.code || err?.message}) after ${Math.round(performance.now() - byteSource.tStart)}ms | initReads=${byteSource.initReadCount} | initKB=${Math.round(byteSource.initBytesRead / 1024)} | lastRead=${byteSource.lastReadInfo}`);
    }
    await destroy();
    throw err;
  }
}

/**
 * Fast Matroska SegmentInfo (0x1549A966) duration reader.
 * Parses TimestampScale (0x2AD7B1) and Duration (0x4489) from the already-cached first 256 KB
 * so init() skips Mediabunny's multi-megabyte end-of-file packet scan.
 */
async function extractMkvHeaderDuration(byteSource) {
  const readVint = (u8, pos, isId) => {
    if (pos >= u8.length) return null;
    const first = u8[pos];
    if (first === 0) return null;
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && (first & mask) === 0) {
      mask >>= 1;
      len++;
    }
    if (len > 8 || pos + len > u8.length) return null;
    let val = isId ? first : (first & (mask - 1));
    for (let i = 1; i < len; i++) {
      val = val * 256 + u8[pos + i];
    }
    return { val, len };
  };

  const readUint = (u8, start, size) => {
    let val = 0;
    for (let i = 0; i < size && start + i < u8.length; i++) {
      val = val * 256 + u8[start + i];
    }
    return val;
  };

  try {
    const u8 = await byteSource.readHead256K();
    if (!u8 || u8.byteLength < 64) return NaN;

    let pos = 0;
    let segDataStart = -1;
    while (pos < u8.length) {
      const id = readVint(u8, pos, true);
      if (!id) break;
      const sz = readVint(u8, pos + id.len, false);
      if (!sz) break;
      const ds = pos + id.len + sz.len;
      if (id.val === 0x18538067) { // Segment
        segDataStart = ds;
        break;
      }
      pos = ds + sz.val;
    }
    if (segDataStart < 0) return NaN;

    let p = segDataStart;
    while (p < u8.length - 8) {
      const id = readVint(u8, p, true);
      if (!id) break;
      const sz = readVint(u8, p + id.len, false);
      if (!sz) break;
      const ds = p + id.len + sz.len;
      const de = ds + sz.val;

      if (id.val === 0x1549a966 && de <= u8.length) { // SegmentInfo
        let tsScale = 1000000; // Matroska default: 1ms in nanoseconds
        let rawDur = NaN;
        let ip = ds;
        while (ip < de) {
          const cid = readVint(u8, ip, true);
          if (!cid) break;
          const csz = readVint(u8, ip + cid.len, false);
          if (!csz) break;
          const cds = ip + cid.len + csz.len;
          const cde = Math.min(de, cds + csz.val);
          const cLen = cde - cds;
          if (cid.val === 0x2ad7b1 && cLen > 0 && cLen <= 8) {
            tsScale = readUint(u8, cds, cLen);
          } else if (cid.val === 0x4489) {
            const dv = new DataView(u8.buffer, u8.byteOffset + cds, cLen);
            if (cLen === 4) rawDur = dv.getFloat32(0, false);
            else if (cLen === 8) rawDur = dv.getFloat64(0, false);
          }
          ip = cde;
        }
        if (Number.isFinite(rawDur) && rawDur > 0 && tsScale > 0) {
          const sec = (rawDur * tsScale) / 1e9;
          if (Number.isFinite(sec) && sec > 1 && sec < 86400 * 3) return sec;
        }
        return NaN;
      } else if (id.val === 0x1f43b675) { // Cluster reached -> stop header scan
        break;
      }

      if (de <= p || de > u8.length) break;
      p = de;
    }
  } catch {}
  return NaN;
}

/**
 * Lightweight Matroska EBML Chapter extractor (Tier 1 Skip Intro / Recap / Credits).
 * Scans the first 256 KB for inline Chapters (0x1043A770) or follows SeekHead (0x114D9B74)
 * with a single bounded read (<= 64 KB). Zero external dependencies; works online & offline.
 */
async function extractMkvChapters(byteSource, durationSec) {
  const readVint = (u8, pos, isId) => {
    if (pos >= u8.length) return null;
    const first = u8[pos];
    if (first === 0) return null;
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && (first & mask) === 0) {
      mask >>= 1;
      len++;
    }
    if (len > 8 || pos + len > u8.length) return null;
    let val = isId ? first : (first & (mask - 1));
    for (let i = 1; i < len; i++) {
      val = val * 256 + u8[pos + i];
    }
    return { val, len };
  };

  const readUint = (u8, start, size) => {
    let val = 0;
    for (let i = 0; i < size && start + i < u8.length; i++) {
      val = val * 256 + u8[start + i];
    }
    return val;
  };

  const utf8Decoder = new TextDecoder("utf-8");
  const decodeUtf8 = (u8, start, size) => {
    try {
      return utf8Decoder.decode(u8.subarray(start, start + size)).trim();
    } catch {
      return "";
    }
  };

  const parseChaptersPayload = (u8, start, end) => {
    const out = [];
    const scanAtoms = (s, e) => {
      let p = s;
      while (p < e) {
        const id = readVint(u8, p, true);
        if (!id) break;
        const sz = readVint(u8, p + id.len, false);
        if (!sz) break;
        const dataStart = p + id.len + sz.len;
        const dataEnd = Math.min(e, dataStart + sz.val);
        if (id.val === 0x45b9) { // EditionEntry
          scanAtoms(dataStart, dataEnd);
        } else if (id.val === 0xb6) { // ChapterAtom
          let tStart = null;
          let tEnd = null;
          let title = "";
          let ap = dataStart;
          while (ap < dataEnd) {
            const aid = readVint(u8, ap, true);
            if (!aid) break;
            const asz = readVint(u8, ap + aid.len, false);
            if (!asz) break;
            const ds = ap + aid.len + asz.len;
            const de = Math.min(dataEnd, ds + asz.val);
            if (aid.val === 0x91) tStart = readUint(u8, ds, de - ds) / 1e9;
            else if (aid.val === 0x92) tEnd = readUint(u8, ds, de - ds) / 1e9;
            else if (aid.val === 0x80) { // ChapterDisplay
              let dp = ds;
              while (dp < de) {
                const did = readVint(u8, dp, true);
                if (!did) break;
                const dsz = readVint(u8, dp + did.len, false);
                if (!dsz) break;
                const cs = dp + did.len + dsz.len;
                const ce = Math.min(de, cs + dsz.val);
                if (did.val === 0x85 && !title) title = decodeUtf8(u8, cs, ce - cs);
                dp = ce;
              }
            }
            ap = de;
          }
          if (tStart !== null && Number.isFinite(tStart)) {
            out.push({ start: tStart, end: tEnd, title });
          }
        }
        p = dataEnd;
      }
    };
    scanAtoms(start, end);
    out.sort((a, b) => a.start - b.start);
    for (let i = 0; i < out.length; i++) {
      if (out[i].end === null || !Number.isFinite(out[i].end) || out[i].end <= out[i].start) {
        if (i + 1 < out.length) out[i].end = out[i + 1].start;
        else if (Number.isFinite(durationSec) && durationSec > out[i].start) out[i].end = durationSec;
      }
    }
    return out;
  };

  const classifyChapters = (chapters) => {
    const segs = { intro: null, recap: null, outro: null };
    const dur = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
    const recapRe = /\b(recap|previously(\s+on)?|last\s+time)\b/i;
    const introRe = /\b(intro|opening|op\b|title\s*sequence|main\s*title|opening\s*credits?)\b/i;
    const outroRe = /\b(credits?|end\s*credits?|outro|ending|ed\b|closing)\b/i;

    for (const ch of chapters) {
      const title = (ch.title || "").trim();
      if (!title || !Number.isFinite(ch.start) || !Number.isFinite(ch.end) || ch.end <= ch.start) continue;
      const len = ch.end - ch.start;

      if (!segs.recap && recapRe.test(title) && len >= 10 && len <= 240 && (!dur || ch.start <= dur * 0.25)) {
        segs.recap = { start: ch.start, end: ch.end, title, source: "mkv" };
      } else if (!segs.intro && introRe.test(title) && !/end\s*credits?/i.test(title) && len >= 12 && len <= 210 && (!dur || ch.start <= dur * 0.35)) {
        segs.intro = { start: ch.start, end: ch.end, title, source: "mkv" };
      } else if (!segs.outro && outroRe.test(title) && !/opening/i.test(title) && (!dur || ch.start >= dur * 0.7)) {
        segs.outro = { start: ch.start, end: ch.end, title, source: "mkv" };
      }
    }
    return segs;
  };

  try {
    const u8 = await byteSource.readHead256K();
    if (!u8 || u8.byteLength < 64) return { chapters: [], segments: { intro: null, recap: null, outro: null } };

    // Locate EBML header + Segment (0x18538067) data start
    let pos = 0;
    let segDataStart = -1;
    while (pos < u8.length) {
      const id = readVint(u8, pos, true);
      if (!id) break;
      const sz = readVint(u8, pos + id.len, false);
      if (!sz) break;
      const ds = pos + id.len + sz.len;
      if (id.val === 0x18538067) { // Segment
        segDataStart = ds;
        break;
      }
      pos = ds + sz.val;
    }
    if (segDataStart < 0) return { chapters: [], segments: { intro: null, recap: null, outro: null } };

    // Scan top-level Segment children inside first 256 KB for inline Chapters or SeekHead
    let chaptersSeekPos = -1;
    let p = segDataStart;
    while (p < u8.length - 8) {
      const id = readVint(u8, p, true);
      if (!id) break;
      const sz = readVint(u8, p + id.len, false);
      if (!sz) break;
      const ds = p + id.len + sz.len;
      const de = ds + sz.val;

      if (id.val === 0x1043a770) { // Chapters inline
        if (de <= u8.length) {
          const chapters = parseChaptersPayload(u8, ds, de);
          return { chapters, segments: classifyChapters(chapters) };
        }
        chaptersSeekPos = p - segDataStart;
        break;
      } else if (id.val === 0x114d9b74 && de <= u8.length) { // SeekHead
        let sp = ds;
        while (sp < de) {
          const sid = readVint(u8, sp, true);
          if (!sid) break;
          const ssz = readVint(u8, sp + sid.len, false);
          if (!ssz) break;
          const sds = sp + sid.len + ssz.len;
          const sde = Math.min(de, sds + ssz.val);
          if (sid.val === 0x4dbb) { // Seek
            let seekIdVal = 0;
            let seekPosVal = -1;
            let kp = sds;
            while (kp < sde) {
              const kid = readVint(u8, kp, true);
              if (!kid) break;
              const ksz = readVint(u8, kp + kid.len, false);
              if (!ksz) break;
              const kds = kp + kid.len + ksz.len;
              const kde = Math.min(sde, kds + ksz.val);
              if (kid.val === 0x53ab) seekIdVal = readUint(u8, kds, kde - kds);
              else if (kid.val === 0x53ac) seekPosVal = readUint(u8, kds, kde - kds);
              kp = kde;
            }
            if (seekIdVal === 0x1043a770 && seekPosVal >= 0) {
              chaptersSeekPos = seekPosVal;
            }
          }
          sp = sde;
        }
      } else if (id.val === 0x1f43b675) { // Cluster reached -> stop header scan
        break;
      }

      if (de <= p || de > u8.length) break;
      p = de;
    }

    if (chaptersSeekPos >= 0) {
      const absOff = segDataStart + chaptersSeekPos;
      if (absOff < byteSource.contentLength) {
        const readSz = Math.min(64 * 1024, byteSource.contentLength - absOff);
        const chBuf = await byteSource.read(absOff, readSz);
        const cu8 = new Uint8Array(chBuf);
        const cid = readVint(cu8, 0, true);
        const csz = cid ? readVint(cu8, cid.len, false) : null;
        if (cid && csz && cid.val === 0x1043a770) {
          const cds = cid.len + csz.len;
          const cde = Math.min(cu8.length, cds + csz.val);
          const chapters = parseChaptersPayload(cu8, cds, cde);
          return { chapters, segments: classifyChapters(chapters) };
        }
      }
    }
  } catch (e) {
    console.warn("[MKV] Chapter scan skipped:", e?.message || e);
  }
  return { chapters: [], segments: { intro: null, recap: null, outro: null } };
}

/**
 * Attaches MKV remuxing to a <video> element:
 *   1. Tries pure-JS Mediabunny first (zero Worker, zero 125 MB WASM heap).
 *   2. Automatically falls back to lazy-loaded libav-wasm only if Mediabunny declines
 *      (e.g., DTS/TrueHD audio transcoding or malformed container).
 */
export async function createMkvPlayer(videoEl, opts = {}) {
  const MS = window.ManagedMediaSource || window.MediaSource;
  if (!MS) throw new Error("UNSUPPORTED_MSE");

  const externalSignal = opts.signal || null;
  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const abortCtrl = new AbortController();
  const onExternalAbort = () => {
    try { abortCtrl.abort(); } catch {}
  };
  if (externalSignal) {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const detachExternal = () => {
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  };

  let byteSource;
  try {
    byteSource = await createByteSource(opts, abortCtrl);
  } catch (e) {
    detachExternal();
    throw e;
  }

  const wrapDestroy = (player) => {
    const origDestroy = player.destroy;
    player.destroy = async () => {
      detachExternal();
      return origDestroy();
    };
    const dur = player.info?.duration || player.info?.input?.duration || NaN;
    const chapPromise = extractMkvChapters(byteSource, dur).then(({ chapters, segments }) => {
      if (abortCtrl.signal.aborted) return;
      player.chapters = chapters;
      player.segments = segments;
      if (chapters.length) {
        const found = Object.entries(segments).filter(([, v]) => v).map(([k, v]) => `${k}=${v.start.toFixed(1)}-${v.end.toFixed(1)}s`);
        console.log(`[MKV] Chapters: ${chapters.length} found${found.length ? " | " + found.join(", ") : ""}`);
      }
      if (typeof opts.onChapters === "function") opts.onChapters({ chapters, segments });
    }).catch(() => {});

    const hashPromise = byteSource.computeOpenSubtitlesHash().then(videoHash => {
      if (abortCtrl.signal.aborted || !videoHash) return;
      player.videoHash = videoHash;
      console.log(`[MKV] OpenSubtitles videoHash=${videoHash} (size=${byteSource.contentLength})`);
      if (typeof opts.onVideoHash === "function") {
        opts.onVideoHash({ videoHash, videoSize: byteSource.contentLength });
      }
    }).catch(() => {});

    Promise.allSettled([chapPromise, hashPromise]).finally(() => {
      byteSource.clearHeadCache();
      byteSource.clearHashCache();
    });
    return player;
  };

  try {
    if (abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const mbPlayer = await createMediabunnyMkvPlayer(videoEl, opts, byteSource, abortCtrl);
    return wrapDestroy(mbPlayer);
  } catch (mbErr) {
    const canFallback =
      !abortCtrl.signal.aborted &&
      mbErr?.name !== "AbortError" &&
      mbErr?.code !== "LANGUAGE_MISMATCH" &&
      mbErr?.code !== "RANGE_NOT_SUPPORTED" &&
      mbErr?.code !== "SHORT_READ_CLIP" &&
      mbErr?.code !== "SAFE_MODE_CORS_BLOCKED" &&
      mbErr?.code !== "SAFE_MODE_PROBE_BLOCKED";

    if (!canFallback) {
      detachExternal();
      if (!abortCtrl.signal.aborted && mbErr?.name !== "AbortError") {
        console.error(`[MKV] Aborted (${mbErr?.code || mbErr?.message}) after ${Math.round(performance.now() - byteSource.tStart)}ms`);
      }
      throw mbErr;
    }

    console.warn(`[MKV] Mediabunny fallback -> libav-wasm (${mbErr?.code || mbErr?.name}: ${mbErr?.message || mbErr})`);
    byteSource.resetForFallback();
    try {
      const libavPlayer = await createLibavMkvPlayer(videoEl, opts, byteSource, abortCtrl);
      return wrapDestroy(libavPlayer);
    } catch (libavErr) {
      detachExternal();
      throw libavErr;
    }
  }
}
