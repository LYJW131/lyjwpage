"use client";

import { memo } from "react";
import { LogOut } from "lucide-react";
import { Link } from "react-router";

import AppImage from "@/components/app-image";

// The live HUD owns the cover after mount. The transparent pixel leaves the first paint network-free.
const EMPTY_COVER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

// Keep the HUD's live DOM values intact when the camera confirmation opens.
export const LiveStageDom = memo(function LiveStageDom() {
  return (
    <>
      <div id="canvas-host" />

      <div className="hud">
        <section id="top-left" aria-label="Current track">
          <div className="track">
            <AppImage id="cover" src={EMPTY_COVER} alt="" unoptimized />
            <div className="track-copy">
              <h1 id="song-title">Beat Saber Live</h1>
              <div id="artist" />
              <div id="map-info">
                <span id="difficulty" />
                <span id="map-meta" />
              </div>
            </div>
          </div>
          <div className="byline">
            <span id="status-text">Connecting</span>
            <div className="timeline">
              <div id="elapsed" />
            </div>
            <span id="song-clock">
              <span id="position">0:00</span>
              <span id="duration" />
            </span>
          </div>
          <div id="stream-meta" />
        </section>

        <section id="top-right" aria-label="Saber swing telemetry">
          <div className="telemetry-labels">
            <span>8-cut avg</span>
            <span>Tip accel</span>
          </div>
          <div className="hand left">
            <div className="reading">
              <b>L</b>
              <strong id="m-lspd">—</strong>
              <small>m/s</small>
            </div>
            <svg className="trace" viewBox="0 0 152 44" preserveAspectRatio="none" aria-hidden="true">
              <path className="zero" d="M0 22h152" />
              <path className="area" />
              <path className="curve" />
              <circle r="2.5" cx="150" cy="22" />
            </svg>
          </div>
          <div className="hand right">
            <div className="reading">
              <b>R</b>
              <strong id="m-rspd">—</strong>
              <small>m/s</small>
            </div>
            <svg className="trace" viewBox="0 0 152 44" preserveAspectRatio="none" aria-hidden="true">
              <path className="zero" d="M0 22h152" />
              <path className="area" />
              <path className="curve" />
              <circle r="2.5" cx="150" cy="22" />
            </svg>
          </div>
          <div id="last-cut" />
        </section>

        <section id="score-hud" className="lane" aria-label="Combo and score">
          <div className="type label">COMBO</div>
          <div id="m-combo" className="type">0</div>
          <div className="rule" />
          <div id="m-score" className="type">0</div>
          <div id="m-accuracy" className="type">—</div>
          <div id="m-grade" className="type">—</div>
        </section>

        <section id="mult-hud" className="lane" aria-label="Multiplier and misses">
          <div className="multiplier">
            <svg viewBox="0 0 100 100" aria-hidden="true">
              <circle cx="50" cy="50" r="46" />
              <circle id="m-ring" cx="50" cy="50" r="46" pathLength={100} />
            </svg>
            <div className="type factor">
              <span>×</span>
              <b id="m-mult">1</b>
            </div>
          </div>
          <div className="type label">MISSES</div>
          <div id="m-misses" className="type">0</div>
        </section>
      </div>

      <div id="alert-pill" role="status" aria-live="polite" />

      <div id="center-notice" className="surface show" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span id="center-text">Initializing 3D stage…</span>
      </div>

      <div id="dock-wrap">
        <div id="dock" className="surface">
          <div className="seg-group" id="cam-group" role="group" aria-label="Camera angle">
            <button type="button" className="pill-btn active" data-cam="third">
              Third person
            </button>
            <button type="button" className="pill-btn" data-cam="behind">
              Behind
            </button>
            <button
              type="button"
              className="pill-btn"
              data-cam="first"
              title="Scroll to adjust distance, click again to reset"
            >
              First person
            </button>
            <button type="button" className="pill-btn" data-cam="side">
              Side
            </button>
            <button type="button" className="pill-btn" data-cam="free">
              Free
            </button>
          </div>
          <span className="pill-sep" aria-hidden="true" />
          <button
            type="button"
            className="pill-btn"
            id="btn-music"
            title="Toggle track music"
            aria-pressed="false"
          >
            Music: Off
          </button>
          <button type="button" className="pill-btn" id="btn-sfx" title="Cycle hit sound mode (Off / Saber / Tick)" aria-pressed="false">
            SFX: Off
          </button>
          <button
            type="button"
            className="pill-btn active"
            id="btn-debris"
            title="Toggle full or reduced debris"
          >
            Debris: Full
          </button>
          <button
            type="button"
            className="pill-btn"
            id="btn-clean"
            title="Clean view (H)"
            aria-label="Toggle clean view"
            aria-pressed="false"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 9V4h5m8 0h5v5m0 6v5h-5M8 20H3v-5" />
              <circle cx="12" cy="12" r="2.5" />
            </svg>
          </button>
          <Link
            to="/"
            className="pill-btn bs-exit-btn"
            title="Exit to home"
            aria-label="Exit to home"
          >
            <LogOut aria-hidden="true" />
            <span>Exit</span>
          </Link>
        </div>
      </div>
    </>
  );
});
