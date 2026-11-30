import type { LiveEvent } from "@shared/live-events";
import { omarchyMirror } from "@shared/omarchy";
import type { PreparedOmarchyReport } from "@shared/ingest/omarchy";

import { fanout } from "../fanout";
import { prepareCodingActivity } from "./coding-activity";
import { prepareCodingBuckets } from "./coding-buckets";
import { prepareCodingUsage } from "./coding-usage";

// 前台窗口仍只存最新一份（不推、不失效缓存）；随封附带的 coding 三模块经同一状态核心落库并按常规推送/失效。
export async function commitPreparedOmarchyReport({ presence, receivedAt, modules }: PreparedOmarchyReport) {
  const writes: Array<Promise<unknown>> = [];
  const events: LiveEvent[] = [];
  const tags: string[] = [];

  const previous = await omarchyMirror.get();
  let changed = false;
  if (!previous || presence.observedAt > previous.observedAt) {
    writes.push(omarchyMirror.put(presence));
    changed = JSON.stringify(previous?.desktop ?? null) !== JSON.stringify(presence.desktop);
  }

  let codingAccepted = 0;
  if (modules?.codingUsage) {
    const landing = await prepareCodingUsage("omarchy", modules.codingUsage, receivedAt);
    writes.push(landing.commit());
    tags.push(...landing.tags);
    codingAccepted += 1;
  }
  if (modules?.codingActivity) {
    const landing = await prepareCodingActivity("omarchy", modules.codingActivity, receivedAt);
    if (landing.accepted) writes.push(landing.commit());
    if (landing.event) events.push(landing.event);
    codingAccepted += 1;
  }
  if (modules?.codingTokenBuckets) {
    const landing = await prepareCodingBuckets("omarchy", modules.codingTokenBuckets, receivedAt);
    if (landing.accepted) writes.push(landing.commit());
    codingAccepted += 1;
  }

  if (writes.length || events.length || tags.length) {
    await fanout({ writes, events, tags });
  }
  return codingAccepted > 0 ? { changed, codingAccepted } : { changed };
}
