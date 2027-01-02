/* global window, requestAnimationFrame, cancelAnimationFrame, ResizeObserver */
import { preloadSceneAssets } from './assets.js';
import { LiveAudioEngine } from './audio.js';
import { LiveHud } from './hud.js';
import { createPackController } from './pack-controller.js';
import { BeatSaberRenderer } from './renderer.js';
import { LiveStreamState } from './stream.js';

export { preloadSceneAssets };

const SFX_CYCLE = ['off', 'saber', 'tick'];
const SFX_LABELS = {
  off: 'SFX: Off',
  saber: 'SFX: Saber',
  tick: 'SFX: Tick',
};

const KEY_TO_CAM = {
  1: 'third',
  2: 'behind',
  3: 'first',
  4: 'side',
  5: 'free',
};

function isEditableOrDialogTarget(target) {
  if (!target || typeof target !== 'object') return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
    return true;
  }
  if (typeof target.closest === 'function' && target.closest('[role="dialog"], dialog')) {
    return true;
  }
  return false;
}

export function mountScene(host, options) {
  const onError = typeof options?.onError === 'function' ? options.onError : () => {};
  const socketUrl = options?.socketUrl;

  if (!host || typeof host.querySelector !== 'function') {
    onError('Invalid scene container.');
    return () => {};
  }

  let disposed = false;
  let rafId = 0;
  let metaTickCounter = 0;
  let cleanMode = false;
  let assetsLoaded = false;

  const canvasHost = host.querySelector('#canvas-host') ?? host;
  const elStatusText = host.querySelector('#status-text');
  const elStreamMeta = host.querySelector('#stream-meta');
  const elCenter = host.querySelector('#center-notice');
  const elCenterText = host.querySelector('#center-text');
  const elBtnMusic = host.querySelector('#btn-music');
  const elBtnSfx = host.querySelector('#btn-sfx');
  const elBtnDebris = host.querySelector('#btn-debris');
  const elBtnClean = host.querySelector('#btn-clean');
  const camButtons = [...host.querySelectorAll('#cam-group [data-cam]')];

  function setCenterNotice(message) {
    if (!elCenter) return;
    if (!message) {
      elCenter.classList.remove('show');
      if (elCenterText) elCenterText.textContent = '';
    } else {
      if (elCenterText) elCenterText.textContent = message;
      elCenter.classList.add('show');
    }
  }

  function syncCamButtons(activeMode) {
    for (const btn of camButtons) {
      const active = btn.dataset.cam === activeMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  let sceneRenderer;
  try {
    sceneRenderer = new BeatSaberRenderer(canvasHost, host, {
      onCamChange: syncCamButtons,
      onContextLost: () => {
        setCenterNotice('WebGL context lost \u00b7 Waiting for GPU recovery...');
      },
      onContextRestored: () => {
        syncNotice();
      },
    });
  } catch (err) {
    const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
    onError(`WebGL rendering is unavailable in this browser${detail}.`);
    return () => {};
  }

  const hud = new LiveHud(host);
  const audioEngine = new LiveAudioEngine();
  let packController = null;

  function syncNotice() {
    if (disposed) return;
    if (sceneRenderer.contextLost) {
      setCenterNotice('WebGL context lost \u00b7 Waiting for GPU recovery...');
      return;
    }
    if (!assetsLoaded) {
      setCenterNotice('Loading 3D scene...');
      return;
    }
    if (!stream.session) {
      if (stream.isStreamOffline) {
        setCenterNotice('Live stream offline \u00b7 Retrying...');
      } else if (stream.wsState === 'reconnecting') {
        setCenterNotice('Connection lost \u00b7 Reconnecting...');
      } else if (stream.wsState === 'open') {
        setCenterNotice(null);
      } else {
        setCenterNotice('Connecting to live stream...');
      }
      return;
    }
    if (stream.isStreamOffline) {
      setCenterNotice('Live stream offline \u00b7 Reconnecting...');
      return;
    }
    if (stream.wsState === 'reconnecting') {
      setCenterNotice('Reconnecting to live stream...');
      return;
    }
    setCenterNotice(null);
  }

  function updateHeaderUI() {
    if (disposed) return;
    sceneRenderer.requestRedraw();
    const s = stream.session;
    const st = stream.status;

    if (elStatusText) {
      elStatusText.classList.remove('idle', 'live', 'paused', 'ended');
      if (stream.isStreamOffline) {
        elStatusText.classList.add('idle');
        elStatusText.textContent = 'OFFLINE';
      } else if (stream.wsState === 'reconnecting') {
        elStatusText.classList.add('paused');
        elStatusText.textContent = 'RECONNECTING';
      } else if (!s && stream.wsState === 'connecting') {
        elStatusText.classList.add('idle');
        elStatusText.textContent = 'Connecting';
      } else {
        elStatusText.classList.add(st);
        elStatusText.textContent =
          st === 'live' ? 'LIVE' : st === 'paused' ? 'PAUSED' : st === 'ended' ? 'ENDED' : 'Waiting for a song';
      }
    }

    const viewers = stream.stats.viewers || 1;
    const viewerLabel = `${viewers} ${viewers === 1 ? 'viewer' : 'viewers'}`;

    if (!s) {
      if (elStreamMeta) {
        if (stream.isStreamOffline) {
          elStreamMeta.textContent = 'Unable to reach live stream \u00b7 Retrying...';
        } else if (stream.wsState === 'reconnecting') {
          elStreamMeta.textContent = 'Reconnecting to live stream...';
        } else if (stream.wsState === 'open') {
          elStreamMeta.textContent = `${viewerLabel} \u00b7 Waiting for Quest`;
        } else {
          elStreamMeta.textContent = 'Connecting to live stream...';
        }
      }
      return;
    }

    if (elStreamMeta) {
      const kbps = ((stream.stats.ingestBps || 0) / 1024).toFixed(1);
      const lagMs = stream.getEffectiveLagMs();
      const lagText = stream.hasPlayhead
        ? lagMs >= 1000
          ? `${(lagMs / 1000).toFixed(2)}s`
          : `${lagMs}ms`
        : '\u2014';
      const prefix = stream.isStreamOffline
        ? 'Offline \u00b7 Retrying \u00b7 '
        : stream.wsState === 'reconnecting'
          ? 'Reconnecting \u00b7 '
          : '';
      elStreamMeta.textContent = `${prefix}Live WS \u00b7 ${lagText} lag \u00b7 ${kbps} KB/s \u00b7 ${viewerLabel}`;
    }
  }

  function syncStaticHud() {
    if (disposed || stream.frameCount > 0) return;
    const staticHud = stream.getStaticHudState();
    if (staticHud) {
      hud.render(staticHud.time, 0, staticHud.durationSec, staticHud.finalScore);
    }
  }

  const stream = new LiveStreamState({
    callbacks: {
      onError: (msg) => {
        if (!disposed) onError(msg);
      },
      onConnectionChange: () => {
        syncNotice();
        updateHeaderUI();
      },
      onSessionReset: (session, _chartData, scoreBefore) => {
        host.classList.add('in-session');
        audioEngine.resetScheduledHits();
        hud.reset(scoreBefore);
        hud.track(session.song);
        sceneRenderer.configureSessionStage(session);
        syncNotice();
        updateHeaderUI();
        void packController?.resetSession(session);
      },
      onPackReady: (session) => {
        if (!disposed) void packController?.hydrateSession(session);
      },
      onIdle: () => {
        host.classList.remove('in-session');
        audioEngine.resetScheduledHits();
        hud.reset();
        sceneRenderer.clearDynamicEntities();
        sceneRenderer.configureSessionStage(null);
        void packController?.resetSession(null);
        syncNotice();
        updateHeaderUI();
      },
      onFramesAppended: (frames, stride) => {
        hud.appendFrames(frames, stride, (fi, offset) => sceneRenderer.tipSpeedAt(frames, fi, offset));
        sceneRenderer.requestRedraw();
      },
      onEventsAppended: (chunk) => {
        hud.appendEvents(chunk);
        sceneRenderer.requestRedraw();
      },
      onNotesPatched: () => {
        hud.invalidate();
        sceneRenderer.requestRedraw();
      },
      onStateChange: (kind) => {
        if (kind === 'pause' || kind === 'end') {
          audioEngine.stop(kind === 'end' ? 0.03 : 0.025);
          audioEngine.resetScheduledHits();
        }
        sceneRenderer.requestRedraw();
      },
      onStatusUpdate: () => {
        syncNotice();
        updateHeaderUI();
        syncStaticHud();
      },
    },
  });

  // Wire bubble-phase click handlers on camera buttons so D's capture-phase
  // motion-sickness gate on [data-cam="first"] always runs before C.
  const camClickCleanups = [];
  for (const btn of camButtons) {
    const onClick = () => {
      const mode = btn.dataset.cam;
      if (mode) sceneRenderer.setCamMode(mode);
    };
    btn.addEventListener('click', onClick);
    camClickCleanups.push(() => btn.removeEventListener('click', onClick));
  }

  packController = createPackController({
    stream,
    audioEngine,
    sceneRenderer,
    hud,
    button: elBtnMusic,
  });

  let sfxRequestId = 0;
  function updateSfxButton() {
    if (!elBtnSfx) return;
    const mode = audioEngine.hitMode;
    elBtnSfx.textContent = SFX_LABELS[mode];
    elBtnSfx.classList.toggle('active', mode !== 'off');
    elBtnSfx.setAttribute('aria-pressed', String(mode !== 'off'));
    elBtnSfx.title = 'Cycle hit sound mode (Off / Saber / Tick)';
  }
  updateSfxButton();

  const onSfxClick = () => {
    const req = ++sfxRequestId;
    const next = SFX_CYCLE[(SFX_CYCLE.indexOf(audioEngine.hitMode) + 1) % SFX_CYCLE.length];
    if (next === 'off') {
      audioEngine.setHitMode('off');
      audioEngine.resetScheduledHits();
      updateSfxButton();
      return;
    }
    audioEngine.setHitMode(next);
    updateSfxButton();
    void audioEngine.unlock().then(
      () => {
        if (disposed || req !== sfxRequestId) return;
        audioEngine.setHitMode(audioEngine.hitMode);
      },
      () => {
        if (disposed || req !== sfxRequestId) return;
        audioEngine.setHitMode('off');
        updateSfxButton();
      },
    );
  };
  elBtnSfx?.addEventListener('click', onSfxClick);

  function updateDebrisButton() {
    if (!elBtnDebris) return;
    const reduced = sceneRenderer.reducedDebris;
    elBtnDebris.textContent = reduced ? 'Debris: Lite' : 'Debris: Full';
    elBtnDebris.classList.toggle('active', !reduced);
    elBtnDebris.setAttribute('aria-pressed', String(!reduced));
    elBtnDebris.title = 'Toggle full or reduced slice debris';
  }
  updateDebrisButton();

  const onDebrisClick = () => {
    sceneRenderer.reducedDebris = !sceneRenderer.reducedDebris;
    sceneRenderer.requestRedraw();
    updateDebrisButton();
  };
  elBtnDebris?.addEventListener('click', onDebrisClick);

  function toggleCleanMode() {
    cleanMode = !cleanMode;
    host.classList.toggle('clean-mode', cleanMode);
    host.classList.toggle('clean', cleanMode);
    elBtnClean?.classList.toggle('active', cleanMode);
    elBtnClean?.setAttribute('aria-pressed', String(cleanMode));
  }
  if (elBtnClean) {
    elBtnClean.title = 'Clean view (H)';
    elBtnClean.setAttribute('aria-label', 'Clean view');
    elBtnClean.setAttribute('aria-pressed', 'false');
  }
  elBtnClean?.addEventListener('click', toggleCleanMode);

  const onKeyDown = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isEditableOrDialogTarget(e.target)) return;
    if (e.key === 'h' || e.key === 'H') {
      toggleCleanMode();
      return;
    }
    const targetCam = KEY_TO_CAM[e.key];
    if (!targetCam) return;
    const btn = camButtons.find((b) => b.dataset.cam === targetCam);
    // The first-person confirmation runs during click capture.
    if (targetCam === 'first') {
      btn?.click();
      return;
    }
    if (btn) btn.click();
    else sceneRenderer.setCamMode(targetCam);
  };
  window.addEventListener('keydown', onKeyDown);

  const onResize = () => sceneRenderer.resize();
  window.addEventListener('resize', onResize);

  let resizeObserver = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => sceneRenderer.resize());
    resizeObserver.observe(canvasHost);
  }

  function tick() {
    if (disposed) return;
    rafId = requestAnimationFrame(tick);

    const { dt, jumped, still } = stream.advancePlayhead(undefined, {
      enabled: Boolean(packController?.musicEnabled),
      engine: audioEngine,
    });
    if (jumped) {
      audioEngine.resetScheduledHits();
      sceneRenderer.requestRedraw();
    }

    if (still && sceneRenderer.stillFrameReady) return;
    sceneRenderer.stillFrameReady = still;

    sceneRenderer.renderSessionFrame(stream, hud, audioEngine, dt);
    if (++metaTickCounter % 20 === 0 && stream.session) {
      updateHeaderUI();
    }
    sceneRenderer.renderPassFrame();
  }

  syncNotice();
  updateHeaderUI();
  void sceneRenderer.loadAssets().then(
    () => {
      if (disposed) return;
      assetsLoaded = true;
      syncNotice();
    },
    (err) => {
      if (disposed) return;
      const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
      onError(`Failed to load 3D scene assets${detail}.`);
    },
  );

  stream.connect(socketUrl);
  rafId = requestAnimationFrame(tick);

  return function dispose() {
    if (disposed) return;
    disposed = true;
    packController?.dispose();

    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }

    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', onResize);
    resizeObserver?.disconnect();
    resizeObserver = null;

    for (const cleanup of camClickCleanups) cleanup();
    camClickCleanups.length = 0;
    elBtnSfx?.removeEventListener('click', onSfxClick);
    elBtnDebris?.removeEventListener('click', onDebrisClick);
    elBtnClean?.removeEventListener('click', toggleCleanMode);

    stream.dispose();
    audioEngine.dispose();
    hud.dispose();
    sceneRenderer.dispose();

    host.classList.remove('in-session', 'clean-mode', 'clean');
    elCenter?.classList.remove('show');
  };
}
