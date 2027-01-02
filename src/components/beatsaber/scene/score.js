// Same score reducer for buffered replay/catchup history and the live HUD.
// Produces a small serializable checkpoint independent of pose frame lifetime.

export const SWING_WINDOW = 8;

export function emptyScore() {
  return {
    combo: 0,
    multiplier: 1,
    progress: 0,
    score: 0,
    maximum: 0,
    count: 0,
    good: 0,
    sum: 0,
    misses: 0,
    bad: 0,
    speeds: [[], []],
  };
}

export function scoreEvent(s, event) {
  if ('et' in event && event.et !== 3) {
    // A perfect run reaches 2x, 4x and 8x on notes 2, 6 and 14.
    const i = ++s.count;
    s.maximum += (event.maxScore ?? 115) * (i < 2 ? 1 : i < 6 ? 2 : i < 14 ? 4 : 8);
  }
  if (!('et' in event) || event.et !== 0) {
    s.combo = 0;
    s.progress = 0;
    s.multiplier = Math.max(1, s.multiplier / 2);
    if ('et' in event && event.et === 2) s.misses++;
    else s.bad++;
    return;
  }
  s.combo++;
  if (s.multiplier < 8 && ++s.progress === 2 * s.multiplier) {
    s.multiplier *= 2;
    s.progress = 0;
  }
  s.score += s.multiplier * event.sc;
  s.sum += event.sc;
  s.good++;
  // Chain links belong to the head's swing; never count them as extra swings.
  const speeds = s.speeds[event.c];
  if (speeds && event.maxScore !== 20 && Number.isFinite(event.spd) && event.spd > 0) {
    speeds.push(event.spd);
    if (speeds.length > SWING_WINDOW) speeds.shift();
  }
}

export function eventTime(e) {
  return 'et' in e ? e.t : e.time;
}

export function scoreEvents(chunk) {
  return [...(chunk.notes ?? []), ...(chunk.walls ?? [])].sort((a, b) => eventTime(a) - eventTime(b));
}

export function scoreChunk(s, chunk) {
  for (const e of scoreEvents(chunk)) scoreEvent(s, e);
  return s;
}
