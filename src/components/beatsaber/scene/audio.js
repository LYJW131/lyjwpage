/* global window */
// Web Audio hit SFX engine for live spectating (no music playback, no autoplay).
// Starts muted ('off') and creates/unlocks AudioContext only on an explicit user gesture.
// Shapes MIT BeatLeader hit samples through a Quest-calibrated airy laser-slice EQ
// + soft limiter, with procedural non-musical synthesis fallbacks (e.g. WebKit without OGG).

const DEFAULT_SOUND_BASE = '/beatsaber/sounds';
const sfxBytesCache = new Map();

function fetchSoundBytes(url) {
  const cached = sfxBytesCache.get(url);
  if (cached) return cached;
  const pending = fetch(url)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .then((buf) => {
      if (!buf) sfxBytesCache.delete(url);
      return buf;
    })
    .catch(() => {
      sfxBytesCache.delete(url);
      return null;
    });
  sfxBytesCache.set(url, pending);
  return pending;
}

export class LiveAudioEngine {
  constructor(soundBase = DEFAULT_SOUND_BASE) {
    this.soundBase = soundBase;
    this.ctx = null;
    this.masterGain = null;
    this.hitBus = null;
    this.saberFilterIn = null;
    this.hitLimiter = null;

    // Never autoplay: audio stays off until the viewer clicks the SFX toggle.
    this.hitMode = 'off'; // 'off' | 'saber' | 'tick'
    this.hitVolume = 0.24;
    this._sfxRaw = { saber: null, tick: null };
    this._sfxBuffers = { saber: null, tick: null, bad: null };
    this._sfxFetchPromise = null;
    this._sfxDecodePromise = null;
    this._disposed = false;

    this._scheduledNoteIds = new Set();
    this.hitsScheduledCount = 0;
  }

  _fetchHitSoundBytes() {
    if (this._sfxFetchPromise) return this._sfxFetchPromise;
    this._sfxFetchPromise = Promise.all([
      fetchSoundBytes(`${this.soundBase}/hit.wav`),
      fetchSoundBytes(`${this.soundBase}/tick.ogg`),
    ]).then(([saberArr, tickArr]) => {
      if (this._disposed) return;
      this._sfxRaw.saber = saberArr;
      this._sfxRaw.tick = tickArr;
    });
    return this._sfxFetchPromise;
  }

  ensureContext() {
    if (this._disposed) return null;
    if (!this.ctx) {
      const AC = typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null;
      if (!AC) return null;
      this.ctx = new AC({ latencyHint: 'interactive' });

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = 0.95;
      this.masterGain.connect(this.ctx.destination);

      // Soft broadcast limiter prevents stream stacking spikes.
      this.hitLimiter = this.ctx.createDynamicsCompressor();
      this.hitLimiter.threshold.value = -12;
      this.hitLimiter.knee.value = 14;
      this.hitLimiter.ratio.value = 6;
      this.hitLimiter.attack.value = 0.002;
      this.hitLimiter.release.value = 0.055;
      this.hitLimiter.connect(this.masterGain);

      this.hitBus = this.ctx.createGain();
      this.hitBus.gain.value = 0;
      this.hitBus.connect(this.hitLimiter);

      // Quest-style airy laser-slice EQ: removes drum boom (<980Hz), keeps crisp slice air.
      const hp = this.ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 980;
      hp.Q.value = 0.72;

      const air = this.ctx.createBiquadFilter();
      air.type = 'peaking';
      air.frequency.value = 3400;
      air.Q.value = 0.9;
      air.gain.value = 2.8;

      const lp = this.ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 10500;
      lp.Q.value = 0.7;

      hp.connect(air);
      air.connect(lp);
      lp.connect(this.hitBus);
      this.saberFilterIn = hp;
    }
    return this.ctx;
  }

  async ensureHitBuffersDecoded() {
    const ctx = this.ensureContext();
    if (!ctx || this._disposed) return;
    if (this._sfxBuffers.saber && this._sfxBuffers.tick && this._sfxBuffers.bad) return;
    if (this._sfxDecodePromise) return this._sfxDecodePromise;

    this._sfxDecodePromise = (async () => {
      await this._fetchHitSoundBytes();
      if (this._disposed) return;

      const tasks = [];
      if (this._sfxRaw.saber && !this._sfxBuffers.saber) {
        tasks.push(
          ctx
            .decodeAudioData(this._sfxRaw.saber.slice(0))
            .then((buf) => {
              if (!this._disposed) this._sfxBuffers.saber = buf;
            })
            .catch(() => {}),
        );
      }
      if (this._sfxRaw.tick && !this._sfxBuffers.tick) {
        tasks.push(
          ctx
            .decodeAudioData(this._sfxRaw.tick.slice(0))
            .then((buf) => {
              if (!this._disposed) this._sfxBuffers.tick = buf;
            })
            .catch(() => {}),
        );
      }
      await Promise.all(tasks);
      if (this._disposed) return;

      // Procedural non-musical fallbacks when asset fetch or OGG decode (Safari/WebKit) fails.
      if (!this._sfxBuffers.saber) this._sfxBuffers.saber = this._createSyntheticSaberBuffer(ctx);
      if (!this._sfxBuffers.tick) this._sfxBuffers.tick = this._createSyntheticTickBuffer(ctx);
      if (!this._sfxBuffers.bad) this._sfxBuffers.bad = this._createSoftBadCutBuffer(ctx);
    })();

    return this._sfxDecodePromise;
  }

  _createSyntheticSaberBuffer(ctx) {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 0.13);
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    let seed = 0x13579bdf;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = (seed / 0xffffffff) * 2 - 1;
      const env = Math.sin(Math.min(1, t / 0.004) * Math.PI * 0.5) * Math.exp(-t * 32);
      const chirp = Math.sin(2 * Math.PI * (2400 * Math.exp(-t * 16) + 950) * t) * 0.25;
      data[i] = (noise * 0.45 + chirp) * env * 0.7;
    }
    return buf;
  }

  _createSyntheticTickBuffer(ctx) {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 0.042);
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const env = Math.sin(Math.min(1, t / 0.0015) * Math.PI * 0.5) * Math.exp(-t * 110);
      const tone = Math.sin(2 * Math.PI * 1950 * t) * 0.6 + Math.sin(2 * Math.PI * 3900 * t) * 0.25;
      data[i] = tone * env * 0.65;
    }
    return buf;
  }

  // Gentle muted low thud for bad cuts (zero harsh clipping).
  _createSoftBadCutBuffer(ctx) {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 0.095);
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const env = Math.sin(Math.min(1, t / 0.005) * Math.PI * 0.5) * Math.exp(-t * 38);
      const freq = 145 * Math.exp(-t * 10) + 58;
      data[i] = Math.sin(2 * Math.PI * freq * t) * env * 0.36;
    }
    return buf;
  }

  async unlock() {
    const ctx = this.ensureContext();
    if (!ctx) throw new Error('Web Audio unavailable');
    if (ctx.state !== 'running') {
      try {
        await ctx.resume();
      } catch (err) {
        this._teardownContext();
        throw err;
      }
    }
    void this.ensureHitBuffersDecoded();
  }

  _teardownContext() {
    if (!this.ctx) return;
    const ctx = this.ctx;
    this.ctx = null;
    this.masterGain = null;
    this.hitBus = null;
    this.saberFilterIn = null;
    this.hitLimiter = null;
    this._sfxDecodePromise = null;
    this._sfxBuffers = { saber: null, tick: null, bad: null };
    try {
      void ctx.close();
    } catch {}
  }

  setHitMode(mode) {
    this.hitMode = mode;
    if (this.hitBus && this.ctx && !this._disposed) {
      const target = mode === 'off' ? 0 : mode === 'tick' ? 0.2 : this.hitVolume;
      this.hitBus.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
    }
  }

  resetScheduledHits() {
    this._scheduledNoteIds.clear();
  }

  scheduleHits(playheadSec, notes) {
    if (this._disposed || this.hitMode === 'off' || !this.ctx || !this.hitBus) return;
    if (this.ctx.state !== 'running') return;

    const goodBuf = this.hitMode === 'tick' ? this._sfxBuffers.tick : this._sfxBuffers.saber;
    if (!goodBuf) return;

    const windowStart = playheadSec - 0.012;
    const windowEnd = playheadSec + 0.075;
    const ctxNow = this.ctx.currentTime;

    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (n.et !== 0 && n.et !== 1) continue;
      if (n.t < windowStart) continue;
      if (n.t > windowEnd) continue;
      if (this._scheduledNoteIds.has(n.id)) continue;

      this._scheduledNoteIds.add(n.id);

      const targetCtxTime = ctxNow + (n.t - playheadSec);
      const fireAt = Math.max(ctxNow + 0.002, targetCtxTime);
      if (fireAt > ctxNow + 0.14) continue;

      const isBad = n.et === 1;
      const buf = isBad ? this._sfxBuffers.bad || goodBuf : goodBuf;

      const src = this.ctx.createBufferSource();
      src.buffer = buf;

      const jitter = (((n.id * 2654435761) >>> 0) % 1000) / 1000;
      src.playbackRate.value = isBad
        ? 0.94 + jitter * 0.06
        : this.hitMode === 'saber'
          ? 1.12 + jitter * 0.08
          : 0.98 + jitter * 0.05;

      const g = this.ctx.createGain();
      const velScale = Math.min(1.06, Math.max(0.8, 0.84 + (n.spd || 18) * 0.006));
      const baseVol = isBad ? 0.32 : this.hitMode === 'tick' ? 0.56 : 0.66;
      const peakGain = baseVol * velScale;
      g.gain.setValueAtTime(0.0001, fireAt);
      g.gain.linearRampToValueAtTime(peakGain, fireAt + 0.002);

      const dest = !isBad && this.hitMode === 'saber' && this.saberFilterIn ? this.saberFilterIn : this.hitBus;

      if (typeof this.ctx.createStereoPanner === 'function') {
        const pan = this.ctx.createStereoPanner();
        pan.pan.value = Math.max(-0.34, Math.min(0.34, ((n.x ?? 1.5) - 1.5) * 0.22));
        src.connect(g);
        g.connect(pan);
        pan.connect(dest);
      } else {
        src.connect(g);
        g.connect(dest);
      }

      if (!isBad && this.hitMode === 'saber') {
        g.gain.setValueAtTime(peakGain, fireAt + 0.016);
        g.gain.exponentialRampToValueAtTime(0.0006, fireAt + 0.135);
        src.start(fireAt, 0, 0.145);
      } else {
        src.start(fireAt);
      }
      this.hitsScheduledCount++;
    }

    if (this._scheduledNoteIds.size > 600) {
      this._scheduledNoteIds.clear();
    }
  }

  dispose() {
    this._disposed = true;
    this._scheduledNoteIds.clear();
    this._sfxRaw = { saber: null, tick: null };
    this._teardownContext();
  }
}
