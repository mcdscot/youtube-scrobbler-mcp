/**
 * Zero-dependency, self-contained HTML5 kinetic lyrics visualizer served at GET /visualizer.
 *
 * Connects to /now-playing/ws on the same origin, renders a 60fps generative ambient aurora
 * and kinetic wave backdrop, synchronizes LRC lyrics against server-anchored timestamps
 * (including BBC Radio RMS / auto-nudge offsets), and gracefully handles plain lyrics,
 * instrumental tracks, and idle states.
 */

export function renderVisualizerHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230b1220'/%3E%3Ccircle cx='16' cy='16' r='9' fill='%2334d399' fill-opacity='.85'/%3E%3C/svg%3E">
<title>Now Playing · Live Lyrics Visualizer</title>
<style>
  :root {
    --bg: #05060b;
    --fg: #f8fafc;
    --fg-muted: rgba(248, 250, 252, 0.62);
    --fg-dim: rgba(248, 250, 252, 0.34);
    --glass: rgba(12, 14, 24, 0.46);
    --glass-border: rgba(255, 255, 255, 0.12);
    --accent: #38bdf8;
    --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, Inter, system-ui, sans-serif;
    --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }

  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font-sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    user-select: none;
  }

  #backdrop {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
    z-index: 0;
  }

  .vignette {
    position: fixed;
    inset: 0;
    z-index: 1;
    pointer-events: none;
    background:
      radial-gradient(ellipse at 50% 42%, transparent 25%, rgba(4, 5, 10, 0.56) 100%),
      linear-gradient(180deg, rgba(5, 6, 11, 0.55) 0%, transparent 18%, transparent 78%, rgba(5, 6, 11, 0.72) 100%);
  }

  .app {
    position: relative;
    z-index: 2;
    width: 100%;
    height: 100%;
    display: grid;
    grid-template-rows: auto 1fr auto;
    padding: max(18px, env(safe-area-inset-top)) clamp(18px, 4vw, 48px) max(18px, env(safe-area-inset-bottom));
    gap: 12px;
  }

  /* Header HUD */
  .hud-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    transition: opacity 0.5s ease, transform 0.5s ease;
  }

  .track-meta {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .track-title-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .track-title {
    font-size: clamp(1rem, 2vw, 1.35rem);
    font-weight: 700;
    letter-spacing: -0.02em;
    color: var(--fg);
    line-height: 1.2;
    text-shadow: 0 2px 14px rgba(0, 0, 0, 0.45);
  }

  .track-sub {
    font-size: clamp(0.85rem, 1.4vw, 1rem);
    color: var(--fg-muted);
    font-weight: 500;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .pill-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    justify-content: flex-end;
    flex-shrink: 0;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 999px;
    background: var(--glass);
    border: 1px solid var(--glass-border);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    font-size: 0.76rem;
    font-weight: 600;
    letter-spacing: 0.01em;
    color: rgba(248, 250, 252, 0.86);
    white-space: nowrap;
  }

  .pill.accent {
    border-color: rgba(255, 255, 255, 0.24);
    background: rgba(255, 255, 255, 0.11);
  }

  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #64748b;
    flex-shrink: 0;
  }

  .dot.live {
    background: #34d399;
    box-shadow: 0 0 10px #34d399;
    animation: pulse 2.2s ease-in-out infinite;
  }

  .dot.reconnecting {
    background: #fbbf24;
    box-shadow: 0 0 10px #fbbf24;
  }

  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.55; transform: scale(0.85); }
  }

  /* Main Stage */
  .stage {
    position: relative;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }

  /* Synced & Plain Lyrics Viewport */
  .lyrics-viewport {
    position: relative;
    width: min(920px, 100%);
    height: 100%;
    overflow-y: auto;
    scrollbar-width: none;
    -ms-overflow-style: none;
    mask-image: linear-gradient(180deg, transparent 0%, #000 16%, #000 82%, transparent 100%);
    -webkit-mask-image: linear-gradient(180deg, transparent 0%, #000 16%, #000 82%, transparent 100%);
    padding: 36vh 10px 48vh;
    scroll-behavior: auto;
  }

  .lyrics-viewport::-webkit-scrollbar {
    display: none;
  }

  .lyrics-list {
    display: flex;
    flex-direction: column;
    gap: clamp(16px, 2.6vh, 28px);
  }

  .lyric-line {
    font-size: clamp(1.55rem, 3.8vw, 3.25rem);
    font-weight: 750;
    line-height: 1.24;
    letter-spacing: -0.025em;
    color: rgba(255, 255, 255, 0.28);
    transform-origin: left center;
    transform: translate3d(0, 0, 0) scale(0.965);
    filter: blur(1.4px);
    opacity: 0.22;
    cursor: pointer;
    transition:
      transform 0.45s cubic-bezier(0.22, 1, 0.36, 1),
      opacity 0.42s ease,
      filter 0.42s ease,
      color 0.35s ease,
      text-shadow 0.42s ease;
    will-change: transform, opacity;
  }

  .lyrics-viewport:hover .lyric-line {
    filter: blur(0px);
    opacity: 0.56;
  }

  .lyric-line.past {
    opacity: 0.24;
    filter: blur(1.1px);
  }

  .lyric-line.near {
    opacity: 0.44;
    filter: blur(0.4px);
  }

  .lyric-line.active,
  .lyrics-viewport:hover .lyric-line.active {
    opacity: 1;
    filter: blur(0px);
    transform: translate3d(0, 0, 0) scale(1.02);
    color: transparent;
    background-image: linear-gradient(
      90deg,
      rgba(255, 255, 255, 1) 0%,
      rgba(255, 255, 255, 1) var(--line-p, 0%),
      rgba(255, 255, 255, 0.72) calc(var(--line-p, 0%) + 14%),
      rgba(255, 255, 255, 0.72) 100%
    );
    -webkit-background-clip: text;
    background-clip: text;
    text-shadow: 0 0 36px rgba(255, 255, 255, 0.16);
  }

  /* Instrumental break dots */
  .lyric-line.instrumental-gap {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    min-height: 2.2rem;
    padding: 4px 0;
    background-image: none;
    color: rgba(255, 255, 255, 0.85);
  }

  .lyric-line.instrumental-gap.active {
    color: #fff;
    background-image: none;
    -webkit-background-clip: border-box;
    background-clip: border-box;
  }

  .interlude-dot {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.35);
    transition: transform 0.35s ease, background 0.35s ease, box-shadow 0.35s ease;
  }

  .lyric-line.instrumental-gap.active .interlude-dot {
    background: rgba(255, 255, 255, 0.92);
    box-shadow: 0 0 14px rgba(255, 255, 255, 0.5);
    animation: interludePulse 1.6s ease-in-out infinite;
  }

  .lyric-line.instrumental-gap.active .interlude-dot:nth-child(2) {
    animation-delay: 0.22s;
  }

  .lyric-line.instrumental-gap.active .interlude-dot:nth-child(3) {
    animation-delay: 0.44s;
  }

  @keyframes interludePulse {
    0%, 100% { transform: scale(0.75); opacity: 0.45; }
    50% { transform: scale(1.18); opacity: 1; }
  }

  /* Plain Lyrics Mode */
  .plain-mode .lyric-line {
    font-size: clamp(1.2rem, 2.5vw, 2rem);
    font-weight: 600;
    color: rgba(248, 250, 252, 0.84);
    opacity: 0.86;
    filter: none;
    transform: none;
    cursor: default;
  }

  .plain-mode .lyric-line.blank {
    min-height: 0.9rem;
  }

  /* Centerpiece (Instrumental / No Lyrics / Idle) */
  .centerpiece {
    width: min(760px, 100%);
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 18px;
    padding: 24px;
    animation: fadeIn 0.6s ease;
  }

  @keyframes fadeIn {
    from { opacity: 0; transform: translateY(10px); }
    to { opacity: 1; transform: translateY(0); }
  }

  .centerpiece-eyebrow {
    font-size: 0.78rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.16em;
    color: var(--fg-muted);
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .centerpiece-title {
    font-size: clamp(2rem, 5.5vw, 4.4rem);
    font-weight: 800;
    letter-spacing: -0.035em;
    line-height: 1.08;
    text-shadow: 0 8px 40px rgba(0, 0, 0, 0.45);
  }

  .centerpiece-artist {
    font-size: clamp(1.15rem, 2.6vw, 1.85rem);
    font-weight: 500;
    color: var(--fg-muted);
  }

  .centerpiece-note {
    font-size: 0.86rem;
    color: var(--fg-dim);
    margin-top: 4px;
  }

  .recent-card {
    margin-top: 12px;
    width: min(560px, 100%);
    background: var(--glass);
    border: 1px solid var(--glass-border);
    border-radius: 18px;
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    padding: 14px 18px;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .recent-heading {
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--fg-dim);
  }

  .recent-item {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    padding: 6px 0;
    border-top: 1px solid rgba(255, 255, 255, 0.06);
    font-size: 0.9rem;
  }

  .recent-item:first-of-type {
    border-top: none;
    padding-top: 2px;
  }

  .recent-item-main {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .recent-item-track {
    font-weight: 600;
    color: var(--fg);
  }

  .recent-item-artist {
    color: var(--fg-muted);
  }

  .recent-item-time {
    font-family: var(--font-mono);
    font-size: 0.75rem;
    color: var(--fg-dim);
    flex-shrink: 0;
  }

  /* Bottom HUD */
  .hud-bottom {
    display: flex;
    flex-direction: column;
    gap: 10px;
    transition: opacity 0.45s ease, transform 0.45s ease;
  }

  .progress-wrap {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .time-label {
    font-family: var(--font-mono);
    font-size: 0.76rem;
    color: var(--fg-muted);
    min-width: 42px;
  }

  .time-label.right {
    text-align: right;
  }

  .progress-track {
    position: relative;
    flex: 1;
    height: 5px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.16);
    overflow: hidden;
    cursor: pointer;
  }

  .progress-fill {
    height: 100%;
    width: 0%;
    border-radius: 999px;
    background: linear-gradient(90deg, rgba(255, 255, 255, 0.72), #ffffff);
    box-shadow: 0 0 12px rgba(255, 255, 255, 0.45);
    transition: width 0.15s linear;
  }

  .controls-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .controls-group {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .btn {
    appearance: none;
    border: 1px solid var(--glass-border);
    background: var(--glass);
    color: rgba(248, 250, 252, 0.88);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    border-radius: 999px;
    padding: 5px 11px;
    font-family: var(--font-sans);
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.2s ease, border-color 0.2s ease, transform 0.15s ease;
  }

  .btn:hover {
    background: rgba(255, 255, 255, 0.16);
    border-color: rgba(255, 255, 255, 0.28);
  }

  .btn:active {
    transform: scale(0.96);
  }

  .btn.active {
    background: rgba(255, 255, 255, 0.22);
    border-color: rgba(255, 255, 255, 0.4);
    color: #fff;
  }

  .hud-note {
    font-size: 0.75rem;
    color: var(--fg-dim);
  }

  .toast {
    position: fixed;
    left: 50%;
    bottom: 84px;
    transform: translateX(-50%) translateY(8px);
    z-index: 10;
    padding: 7px 14px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.84);
    border: 1px solid rgba(255, 255, 255, 0.18);
    backdrop-filter: blur(16px);
    font-size: 0.8rem;
    font-weight: 600;
    color: #fff;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.25s ease, transform 0.25s ease;
  }

  .toast.visible {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }

  .hidden {
    display: none !important;
  }

  body.hud-quiet .hud-bottom .controls-bar {
    opacity: 0.12;
  }

  body.hud-quiet .hud-bottom .controls-bar:hover {
    opacity: 1;
  }

  @media (max-width: 640px) {
    .hud-top {
      flex-direction: column;
      gap: 10px;
    }
    .pill-row {
      justify-content: flex-start;
    }
    .lyrics-viewport {
      padding: 28vh 4px 44vh;
    }
  }
</style>
</head>
<body>
<canvas id="backdrop" aria-hidden="true"></canvas>
<div class="vignette" aria-hidden="true"></div>

<main class="app">
  <header class="hud-top">
    <div class="track-meta">
      <div class="track-title-row">
        <div id="hdr-title" class="track-title">Connecting…</div>
      </div>
      <div id="hdr-sub" class="track-sub"></div>
    </div>
    <div class="pill-row">
      <span id="pill-source" class="pill hidden"></span>
      <span id="pill-sync" class="pill accent hidden"></span>
      <span class="pill">
        <span id="ws-dot" class="dot"></span>
        <span id="ws-label">Connecting</span>
      </span>
    </div>
  </header>

  <section class="stage" aria-live="polite">
    <div id="lyrics-viewport" class="lyrics-viewport hidden">
      <div id="lyrics-list" class="lyrics-list"></div>
    </div>

    <div id="centerpiece" class="centerpiece">
      <div id="cp-eyebrow" class="centerpiece-eyebrow">
        <span class="dot"></span>
        <span>Waiting for playback</span>
      </div>
      <h1 id="cp-title" class="centerpiece-title">Now Playing</h1>
      <p id="cp-artist" class="centerpiece-artist">Listening for the next scrobble…</p>
      <p id="cp-note" class="centerpiece-note"></p>
      <div id="recent-card" class="recent-card hidden">
        <div class="recent-heading">Recently Played</div>
        <div id="recent-list"></div>
      </div>
    </div>
  </section>

  <footer id="hud-bottom" class="hud-bottom hidden">
    <div class="progress-wrap">
      <span id="time-elapsed" class="time-label">0:00</span>
      <div id="progress-track" class="progress-track" title="Click to adjust playback sync">
        <div id="progress-fill" class="progress-fill"></div>
      </div>
      <span id="time-total" class="time-label right">--:--</span>
    </div>
    <div class="controls-bar">
      <div class="controls-group">
        <button id="btn-nudge-m1" class="btn" type="button" title="Shift lyrics 1 second earlier">-1s</button>
        <button id="btn-nudge-m05" class="btn" type="button" title="Shift lyrics 0.5 seconds earlier">-0.5s</button>
        <button id="btn-nudge-p05" class="btn" type="button" title="Shift lyrics 0.5 seconds later">+0.5s</button>
        <button id="btn-nudge-p1" class="btn" type="button" title="Shift lyrics 1 second later">+1s</button>
        <button id="btn-pause" class="btn" type="button">Pause</button>
        <button id="btn-reset" class="btn hidden" type="button">Reset sync</button>
        <button id="btn-save-offset" class="btn hidden" type="button" title="Remember this fine-tune offset for this source"></button>
      </div>
      <div class="controls-group">
        <span id="hud-hint" class="hud-note">Click any line to sync</span>
        <button id="btn-fullscreen" class="btn" type="button">Fullscreen</button>
      </div>
    </div>
  </footer>
</main>

<div id="toast" class="toast" role="status"></div>

<script>
(() => {
  "use strict";

  const STORAGE_PREFIX = "yscrobbler_source_offset_v1:";

  // DOM references
  const canvas = document.getElementById("backdrop");
  const ctx = canvas.getContext("2d");
  const hdrTitle = document.getElementById("hdr-title");
  const hdrSub = document.getElementById("hdr-sub");
  const pillSource = document.getElementById("pill-source");
  const pillSync = document.getElementById("pill-sync");
  const wsDot = document.getElementById("ws-dot");
  const wsLabel = document.getElementById("ws-label");
  const lyricsViewport = document.getElementById("lyrics-viewport");
  const lyricsList = document.getElementById("lyrics-list");
  const centerpiece = document.getElementById("centerpiece");
  const cpEyebrow = document.getElementById("cp-eyebrow");
  const cpTitle = document.getElementById("cp-title");
  const cpArtist = document.getElementById("cp-artist");
  const cpNote = document.getElementById("cp-note");
  const recentCard = document.getElementById("recent-card");
  const recentList = document.getElementById("recent-list");
  const hudBottom = document.getElementById("hud-bottom");
  const timeElapsedEl = document.getElementById("time-elapsed");
  const timeTotalEl = document.getElementById("time-total");
  const progressTrack = document.getElementById("progress-track");
  const progressFill = document.getElementById("progress-fill");
  const btnPause = document.getElementById("btn-pause");
  const btnReset = document.getElementById("btn-reset");
  const btnSaveOffset = document.getElementById("btn-save-offset");
  const hudHint = document.getElementById("hud-hint");
  const btnFullscreen = document.getElementById("btn-fullscreen");
  const toastEl = document.getElementById("toast");

  // State
  let ws = null;
  let pingTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let hudQuietTimer = null;
  let toastTimer = null;

  let clockOffsetMs = 0; // server_time_ms - Date.now()
  let currentTrack = null;
  let currentTrackId = "";
  let currentLyrics = null;
  let recentListens = [];
  let viewers = 0;

  let manualOffsetMs = 0;
  let savedSourceOffsetMs = 0;
  let paused = false;
  let pausedElapsedMs = 0;
  let activeLineIndex = -1;
  let lineElements = [];
  let renderedLines = [];
  let userManualScrolledPlain = false;

  // Canvas generative aurora state
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  let width = window.innerWidth;
  let height = window.innerHeight;
  let animFrameId = null;
  let energy = 0.25;
  let phase = 0;

  let currentPalette = [
    [28, 42, 98],
    [15, 76, 117],
    [62, 34, 110],
    [14, 116, 144],
  ];
  let targetPalette = currentPalette.map((c) => c.slice());

  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function hslToRgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r = 0, g = 0, b = 0;
    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
  }

  function stationAccentHue(station) {
    if (!station) return null;
    const s = station.toLowerCase();
    if (s.includes("6 music")) return 168;
    if (s.includes("radio 2")) return 28;
    if (s.includes("radio 1")) return 330;
    if (s.includes("radio 3")) return 255;
    if (s.includes("scotland")) return 212;
    return null;
  }

  function computePaletteForTrack(track) {
    if (!track) {
      return [
        [24, 34, 78],
        [15, 58, 92],
        [44, 24, 82],
        [18, 72, 96],
      ];
    }
    const seed = hashString((track.artist_name || "") + "::" + (track.track_name || ""));
    const baseHue = seed % 360;
    const accent = stationAccentHue(track.station);
    const h1 = accent !== null ? accent : baseHue;
    const h2 = (baseHue + 42) % 360;
    const h3 = (baseHue + 165) % 360;
    const h4 = (h1 + 290) % 360;
    return [
      hslToRgb(h1, 0.72, 0.36),
      hslToRgb(h2, 0.68, 0.30),
      hslToRgb(h3, 0.64, 0.28),
      hslToRgb(h4, 0.74, 0.34),
    ];
  }

  function formatMs(ms) {
    const safe = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(safe / 60);
    const s = safe % 60;
    return m + ":" + String(s).padStart(2, "0");
  }

  function formatRelativeTime(unixSec) {
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
    if (diff < 60) return "just now";
    if (diff < 3600) return Math.floor(diff / 60) + "m ago";
    if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
    return Math.floor(diff / 86400) + "d ago";
  }

  function getSourceKey(track) {
    if (!track) return null;
    if (track.station) return "station:" + track.station;
    if (track.source) return "source:" + track.source;
    return null;
  }

  function getSourceDisplayLabel(track) {
    if (!track) return "";
    if (track.station) return track.station;
    return track.source || "this source";
  }

  function readSavedSourceOffset(sourceKey) {
    if (!sourceKey) return 0;
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + sourceKey);
      if (!raw) return 0;
      const n = Number(raw);
      return Number.isFinite(n) && Math.abs(n) <= 120000 ? Math.round(n) : 0;
    } catch {
      return 0;
    }
  }

  function writeSavedSourceOffset(sourceKey, offsetMs) {
    if (!sourceKey) return;
    try {
      if (offsetMs === 0) {
        localStorage.removeItem(STORAGE_PREFIX + sourceKey);
      } else {
        localStorage.setItem(STORAGE_PREFIX + sourceKey, String(Math.round(offsetMs)));
      }
    } catch {
      // Ignore storage failures in private browsing
    }
  }

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("visible"), 2000);
  }

  function bumpHudActivity() {
    document.body.classList.remove("hud-quiet");
    if (hudQuietTimer) clearTimeout(hudQuietTimer);
    if (currentTrack) {
      hudQuietTimer = setTimeout(() => document.body.classList.add("hud-quiet"), 4500);
    }
  }

  function getEffectiveDurationMs() {
    if (currentTrack && typeof currentTrack.duration_ms === "number" && currentTrack.duration_ms > 0) {
      return currentTrack.duration_ms;
    }
    if (currentLyrics && typeof currentLyrics.duration_ms === "number" && currentLyrics.duration_ms > 0) {
      return currentLyrics.duration_ms;
    }
    if (renderedLines.length > 0) {
      return renderedLines[renderedLines.length - 1].time_ms + 8000;
    }
    return null;
  }

  function getElapsedMs() {
    if (!currentTrack) return 0;
    if (paused) return Math.max(0, pausedElapsedMs);
    const serverNowMs = Date.now() + clockOffsetMs;
    const baseElapsed = serverNowMs - currentTrack.started_at_ms;
    return Math.max(0, baseElapsed + savedSourceOffsetMs + manualOffsetMs);
  }

  function updateSyncBadges() {
    if (!currentTrack) {
      pillSync.classList.add("hidden");
      btnReset.classList.add("hidden");
      btnSaveOffset.classList.add("hidden");
      return;
    }

    const totalExtra = savedSourceOffsetMs + manualOffsetMs;
    let label = "Live";
    if (currentTrack.sync_source === "bbc_rms") {
      label = "BBC RMS Auto-Synced";
    } else if (currentTrack.sync_source === "bbc_auto_nudge") {
      const nudgeSec = Math.round((currentTrack.sync_offset_ms || 0) / 1000);
      label = "BBC Auto-Nudge +" + nudgeSec + "s";
    }

    if (totalExtra !== 0) {
      const sec = (totalExtra / 1000).toFixed(1).replace(/\.0$/, "");
      label += " (" + (totalExtra > 0 ? "+" : "") + sec + "s)";
    }

    pillSync.textContent = label;
    pillSync.classList.remove("hidden");

    btnReset.classList.toggle("hidden", manualOffsetMs === 0 && savedSourceOffsetMs === 0);

    const srcKey = getSourceKey(currentTrack);
    if (srcKey && manualOffsetMs !== 0) {
      btnSaveOffset.textContent = "Save for " + getSourceDisplayLabel(currentTrack);
      btnSaveOffset.classList.remove("hidden");
    } else {
      btnSaveOffset.classList.add("hidden");
    }
  }

  function updateHeaderAndIdle() {
    if (!currentTrack) {
      hdrTitle.textContent = "Now Playing";
      hdrSub.textContent = "Waiting for Pano Scrobbler";
      pillSource.classList.add("hidden");
      hudBottom.classList.add("hidden");
      lyricsViewport.classList.add("hidden");
      centerpiece.classList.remove("hidden");
      cpEyebrow.textContent = "Standby · Live Feed Ready";
      cpTitle.textContent = "Nothing Playing";
      cpArtist.textContent = "Start a track on YouTube Music, TIDAL, BBC Sounds, or Sonos";
      cpNote.textContent = "Synced lyrics appear automatically the moment a scrobble arrives.";
      renderRecentListens();
      updateSyncBadges();
      return;
    }

    hdrTitle.textContent = currentTrack.track_name;
    const subParts = [currentTrack.artist_name];
    if (currentTrack.show) {
      subParts.push(currentTrack.show);
    } else if (!currentTrack.station && currentTrack.release_name) {
      subParts.push(currentTrack.release_name);
    }
    hdrSub.textContent = subParts.join(" · ");

    const sourceLabel = currentTrack.station || currentTrack.source;
    if (sourceLabel) {
      pillSource.textContent = sourceLabel;
      pillSource.classList.remove("hidden");
    } else {
      pillSource.classList.add("hidden");
    }

    hudBottom.classList.remove("hidden");
    recentCard.classList.add("hidden");
    updateSyncBadges();
  }

  function renderRecentListens() {
    recentList.textContent = "";
    if (!recentListens || recentListens.length === 0) {
      recentCard.classList.add("hidden");
      return;
    }

    for (const item of recentListens.slice(0, 5)) {
      const row = document.createElement("div");
      row.className = "recent-item";

      const main = document.createElement("div");
      main.className = "recent-item-main";

      const trackSpan = document.createElement("span");
      trackSpan.className = "recent-item-track";
      trackSpan.textContent = item.track_name;

      const sep = document.createTextNode(" — ");

      const artistSpan = document.createElement("span");
      artistSpan.className = "recent-item-artist";
      artistSpan.textContent = item.artist_name;

      main.appendChild(trackSpan);
      main.appendChild(sep);
      main.appendChild(artistSpan);

      const timeSpan = document.createElement("span");
      timeSpan.className = "recent-item-time";
      timeSpan.textContent = formatRelativeTime(item.listened_at);

      row.appendChild(main);
      row.appendChild(timeSpan);
      recentList.appendChild(row);
    }
    recentCard.classList.remove("hidden");
  }

  function createInterludeElement() {
    const el = document.createElement("div");
    el.className = "lyric-line instrumental-gap";
    for (let i = 0; i < 3; i++) {
      const dot = document.createElement("span");
      dot.className = "interlude-dot";
      el.appendChild(dot);
    }
    return el;
  }

  function buildSyncedDisplayLines(lines) {
    const out = [];
    if (lines.length > 0 && lines[0].time_ms >= 3500) {
      out.push({ time_ms: 0, text: "", isInterlude: true });
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const next = lines[i + 1];
      if (!line.text) {
        out.push({ time_ms: line.time_ms, text: "", isInterlude: true });
      } else {
        out.push({ time_ms: line.time_ms, text: line.text, isInterlude: false });
        if (next && next.text && next.time_ms - line.time_ms >= 10000) {
          out.push({ time_ms: line.time_ms + 5500, text: "", isInterlude: true });
        }
      }
    }
    return out;
  }

  function renderLyricsStage() {
    if (!currentTrack) return;

    lyricsList.textContent = "";
    lineElements = [];
    renderedLines = [];
    activeLineIndex = -1;
    userManualScrolledPlain = false;
    lyricsViewport.classList.remove("plain-mode");

    if (currentLyrics && currentLyrics.status === "synced" && currentLyrics.lines.length > 0) {
      renderedLines = buildSyncedDisplayLines(currentLyrics.lines);
      for (let i = 0; i < renderedLines.length; i++) {
        const cue = renderedLines[i];
        const el = cue.isInterlude ? createInterludeElement() : document.createElement("div");
        if (!cue.isInterlude) {
          el.className = "lyric-line";
          el.textContent = cue.text;
        }
        el.dataset.idx = String(i);
        el.addEventListener("click", () => {
          syncToTimestamp(cue.time_ms);
        });
        lyricsList.appendChild(el);
        lineElements.push(el);
      }

      centerpiece.classList.add("hidden");
      lyricsViewport.classList.remove("hidden");
      hudHint.textContent = "Click any line to sync";
      updateSyncedLyrics(true);
      return;
    }

    if (currentLyrics && currentLyrics.status === "plain" && currentLyrics.plain_lines.length > 0) {
      lyricsViewport.classList.add("plain-mode");
      for (const text of currentLyrics.plain_lines) {
        const el = document.createElement("div");
        el.className = text ? "lyric-line" : "lyric-line blank";
        el.textContent = text;
        lyricsList.appendChild(el);
      }
      lyricsViewport.scrollTop = 0;
      centerpiece.classList.add("hidden");
      lyricsViewport.classList.remove("hidden");
      hudHint.textContent = "Unsynced lyrics";
      return;
    }

    // Centerpiece mode: loading, instrumental, or not_found
    lyricsViewport.classList.add("hidden");
    centerpiece.classList.remove("hidden");
    cpTitle.textContent = currentTrack.track_name;
    cpArtist.textContent = currentTrack.artist_name;

    if (!currentLyrics) {
      cpEyebrow.textContent = "Searching LRCLIB…";
      cpNote.textContent = "Looking up time-synced lyrics";
      hudHint.textContent = "Fetching lyrics…";
    } else if (currentLyrics.status === "instrumental") {
      cpEyebrow.textContent = "Instrumental";
      cpNote.textContent = "Ambient visualizer mode";
      hudHint.textContent = "Instrumental track";
    } else {
      cpEyebrow.textContent = currentTrack.station || currentTrack.source || "Now Playing";
      cpNote.textContent = "No synced lyrics found on LRCLIB — ambient visualizer active";
      hudHint.textContent = "Ambient visualizer";
    }
  }

  function syncToTimestamp(targetMs) {
    if (!currentTrack) return;
    if (paused) {
      pausedElapsedMs = targetMs;
    } else {
      const serverNowMs = Date.now() + clockOffsetMs;
      const baseElapsed = serverNowMs - currentTrack.started_at_ms + savedSourceOffsetMs;
      manualOffsetMs = Math.round(targetMs - baseElapsed);
    }
    energy = Math.min(1.1, energy + 0.55);
    updateSyncBadges();
    updateSyncedLyrics(true);
    showToast("Synced to " + formatMs(targetMs));
  }

  function nudgeOffset(deltaMs) {
    if (!currentTrack) return;
    if (paused) {
      pausedElapsedMs = Math.max(0, pausedElapsedMs + deltaMs);
    } else {
      manualOffsetMs += deltaMs;
    }
    updateSyncBadges();
    updateSyncedLyrics(true);
    const total = savedSourceOffsetMs + manualOffsetMs;
    const sec = (total / 1000).toFixed(1).replace(/\.0$/, "");
    showToast("Sync " + (total >= 0 ? "+" : "") + sec + "s");
  }

  function updateSyncedLyrics(forceScroll) {
    if (!currentTrack) return;

    const elapsedMs = getElapsedMs();
    const durationMs = getEffectiveDurationMs();

    timeElapsedEl.textContent = formatMs(elapsedMs);
    if (durationMs && durationMs > 0) {
      timeTotalEl.textContent = formatMs(durationMs);
      const pct = Math.min(100, Math.max(0, (elapsedMs / durationMs) * 100));
      progressFill.style.width = pct.toFixed(2) + "%";
    } else {
      timeTotalEl.textContent = "--:--";
      progressFill.style.width = "0%";
    }

    // Plain lyrics gentle proportional scroll
    if (currentLyrics && currentLyrics.status === "plain" && durationMs && !userManualScrolledPlain) {
      const maxScroll = lyricsViewport.scrollHeight - lyricsViewport.clientHeight;
      if (maxScroll > 0) {
        const ratio = Math.min(1, Math.max(0, elapsedMs / durationMs));
        lyricsViewport.scrollTop = maxScroll * ratio;
      }
      return;
    }

    if (renderedLines.length === 0 || lineElements.length === 0) return;

    // Find active cue (last cue with time_ms <= elapsedMs)
    let nextActive = -1;
    for (let i = 0; i < renderedLines.length; i++) {
      if (renderedLines[i].time_ms <= elapsedMs) {
        nextActive = i;
      } else {
        break;
      }
    }
    if (nextActive === -1) nextActive = 0;

    if (nextActive !== activeLineIndex || forceScroll) {
      if (nextActive !== activeLineIndex) {
        energy = Math.min(1.2, energy + (renderedLines[nextActive].isInterlude ? 0.25 : 0.72));
      }
      activeLineIndex = nextActive;

      for (let i = 0; i < lineElements.length; i++) {
        const el = lineElements[i];
        const dist = Math.abs(i - activeLineIndex);
        el.classList.toggle("active", i === activeLineIndex);
        el.classList.toggle("past", i < activeLineIndex);
        el.classList.toggle("near", dist === 1);
        if (i !== activeLineIndex) {
          el.style.removeProperty("--line-p");
        }
      }

      const activeEl = lineElements[activeLineIndex];
      if (activeEl) {
        const targetTop =
          activeEl.offsetTop - lyricsViewport.clientHeight * 0.36 + activeEl.offsetHeight * 0.5;
        lyricsViewport.scrollTo({
          top: Math.max(0, targetTop),
          behavior: forceScroll ? "auto" : "smooth",
        });
      }
    }

    // Update subtle sweep progress across the active line
    const activeCue = renderedLines[activeLineIndex];
    const nextCue = renderedLines[activeLineIndex + 1];
    const activeEl = lineElements[activeLineIndex];
    if (activeCue && activeEl && !activeCue.isInterlude) {
      const spanEnd = nextCue
        ? nextCue.time_ms
        : durationMs && durationMs > activeCue.time_ms
          ? durationMs
          : activeCue.time_ms + 4500;
      const span = Math.max(600, spanEnd - activeCue.time_ms);
      const linePct = Math.min(100, Math.max(0, ((elapsedMs - activeCue.time_ms) / span) * 100));
      activeEl.style.setProperty("--line-p", linePct.toFixed(1) + "%");
    }
  }

  function applySnapshot(msg) {
    if (typeof msg.server_time_ms === "number") {
      clockOffsetMs = msg.server_time_ms - Date.now();
    } else if (typeof msg.server_time === "number") {
      clockOffsetMs = msg.server_time * 1000 - Date.now();
    }

    if (Array.isArray(msg.recent_listens)) {
      recentListens = msg.recent_listens;
    }
    if (typeof msg.viewers === "number") {
      viewers = msg.viewers;
      updateConnectionPill("live");
    }

    const incomingTrack = msg.is_playing && msg.now_playing ? msg.now_playing : null;
    const incomingId = incomingTrack
      ? (incomingTrack.artist_name + "::" + incomingTrack.track_name).toLowerCase()
      : "";

    const trackChanged = incomingId !== currentTrackId;
    currentTrack = incomingTrack;
    currentTrackId = incomingId;

    if (trackChanged) {
      manualOffsetMs = 0;
      paused = false;
      pausedElapsedMs = 0;
      btnPause.textContent = "Pause";
      btnPause.classList.remove("active");
      savedSourceOffsetMs = readSavedSourceOffset(getSourceKey(currentTrack));
      targetPalette = computePaletteForTrack(currentTrack);
      energy = 0.95;
      currentLyrics = msg.lyrics || null;
      updateHeaderAndIdle();
      renderLyricsStage();
      bumpHudActivity();
    } else {
      // Same track updated (e.g. show metadata resolved or RMS anchor upgraded)
      const lyricsChanged =
        Boolean(msg.lyrics) &&
        (!currentLyrics ||
          currentLyrics.status !== msg.lyrics.status ||
          currentLyrics.fetched_at !== msg.lyrics.fetched_at);
      if (lyricsChanged) {
        currentLyrics = msg.lyrics;
        renderLyricsStage();
      }
      updateHeaderAndIdle();
    }
  }

  function applyLyricsFrame(msg) {
    if (typeof msg.server_time_ms === "number") {
      clockOffsetMs = msg.server_time_ms - Date.now();
    }
    if (!currentTrack) return;
    if (typeof msg.duration_ms === "number" && msg.duration_ms > 0 && !currentTrack.duration_ms) {
      currentTrack.duration_ms = msg.duration_ms;
    }
    currentLyrics = msg.lyrics || null;
    energy = Math.min(1.1, energy + 0.45);
    renderLyricsStage();
  }

  function updateConnectionPill(state) {
    wsDot.classList.remove("live", "reconnecting");
    if (state === "live") {
      wsDot.classList.add("live");
      wsLabel.textContent = viewers > 1 ? "Live · " + viewers : "Live";
    } else if (state === "reconnecting") {
      wsDot.classList.add("reconnecting");
      wsLabel.textContent = "Reconnecting…";
    } else {
      wsLabel.textContent = "Connecting…";
    }
  }

  function connectWebSocket() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = proto + "//" + location.host + "/now-playing/ws";
    updateConnectionPill(reconnectAttempt > 0 ? "reconnecting" : "connecting");

    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.addEventListener("open", () => {
      reconnectAttempt = 0;
      updateConnectionPill("live");
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send("ping");
        }
      }, 25000);
    });

    socket.addEventListener("message", (event) => {
      if (event.data === "pong") return;
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "snapshot" || msg.type === "update") {
          applySnapshot(msg);
        } else if (msg.type === "lyrics") {
          applyLyricsFrame(msg);
        } else if (msg.type === "viewers" && typeof msg.viewers === "number") {
          viewers = msg.viewers;
          updateConnectionPill("live");
        }
      } catch {
        // Ignore malformed frames
      }
    });

    socket.addEventListener("close", () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (ws === socket) {
        ws = null;
        scheduleReconnect();
      }
    });

    socket.addEventListener("error", () => {
      socket.close();
    });
  }

  function scheduleReconnect() {
    updateConnectionPill("reconnecting");
    const baseDelay = Math.min(15000, 1000 * Math.pow(1.6, reconnectAttempt));
    const jitter = Math.random() * 500;
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(connectWebSocket, baseDelay + jitter);
  }

  // Canvas resizing & 60fps generative aurora + kinetic wave ribbons
  function resizeCanvas() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function renderFrame() {
    if (document.hidden) {
      animFrameId = null;
      return;
    }

    // Smoothly interpolate palette toward target track colors
    for (let i = 0; i < currentPalette.length; i++) {
      for (let ch = 0; ch < 3; ch++) {
        currentPalette[i][ch] += (targetPalette[i][ch] - currentPalette[i][ch]) * 0.025;
      }
    }

    const baseEnergy = currentTrack && !paused ? 0.32 : 0.12;
    energy += (baseEnergy - energy) * 0.03;
    phase += 0.0055 + energy * 0.011;

    // Clear with deep obsidian base
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#05060b";
    ctx.fillRect(0, 0, width, height);

    // Draw drifting aurora mesh orbs
    ctx.globalCompositeOperation = "screen";
    const orbDefs = [
      { cx: 0.24, cy: 0.28, rx: 0.16, ry: 0.12, fx: 0.85, fy: 0.62, r: 0.56, alpha: 0.58 },
      { cx: 0.78, cy: 0.26, rx: 0.14, ry: 0.15, fx: 0.64, fy: 0.91, r: 0.54, alpha: 0.52 },
      { cx: 0.52, cy: 0.72, rx: 0.18, ry: 0.11, fx: 0.72, fy: 0.55, r: 0.62, alpha: 0.54 },
      { cx: 0.32, cy: 0.64, rx: 0.15, ry: 0.14, fx: 1.05, fy: 0.78, r: 0.46, alpha: 0.40 },
    ];

    const minDim = Math.min(width, height);
    const maxDim = Math.max(width, height);

    for (let i = 0; i < orbDefs.length; i++) {
      const o = orbDefs[i];
      const [r, g, b] = currentPalette[i];
      const x = (o.cx + Math.sin(phase * o.fx + i * 1.7) * o.rx) * width;
      const y = (o.cy + Math.cos(phase * o.fy + i * 2.1) * o.ry) * height;
      const radius = maxDim * o.r * (0.94 + energy * 0.14);

      const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
      grad.addColorStop(0, "rgba(" + Math.round(r) + "," + Math.round(g) + "," + Math.round(b) + "," + o.alpha + ")");
      grad.addColorStop(0.55, "rgba(" + Math.round(r) + "," + Math.round(g) + "," + Math.round(b) + "," + (o.alpha * 0.34).toFixed(3) + ")");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);
    }

    // Subtle kinetic wave ribbons along lower horizon
    if (currentTrack) {
      const baseY = height * 0.87;
      for (let w = 0; w < 3; w++) {
        const [r, g, b] = currentPalette[w];
        ctx.beginPath();
        const amp = (12 + energy * 26) * (1 - w * 0.22);
        const freq = 0.0042 + w * 0.0014;
        const speed = phase * (1.8 + w * 0.55);
        for (let x = 0; x <= width; x += 18) {
          const env = Math.sin((x / width) * Math.PI);
          const y =
            baseY +
            w * 10 +
            Math.sin(x * freq + speed) * amp * env +
            Math.cos(x * freq * 1.9 - speed * 0.7) * (amp * 0.45) * env;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle =
          "rgba(" +
          Math.min(255, Math.round(r + 85)) +
          "," +
          Math.min(255, Math.round(g + 85)) +
          "," +
          Math.min(255, Math.round(b + 85)) +
          "," +
          (0.18 - w * 0.04).toFixed(3) +
          ")";
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
    }

    // Tick lyrics & progress bar
    if (currentTrack) {
      updateSyncedLyrics(false);
    }

    animFrameId = requestAnimationFrame(renderFrame);
  }

  function startAnimation() {
    if (!animFrameId && !document.hidden) {
      animFrameId = requestAnimationFrame(renderFrame);
    }
  }

  // Controls wiring
  document.getElementById("btn-nudge-m1").addEventListener("click", () => nudgeOffset(-1000));
  document.getElementById("btn-nudge-m05").addEventListener("click", () => nudgeOffset(-500));
  document.getElementById("btn-nudge-p05").addEventListener("click", () => nudgeOffset(500));
  document.getElementById("btn-nudge-p1").addEventListener("click", () => nudgeOffset(1000));

  btnPause.addEventListener("click", () => {
    if (!currentTrack) return;
    if (!paused) {
      pausedElapsedMs = getElapsedMs();
      paused = true;
      btnPause.textContent = "Resume";
      btnPause.classList.add("active");
      showToast("Sync paused");
    } else {
      const serverNowMs = Date.now() + clockOffsetMs;
      const baseElapsed = serverNowMs - currentTrack.started_at_ms + savedSourceOffsetMs;
      manualOffsetMs = Math.round(pausedElapsedMs - baseElapsed);
      paused = false;
      btnPause.textContent = "Pause";
      btnPause.classList.remove("active");
      updateSyncBadges();
      showToast("Sync resumed");
    }
  });

  btnReset.addEventListener("click", () => {
    const srcKey = getSourceKey(currentTrack);
    manualOffsetMs = 0;
    savedSourceOffsetMs = 0;
    writeSavedSourceOffset(srcKey, 0);
    if (paused) {
      paused = false;
      btnPause.textContent = "Pause";
      btnPause.classList.remove("active");
    }
    updateSyncBadges();
    updateSyncedLyrics(true);
    showToast("Sync reset to auto");
  });

  btnSaveOffset.addEventListener("click", () => {
    const srcKey = getSourceKey(currentTrack);
    if (!srcKey) return;
    savedSourceOffsetMs += manualOffsetMs;
    manualOffsetMs = 0;
    writeSavedSourceOffset(srcKey, savedSourceOffsetMs);
    updateSyncBadges();
    showToast("Saved offset for " + getSourceDisplayLabel(currentTrack));
  });

  progressTrack.addEventListener("click", (ev) => {
    const durationMs = getEffectiveDurationMs();
    if (!durationMs) return;
    const rect = progressTrack.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
    syncToTimestamp(Math.round(ratio * durationMs));
  });

  btnFullscreen.addEventListener("click", () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  document.addEventListener("fullscreenchange", () => {
    btnFullscreen.textContent = document.fullscreenElement ? "Exit" : "Fullscreen";
  });

  lyricsViewport.addEventListener(
    "wheel",
    () => {
      if (currentLyrics && currentLyrics.status === "plain") {
        userManualScrolledPlain = true;
      }
    },
    { passive: true },
  );

  window.addEventListener("mousemove", bumpHudActivity, { passive: true });
  window.addEventListener("touchstart", bumpHudActivity, { passive: true });
  window.addEventListener("resize", resizeCanvas);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      startAnimation();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send("refresh");
      }
    }
  });

  // Boot
  resizeCanvas();
  startAnimation();
  connectWebSocket();
})();
</script>
</body>
</html>`;
}
