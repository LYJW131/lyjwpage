/* global window */
import { fetchWithTimeout } from './assets.js';

const DEFAULT_SOUND_BASE = '/beatsaber/sounds';
const sfxBytesCache = new Map();

function fetchSoundBytes(url) {
  const cached = sfxBytesCache.get(url);
  if (cached) return cached;
  const pending = Promise.resolve()
    .then(() => fetchWithTimeout(url))
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .then((buf) => {
      if (!buf && sfxBytesCache.get(url) === pending) sfxBytesCache.delete(url);
      return buf;
    })
    .catch(() => {
      if (sfxBytesCache.get(url) === pending) sfxBytesCache.delete(url);
      return null;
    });
  sfxBytesCache.set(url, pending);
  return pending;
}

export class LiveAudioEngine {
  constructor(soundBase = DEFAULT_SOUND_BASE, opts = {}) {
    this.soundBase = soundBase;
    this._loadOggDecoder = opts.loadOggDecoder ?? (() => import('@wasm-audio-decoders/ogg-vorbis'));
    this.ctx = null;
    this.masterGain = null;
    this.musicGain = null;
    this.hitBus = null;
    this.saberFilterIn = null;
    this.hitLimiter = null;

    this.musicSource = null;
    this.musicBuffer = null;
    this.playing = false;
    this.startCtxTime = 0;
    this.startOffsetSec = 0;
    this.startCount = 0;

    // Never autoplay: audio stays off until the viewer clicks Music or SFX.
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

      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = 0;
      this.musicGain.connect(this.masterGain);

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

  async decodeMusic(audioBytes) {
    if (this._disposed || !audioBytes) return null;
    const u8 =
      audioBytes instanceof Uint8Array
        ? audioBytes
        : audioBytes instanceof ArrayBuffer
          ? new Uint8Array(audioBytes)
          : ArrayBuffer.isView(audioBytes)
            ? new Uint8Array(audioBytes.buffer, audioBytes.byteOffset, audioBytes.byteLength)
            : null;
    if (!u8 || u8.byteLength === 0) return null;

    const ctx = this.ensureContext();
    if (!ctx || this._disposed) return null;

    try {
      const decoded = await ctx.decodeAudioData(u8.slice().buffer);
      if (this._disposed) return null;
      void this.ensureHitBuffersDecoded();
      return decoded;
    } catch {
      // Native decode fails on Safari/WebKit for Ogg Vorbis (.egg); fall back lazily to WASM.
      if (this._disposed || !this.ctx) return null;
      return this._decodeOggVorbisFallback(ctx, u8);
    }
  }

  async _decodeOggVorbisFallback(ctx, u8) {
    const mod = await this._loadOggDecoder();
    if (this._disposed || !this.ctx) return null;
    const OggVorbisDecoderCtor = mod?.OggVorbisDecoder ?? mod?.default;
    if (typeof OggVorbisDecoderCtor !== 'function') {
      throw new Error('OggVorbisDecoder unavailable');
    }

    const decoder = new OggVorbisDecoderCtor();
    try {
      await decoder.ready;
      if (this._disposed || !this.ctx) return null;
      const decoded = await decoder.decodeFile(u8);
      if (this._disposed || !this.ctx) return null;

      const channelData = decoded?.channelData;
      const sampleRate = decoded?.sampleRate;
      const length = decoded?.samplesDecoded ?? channelData?.[0]?.length ?? 0;
      if (!Array.isArray(channelData) || channelData.length === 0 || !(length > 0) || !(sampleRate > 0)) {
        throw new Error('Ogg Vorbis decode returned empty audio');
      }

      const audioBuffer = ctx.createBuffer(channelData.length, length, sampleRate);
      for (let ch = 0; ch < channelData.length; ch++) {
        const samples = channelData[ch];
        const slice = samples.length === length ? samples : samples.subarray(0, length);
        audioBuffer.getChannelData(ch).set(slice);
      }
      void this.ensureHitBuffersDecoded();
      return audioBuffer;
    } finally {
      try {
        decoder.free();
      } catch {}
    }
  }

  stop(fadeSec = 0.022) {
    const src = this.musicSource;
    this.musicSource = null;
    this.playing = false;
    this._scheduledNoteIds.clear();
    if (!src || !this.ctx || !this.musicGain) return;
    const now = this.ctx.currentTime;
    try {
      this.musicGain.gain.cancelScheduledValues(now);
      this.musicGain.gain.setValueAtTime(this.musicGain.gain.value, now);
      if (fadeSec > 0) {
        this.musicGain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
        src.stop(now + fadeSec + 0.012);
      } else {
        this.musicGain.gain.setValueAtTime(0.0001, now);
        src.stop();
      }
    } catch {
      try {
        src.stop();
      } catch {}
    }
  }

  startAt(songOffsetSec) {
    if (this._disposed || !this.musicBuffer || !this.ctx || !this.musicGain) return false;
    if (this.ctx.state !== 'running') return false;
    this.stop(0.012);

    // Animation keeps advancing while audio schedules ahead; advance offset by the same lead.
    const lead = Math.max(0.018, -songOffsetSec);
    const offset = songOffsetSec + lead;
    if (!Number.isFinite(offset) || offset < 0 || offset >= this.musicBuffer.duration - 0.05) return false;

    const src = this.ctx.createBufferSource();
    src.buffer = this.musicBuffer;
    src.playbackRate.value = 1.0;
    src.connect(this.musicGain);

    const now = this.ctx.currentTime;
    const startAtCtx = now + lead;
    this.musicGain.gain.cancelScheduledValues(now);
    this.musicGain.gain.setValueAtTime(0.0001, startAtCtx);
    this.musicGain.gain.linearRampToValueAtTime(0.94, startAtCtx + 0.028);
    src.start(startAtCtx, offset);

    src.onended = () => {
      if (this.musicSource === src) {
        this.musicSource = null;
        this.playing = false;
      }
    };

    this.musicSource = src;
    this.startCtxTime = startAtCtx;
    this.startOffsetSec = offset;
    this.playing = true;
    this.startCount++;
    this._scheduledNoteIds.clear();
    return true;
  }

  getSongTime() {
    if (!this.playing || !this.ctx) return this.startOffsetSec;
    return this.startOffsetSec + (this.ctx.currentTime - this.startCtxTime);
  }

  _teardownContext() {
    this.stop(0);
    this.musicBuffer = null;
    if (!this.ctx) return;
    const ctx = this.ctx;
    this.ctx = null;
    this.masterGain = null;
    this.musicGain = null;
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

  scheduleHits(playheadSec, notes, songTimeOffset = 0) {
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

      const targetCtxTime = this.playing
        ? this.startCtxTime + (n.t + songTimeOffset - this.startOffsetSec)
        : ctxNow + (n.t - playheadSec);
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
