// mkv-engine.js
import { makeRemuxer } from "./libav/index.js";

const LIBAV_BASE = new URL("./libav/", import.meta.url).href;
const WORKER_URL = new URL("./libav/worker.js", import.meta.url).href;

export function isMkvWasmSupported() {
  return Boolean(window.ManagedMediaSource || window.MediaSource);
}

/**
 * Attaches libav-wasm remuxing to a <video> element.
 * Pass EITHER:
 *   - { url, proxyUrl } for online TorBox streaming
 *   - { file } for a local File / Blob (OPFS or Blob from IndexedDB)
 *   - { length, read } for a custom byte-range reader (chunked IndexedDB)
 */
export async function createMkvPlayer(videoEl, opts = {}) {
  const {
    url = null,
    proxyUrl = "https://vanta-proxy.jeffroygorge.workers.dev/?url=",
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
    const cutoff = Math.max(0, videoEl.currentTime - 30);
    const start = videoEl.buffered.start(0);
    if (cutoff > start + 5) {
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
          if (mediaSource && "streaming" in mediaSource && !mediaSource.streaming && ahead > 15) break;
          if (ahead > 45) {
            await new Promise(r => setTimeout(r, 400));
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
    if (!pumping && !stopped && !seeking && bufferedAhead() < 20) pump();
  };

  const destroy = async () => {
    stopped = true;
    pumping = false;
    seeking = false;
    videoEl.removeEventListener("seeking", onSeeking);
    videoEl.removeEventListener("timeupdate", onTimeUpdate);
    try { await pumpPromise; } catch {}
    if (remuxer) { try { await remuxer.destroy(); } catch {} remuxer = null; }
    videoEl.pause();
    videoEl.removeAttribute("src");
    videoEl.load();
    if (msUrl) { URL.revokeObjectURL(msUrl); msUrl = null; }
    mediaSource = null;
    sourceBuffer = null;
  };

  // Resolve byte source (offline File/Blob vs custom reader vs online TorBox URL)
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

    let probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
    contentLength = readTotal(probe);
    if (!contentLength && proxyUrl) {
      probe = await fetch(proxyUrl + encodeURIComponent(url), { headers: { Range: "bytes=0-0" } });
      contentLength = readTotal(probe);
    }
    if (!contentLength) throw new Error("PROBE_FAILED");

    readFn = (offset, size) =>
      fetch(url, { headers: { Range: `bytes=${offset}-${offset + size - 1}` } })
        .then(r => {
          if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status}`);
          return r.arrayBuffer();
        });
  } else {
    throw new Error("NO_SOURCE");
  }

  onStatus("Starting MKV engine...");
  remuxer = await makeRemuxer({
    publicPath: LIBAV_BASE,
    workerUrl: WORKER_URL,
    workerOptions: { type: "module" },
    length: contentLength,
    read: readFn
  });

  onStatus("Parsing MKV container...");
  const { data, info, subtitles, timestampOffset } = await remuxer.init();
  const codecs = [info.output?.videoMimeType, info.output?.audioMimeType].filter(Boolean).join(", ");
  const mime = `video/mp4; codecs="${codecs}"`;

  if (!MS.isTypeSupported(mime)) {
    await destroy();
    const err = new Error(`UNSUPPORTED_CODEC: ${mime}`);
    err.code = "UNSUPPORTED_CODEC";
    err.mime = mime;
    throw err;
  }

  if (subtitles?.length) onSubtitles(subtitles);

  mediaSource = new MS();
  videoEl.disableRemotePlayback = true; // Required for iPhone ManagedMediaSource
  msUrl = URL.createObjectURL(mediaSource);
  videoEl.src = msUrl;

  await new Promise((resolve, reject) => {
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

  mediaSource.addEventListener("startstreaming", () => pump());
  videoEl.addEventListener("seeking", onSeeking);
  videoEl.addEventListener("timeupdate", onTimeUpdate);
  pump();

  return { destroy, info, subtitles, mime };
}
