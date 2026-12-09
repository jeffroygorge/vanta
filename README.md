# Vanta

A serverless, zero-build **Bring-Your-Own-Content (BYOC)** media streaming Progressive Web App (PWA) built specifically for **iOS & iPadOS Safari**.

Connect your own Stremio account or custom Stremio-compatible add-ons to stream movies, series, and live channels, remux MKVs directly in the browser, download multi-gigabyte files offline, and host peer-to-peer Watch Parties—all from a static site with no backend server required.

---

## Features

### In-Browser MKV Playback (`mkv-engine.js`)
* **Zero-server MKV remuxing:** Remuxes MKV streams on the fly into fragmented MP4 for Safari's `ManagedMediaSource` / `MediaSource`.
* **Hybrid engine:** Uses **Mediabunny** (pure JS, zero WASM heap overhead) by default and automatically falls back to **`libav-wasm`** only when audio transcoding (e.g., DTS / TrueHD) or container repair is needed.
* **Audio & playback polish:** Multi-track audio switching, guarded sample-accurate audio timestamp snapping (eliminating Matroska 1 ms rounding clicks on AAC/MP3), and embedded Matroska chapter scanning for **Skip Intro / Skip Recap / Outro**.
* **External player handoff:** One-tap handoff to **VLC**, **Outplayer**, **Infuse**, or **VidHub**.

### Offline Downloads (OPFS)
* **Disk-backed multi-GB downloads:** Streams chunks inside a Web Worker directly to the browser's **Origin Private File System (`FileSystemSyncAccessHandle`)** to avoid iOS Safari RAM limits.
* **Queue, pause & resume:** Sequential download queue, pause/resume support for interrupted transfers, unique per-download filenames (atomic replacement), and automatic subtitle bundling.
* **Built-in preview player:** Preview streams, inspect audio tracks, and check bundled subtitles before downloading.
* **Local file playback:** Open `.mp4`, `.mkv`, `.mov`, or `.webm` files directly from the iOS Files app.

### Serverless Watch Party
* **Peer-to-peer sync:** Powered by WebRTC via **Trystero**—no central room server.
* **Room controls:** 6-character room codes, shareable invite links, guest **"I'm Ready"** confirmation, optional guest playback controls, automatic join-order host transfer if the host leaves, and manual **"Make Host"** handoff.

### Native-Style iOS & iPadOS Experience
* **Fluid navigation:** Edge swipe-back on Detail/See All views, swipe-down bottom sheets, pull-to-refresh on Home, and long-press context menus on posters and individual episodes.
* **Discover & Library:** Dynamic add-on catalog support with grouped catalog/genre filters, Stremio Library & Continue Watching sync, watched-episode checkmarks, and season/episode watched toggles.
* **Custom player & subtitles:** Frame-accurate `requestAnimationFrame` subtitle rendering, overlapping cue support, `0.2s` / `0.5s` Earlier/Later timing offset, responsive `vmin` iPad scaling, double-tap ±10s seek, zoom-to-fill, forced-landscape mode, and Picture-in-Picture support.
* **Privacy & setup tools:** **Debrid Safe Mode** (direct device-IP media requests), optional BYO CORS proxy, optional TMDb key for US content ratings, and shareable `#setup=` configuration links.

---

## Project Structure

Vanta has **no build step, no bundler, and no `node_modules`**. It deploys directly as static files:

```text
.
├── index.html        # App markup
├── styles.css        # Responsive iOS/iPadOS styling
├── app.js            # Core UI, Stremio sync, OPFS downloader & Watch Party
├── mkv-engine.js     # Standalone MKV -> fMP4 streaming engine (Mediabunny + libav-wasm)
├── sw.js             # Service Worker (offline shell caching & one-tap updates)
├── manifest.json     # PWA manifest
├── icon.png          # Default Home Screen icon (+ optional classic/neon variants)
└── libav/            # Self-hosted libav-wasm fallback assets
    ├── index.js
    ├── worker.js
    ├── libav.wasm
    └── libav-jspi.wasm
```

---

## Deployment

### Cloudflare Pages (Recommended)
1. Fork or push this repository to GitHub.
2. In the Cloudflare dashboard, go to **Workers & Pages → Create → Pages → Connect to Git**.
3. Select the repository with:
   * **Build command:** *(leave blank)*
   * **Build output directory:** `/`
4. Deploy. Cloudflare Pages serves static assets over HTTPS (required for `ManagedMediaSource`, OPFS, and Service Workers) with unlimited static bandwidth.

### Any Static Host / Local Dev
Serve the root directory over HTTPS (or `localhost` for testing):
```bash
npx serve .
```

> **Note on Service Worker updates:** Whenever you deploy changes, bump `CACHE_NAME` in `sw.js` (and the `?v=` query parameters in `index.html`). Existing PWA installs will automatically display an **"Update ready — Tap to refresh"** pill.

---

## Installing on iPhone / iPad

1. Open your deployed Vanta URL in **Safari**.
2. Tap the **Share** button → **Add to Home Screen**.
3. Launch Vanta from your Home Screen for full-screen playback and persistent offline storage.
4. Go to **Settings** to sign in to your Stremio account or add custom Stremio-compatible add-on manifest URLs.

---

## Optional Configuration

* **CORS Proxy URL:** Direct-first fetching is used everywhere. If you use add-ons, subtitle providers, or Live TV feeds that block browser CORS, you can enter your own Cloudflare Worker proxy URL (`https://your-worker.workers.dev/?url=`) under **Settings → Add-ons & Network**. Keep **Debrid Safe Mode** enabled if your debrid provider restricts IP sharing.
* **TMDb API Key:** Add a free key from [themoviedb.org](https://www.themoviedb.org/) under **Settings → Add-ons & Network** to display US content ratings on title pages.

---

## Using `mkv-engine.js` Standalone

`mkv-engine.js` has no dependency on Vanta's UI or state and can be dropped into other web video players:

```javascript
import { isMkvWasmSupported, createMkvPlayer } from "./mkv-engine.js";

if (isMkvWasmSupported()) {
  const player = await createMkvPlayer(videoElement, {
    url: "[https://example.com/video.mkv](https://example.com/video.mkv)",
    preferredLang: "eng",
    startAt: 0,
    onStatus: (msg) => console.log(msg),
    onChapters: ({ segments }) => console.log("Skip segments:", segments)
  });

  // Later, on unmount or stream switch:
  await player.destroy();
}
```

---

## Disclaimer

Vanta is a bring-your-own-content (BYOC) media player and client interface. It does **not** host, store, index, or distribute any media content or third-party add-ons. Users are solely responsible for the add-ons, streams, and local files they connect to the application.

## License

*(Add your preferred license here—e.g., MIT or GPL-3.0.)*
