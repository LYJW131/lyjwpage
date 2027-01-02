// Live judgments supply cut times and outcomes. Intermediate links may repeat
// the head's grid cell in telemetry, so curved link positions come from the chart.

export const gridX = (col) => (col - 1.5) * 0.6;
export const gridY = (row) => 0.72 + row * 0.48;

const DIAG = Math.SQRT1_2;
export const DIR_VEC = [
  [0, 1],
  [0, -1],
  [-1, 0],
  [1, 0],
  [-DIAG, DIAG],
  [DIAG, DIAG],
  [-DIAG, -DIAG],
  [DIAG, -DIAG],
  [0, 0],
];

function segment(chain, fraction) {
  const x = gridX(chain.x);
  const y = gridY(chain.y);
  const dx = gridX(chain.tx) - x;
  const dy = gridY(chain.ty) - y;
  const [vx, vy] = DIR_VEC[chain.d] ?? [0, -1];
  const distance = Math.hypot(dx, dy);
  const ax = vx * distance;
  const ay = vy * distance;
  const u = fraction * (chain.s ?? 1);
  // Quadratic from the arrow towards the tail, with the control point half a
  // chord along the cut direction. Squish affects spacing, not timing.
  const tx = ax * (1 - 2 * u) + 2 * u * dx;
  const ty = ay * (1 - 2 * u) + 2 * u * dy;
  return {
    link: fraction > 0,
    x: x + ax * u * (1 - u) + dx * u * u,
    y: y + ay * u * (1 - u) + dy * u * u,
    angle: tx || ty ? Math.atan2(tx, -ty) : Math.atan2(vx, -vy),
  };
}

// Compile when judgments or chart change, never per animation frame. Keep
// original note object references so late score patches update them in place.
export function buildChainLayout(notes, chains, bpm, options = {}) {
  const parts = new Map();
  const extra = [];
  const includeUnjudged = Boolean(options.includeUnjudged);
  const beatToTime = options.beatToTime ?? ((b) => (b * 60) / bpm);

  // maxScore === 115 explicitly identifies an ordinary cube. Older v2 streams
  // without maxScore still pair via chart timing and grid coordinates.
  const timed = notes.filter((n) => n.maxScore !== 115 && n.et !== 3 && n.c !== 3).sort((a, b) => a.st - b.st);
  if (!timed.length && (!includeUnjudged || !chains.length)) return { parts, notes };

  for (const ch of chains) {
    if (!Number.isInteger(ch.sc) || ch.sc < 2) continue;
    const head = beatToTime(ch.b);
    const tail = beatToTime(ch.tb);
    const span = tail - head;
    const step = span / (ch.sc - 1);
    // Stream timestamps can be rounded to 0.1 ms while dense slices are ~2.4 ms apart.
    const tolerance = Math.min(0.0025, Math.abs(step) * 0.45) || 0.0005;

    let i = 0;
    let hi = timed.length;
    while (i < hi) {
      const m = (i + hi) >>> 1;
      if (timed[m].st < head - tolerance) i = m + 1;
      else hi = m;
    }

    let hasHead = false;
    for (let j = 0; j < ch.sc; j++) {
      const frac = j / (ch.sc - 1);
      const st = beatToTime(ch.b + (ch.tb - ch.b) * frac);
      let match;
      for (let k = i; k < timed.length && timed[k].st <= st + tolerance; k++) {
        const n = timed[k];
        if (parts.has(n) || n.c !== ch.c || Math.abs(n.st - st) > tolerance) continue;
        if (n.maxScore != null && n.maxScore !== (j ? 20 : 85)) continue;
        if (!j && (n.x !== ch.x || n.y !== ch.y || n.d !== ch.d)) continue;
        if (j && n.d !== 8) continue;
        if (
          j &&
          n.maxScore == null &&
          !(n.x === ch.x && n.y === ch.y) &&
          !(n.x === ch.tx && n.y === ch.ty)
        ) {
          continue;
        }
        if (!match || Math.abs(n.st - st) < Math.abs(match.st - st)) match = n;
      }
      if (!j) hasHead = Boolean(match);
      if (!match && !hasHead && !includeUnjudged) continue;
      if (!match) {
        // Visual-only lookahead slot: no et, never triggers score, effects or audio.
        match = {
          st,
          t: includeUnjudged ? st + 0.25 : st,
          x: j ? ch.tx : ch.x,
          y: j ? ch.ty : ch.y,
          c: ch.c,
          d: j ? 8 : ch.d,
        };
        extra.push(match);
      }
      parts.set(match, segment(ch, frac));
    }
  }

  // Without chart data, infer chain path from typed head (85) and link (20) events.
  for (const c of [0, 1]) {
    const hand = timed.filter((n) => n.c === c);
    for (let i = 0; i < hand.length; i++) {
      const head = hand[i];
      if (parts.has(head)) continue;
      if (head.maxScore === 20) {
        parts.set(head, null);
        continue;
      }
      if (head.maxScore !== 85) continue;
      let end = i;
      while (hand[end + 1]?.maxScore === 20 && !parts.has(hand[end + 1])) end++;
      const tail = hand[end];
      const ch = { ...head, tx: tail.x, ty: tail.y, s: 1 };
      for (let j = i; j <= end; j++) {
        parts.set(hand[j], segment(ch, (j - i) / Math.max(1, end - i)));
      }
      i = end;
    }
  }

  return { parts, notes: extra.length ? notes.concat(extra) : notes };
}
