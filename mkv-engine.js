// mkv-engine.js (v0.3.13 — 80 MB ManagedMediaSource Recycle, Zero-Copy Transfers, WASM Telemetry)
import { makeRemuxer } from "./libav/index.js";

const LIBAV_BASE = new URL("./libav/", import.meta.url).href;
const WORKER_URL = new URL("./libav/worker.js?v=zc1", import.meta.url).href;
const REMUXER_BUFFER_SIZE = 512 * 1024; // 512 KB instead of 2.5 MB default to reduce startup traffic & RAM
const PLAYBACK_BLOCK_SIZE = 256 * 1024; // 256 KB sequential read-ahead ONLY after init()
const MAX_CACHED_BLOCKS = 4;            // Up to 1 MB in-memory LRU cache
const MAX_BUFFERED_AHEAD_SEC = 14;      // Compact forward buffer to prevent iOS/iPadOS Jetsam OOM
const KEEP_BEHIND_SEC = 8;              // Proactively evict played buffer older than 8s
const MSE_RECYCLE_BYTES = 80 * 1024 * 1024; // Recycle ManagedMediaSource every 80 MB appended to flush WebKit RAM
const MAX_STARTUP_BYTES = 15 * 1024 * 1024; // Hard cap before playback starts to prevent iOS OOM
const PARSE_TIMEOUT_MS = 25000;         // Give large MKVs up to 25s to parse headers/Cues

export function isMkvWasmSupported() {
  return Boolean(window.ManagedMediaSource || window.MediaSource);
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
  try { res?.body?.cancel?.().catch(() => {}); } catch {}
}

/**
 * Attaches libav-wasm remuxing to a <video> element.
 * Pass EITHER:
 *   - { url, proxyUrl, knownLength } for online streaming (pass proxyUrl: "" for Safe Mode)
 *   - { file } for a local File / Blob (OPFS or Blob from IndexedDB)
 *   - { length, read } for a custom byte-range reader
 */
export async function createMkvPlayer(videoEl, opts = {}) {
  const {
    url = null,
    proxyUrl = "",
    knownLength = 0,
    file = null,
    length: customLength = 0,
    read: customRead = null,
    preferredLang = "eng",
    startAt = 0,
    onLanguageMismatch = null,
    onStatus = () => {},
    onSubtitles = () => {},
    onError = () => {}
  } = opts;

  const MS = window.ManagedMediaSource || window.MediaSource;
  if (!MS) throw new Error("UNSUPPORTED_MSE");

  const abortCtrl = new AbortController();
  let remuxer = null;
  let mediaSource = null;
  let sourceBuffer = null;
  let msUrl = null;
  let pumping = false;
  let pumpPromise = Promise.resolve();
  let stopped = false;
  let seeking = false;
  let recycling = false;
  let initDone = false;
  let bytesSinceRecycle = 0;
  let recycleCount = 0;
  let cachedInitData = null;
  let cachedInfo = null;
  let cachedTsOffset = null;
  let mountMediaSourceFn = null;
  const blockCache = new Map();

  let audioTracks = [];
  let activeAudioStreamIndex = null;

  const langRegexFor = pref => {
    if (pref === "spa") return /^(spa|esp|es|lat|latam)\b/i;
    if (pref === "fre") return /^(fre|fra|fr|vf|vff)\b/i;
    if (pref === "ger") return /^(ger|deu|de)\b/i;
    if (pref === "eng") return /^(eng|en)\b/i;
    return null;
  };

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

  // Debug telemetry
  const tStart = performance.now();
  let initReadCount = 0;
  let initBytesRead = 0;
  let lastReadInfo = "none";
  let pumpChunkCount = 0;
  let startupBytesAppended = 0;
  let snappedToStart = false;
  let totalBytesAppended = 0;
  let totalBytesRead = 0;
  let inFlightReads = 0;
  let evictCount = 0;
  let evictSecTotal = 0;
  let evictErrCount = 0;
  let lastChunkKB = 0;
  let lastWasmMB = 0;

  const formatBuffered = () => {
    const parts = [];
    for (let i = 0; i < videoEl.buffered.length; i++) {
      parts.push(`${videoEl.buffered.start(i).toFixed(2)}-${videoEl.buffered.end(i).toFixed(2)}s`);
    }
    return parts.length ? parts.join(", ") : "empty";
  };

  // Measure total buffered duration ahead of currentTime across all ranges so pump() can never run away
  const bufferedAhead = () => {
    let total = 0;
    const t = videoEl.currentTime || 0;
    for (let i = 0; i < videoEl.buffered.length; i++) {
      const s = videoEl.buffered.start(i);
      const e = videoEl.buffered.end(i);
      if (e > t) total += e - Math.max(s, t);
    }
    return total;
  };

  const waitUpdating = () => new Promise(resolve => {
    if (!sourceBuffer || !sourceBuffer.updating) return resolve();
    sourceBuffer.addEventListener("updateend", resolve, { once: true });
  });

  const evictBehind = async () => {
    if (!isMsOpen() || !videoEl.buffered.length) return;
    const cutoff = Math.max(0, (videoEl.currentTime || 0) - KEEP_BEHIND_SEC);
    const start = videoEl.buffered.start(0);
    if (cutoff > start + 2) {
      await waitUpdating();
      if (!isMsOpen()) return;
      await new Promise((resolve, reject) => {
        const onEnd = () => {
          cleanup();
          evictCount++;
          evictSecTotal += Math.max(0, cutoff - start);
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
          sourceBuffer.remove(start, cutoff);
        } catch (err) {
          cleanup();
          evictErrCount++;
          resolve();
        }
      });
    }
  };

  const isMsOpen = () => !stopped && sourceBuffer && mediaSource && mediaSource.readyState === "open";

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
    console.error(`[MKV] Fatal WASM trap during ${context}; halting remuxer:`, err?.message || err);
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

    const MAX_SLICE = 2 * 1024 * 1024; // 2 MB slices prevent iOS Safari QuotaExceededError (code 22) on large init/media chunks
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
          await evictBehind();
          try {
            await doAppend();
          } catch (e2) {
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
      bytesSinceRecycle += view.byteLength;
      lastChunkKB = Math.round(view.byteLength / 1024);
      return;
    }
    for (let off = 0; off < view.byteLength; off += MAX_SLICE) {
      if (stopped) return;
      const slice = view.subarray(off, Math.min(view.byteLength, off + MAX_SLICE));
      await appendSlice(slice);
      totalBytesAppended += slice.byteLength;
      bytesSinceRecycle += slice.byteLength;
    }
    lastChunkKB = Math.round(view.byteLength / 1024);
  };

  const recycleMediaSource = async () => {
    if (stopped || seeking || recycling || !remuxer || !mountMediaSourceFn || !cachedInitData || !cachedInfo) return;
    const resumeAt = videoEl.currentTime || 0;
    if (resumeAt < 1) return;

    recycling = true;
    const tRec = performance.now();
    const wasPaused = videoEl.paused;
    const recycledMB = Math.round(bytesSinceRecycle / 1048576);
    console.log(`[MKV] Recycling ManagedMediaSource #${recycleCount + 1} at ${resumeAt.toFixed(1)}s (${recycledMB} MB appended)`);

    videoEl.removeEventListener("seeking", onSeeking);
    videoEl.removeEventListener("timeupdate", onTimeUpdate);

    try {
      await waitUpdating();
      try { if (mediaSource && mediaSource.readyState === "open") mediaSource.endOfStream(); } catch {}
      videoEl.pause();
      videoEl.removeAttribute("src");
      videoEl.load();
      if (msUrl) { URL.revokeObjectURL(msUrl); msUrl = null; }
      sourceBuffer = null;
      mediaSource = null;

      // Give WebKit a brief beat to reclaim native ManagedMediaSource buffers
      await new Promise(r => setTimeout(r, 80));
      if (stopped || !remuxer) return;

      bytesSinceRecycle = 0;
      await mountMediaSourceFn(cachedInitData, cachedInfo, cachedTsOffset);
      if (stopped || !remuxer || !isMsOpen()) return;

      const dur = mediaSource?.duration;
      const clampedResume = (Number.isFinite(dur) && dur > 10) ? Math.min(resumeAt, dur - 2) : resumeAt;
      const seekRes = await remuxer.seek(clampedResume);
      if (Number.isFinite(seekRes?.wasmMB)) lastWasmMB = seekRes.wasmMB;
      if (seekRes?.data?.byteLength && isMsOpen()) {
        await appendBuf(seekRes.data);
      }

      let targetTime = clampedResume;
      if (videoEl.buffered.length > 0) {
        const bStart = videoEl.buffered.start(0);
        const bEnd = videoEl.buffered.end(videoEl.buffered.length - 1);
        if (targetTime < bStart || targetTime > bEnd) targetTime = bStart;
      }
      videoEl.currentTime = targetTime;
      recycleCount++;

      if (!wasPaused) videoEl.play().catch(() => {});
      console.log(`[MKV] Recycle #${recycleCount} done in ${Math.round(performance.now() - tRec)}ms | t=${targetTime.toFixed(2)}s | wasm=${lastWasmMB}MB | buffered=${formatBuffered()}`);
    } catch (e) {
      if (isWasmCrash(e)) {
        handleWasmFatal(e, `recycle(${resumeAt.toFixed(1)}s)`);
      } else if (!stopped && e?.name !== "InvalidStateError" && e?.message !== "Cancelled") {
        console.error("[MKV] ManagedMediaSource recycle failed:", e);
        onError(e);
      }
    } finally {
      recycling = false;
      if (!stopped) {
        videoEl.addEventListener("seeking", onSeeking);
        videoEl.addEventListener("timeupdate", onTimeUpdate);
      }
    }
  };

  const pump = () => {
    if (pumping || stopped || seeking || recycling || !remuxer || !sourceBuffer) return;
    pumping = true;
    pumpPromise = (async () => {
      try {
        while (!stopped && !seeking && !recycling && remuxer && isMsOpen()) {
          if (bytesSinceRecycle >= MSE_RECYCLE_BYTES && (videoEl.currentTime || 0) > 1) {
            await recycleMediaSource();
            if (stopped || seeking || !isMsOpen()) break;
            continue;
          }
          await evictBehind();
          if (stopped || seeking || !isMsOpen()) break;
          const ahead = bufferedAhead();
          if (mediaSource && "streaming" in mediaSource && !mediaSource.streaming && ahead > 10) break;
          if (ahead > MAX_BUFFERED_AHEAD_SEC) {
            await new Promise(r => setTimeout(r, 450));
            continue;
          }
          // Hard RAM safety cap if video hasn't started advancing yet
          if (videoEl.currentTime < 0.1 && startupBytesAppended >= MAX_STARTUP_BYTES) {
            console.warn(`[MKV] Startup buffer cap hit (${Math.round(startupBytesAppended / 1048576)} MB) | buffered=${formatBuffered()} | readyState=${videoEl.readyState}`);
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

            // Snap past any leading keyframe gap so playback can start immediately
            if (!snappedToStart && videoEl.buffered.length > 0) {
              const firstStart = videoEl.buffered.start(0);
              if (firstStart > 0.05 && videoEl.currentTime < firstStart) {
                console.log(`[MKV] Snapping currentTime 0 -> ${firstStart.toFixed(2)}s to skip leading gap`);
                videoEl.currentTime = firstStart;
              }
              snappedToStart = true;
            }

            if (pumpChunkCount <= 2) {
              console.log(`[MKV] Pump chunk #${pumpChunkCount} (${Math.round(chunk.data.byteLength / 1024)} KB) | buffered=${formatBuffered()} | readyState=${videoEl.readyState}`);
            }
          }
          if (chunk.finished) {
            if (isMsOpen()) {
              await waitUpdating();
              if (isMsOpen()) {
                try { mediaSource.endOfStream(); } catch (e) {}
              }
            }
            break;
          }
        }
      } catch (e) {
        if (isWasmCrash(e)) {
          handleWasmFatal(e, "read");
        } else if (!stopped && !seeking && isMsOpen() && e?.name !== "InvalidStateError" && e?.message !== "Cancelled") {
          onError(e);
        }
      } finally {
        pumping = false;
      }
    })();
  };

  const onSeeking = async () => {
    if (recycling || !remuxer || !isMsOpen()) return;
    const target = videoEl.currentTime;

    // If the target timestamp is already in Safari's buffer, let Safari seek natively without touching WASM
    if (isTimeBuffered(target)) {
      if (!pumping && bufferedAhead() < 12) pump();
      return;
    }

    seeking = true;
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
      } else if (isMsOpen() && e?.name !== "InvalidStateError" && e?.message !== "Cancelled") {
        onError(e);
      }
    } finally {
      seeking = false;
      if (!stopped && remuxer && isMsOpen()) pump();
    }
  };

  const onTimeUpdate = () => {
    if (!pumping && !stopped && !seeking && !recycling && bufferedAhead() < 12) pump();
  };

  const destroy = async () => {
    stopped = true;
    pumping = false;
    seeking = false;
    try { abortCtrl.abort(); } catch {}
    blockCache.clear();
    videoEl.removeEventListener("seeking", onSeeking);
    videoEl.removeEventListener("timeupdate", onTimeUpdate);
    try { await pumpPromise; } catch {}
    if (remuxer) {
      const r = remuxer;
      remuxer = null;
      try { await Promise.race([r.destroy(), new Promise(r2 => setTimeout(r2, 1500))]); } catch {}
    }
    videoEl.pause();
    videoEl.removeAttribute("src");
    videoEl.load();
    if (msUrl) { URL.revokeObjectURL(msUrl); msUrl = null; }
    mediaSource = null;
    sourceBuffer = null;
  };

  try {
    // Resolve byte source (offline File/Blob vs custom reader vs online URL)
    let contentLength = 0;
    let readFn = null;

    if (file) {
      contentLength = file.size;
      readFn = (offset, size) => file.slice(offset, offset + size).arrayBuffer();
      console.log("[MKV] Local file:", file.name, contentLength, "bytes");
    } else if (customRead && customLength > 0) {
      contentLength = customLength;
      readFn = customRead;
    } else if (url) {
      onStatus("Loading...");
      const readContentRangeTotal = r => {
        const cr = r.headers.get("Content-Range") || "";
        const m = cr.match(/\/(\d+)$/);
        return m ? Number(m[1]) : 0;
      };

      let mediaUrl = url;
      let useProxy = false;
      const buildUrl = target => (useProxy && proxyUrl) ? (proxyUrl + encodeURIComponent(target)) : target;

      let probe = null;
      try {
        probe = await fetch(mediaUrl, {
          headers: { Range: "bytes=0-1023" },
          signal: abortCtrl.signal
        });
        cancelBody(probe);

        // Safari strips Range headers across cross-origin 302 redirects (e.g. add-on -> debrid CDN).
        // Capture the final CDN URL and re-probe it directly so Range is preserved.
        if (probe.url && probe.url !== mediaUrl) {
          mediaUrl = probe.url;
          if (probe.status === 200) {
            console.log("[MKV] Redirected to final CDN URL; re-probing with Range...");
            probe = await fetch(mediaUrl, {
              headers: { Range: "bytes=0-1023" },
              signal: abortCtrl.signal
            });
            cancelBody(probe);
          }
        }
      } catch (directErr) {
        if (directErr?.name === "AbortError") throw directErr;
        if (!proxyUrl) {
          const err = new Error("SAFE_MODE_CORS_BLOCKED");
          err.code = "SAFE_MODE_CORS_BLOCKED";
          throw err;
        }
        console.log("[MKV] Direct probe blocked (CORS/network); retrying via proxy...");
        useProxy = true;
        probe = await fetch(buildUrl(mediaUrl), {
          headers: { Range: "bytes=0-1023" },
          signal: abortCtrl.signal
        });
        cancelBody(probe);
      }

      // Immediately reject servers that still ignore Range headers (200 OK instead of 206 Partial Content)
      if (probe.status === 200) {
        const err = new Error("RANGE_NOT_SUPPORTED");
        err.code = "RANGE_NOT_SUPPORTED";
        console.warn(`[MKV] Server ignored Range header even on final URL (HTTP 200, proxy=${useProxy}, redirected=${probe.redirected}, len=${probe.headers.get("Content-Length") || "?"})`);
        throw err;
      }
      if (probe.status !== 206) {
        throw new Error(`HTTP ${probe.status}`);
      }

      contentLength = readContentRangeTotal(probe);
      let lengthSource = contentLength ? (useProxy ? "proxyContent-Range" : "Content-Range") : "";

      // Prefer exact videoSize from Stremio metadata when Content-Range is hidden by CORS
      if (!contentLength && Number.isFinite(knownLength) && knownLength > 1024) {
        contentLength = knownLength;
        lengthSource = "knownLength";
      }

      // Only fall back to 1-byte proxy probe when Safe Mode is OFF (proxyUrl is non-empty)
      if (!contentLength && proxyUrl && !useProxy) {
        const proxyProbe = await fetch(proxyUrl + encodeURIComponent(mediaUrl), {
          headers: { Range: "bytes=0-0" },
          signal: abortCtrl.signal
        });
        cancelBody(proxyProbe);
        if (proxyProbe.status === 206) {
          contentLength = readContentRangeTotal(proxyProbe);
          if (contentLength) lengthSource = "proxyProbe";
        }
      }

      console.log(`[MKV] Probe ok in ${Math.round(performance.now() - tStart)}ms | status=${probe.status} | proxy=${useProxy} | len=${contentLength} (${lengthSource || "none"})`);

      if (!contentLength) {
        const err = new Error(proxyUrl ? "PROBE_FAILED" : "SAFE_MODE_PROBE_BLOCKED");
        err.code = proxyUrl ? "PROBE_FAILED" : "SAFE_MODE_PROBE_BLOCKED";
        throw err;
      }

      const fetchRangeBuffer = async (start, end, expectedSize) => {
        let res;
        try {
          res = await fetch(buildUrl(mediaUrl), {
            headers: { Range: `bytes=${start}-${end}` },
            signal: abortCtrl.signal
          });
        } catch (err) {
          if (err?.name === "AbortError" || useProxy || !proxyUrl) throw err;
          console.log("[MKV] Direct range read failed (CORS); switching to proxy...");
          useProxy = true;
          res = await fetch(buildUrl(mediaUrl), {
            headers: { Range: `bytes=${start}-${end}` },
            signal: abortCtrl.signal
          });
        }
        if (res.status === 200 && expectedSize < contentLength) {
          cancelBody(res);
          const err = new Error("RANGE_NOT_SUPPORTED");
          err.code = "RANGE_NOT_SUPPORTED";
          throw err;
        }
        if (res.status !== 206 && res.status !== 200) {
          cancelBody(res);
          throw new Error(`HTTP ${res.status}`);
        }
        return { res, buf: await res.arrayBuffer() };
      };

      const fetchBlock = async (blockIdx) => {
        if (blockCache.has(blockIdx)) {
          const hit = blockCache.get(blockIdx);
          blockCache.delete(blockIdx);
          blockCache.set(blockIdx, hit);
          return hit;
        }
        const start = blockIdx * PLAYBACK_BLOCK_SIZE;
        const end = Math.min(contentLength - 1, start + PLAYBACK_BLOCK_SIZE - 1);
        const { buf } = await fetchRangeBuffer(start, end, end - start + 1);
        const view = new Uint8Array(buf);
        blockCache.set(blockIdx, view);
        if (blockCache.size > MAX_CACHED_BLOCKS) {
          const oldestKey = blockCache.keys().next().value;
          blockCache.delete(oldestKey);
        }
        return view;
      };

      readFn = async (offset, size) => {
        if (stopped || abortCtrl.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (offset >= contentLength || size <= 0) return new ArrayBuffer(0);
        const end = Math.min(contentLength, offset + size);
        const actualSize = end - offset;

        // During init(), fetch the exact byte range libav asks for and log telemetry
        if (!initDone || actualSize > PLAYBACK_BLOCK_SIZE * 2) {
          const rIdx = !initDone ? ++initReadCount : 0;
          const rStart = performance.now();
          lastReadInfo = `#${rIdx} offset=${offset} size=${actualSize} (in-flight)`;
          if (!initDone && (rIdx <= 12 || rIdx % 10 === 0)) {
            console.log(`[MKV init read #${rIdx}] req bytes=${offset}-${end - 1} (${Math.round(actualSize / 1024)} KB)`);
          }
          const { res, buf } = await fetchRangeBuffer(offset, end - 1, actualSize);
          const dt = Math.round(performance.now() - rStart);
          if (!initDone) {
            initBytesRead += buf.byteLength;
            lastReadInfo = `#${rIdx} offset=${offset} got=${buf.byteLength}/${actualSize} status=${res.status} (${dt}ms)`;
            if (rIdx <= 12 || rIdx % 10 === 0 || dt > 1000) {
              console.log(`[MKV init read #${rIdx}] done ${buf.byteLength}B status=${res.status} in ${dt}ms`);
            }
          }
          return buf;
        }

        const firstBlock = Math.floor(offset / PLAYBACK_BLOCK_SIZE);
        const lastBlock = Math.floor((end - 1) / PLAYBACK_BLOCK_SIZE);

        if (firstBlock === lastBlock) {
          const block = await fetchBlock(firstBlock);
          const relStart = offset - firstBlock * PLAYBACK_BLOCK_SIZE;
          return block.slice(relStart, relStart + actualSize).buffer;
        }

        const out = new Uint8Array(actualSize);
        let written = 0;
        for (let b = firstBlock; b <= lastBlock; b++) {
          const block = await fetchBlock(b);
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

    const rawReadFn = readFn;
    readFn = async (offset, size) => {
      inFlightReads++;
      try {
        const buf = await rawReadFn(offset, size);
        if (buf?.byteLength) totalBytesRead += buf.byteLength;
        return buf;
      } finally {
        inFlightReads = Math.max(0, inFlightReads - 1);
      }
    };

    onStatus("Loading...");
    const tRemux = performance.now();
    remuxer = await withTimeout(makeRemuxer({
      publicPath: LIBAV_BASE,
      workerUrl: WORKER_URL,
      workerOptions: { type: "module" },
      length: contentLength,
      bufferSize: REMUXER_BUFFER_SIZE,
      read: readFn
    }), PARSE_TIMEOUT_MS, "INIT_TIMEOUT");
    console.log(`[MKV] makeRemuxer ready in ${Math.round(performance.now() - tRemux)}ms`);

    onStatus("Loading...");
    const tInit = performance.now();
    let initRes = await withTimeout(remuxer.init(), PARSE_TIMEOUT_MS, "PARSE_TIMEOUT");
    if (Number.isFinite(initRes?.wasmMB)) lastWasmMB = initRes.wasmMB;
    initDone = true;
    console.log(`[MKV] init() done in ${Math.round(performance.now() - tInit)}ms | reads=${initReadCount} | bytes=${Math.round(initBytesRead / 1024)} KB`);

    audioTracks = extractAudioTracks(initRes);
    if (audioTracks.length > 0) {
      activeAudioStreamIndex = audioTracks[0].index;

      // Auto-select preferred language track by re-initializing remuxer with audioStreamIndex so moov & MIME match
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
                length: contentLength,
                bufferSize: REMUXER_BUFFER_SIZE,
                read: readFn,
                audioStreamIndex: match.index
              }), PARSE_TIMEOUT_MS, "INIT_TIMEOUT");
              const reinitRes = await withTimeout(remuxer.init(), PARSE_TIMEOUT_MS, "PARSE_TIMEOUT");
              if (Number.isFinite(reinitRes?.wasmMB)) lastWasmMB = reinitRes.wasmMB;
              if (reinitRes?.data?.byteLength) {
                initRes = reinitRes;
                activeAudioStreamIndex = match.index;
                console.log(`[MKV] Auto-selected audio track #${match.index} (${match.label}) with fresh init segment`);
              }
            } catch (e) {
              console.warn("[MKV] Auto audio switch skipped:", e?.message || e);
            }
          }
        }
      }
      audioTracks.forEach(t => { t.active = (t.index === activeAudioStreamIndex); });

      // Safe auto-skip: only mismatch when every track has an explicit language tag and none match preferredLang
      const prefReSkip = langRegexFor(preferredLang);
      if (prefReSkip && typeof onLanguageMismatch === "function") {
        const hasAnyMatch = audioTracks.some(t => prefReSkip.test(t.lang));
        const hasUntaggedTrack = audioTracks.some(t => !t.lang || t.lang === "und" || t.lang === "unk" || t.lang === "unknown");
        if (!hasAnyMatch && !hasUntaggedTrack) {
          const langsFound = audioTracks.map(t => t.lang || "und").join(", ");
          console.warn(`[MKV] Language mismatch (${preferredLang}): tracks=[${langsFound}]`);
          const mmErr = new Error(`LANGUAGE_MISMATCH: ${langsFound}`);
          mmErr.code = "LANGUAGE_MISMATCH";
          onLanguageMismatch(mmErr);
          await destroy();
          throw mmErr;
        }
      }
    }

    const buildMime = (infoObj) => {
      const c = [infoObj?.output?.videoMimeType, infoObj?.output?.audioMimeType].filter(Boolean).join(", ");
      return `video/mp4; codecs="${c}"`;
    };

    const { data, info, subtitles, timestampOffset } = initRes;
    let activeMime = buildMime(info);
    console.log(`[MKV] Output MIME: ${activeMime} | supported=${MS.isTypeSupported(activeMime)} | audioTracks=${audioTracks.length}`);

    if (!MS.isTypeSupported(activeMime)) {
      const err = new Error(`UNSUPPORTED_CODEC: ${activeMime}`);
      err.code = "UNSUPPORTED_CODEC";
      err.mime = activeMime;
      throw err;
    }

    if (subtitles?.length) onSubtitles(subtitles);

    const mountMediaSource = async (initData, infoObj, tsOffset) => {
      const nextMime = buildMime(infoObj);
      if (!MS.isTypeSupported(nextMime)) {
        const err = new Error(`UNSUPPORTED_CODEC: ${nextMime}`);
        err.code = "UNSUPPORTED_CODEC";
        err.mime = nextMime;
        throw err;
      }
      activeMime = nextMime;
      mediaSource = new MS();
      videoEl.disableRemotePlayback = true;
      if (msUrl) { URL.revokeObjectURL(msUrl); msUrl = null; }
      msUrl = URL.createObjectURL(mediaSource);

      const openPromise = new Promise((resolve, reject) => {
        mediaSource.addEventListener("sourceopen", async () => {
          try {
            sourceBuffer = mediaSource.addSourceBuffer(activeMime);
            const dur = infoObj?.duration || infoObj?.input?.duration || infoObj?.output?.duration;
            if (Number.isFinite(dur) && dur > 0) mediaSource.duration = dur;
            if (Number.isFinite(tsOffset)) sourceBuffer.timestampOffset = tsOffset;
            await appendBuf(initData);
            resolve();
          } catch (e) {
            reject(e);
          }
        }, { once: true });
      });

      videoEl.src = msUrl;
      await withTimeout(openPromise, 10000, "MSE_OPEN_TIMEOUT");
      mediaSource.addEventListener("startstreaming", () => pump());
    };

    cachedInitData = new Uint8Array(data);
    cachedInfo = info;
    cachedTsOffset = timestampOffset;
    mountMediaSourceFn = mountMediaSource;
    await mountMediaSource(cachedInitData, cachedInfo, cachedTsOffset);
    console.log(`[MKV] sourceopen + init segment appended (total ${Math.round(performance.now() - tStart)}ms)`);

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
          console.log(`[MKV] Cold-seeked directly to ${targetTime.toFixed(2)}s (requested ${startAt.toFixed(1)}s) | buffered=${formatBuffered()}`);
        }
      } catch (e) {
        if (isWasmCrash(e)) {
          handleWasmFatal(e, `cold-seek(${startAt.toFixed(1)}s)`);
          throw e;
        }
        console.warn("[MKV] Cold-seek failed, starting from 0:00:", e?.message || e);
      }
    }

    videoEl.addEventListener("seeking", onSeeking);
    videoEl.addEventListener("timeupdate", onTimeUpdate);
    pump();

    const getAudioTracks = () => audioTracks.map(t => ({ ...t, active: t.index === activeAudioStreamIndex }));

    const switchAudioTrack = async (trackIndex) => {
      if (stopped || recycling || !remuxer || typeof remuxer.setAudioStreamIndex !== "function") return false;
      const target = audioTracks.find(t => t.index === trackIndex);
      if (!target || target.index === activeAudioStreamIndex) return true;

      const wasPaused = videoEl.paused;
      const resumeAt = videoEl.currentTime || 0;
      seeking = true;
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
        console.log(`[MKV] Switched audio track to #${target.index} (${target.label}) at ${resumeAt.toFixed(1)}s`);
        return true;
      } catch (e) {
        if (isWasmCrash(e)) {
          handleWasmFatal(e, "switchAudioTrack");
        } else {
          console.error("[MKV] Failed to switch audio track:", e);
          onError(e);
        }
        return false;
      } finally {
        seeking = false;
        if (!stopped && remuxer && isMsOpen()) pump();
      }
    };

    const getStats = () => ({
      t: Number((videoEl.currentTime || 0).toFixed(1)),
      rs: videoEl.readyState,
      buf: formatBuffered(),
      ahead: Number(bufferedAhead().toFixed(1)),
      chunks: pumpChunkCount,
      lastKB: lastChunkKB,
      wasmMB: lastWasmMB,
      appendedMB: Number((totalBytesAppended / 1048576).toFixed(1)),
      readMB: Number((totalBytesRead / 1048576).toFixed(1)),
      cacheBlocks: blockCache.size,
      inFlight: inFlightReads,
      evicts: evictCount,
      evictSec: Number(evictSecTotal.toFixed(1)),
      evictErrs: evictErrCount,
      recycles: recycleCount,
      sbUpd: Boolean(sourceBuffer?.updating),
      pumping,
      seeking,
      msState: mediaSource?.readyState || "none",
      mime: activeMime
    });

    return { destroy, info, subtitles, mime: activeMime, getAudioTracks, switchAudioTrack, getStats };
  } catch (err) {
    console.error(`[MKV] Aborted (${err?.code || err?.message}) after ${Math.round(performance.now() - tStart)}ms | initReads=${initReadCount} | initKB=${Math.round(initBytesRead / 1024)} | lastRead=${lastReadInfo}`);
    await destroy();
    throw err;
  }
}
