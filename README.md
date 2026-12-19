# Vanta

**Vanta** is a lightweight, serverless Progressive Web App (PWA) client for Stremio, built primarily for iOS Safari and mobile browsers. It connects directly to your Stremio account and add-ons to stream movies, TV shows, and Live TV—with built-in MKV playback, offline OPFS downloads, and serverless WebRTC Watch Parties.

---

## Features

### Playback & Media Engine
* **Native & In-App MKV Playback:** Plays MP4 and HLS streams natively, and decodes MKV files directly in-browser via a WebAssembly/ManagedMediaSource engine (`mkv-engine.js`) with multi-track audio switching and embedded subtitle support.
* **Smart Stream Ranking & Auto-Failover:** Ranks cached debrid streams by resolution (4K, 1080p, 720p), file size preference (*Data Saver*, *Balanced*, *Max Quality*), audio language, and container compatibility, with automatic failover on stalled or unsupported streams.
* **AirPlay, PiP & External Players:** Includes a *Prefer MP4 (AirPlay)* toggle, dual-source AirPlay fallback for MKVs, Picture-in-Picture with native subtitle rendering, and one-tap handoff to **VLC**, **Infuse**, **Outplayer**, or **VidHub**.
* **Subtitles & Customization:** Supports embedded MKV/stream tracks and online subtitle add-ons (with OpenSubtitles v3 hash matching), live timing offset controls, language filtering, and customizable size, color, background, and position.
* **Skip Intro / Recap & Auto-Next:** Uses embedded MKV chapters (with IntroDB fallback) for *Skip Intro*, *Skip Recap*, and credits-triggered *Auto-Next Episode* countdowns.

### Discovery, Search & Library
* **Multi-Catalog Search:** Features condensed **Type** and **Catalog** dropdowns that query Cinemeta alongside installed or custom search add-ons (such as AI Search, FilmWhisper, TMDB, AIOMetadata, and Kitsu). The catalog dropdown automatically hides when only one search catalog is present.
* **Home, Discover & Live TV:** Lazy-loaded Home catalog rails with pull-to-refresh, full Discover filtering by type/catalog/genre, and a dedicated Live TV & Sports tab with source filtering and category pills.
* **Stremio Sync & Multi-Profile Support:** Sign in with Email/Password or a Stremio Auth Key. Supports Stremio user profiles (including PIN protection, per-profile viewing preferences, and Master-managed network settings), Continue Watching, and watched-episode bitfield syncing.

### Offline Downloads
* **Disk-Backed OPFS Downloads:** Streams large video files directly to disk via an inline Web Worker using OPFS `FileSystemSyncAccessHandle` to avoid mobile RAM limits.
* **Download Management:** Supports pause/resume for range-capable sources, a sequential download queue, automatic show/episode grouping, offline subtitle bundling, and a local file picker.

### Watch Party & Sharing
* **Serverless Watch Parties:** Sync playback remotely over WebRTC (powered by Trystero) with room codes, host controls, staged ready-checks, quick chat, host transfer, and a 60-second disconnect grace window.
* **Friends & Invites:** Add participants from a Watch Party as friends for online presence indicators, direct messaging, and one-tap room invites.
* **One-Tap Setup Links & QR Codes:** Bundle a CORS proxy URL, TMDb key, Safe Mode preference, playback defaults, or custom add-ons into a shareable `#setup=` link with an auto-generated QR code.

---

## Add-on Compatibility

### Supported
* **Debrid-backed VOD stream add-ons:** Torrentio, AIOStreams, MediaFusion, Comet, Debridio, Jackettio, StremThru Torz, and HTTP-backed Usenet layers (e.g., NzbDAV / TorBox Usenet).
* **Catalog & Metadata add-ons:** Cinemeta, Streaming Catalogs, Cyberflix, TMDB, AIOMetadata, RPDB / Posters Plus, and search add-ons (AI Search, FilmWhisper, BingeCat).
* **Subtitles & Trailers:** OpenSubtitles v3 (SRT/VTT) and trailer add-ons (e.g., Streailer).
* **HTTPS Live TV / IPTV:** Standard HTTPS HLS (`.m3u8`) channel catalogs.

### Browser / Serverless Limitations
* **P2P Torrents (No Debrid):** Streams returning only an `infoHash` cannot play in a browser without a debrid service or self-hosted streaming server.
* **Header-Locked Scrapers & IPTV:** Streams requiring custom `Referer`, `Origin`, or `User-Agent` headers via `behaviorHints.proxyHeaders` are blocked by browser CORS/media restrictions unless routed through a header-injecting proxy.
* **Plain `http://` Feeds:** Blocked as mixed content on `https://` PWAs (use HTTPS feeds or hand off to VLC/Infuse).

---

## Quick Start & Hosting

Vanta is a static web app with no build step required.

1. **Host the files** on any static HTTPS host (such as Cloudflare Pages, GitHub Pages, or Netlify).
2. **Install on iOS (Recommended):** Open your hosted URL in Safari, tap **Share → Add to Home Screen**, and launch Vanta from your Home Screen.
3. **Sign In:** Open **Settings → Account** and sign in with your Stremio account (or add custom stream add-ons under **Settings → Add-ons & Network**).

### Optional Configuration
* **Debrid Safe Mode (On by default):** Keeps all media fetches strictly on your device's IP—recommended for single-IP debrid services like Real-Debrid and AllDebrid.
** **CORS Proxy URL:** Optional Cloudflare Worker URL (auto-normalized to `/?url=`) used as a fallback for streams, add-ons, or subtitles that do not send CORS headers. *(Note: Routing traffic through a Cloudflare Worker may trigger IP-restriction warnings on debrid providers with strict single-IP rules.)*

  To set one up for free, sign in at [cloudflare.com](https://cloudflare.com) → **Workers & Pages** → **Create Application** → **Start with Hello World!** → **Deploy** → **Edit Code**, then replace your Worker code with the following and deploy again:

  ```javascript
  export default {
  async fetch(request) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range, Content-Type, Accept",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const reqUrl = new URL(request.url);
    const target = reqUrl.searchParams.get("url");
    if (!target || !/^https?:\/\//i.test(target)) {
      return new Response("Missing ?url= parameter", { status: 400, headers: corsHeaders });
    }

    const hlsMode = reqUrl.searchParams.get("hls") === "1";
    const headersParam = reqUrl.searchParams.get("headers") || "";

    const fwdHeaders = new Headers();
    for (const h of ["range", "accept", "accept-language"]) {
      const val = request.headers.get(h);
      if (val) fwdHeaders.set(h, val);
    }
    if (hlsMode) {
      fwdHeaders.set("User-Agent", "VLC/3.0.20 LibVLC/3.0.20");
    }

    if (headersParam) {
      try {
        const custom = JSON.parse(headersParam);
        const blocked = new Set(["host", "content-length", "connection", "transfer-encoding"]);
        for (const [k, v] of Object.entries(custom || {})) {
          if (k && v != null && !blocked.has(k.toLowerCase())) {
            fwdHeaders.set(k, String(v));
          }
        }
      } catch (e) {}
    }

    // Cloudflare Workers blocks outbound fetch() to bare IPv4 addresses;
    // rewrite IPv4 hosts via nip.io so live IPTV streams aren't 403'd at the edge.
    const fetchUrl = (() => {
      try {
        const u = new URL(target);
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(u.hostname)) {
          u.hostname = `${u.hostname}.nip.io`;
          return u.href;
        }
      } catch (e) {}
      return target;
    })();

    const upstream = await fetch(fetchUrl, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: fwdHeaders,
      redirect: "follow"
    });

    const respHeaders = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(corsHeaders)) {
      respHeaders.set(k, v);
    }

    const ct = (upstream.headers.get("content-type") || "").toLowerCase();
    const finalUrl = target;
    const isPlaylist = request.method !== "HEAD" && upstream.ok && (
      ct.includes("mpegurl") ||
      /\.m3u8(\?|$)/i.test(finalUrl) ||
      (hlsMode && (ct.includes("text/") || ct === ""))
    );

    if (isPlaylist) {
      const text = await upstream.text();
      if (text.trimStart().startsWith("#EXTM3U")) {
        const proxyBase = `${reqUrl.origin}/?url=`;
        const suffix = `&hls=1${headersParam ? `&headers=${encodeURIComponent(headersParam)}` : ""}`;
        const wrap = raw => {
          try {
            const abs = new URL(raw.trim(), finalUrl).href;
            return `${proxyBase}${encodeURIComponent(abs)}${suffix}`;
          } catch (e) {
            return raw;
          }
        };

        const rewritten = text.split(/\r?\n/).map(line => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith("#")) {
            return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${wrap(uri)}"`);
          }
          return wrap(trimmed);
        }).join("\n");

        respHeaders.set("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        respHeaders.delete("Content-Length");
        respHeaders.delete("Content-Encoding");
        return new Response(rewritten, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: respHeaders
        });
      }

      return new Response(text, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: respHeaders
      });
    }

    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders
    });
  }
};
  ```

  Copy your deployed Worker URL into Vanta's Settings and turn off **Safe Mode**.
  
* **TMDb API Key:** Optional key under Settings to fetch US content ratings on detail pages.

---

## Project Structure

```text
├── index.html          # App shell, tabs, player HUD, and bottom sheets
├── styles.css          # Dark glassmorphic UI, responsive grids, and player styles
├── app.js              # Core application logic, Stremio sync, player, downloads, Watch Party
├── mkv-engine.js       # Client-side MKV demux/remux engine for ManagedMediaSource/MSE
├── sw.js               # Service Worker for offline PWA launch and versioned updates
├── icon.png            # Default app icon
├── icon-classic.png    # Classic app icon variant
└── icon-neon.png       # Neon Edition app icon variant
```

---

## Updating

When deploying a new version, bump `APP_VERSION` in `app.js` and the matching `?v=` query strings in `index.html` and `sw.js` so installed PWAs prompt with the one-tap update pill.
