// Live telemetry only reports bomb collisions. The chart supplies hazards that
// passed the player untouched. Keep visual-only bombs out of scoring and SFX.

export function readBombs(diff, bpm, leftHanded = false) {
  const rawBombs = diff.bombNotes ?? (diff._notes ?? []).filter((n) => n._type === 3);
  const bombs = rawBombs
    .map((n) => ({
      beat: n.b ?? n._time ?? 0,
      x: n.x ?? n._lineIndex ?? 0,
      y: n.y ?? n._lineLayer ?? 0,
    }))
    .sort((a, b) => a.beat - b.beat);
  if (!bombs.length || !(bpm > 0)) return [];

  const changes = (diff.bpmEvents ?? diff._customData?._BPMChanges ?? [])
    .map((e) => ({ beat: e.b ?? e._time ?? 0, bpm: e.m ?? e._BPM }))
    .filter((e) => e.bpm > 0)
    .sort((a, b) => a.beat - b.beat);

  let i = 0;
  let time = 0;
  let start = 0;
  let currentBpm = bpm;
  return bombs.map(({ beat, x, y }) => {
    while (i < changes.length && changes[i].beat <= beat) {
      const change = changes[i++];
      time += ((change.beat - start) * 60) / currentBpm;
      start = change.beat;
      currentBpm = change.bpm;
    }
    return {
      st: time + ((beat - start) * 60) / currentBpm,
      x: leftHanded ? 3 - x : x,
      y,
    };
  });
}

// Keep a recorded bomb collision (including its exact cut time) in place of the
// matching chart bomb; untouched bombs fly past without creating a MISS.
export function withChartBombs(notes, bombs, tolerance = 0.005) {
  if (!bombs.length) return notes;
  const hits = notes
    .filter((n) => n.et === 3 || n.c === 3)
    .sort((a, b) => a.st - b.st);
  const extra = [];

  for (const { st, x, y } of bombs) {
    let matched = false;
    let lo = 0;
    let hi = hits.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (hits[mid].st < st - tolerance) lo = mid + 1;
      else hi = mid;
    }
    for (let k = lo; k < hits.length && hits[k].st <= st + tolerance; k++) {
      const hit = hits[k];
      if (hit.x === x && hit.y === y && Math.abs(hit.st - st) <= tolerance) {
        matched = true;
        break;
      }
    }
    if (matched) continue;
    extra.push({ st, x, y, c: 3, t: st + 0.45 });
  }
  return extra.length ? notes.concat(extra) : notes;
}
