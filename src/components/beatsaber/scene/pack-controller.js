import { defaultPackCache, normalizePackHash } from './pack-cache.js';
import { isValidPackUrl, loadMapPack } from './pack-loader.js';

export function createPackController({
  stream,
  audioEngine,
  sceneRenderer,
  hud,
  button,
  cache = defaultPackCache,
  loadPack = loadMapPack,
}) {
  let disposed = false;
  // Never autoplay: keep music off until the viewer clicks Music, then preserve the preference across tracks.
  let musicEnabled = false;
  let musicRequestId = 0;
  let musicUnlockError = false;
  let packGeneration = 0;
  let packAbortController = null;
  let packStatus = 'idle'; // 'idle' | 'waiting' | 'loading' | 'loaded' | 'decoding' | 'ready' | 'unavailable'
  let hydratedSessionId = null;
  let activePackHash = null;
  let activePackFetchKey = null;
  let pendingAudioBytes = null;
  let activeDecodePromise = null;

  function abortActivePack() {
    if (packAbortController) {
      try {
        packAbortController.abort();
      } catch {}
      packAbortController = null;
    }
    activePackFetchKey = null;
    activeDecodePromise = null;
  }

  function updateButton() {
    if (!button) return;
    if (!musicEnabled) {
      button.textContent = 'Music: Off';
      button.classList.remove('active');
      button.removeAttribute('data-unavailable');
      button.setAttribute('aria-pressed', 'false');
      button.title = musicUnlockError
        ? 'Audio unlock failed. Click to retry'
        : stream.session && packStatus === 'unavailable'
          ? 'No track audio available'
          : 'Toggle track music';
      return;
    }

    button.setAttribute('aria-pressed', 'true');
    if (!stream.session || packStatus === 'ready') {
      button.textContent = 'Music: On';
      button.classList.add('active');
      button.removeAttribute('data-unavailable');
      button.title = 'Mute track music';
      return;
    }
    if (packStatus === 'unavailable') {
      button.textContent = 'Music: On';
      button.classList.remove('active');
      button.setAttribute('data-unavailable', 'true');
      button.title = 'No track audio available';
      return;
    }
    button.textContent = 'Music: Loading';
    button.classList.add('active');
    button.removeAttribute('data-unavailable');
    button.title = 'Loading track audio...';
  }

  function ensureMusicDecoded(targetSessionId, myGen) {
    if (disposed || myGen !== packGeneration || stream.session?.sessionId !== targetSessionId) return;
    if (stream.audioReady && audioEngine.musicBuffer) {
      packStatus = 'ready';
      updateButton();
      return;
    }

    const cachedBuffer = activePackHash ? cache.getAudioBuffer(activePackHash) : null;
    if (cachedBuffer) {
      audioEngine.musicBuffer = cachedBuffer;
      stream.audioReady = true;
      packStatus = 'ready';
      updateButton();
      return;
    }

    if (!pendingAudioBytes) {
      if (hydratedSessionId === targetSessionId) {
        packStatus = 'unavailable';
        updateButton();
      }
      return;
    }

    if (activeDecodePromise) return activeDecodePromise;

    packStatus = 'decoding';
    updateButton();

    const bytesToDecode = pendingAudioBytes;
    const hashForCache = activePackHash;
    const decodeTask = audioEngine
      .decodeMusic(bytesToDecode)
      .then((decoded) => {
        if (activeDecodePromise === decodeTask) activeDecodePromise = null;
        if (disposed || myGen !== packGeneration || stream.session?.sessionId !== targetSessionId) return;
        if (decoded) {
          if (hashForCache) cache.setAudioBuffer(hashForCache, decoded);
          audioEngine.musicBuffer = decoded;
          stream.audioReady = true;
          packStatus = 'ready';
        } else {
          packStatus = 'unavailable';
        }
        updateButton();
      })
      .catch(() => {
        if (activeDecodePromise === decodeTask) activeDecodePromise = null;
        if (disposed || myGen !== packGeneration || stream.session?.sessionId !== targetSessionId) return;
        packStatus = 'unavailable';
        updateButton();
      });

    activeDecodePromise = decodeTask;
    return decodeTask;
  }

  async function hydrateSession(session) {
    if (disposed || !session) return;
    const targetSessionId = session.sessionId;
    if (hydratedSessionId === targetSessionId) return;

    const hash = normalizePackHash(session.song?.hash);
    const packUrl =
      stream.status !== 'ended' && isValidPackUrl(session.song?.packUrl) ? session.song.packUrl : null;
    if (!hash) {
      packStatus = 'unavailable';
      updateButton();
      return;
    }

    const fetchKey = `${targetSessionId}:${hash}:${packUrl ?? 'cache-only'}`;
    if (activePackFetchKey === fetchKey) return;

    abortActivePack();
    const myGen = ++packGeneration;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    packAbortController = controller;
    activePackHash = hash;
    activePackFetchKey = fetchKey;
    packStatus = packUrl ? 'loading' : 'waiting';
    updateButton();

    try {
      const packResult = await loadPack({
        hash,
        packUrl,
        difficulty: session.song?.difficulty,
        mode: session.song?.mode,
        leftHanded: Boolean(session.player?.leftHanded),
        cache,
        signal: controller?.signal,
      });

      if (disposed || myGen !== packGeneration || stream.session?.sessionId !== targetSessionId) return;
      packAbortController = null;
      activePackFetchKey = null;

      if (!packResult) {
        packStatus = packUrl ? 'unavailable' : 'waiting';
        updateButton();
        return;
      }

      hydratedSessionId = targetSessionId;
      pendingAudioBytes = packResult.audioBytes;
      stream.applyPackChartData({ ...packResult, sessionId: targetSessionId });
      sceneRenderer.applySessionPack(stream.session, packResult);
      if (!stream.session?.song?.cover && packResult.coverBytes) {
        hud.coverBytes(packResult.coverBytes);
      }

      if (packResult.audioBytes) {
        packStatus = 'loaded';
        if (musicEnabled) {
          await ensureMusicDecoded(targetSessionId, myGen);
        } else {
          updateButton();
        }
      } else {
        packStatus = 'unavailable';
        updateButton();
      }
    } catch {
      if (disposed || myGen !== packGeneration || stream.session?.sessionId !== targetSessionId) return;
      packAbortController = null;
      activePackFetchKey = null;
      packStatus = 'unavailable';
      updateButton();
    }
  }

  function resetSession(session) {
    abortActivePack();
    packGeneration++;
    hydratedSessionId = null;
    activePackHash = null;
    pendingAudioBytes = null;
    packStatus = 'idle';
    audioEngine.stop(session ? 0.02 : 0.025);
    audioEngine.musicBuffer = null;
    updateButton();
    if (session) return hydrateSession(session);
    return Promise.resolve();
  }

  function toggleMusic() {
    const req = ++musicRequestId;
    musicUnlockError = false;
    const nextEnabled = !musicEnabled;
    musicEnabled = nextEnabled;
    stream.audioWaitingForBuffer = false;
    if (!nextEnabled) {
      audioEngine.stop(0.025);
      updateButton();
      return Promise.resolve();
    }
    updateButton();
    return audioEngine.unlock().then(
      () => {
        if (disposed || req !== musicRequestId || !musicEnabled) return;
        if (stream.session) {
          return ensureMusicDecoded(stream.session.sessionId, packGeneration);
        }
        updateButton();
      },
      () => {
        if (disposed || req !== musicRequestId) return;
        musicEnabled = false;
        musicUnlockError = true;
        audioEngine.stop(0.025);
        updateButton();
      },
    );
  }

  const onClick = () => {
    void toggleMusic();
  };
  updateButton();
  button?.addEventListener('click', onClick);

  return {
    get musicEnabled() {
      return musicEnabled;
    },
    get packStatus() {
      return packStatus;
    },
    resetSession,
    hydrateSession,
    toggleMusic,
    updateButton,
    dispose() {
      disposed = true;
      abortActivePack();
      packGeneration++;
      button?.removeEventListener('click', onClick);
    },
  };
}
