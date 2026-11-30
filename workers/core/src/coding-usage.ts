import { AwaitingReport } from "@shared/awaiting-report";
import { encodeCodingYear } from "@shared/coding-year";
import { zonedDay } from "@shared/heatmap-window";
import { readLiveness, withPresence } from "@shared/reporter-liveness";
import { site } from "@shared/site";
import { getStorage } from "@shared/storage";
import type { CodingNowPayload, CodingUsagePayload, CodingYearPayload } from "@shared/types";
import {
  codingActivityKey,
  codingUsageKey,
  codingViewKey,
  codingYearKey,
  parseStoredActivity,
  parseStoredUsageLedgers,
  parseStoredView,
  parseStoredYear,
} from "@shared/coding-store";
import { CODING_USAGE_SOURCE_NAMES } from "@shared/coding-usage-sources";
import { buildCodingNowAgents, buildCodingUsagePayload, type StoredCodingUsage } from "@shared/coding-usage-view";


export async function getCodingUsage(now = Date.now()): Promise<CodingUsagePayload> {
  const raw = await getStorage().get(codingViewKey());
  const view = parseStoredView(raw);
  if (!view) throw new AwaitingReport("尚未收到 coding 用量");
  if (view.updatedAt == null || zonedDay(view.updatedAt, site.timezone) >= zonedDay(now, site.timezone)) {
    return view;
  }
  const batch = getStorage().batch();
  for (const name of CODING_USAGE_SOURCE_NAMES) batch.fields(codingUsageKey(name));
  const values = await batch.execute();
  const stored: StoredCodingUsage = {};
  let hasLedgers = false;
  CODING_USAGE_SOURCE_NAMES.forEach((name, index) => {
    const ledgers = parseStoredUsageLedgers(values[index]);
    if (Object.keys(ledgers).length > 0) hasLedgers = true;
    stored[name] = ledgers;
  });
  return hasLedgers ? buildCodingUsagePayload(stored, view.updatedAt, now) : view;
}

export async function getCodingNow(): Promise<CodingNowPayload> {
  const batch = getStorage().batch();
  for (const source of CODING_USAGE_SOURCE_NAMES) batch.get(codingActivityKey(source));
  const [values, liveness] = await Promise.all([batch.execute(), readLiveness()]);
  const activities = Object.fromEntries(CODING_USAGE_SOURCE_NAMES.map((source, index) => [source, parseStoredActivity(values[index])]));
  return withPresence({ agents: buildCodingNowAgents(activities) }, liveness);
}

export async function getCodingYear(): Promise<CodingYearPayload> {
  const year = parseStoredYear(await getStorage().get(codingYearKey()));
  if (!year) throw new AwaitingReport("尚未收到 coding 用量");
  return encodeCodingYear(year, Date.now());
}
