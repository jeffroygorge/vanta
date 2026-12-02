// mkv-engine.js (v0.28.6 — Exact-Range Init Reads, 25s Timeout & Safe Teardown)
import { makeRemuxer } from "./libav/index.js";

const LIBAV_BASE = new URL("./libav/", import.meta.url).href;
const WORKER_URL = new URL("./libav/worker.js", import.meta.url).href;
const PLAYBACK_BLOCK_SIZE = 256 * 1024; // 256 KB sequential read-ahead ONLY after init()
const MAX_CACHED_BLOCKS = 4;            // Up to 1 MB in-memory LRU cache
const MAX_BUFFERED_AHEAD_SEC = 24;      // Keep ahead buffer compact on iPhone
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
    onStatus = () => {},
    onSubtitles = () => {},
    onError = () => {}
  } = opts;

  const MS = window.ManagedMediaSource || window.MediaSource;
  if (!MS) throw new Error("UNSUPPORTED_MSE");

  let remuxer = null;
  let mediaSource = null;
  let sourceBuffer = null;
  let msUrl = null;
  let pumping = false;
  let pumpPromise = Promise.resolve();
  let stopped = false;
  let seeking = false;
  let initDone = false;
  const blockCache = new Map();

  const bufferedAhead = () => {
    for (let i = 0; i < videoEl.buffered.length; i++) {
      if (videoEl.currentTime >= videoEl.buffered.start(i) - 0.5 && videoEl.currentTime <= videoEl.buffered.end(i)) {
        return videoEl.buffered.end(i) - videoEl.currentTime;
      }
    }
    return 0;
  };

  const waitUpdating = () => new Promise(resolve => {
    if (!sourceBuffer || !sourceBuffer.updating) return resolve();
    sourceBuffer.addEventListener("updateend", resolve, { once: true });
  });

  const evictBehind = async () => {
    if (!sourceBuffer || !videoEl.buffered.length) return;
    const cutoff = Math.max(0, videoEl.currentTime - 15);
    const start = videoEl.buffered.start(0);
    if (cutoff > start + 4) {
      await waitUpdating();
      await new Promise((resolve, reject) => {
        sourceBuffer.addEventListener("updateend", resolve, { once: true });
        sourceBuffer.addEventListener("error", reject, { once: true });
        sourceBuffer.remove(start, cutoff);
      });
    }
  };

  const appendBuf = async (buf) => {
    if (!sourceBuffer || stopped) return;
    await waitUpdating();
    const doAppend = () => new Promise((resolve, reject) => {
      const onEnd = () => { cleanup(); resolve(); };
      const onErr = e => { cleanup(); reject(e); };
      const cleanup = () => {
        sourceBuffer.removeEventListener("updateend", onEnd);
        sourceBuffer.removeEventListener("error", onErr);
      };
      sourceBuffer.addEventListener("updateend", onEnd);
      sourceBuffer.addEventListener("error", onErr);
      sourceBuffer.appendBuffer(buf);
    });

    try {
      await doAppend();
    } catch (e) {
      if (e?.name === "QuotaExceededError") {
        await evictBehind();
        await doAppend();
      } else {
        throw e;
      }
    }
  };

  const pump = () => {
    if (pumping || stopped || seeking || !remuxer || !sourceBuffer) return;
    pumping = true;
    pumpPromise = (async () => {
      try {
        while (!stopped && !seeking && remuxer && sourceBuffer) {
          const ahead = bufferedAhead();
          if (mediaSource && "streaming" in mediaSource && !mediaSource.streaming && ahead > 12) break;
          if (ahead > MAX_BUFFERED_AHEAD_SEC) {
            await new Promise(r => setTimeout(r, 450));
            continue;
          }
          const chunk = await remuxer.read();
          if (stopped || seeking) break;
          if (chunk.data?.byteLength) await appendBuf(chunk.data);
          if (chunk.finished) {
            if (mediaSource?.readyState === "open") {
              await waitUpdating();
              mediaSource.endOfStream();
            }
            break;
          }
        }
      } catch (e) {
        if (!stopped && !seeking) onError(e);
      } finally {
        pumping = false;
      }
    })();
  };

  const onSeeking = async () => {
    if (!remuxer || !sourceBuffer || stopped) return;
    seeking = true;
    const target = videoEl.currentTime;
    try {
      await pumpPromise;
      await waitUpdating();
      const res = await remuxer.seek(target);
      if (res?.data?.byteLength) await appendBuf(res.data);
    } catch (e) {
      onError(e);
    } finally {
      seeking = false;
      pump();
    }
  };

  const onTimeUpdate = () => {
    if (!pumping && !stopped && !seeking && bufferedAhead() < 12) pump();
  };

  const destroy = async () => {
    stopped = true;
    pumping = false;
    seeking = false;
    blockCache.clear();
    videoEl.removeEventListener("seeking", onSeeking);
    videoEl.removeEventListener("timeupdate", onTimeUpdate);
    try { await pumpPromise; } catch {}
    if (remuxer) {
      try { await Promise.race([remuxer.destroy(), new Promise(r => setTimeout(r, 1500))]); } catch {}
      remuxer = null;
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
    } else if (customRead && customLength > 0) {
      contentLength = customLength;
      readFn = customRead;
    } else if (url) {
      onStatus("Probing MKV stream...");
      const readTotal = r => {
        const cr = r.headers.get("Content-Range") || "";
        const m = cr.match(/\/(\d+)$/);
        if (m) return Number(m[1]);
        const cl = Number(r.headers.get("Content-Length") || 0);
        return (r.status === 200 && cl > 1024) ? cl : 0;
      };

      const probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
      if (!probe.ok && probe.status !== 206) throw new Error(`HTTP ${probe.status}`);
      contentLength = readTotal(probe);

      // Prefer exact videoSize from Stremio metadata when Content-Range is hidden
      if (!contentLength && Number.isFinite(knownLength) && knownLength > 1024) {
        contentLength = knownLength;
      }

      // Only fall back to 1-byte proxy probe when Safe Mode is OFF (proxyUrl is non-empty)
      if (!contentLength && proxyUrl) {
        const proxyProbe = await fetch(proxyUrl + encodeURIComponent(url), { headers: { Range: "bytes=0-0" } });
        contentLength = readTotal(proxyProbe);
      }

      if (!contentLength) {
        const err = new Error(proxyUrl ? "PROBE_FAILED" : "SAFE_MODE_PROBE_BLOCKED");
        err.code = proxyUrl ? "PROBE_FAILED" : "SAFE_MODE_PROBE_BLOCKED";
        throw err;
      }

      const fetchBlock = async (blockIdx) => {
        if (blockCache.has(blockIdx)) {
          const hit = blockCache.get(blockIdx);
          blockCache.delete(blockIdx);
          blockCache.set(blockIdx, hit);
          return hit;
        }
        const start = blockIdx * PLAYBACK_BLOCK_SIZE;
        const end = Math.min(contentLength - 1, start + PLAYBACK_BLOCK_SIZE - 1);
        const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
        if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        blockCache.set(blockIdx, buf);
        if (blockCache.size > MAX_CACHED_BLOCKS) {
          const oldestKey = blockCache.keys().next().value;
          blockCache.delete(oldestKey);
        }
        return buf;
      };

      readFn = async (offset, size) => {
        if (offset >= contentLength || size <= 0) return new ArrayBuffer(0);
        const end = Math.min(contentLength, offset + size);
        const actualSize = end - offset;

        // During init(), fetch the exact byte range libav asks for (avoids downloading 512 KB per tiny header seek)
        if (!initDone || actualSize > PLAYBACK_BLOCK_SIZE * 2) {
          const res = await fetch(url, { headers: { Range: `bytes=${offset}-${end - 1}` } });
          if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
          return res.arrayBuffer();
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

    onStatus("Starting MKV engine...");
    remuxer = await withTimeout(makeRemuxer({
      publicPath: LIBAV_BASE,
      workerUrl: WORKER_URL,
      workerOptions: { type: "module" },
      length: contentLength,
      read: readFn
    }), PARSE_TIMEOUT_MS, "INIT_TIMEOUT");

    onStatus("Parsing MKV container...");
    const { data, info, subtitles, timestampOffset } = await withTimeout(
      remuxer.init(),
      PARSE_TIMEOUT_MS,
      "PARSE_TIMEOUT"
    );
    initDone = true;

    const codecs = [info.output?.videoMimeType, info.output?.audioMimeType].filter(Boolean).join(", ");
    const mime = `video/mp4; codecs="${codecs}"`;

    if (!MS.isTypeSupported(mime)) {
      const err = new Error(`UNSUPPORTED_CODEC: ${mime}`);
      err.code = "UNSUPPORTED_CODEC";
      err.mime = mime;
      throw err;
    }

    if (subtitles?.length) onSubtitles(subtitles);

    mediaSource = new MS();
    videoEl.disableRemotePlayback = true;
    msUrl = URL.createObjectURL(mediaSource);

    const openPromise = new Promise((resolve, reject) => {
      mediaSource.addEventListener("sourceopen", async () => {
        try {
          sourceBuffer = mediaSource.addSourceBuffer(mime);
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

    videoEl.src = msUrl;
    await withTimeout(openPromise, 10000, "MSE_OPEN_TIMEOUT");

    mediaSource.addEventListener("startstreaming", () => pump());
    videoEl.addEventListener("seeking", onSeeking);
    videoEl.addEventListener("timeupdate", onTimeUpdate);
    pump();

    return { destroy, info, subtitles, mime };
  } catch (err) {
    await destroy();
    throw err;
  }
}
