export const ADAPTIVE_STABLE_DECAY_DELAY_SEC = 20;
export const ADAPTIVE_DECAY_RATE_SEC_PER_SEC = 0.025;

export function audioResumeMarginSec(targetLagSec) {
  return Math.min(1.8, Math.max(0.24, targetLagSec * 0.75));
}

function maybeRelaxAdaptiveLag(state, nowMs, dt) {
  if (
    typeof state.baseTargetLagSec !== 'number' ||
    state.targetLagSec <= state.baseTargetLagSec ||
    state.audioWaitingForBuffer
  ) {
    return;
  }
  const stableSec =
    state.lastUnderrunWallMs > 0 ? (nowMs - state.lastUnderrunWallMs) / 1000 : ADAPTIVE_STABLE_DECAY_DELAY_SEC;
  if (stableSec >= ADAPTIVE_STABLE_DECAY_DELAY_SEC) {
    state.targetLagSec = Math.max(
      state.baseTargetLagSec,
      state.targetLagSec - dt * ADAPTIVE_DECAY_RATE_SEC_PER_SEC,
    );
  }
}

export function advanceStreamPlayhead(state, nowMs, audioSync) {
  const dt = Math.min(0.1, Math.max(0, (nowMs - state.lastWallMs) / 1000));
  state.lastWallMs = nowMs;
  const engine = audioSync?.engine ?? null;

  if (!state.hasPlayhead && state.frameCount > 0) {
    state._maybeStartPlayhead();
  }

  if (!state.hasPlayhead) {
    return { dt, jumped: false, still: false };
  }

  if (state.status === 'paused') {
    if (engine?.playing) engine.stop(0.025);
    return { dt, jumped: false, still: true };
  }

  if (state.status === 'ended') {
    if (engine?.playing) engine.stop(0.03);
    if (!state.endedSettled && state.playhead < state.latestSongTime - 0.015) {
      state.playhead = Math.min(state.latestSongTime, state.playhead + dt);
      if (state.playhead >= state.latestSongTime - 0.015) {
        state.playhead = state.latestSongTime;
        state.endedSettled = true;
      }
      return { dt, jumped: false, still: false };
    }
    state.endedSettled = true;
    return { dt, jumped: false, still: true };
  }

  if (state.status === 'live') {
    const firstT = state.frames[0] || 0;
    const maxSafeT = Math.max(firstT, state.latestSongTime - 0.04);
    const estLiveEdge = state.getEstimatedLiveEdge(nowMs);
    const targetT = Math.max(firstT, estLiveEdge - state.targetLagSec);
    const wantAudio = Boolean(audioSync?.enabled && engine && state.audioReady);

    if (state.audioWaitingForBuffer) {
      if (!wantAudio) {
        state.audioWaitingForBuffer = false;
      } else {
        state._maybeClearAudioBufferWait();
        if (state.audioWaitingForBuffer) {
          if (engine.playing) engine.stop(0.025);
          return { dt, jumped: false, still: true };
        }
      }
    }

    let next = state.playhead + dt;
    let resynced = false;
    const preDrift = targetT - state.playhead;

    if (wantAudio && !engine.playing && preDrift > 1.8) {
      state.playhead = Math.min(maxSafeT, targetT);
      next = state.playhead;
      resynced = true;
    }

    // Only the frame loop starts or hands off playback so button clicks, late decodes,
    // resumes, or incoming chunks never rewind the picture or double-start audio.
    if (wantAudio && !engine.playing && next < maxSafeT) {
      engine.startAt(next + state.songTimeOffset);
    }

    if (engine?.playing) {
      if (!audioSync?.enabled) {
        engine.stop(0.025);
      } else if (targetT - state.playhead > 2.5) {
        state.playhead = Math.min(maxSafeT, targetT);
        engine.stop(0);
        if (state.playhead < maxSafeT) {
          engine.startAt(state.playhead + state.songTimeOffset);
        }
        return { dt, jumped: true, still: false };
      } else {
        const audioT = engine.getSongTime() - state.songTimeOffset;
        const error = audioT - next;
        const maxAdjust = dt * 0.1;
        const syncedRaw =
          error > 0.25
            ? audioT
            : next + Math.max(-maxAdjust, Math.min(maxAdjust, error * 0.15));
        const monotonic = Math.max(state.playhead, syncedRaw);
        state.playhead = Math.min(maxSafeT, monotonic);
        if (audioT >= maxSafeT) {
          state.recordBufferUnderrun?.(nowMs);
          state.audioWaitingForBuffer = true;
          engine.stop(0.025);
        } else {
          maybeRelaxAdaptiveLag(state, nowMs, dt);
        }
        return { dt, jumped: resynced || error > 0.25, still: false };
      }
    }

    const drift = targetT - state.playhead;

    if (Math.abs(drift) > 1.8) {
      state.playhead = Math.min(maxSafeT, targetT);
      return { dt, jumped: true, still: false };
    }

    const rate = drift > 0.14 ? 1.025 : drift < -0.14 ? 0.975 : 1.0;
    const intendedNext = state.playhead + dt * rate;
    if (dt > 0 && state.frameCount >= 2 && intendedNext > maxSafeT + 0.005) {
      state.playhead = maxSafeT;
      state.recordBufferUnderrun?.(nowMs);
      return { dt, jumped: false, still: state.playhead === maxSafeT };
    }
    state.playhead = Math.min(maxSafeT, intendedNext);
    maybeRelaxAdaptiveLag(state, nowMs, dt);
    return { dt, jumped: false, still: false };
  }

  return { dt, jumped: false, still: false };
}
