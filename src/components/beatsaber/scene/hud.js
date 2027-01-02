import { validateCoverDataUrl } from './protocol.js';
import { SWING_WINDOW, emptyScore, eventTime, scoreEvent, scoreEvents } from './score.js';

// Translate known Quest bad-cut reason labels into English without embedding CJK literals.
const BAD_REASON_MAP = {
  '\u65b9\u5411\u9519': 'Wrong direction',
  '\u989c\u8272\u9519': 'Wrong color',
  '\u6325\u901f\u4f4e': 'Too slow',
  '\u8fc7\u65e9': 'Too early',
};

function formatBadReason(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return BAD_REASON_MAP[raw] ?? raw;
}

// Retain references to live note events so seeks and delayed post-swing patches
// replay the score ledger cleanly.
export class ScoreTimeline {
  constructor(initial = emptyScore()) {
    this.initial = initial;
    this.events = [];
    this.rewind();
  }

  rewind() {
    this.value = structuredClone(this.initial);
    this.index = 0;
    this.last = null;
    this.alert = null;
    this.time = -Infinity;
  }

  append(chunk) {
    const events = scoreEvents(chunk);
    if (!events.length) return;
    const last = this.events.at(-1);
    this.events.push(...events);
    if (last && eventTime(last) > eventTime(events[0])) {
      this.events.sort((a, b) => eventTime(a) - eventTime(b));
      this.rewind();
    }
  }

  seek(time) {
    if (time < this.time) this.rewind();
    this.time = time;
    while (this.index < this.events.length && eventTime(this.events[this.index]) <= time) {
      const e = this.events[this.index++];
      scoreEvent(this.value, e);
      if ('et' in e) this.last = e;
      if (e.et !== 0) this.alert = e;
    }
    return this.value;
  }
}

const clock = (seconds) => {
  const s = Math.floor(Math.max(0, seconds));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};

const grade = (a) =>
  a >= 1
    ? 'SSS'
    : a >= 0.9
      ? 'SS'
      : a >= 0.8
        ? 'S'
        : a >= 0.65
          ? 'A'
          : a >= 0.5
            ? 'B'
            : a >= 0.35
              ? 'C'
              : a >= 0.2
                ? 'D'
                : 'E';

const mean = (values) =>
  values.length ? (values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(1) : '\u2014';

function text(el, value) {
  if (!el) return;
  const s = String(value);
  if (el.textContent !== s) el.textContent = s;
}

export function formatBpm(bpm) {
  const num = Number(bpm);
  if (!Number.isFinite(num) || num <= 0) return '';
  const rounded = Number(num.toFixed(1));
  return rounded > 0 ? String(rounded) : '';
}

export function describeEvent(e) {
  if (!('et' in e)) return 'WALL HIT';
  if (e.et === 3) return 'BOMB';
  const hand = e.c === 0 ? 'Left' : 'Right';
  if (e.et === 2) return 'MISS \u00b7 ' + hand;
  if (e.et === 1) return ['BAD CUT', hand, formatBadReason(e.br)].filter(Boolean).join(' \u00b7 ');
  const details = e.maxScore === 20 ? 'Chain' : [e.pre, e.post, e.acc].join(' + ');
  const timing = e.td === 0 ? 'On time' : (e.td > 0 ? 'Early ' : 'Late ') + Math.abs(e.td) + ' ms';
  return (
    hand +
    '  ' +
    e.sc +
    '/' +
    (e.maxScore ?? 115) +
    '  (' +
    details +
    ') \u00b7 ' +
    timing +
    (e.finalized === false ? ' \u00b7 Settling' : '')
  );
}

// Signed rate of change of tip speed over the trailing 2 seconds of song time.
function plot(trace, samples, t, end) {
  if (!trace.curve || !trace.area || !trace.dot) return;
  const start = t - 2;
  let path = '';
  let area = '';
  let lastX;
  let lastT;
  for (let i = end; i >= 0 && samples[i].t >= start; i--) {
    const point = samples[i];
    if (point.t > t) continue;
    const x = ((point.t - start) * 75).toFixed(1);
    const y = (22 - Math.min(19, Math.max(-19, point.accel[trace.hand] / 22))).toFixed(1);
    if (lastT === undefined) {
      trace.dot.setAttribute('cx', x);
      trace.dot.setAttribute('cy', y);
    }
    // Break the trace across tracking gaps rather than fabricating a swing.
    if (lastT === undefined || lastT - point.t > 0.08) {
      if (area) area += 'L' + lastX + ' 22Z';
      path += 'M';
      area += 'M' + x + ' 22';
    } else {
      path += 'L';
    }
    path += x + ' ' + y;
    area += 'L' + x + ' ' + y;
    lastX = x;
    lastT = point.t;
  }
  trace.dot.style.opacity = path ? '1' : '0';
  trace.curve.setAttribute('d', path);
  trace.area.setAttribute('d', area ? area + 'L' + lastX + ' 22Z' : '');
}

export class LiveHud {
  constructor(host) {
    this.host = host;
    const byId = {};
    if (host?.querySelectorAll) {
      for (const el of host.querySelectorAll('.hud [id], #alert-pill')) {
        if (el.id) byId[el.id] = el;
      }
    }
    this.nodes = byId;
    this.traces = host?.querySelectorAll
      ? [...host.querySelectorAll('.trace')].map((svg, hand) => ({
          hand,
          curve: svg.querySelector('.curve'),
          area: svg.querySelector('.area'),
          dot: svg.querySelector('circle'),
        }))
      : [];
    this.nodes['top-right']?.setAttribute(
      'aria-description',
      'Average hit speed over the last ' +
        SWING_WINDOW +
        ' good swings per hand, and 2-second saber tip acceleration curve above or below zero.',
    );
    this._coverObjectUrl = null;
    this.reset();
  }

  _revokeCoverObjectUrl() {
    if (this._coverObjectUrl) {
      try {
        URL.revokeObjectURL(this._coverObjectUrl);
      } catch {}
      this._coverObjectUrl = null;
    }
  }

  reset(initial) {
    this.timeline = new ScoreTimeline(initial);
    this.samples = [];
    this.lastIndex = -1;
    this.finalScore = null;
    this.nextSpeed = -Infinity;
    this.nextPlot = -Infinity;
    this.track(null);
    this.render(0, 0, 0, null);
  }

  cover(dataUrl) {
    this._revokeCoverObjectUrl();
    const img = this.nodes.cover;
    if (!img) return;
    img.onload = null;
    img.onerror = null;
    img.style.opacity = '0';
    const safeUrl = validateCoverDataUrl(dataUrl);
    if (!safeUrl) {
      img.removeAttribute('src');
      return;
    }
    img.onload = () => {
      img.style.opacity = '1';
    };
    img.onerror = () => {
      img.removeAttribute('src');
      img.style.opacity = '0';
    };
    img.src = safeUrl;
  }

  coverBytes(rawBytes) {
    const img = this.nodes.cover;
    if (!img || !(rawBytes instanceof Uint8Array) || rawBytes.byteLength < 12) return;
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return;
    }
    let mime = null;
    if (rawBytes[0] === 0xff && rawBytes[1] === 0xd8 && rawBytes[2] === 0xff) {
      mime = 'image/jpeg';
    } else if (
      rawBytes[0] === 0x89 &&
      rawBytes[1] === 0x50 &&
      rawBytes[2] === 0x4e &&
      rawBytes[3] === 0x47 &&
      rawBytes[4] === 0x0d &&
      rawBytes[5] === 0x0a &&
      rawBytes[6] === 0x1a &&
      rawBytes[7] === 0x0a
    ) {
      mime = 'image/png';
    } else if (
      rawBytes[0] === 0x52 &&
      rawBytes[1] === 0x49 &&
      rawBytes[2] === 0x46 &&
      rawBytes[3] === 0x46 &&
      rawBytes[8] === 0x57 &&
      rawBytes[9] === 0x45 &&
      rawBytes[10] === 0x42 &&
      rawBytes[11] === 0x50
    ) {
      mime = 'image/webp';
    }
    if (!mime) return;

    this._revokeCoverObjectUrl();
    const url = URL.createObjectURL(new Blob([rawBytes], { type: mime }));
    this._coverObjectUrl = url;
    img.onload = () => {
      img.style.opacity = '1';
    };
    img.onerror = () => {
      this._revokeCoverObjectUrl();
      img.removeAttribute('src');
      img.style.opacity = '0';
    };
    img.style.opacity = '0';
    img.src = url;
  }

  track(song) {
    const n = this.nodes;
    const title = song ? song.songName || 'Unknown Track' : 'Beat Saber Live';
    const artist = song?.artist || '';
    const mapper = song?.mapper || '';
    const bpm = formatBpm(song?.bpm);
    const mode = song?.mode && song.mode !== 'Standard' ? song.mode : '';
    const diff = song?.difficulty === 'ExpertPlus' ? 'Expert+' : song?.difficulty || '';
    text(n['song-title'], title);
    if (n['song-title']) n['song-title'].title = title;
    text(n.artist, artist);
    if (n.artist) n.artist.hidden = !artist;
    text(n.difficulty, diff);
    text(
      n['map-meta'],
      [mode, bpm && bpm + ' BPM', mapper && 'by ' + mapper]
        .filter(Boolean)
        .map((v) => '\u2009 \u00b7 \u2009' + v)
        .join(''),
    );
    if (n['map-info']) {
      n['map-info'].title = n['map-info'].textContent || '';
      n['map-info'].hidden = !song;
    }
    text(n.duration, song?.durationSec ? ' / ' + clock(song.durationSec) : '');
    this.cover(song?.cover ?? null);
  }

  appendEvents(chunk) {
    this.timeline.append(chunk);
  }

  appendFrames(frames, stride, tipSpeedAt) {
    // Tip speed is a 4-frame estimate; a second 4-frame difference suppresses
    // single-frame tracking jitter.
    const samples = this.samples;
    const total = Math.floor(frames.length / stride);
    for (let i = samples.length; i < total; i++) {
      const t = frames[i * stride];
      const a = samples[i - 4];
      const dt = a ? t - a.t : 0;
      const valid = i >= 8 && dt >= 0.015 && dt < 0.1 && t - samples[i - 8].t < 0.2;
      const l = tipSpeedAt(i, 9);
      const r = tipSpeedAt(i, 16);
      samples.push({ t, l, r, accel: valid ? [(l - a.l) / dt, (r - a.r) / dt] : [0, 0] });
    }
  }

  append(chunk, frames, stride, tipSpeedAt) {
    this.appendEvents(chunk);
    this.appendFrames(frames, stride, tipSpeedAt);
  }

  invalidate() {
    this.timeline.rewind();
    this.lastIndex = -1;
  }

  render(t, fi, duration, finalScore) {
    const n = this.nodes;
    const seek = t < this.timeline.time || t - this.timeline.time > 0.5;
    const s = this.timeline.seek(t);
    if (seek || this.timeline.index !== this.lastIndex || this.finalScore !== finalScore) {
      this.finalScore = finalScore;
      this.lastIndex = this.timeline.index;
      const score = finalScore ?? s.score;
      const accuracy = s.maximum ? Math.min(1, score / s.maximum) : 0;
      text(n['m-combo'], s.combo);
      text(n['m-score'], String(score).replace(/\B(?=(\d{3})+(?!\d))/g, '\u2009'));
      text(n['m-accuracy'], s.maximum ? (accuracy * 100).toFixed(2) + '%' : '\u2014');
      text(n['m-grade'], s.maximum ? grade(accuracy) : '\u2014');
      text(n['m-mult'], s.multiplier);
      text(n['m-misses'], s.misses);
      const fill = s.multiplier === 8 ? 1 : s.progress / (2 * s.multiplier);
      if (n['m-ring']) {
        // A full-length dash still rasterizes two end caps at twelve o'clock.
        n['m-ring'].style.strokeDasharray = fill === 1 ? 'none' : '100';
        n['m-ring'].style.strokeDashoffset = String(100 * (1 - fill));
      }
      const last = this.timeline.last;
      const avg = s.good ? 'Avg ' + (s.sum / s.good).toFixed(1) : '';
      const other = s.bad ? 'Other ' + s.bad : '';
      text(n['last-cut'], [last && describeEvent(last), avg, other].filter(Boolean).join(' \u00b7 '));
    }

    const alert = this.timeline.alert;
    const pill = n['alert-pill'];
    if (pill) {
      if (alert && t - eventTime(alert) < 0.72) {
        text(pill, describeEvent(alert));
        pill.classList.add('show');
        pill.classList.toggle('bad', alert.et === 1);
        pill.classList.toggle('miss', alert.et !== 1);
      } else {
        pill.classList.remove('show', 'bad', 'miss');
      }
    }

    if (seek || t >= this.nextSpeed || (finalScore != null && this.nextSpeed !== Infinity)) {
      this.nextSpeed = finalScore == null ? t + 0.5 : Infinity;
      text(n['m-lspd'], mean(s.speeds[0]));
      text(n['m-rspd'], mean(s.speeds[1]));
    }

    if (seek || t >= this.nextPlot) {
      this.nextPlot = t + 1 / 45;
      text(n.position, clock(t));
      if (n.elapsed) {
        n.elapsed.style.transform = 'scaleX(' + (duration ? Math.min(1, t / duration) : 0) + ')';
      }
      const endIdx = Math.min(fi, this.samples.length - 1);
      for (const trace of this.traces) plot(trace, this.samples, t, endIdx);
    }
  }

  dispose() {
    this.cover(null);
    const pill = this.nodes['alert-pill'];
    if (pill) pill.classList.remove('show', 'bad', 'miss');
    this.samples = [];
  }
}
