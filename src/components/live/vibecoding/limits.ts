import type { CodingAgentRow } from "@/lib/coding-agents";
import type { VibeCodingLimit } from "@shared/types";
import { FABLE_WEEKLY_SHARE_PERCENT, type ClaudeResetCards } from "@shared/vibecoding-limits";

const LIMIT_WARN_PERCENT = 75;
const LIMIT_ALERT_PERCENT = 90;
const LIMIT_BAR_COLOR = "oklch(0.63 0.18 250)";
const LIMIT_WARN_COLOR = "oklch(0.72 0.16 75)";
const LIMIT_ALERT_COLOR = "oklch(0.62 0.21 25)";
export const LIMIT_OVER_PACE_COLOR = LIMIT_ALERT_COLOR;
export const LIMIT_ON_PACE_COLOR = "oklch(0.65 0.17 145)";

export function limitColor(usedPercent: number) {
  if (usedPercent >= LIMIT_ALERT_PERCENT) return LIMIT_ALERT_COLOR;
  if (usedPercent >= LIMIT_WARN_PERCENT) return LIMIT_WARN_COLOR;
  return LIMIT_BAR_COLOR;
}

function busiestLimit(limits: VibeCodingLimit[], now: number) {
  const candidates = limits.filter((limit) => !isExtraWindow(limit));
  if (candidates.length === 0) return null;
  const effective = (limit: VibeCodingLimit) =>
    now && limit.resetsAt != null && limit.resetsAt * 1000 <= now ? 0 : limit.usedPercent;
  return candidates.reduce((best, row) => (effective(row) > effective(best) ? row : best));
}

const SESSION_WINDOW_MAX_MINUTES = 1440;

const FEATURED_LIMITS: Record<
  string,
  ReadonlyArray<{ slot: FeaturedLimitSlot; title: string }>
> = {
  claude: [
    { slot: "session", title: "5-hour" },
    { slot: "weekly", title: "Weekly" },
    { slot: "fable", title: "Fable" },
  ],
  codex: [
    { slot: "session", title: "5-hour" },
    { slot: "weekly", title: "Weekly" },
  ],
};

type FeaturedLimitSlot = "session" | "weekly" | "fable";

function isNamedLimit(limit: VibeCodingLimit, name: string) {
  return `${limit.key} ${limit.label ?? ""}`.toLowerCase().includes(name);
}

function isSparkWindow(limit: VibeCodingLimit) {
  return (
    limit.key === "codex.tertiary" ||
    isNamedLimit(limit, "spark") ||
    isNamedLimit(limit, "bengalfox")
  );
}

function isExtraWindow(limit: VibeCodingLimit) {
  return isSparkWindow(limit) || limit.key.includes("weekly-scoped") || isNamedLimit(limit, "fable");
}

function isSessionWindow(limit: VibeCodingLimit) {
  return (
    limit.group === "session" ||
    (limit.windowMinutes != null && limit.windowMinutes < SESSION_WINDOW_MAX_MINUTES)
  );
}

function limitSlot(limit: VibeCodingLimit): "session" | "weekly" | null {
  if (isExtraWindow(limit)) return null;
  return isSessionWindow(limit) ? "session" : "weekly";
}

function pickSlotLimit(limits: VibeCodingLimit[], slot: FeaturedLimitSlot) {
  if (slot === "fable") {
    return limits.find((limit) => isNamedLimit(limit, "fable")) ?? null;
  }
  const matched = limits.filter((limit) => limitSlot(limit) === slot);
  if (matched.length === 0) return null;
  if (slot === "weekly") {
    return matched.find((limit) => limit.key === "weekly_all") ?? matched[0] ?? null;
  }
  return matched.find((limit) => limit.key.endsWith(".primary")) ?? matched[0] ?? null;
}

function antigravityWeeklyLimit(limits: VibeCodingLimit[]) {
  return (
    limits.find((limit) => limit.label?.trim().toLowerCase() === "gemini weekly") ??
    limits.find((limit) => isNamedLimit(limit, "gemini") && !isNamedLimit(limit, "argon") && !isSessionWindow(limit)) ??
    limits.find((limit) => limit.key === "antigravity.primary" && !isNamedLimit(limit, "argon")) ??
    null
  );
}

export function compactLimitFor(id: string, limits: VibeCodingLimit[], now: number) {
  if (id === "antigravity") {
    return antigravityWeeklyLimit(limits) ?? busiestLimit(limits, now);
  }
  return busiestLimit(limits, now);
}

export function compactLimit(row: Pick<CodingAgentRow, "id" | "limits">, now: number) {
  return compactLimitFor(row.id, row.limits, now);
}

const PINNED_COMPACT_ORDER: Readonly<Record<string, number>> = {
  antigravity: 0,
};

export function sortCompactAgents<T extends Pick<CodingAgentRow, "id" | "limits">>(rows: readonly T[]): T[] {
  return [...rows].sort((left, right) => {
    const leftPin = Object.hasOwn(PINNED_COMPACT_ORDER, left.id) ? PINNED_COMPACT_ORDER[left.id]! : Infinity;
    const rightPin = Object.hasOwn(PINNED_COMPACT_ORDER, right.id) ? PINNED_COMPACT_ORDER[right.id]! : Infinity;
    if (leftPin !== rightPin) return leftPin - rightPin;
    const leftUsed = compactLimit(left, 0)?.usedPercent ?? -1;
    const rightUsed = compactLimit(right, 0)?.usedPercent ?? -1;
    return rightUsed - leftUsed;
  });
}

type FeaturedLimitRow =
  | { kind: "limit"; key: string; title: string; limit: VibeCodingLimit; cap: WeeklyCap | null }
  | { kind: "unavailable"; key: string; title: string; reason: string };

export function featuredLimitRows(row: Pick<CodingAgentRow, "id" | "plan" | "limits" | "limitsError">): FeaturedLimitRow[] {
  const slots = Object.hasOwn(FEATURED_LIMITS, row.id) ? FEATURED_LIMITS[row.id]! : [];
  return slots.flatMap(({ slot, title }): FeaturedLimitRow[] => {
    const limit = pickSlotLimit(row.limits, slot);
    if (limit) return [{ kind: "limit", key: slot, title, limit, cap: weeklyCap(row, slot) }];
    // 别的窗口都在、唯独缺这个，就是套餐没有这档限额（如 Claude Ultra 没有 5 小时），不画；整行取不到才占位说原因。
    if (!row.limitsError && row.limits.length > 0) return [];
    return [{ kind: "unavailable", key: slot, title, reason: row.limitsError ?? "No limit reported for this window" }];
  });
}

// 登录离硬期限不到这么久才在 Plan 旁提示重登；更早挂着只是噪音。
const LOGIN_EXPIRY_NOTICE_MS = 3 * 86_400_000;

export function loginExpiryNote(expiresAt: number | null, now: number): string | null {
  if (expiresAt == null || !now) return null;
  const left = expiresAt - now;
  if (left <= 0 || left > LOGIN_EXPIRY_NOTICE_MS) return null;
  return left >= 86_400_000 ? `${Math.floor(left / 86_400_000)}d` : `${Math.max(1, Math.floor(left / 3_600_000))}h`;
}

export function isFableLimit(limit: VibeCodingLimit) {
  return isNamedLimit(limit, "fable");
}

// session 形：这条是周限额，剩下的 5 小时窗口全部用满也补不到的那段画成死区。
export type WeeklyCap =
  | { weekly: VibeCodingLimit; sharePercent: number; note: string }
  | { session: VibeCodingLimit; sharePercent: number; note: string };

// 条拉满对应周限额的百分比。Fable 是 50%；5 小时窗口按 lyjw 的经验值：Pro 与 Max 一周约 7 个窗口，Ultra 的 5 小时是 Pro 的 20 倍、周限额只有 10 倍，所以翻倍。没见过的套餐不画。
const SESSION_WEEKLY_SHARE_PERCENT: Readonly<Record<string, number>> = {
  "Pro": 100 / 7,
  "Max": 100 / 7,
  "Ultra": 200 / 7,
};
const SESSION_WINDOW_MS = 5 * 3_600_000;

const FABLE_UNAVAILABLE_NOTE = "Weekly usage is past Fable's 50% share, so the shaded part of this bar can't be used";
const SESSION_UNAVAILABLE_NOTE = "Weekly quota left is less than this window, so the shaded part of this bar can't be used";
const WEEKLY_UNAVAILABLE_NOTE = "Even maxing out every 5-hour window before the weekly reset can't reach the shaded part of this bar";

function sessionSharePercent(row: Pick<CodingAgentRow, "id" | "plan">) {
  if (row.id !== "claude" || !row.plan || !Object.hasOwn(SESSION_WEEKLY_SHARE_PERCENT, row.plan.label)) return null;
  return SESSION_WEEKLY_SHARE_PERCENT[row.plan.label]!;
}

function weeklyCap(row: Pick<CodingAgentRow, "id" | "plan" | "limits">, slot: FeaturedLimitSlot): WeeklyCap | null {
  if (slot === "weekly") {
    const sharePercent = sessionSharePercent(row);
    const session = pickSlotLimit(row.limits, "session");
    return sharePercent != null && session ? { session, sharePercent, note: WEEKLY_UNAVAILABLE_NOTE } : null;
  }
  const sharePercent =
    slot === "fable" ? FABLE_WEEKLY_SHARE_PERCENT
    : slot === "session" ? sessionSharePercent(row)
    : null;
  if (sharePercent == null) return null;
  const weekly = weeklyLimit(row);
  if (!weekly) return null;
  return { weekly, sharePercent, note: slot === "fable" ? FABLE_UNAVAILABLE_NOTE : SESSION_UNAVAILABLE_NOTE };
}

type CapInput =
  | Pick<Extract<WeeklyCap, { weekly: unknown }>, "weekly" | "sharePercent">
  | Pick<Extract<WeeklyCap, { session: unknown }>, "session" | "sharePercent">;

// 这条的用量也计入周限额。周限额剩下的折成条宽后不够这条自己剩下的，差出的右端这一段在这条重置前用不到；返回它占条宽的比例。周限额先于这条重置时，新一周的额度还能用上，不算死区。
export function unavailableShare(cap: CapInput | null, limit: Pick<VibeCodingLimit, "resetsAt">, usedPercent: number, now: number) {
  if (!cap) return 0;
  if ("session" in cap) return weeklyUnreachableShare(cap.session, cap.sharePercent, limit, usedPercent, now);
  const { weekly, sharePercent } = cap;
  const expired = weekly.resetsAt != null && weekly.resetsAt * 1000 <= now;
  if (!expired && weekly.resetsAt != null && limit.resetsAt != null && weekly.resetsAt < limit.resetsAt) return 0;
  const weeklyLeft = 100 - (expired ? 0 : weekly.usedPercent);
  const left = 100 - usedPercent;
  const reachable = (weeklyLeft * 100) / sharePercent;
  return Math.min(1, Math.max(0, (left - reachable) / 100));
}

// 乐观估计：当前窗口剩下的，加上它重置后到周重置前每个新窗口（最后一个哪怕只剩几分钟也算满）都用满。
function weeklyUnreachableShare(session: VibeCodingLimit, sharePercent: number, weekly: Pick<VibeCodingLimit, "resetsAt">, weeklyUsedPercent: number, now: number) {
  if (weekly.resetsAt == null) return 0;
  const weeklyResetMs = weekly.resetsAt * 1000;
  if (weeklyResetMs <= now) return 0;
  const sessionLive = session.resetsAt != null && session.resetsAt * 1000 > now;
  const sessionLeft = sessionLive ? 100 - session.usedPercent : 100;
  const windowMs = session.windowMinutes != null && session.windowMinutes > 0 ? session.windowMinutes * 60_000 : SESSION_WINDOW_MS;
  const nextWindowAt = sessionLive ? session.resetsAt! * 1000 : now + windowMs;
  const laterWindows = nextWindowAt < weeklyResetMs ? Math.ceil((weeklyResetMs - nextWindowAt) / windowMs) : 0;
  const reachable = ((sessionLeft + laterWindows * 100) * sharePercent) / 100;
  return Math.min(1, Math.max(0, (100 - weeklyUsedPercent - reachable) / 100));
}

export function hasFeaturedLimits(id: string) {
  return Object.hasOwn(FEATURED_LIMITS, id);
}

export function weeklyLimit(row: Pick<CodingAgentRow, "limits">) {
  return pickSlotLimit(row.limits, "weekly");
}

const WEEK_MS = 7 * 86_400_000;
// setTimeout 超过 2^31-1 会立即触发，且调用处还要加等待余量。
const MAX_TIMEOUT_MS = 24 * 86_400_000;

type ResetDisplay =
  | { kind: "relative"; hours: number; minutes: number }
  | { kind: "absolute"; text: string };

// timeZone 缺省按看的人本地时区；出图时没有看的人，按站点时区。
export function formatReset(resetsAt: number | null, referenceTime: number, timeZone?: string): ResetDisplay | null {
  if (resetsAt == null) return null;
  const remain = resetsAt * 1000 - referenceTime;
  if (remain <= 0) return null;
  if (remain >= 86_400_000) {
    const at = new Date(Math.round(resetsAt / 60) * 60_000);
    if (remain >= WEEK_MS) {
      return {
        kind: "absolute",
        text: `Resets ${at.toLocaleString("en-US", { month: "short", day: "numeric", timeZone })}`,
      };
    }
    const weekday = at.toLocaleString("en-US", { weekday: "short", timeZone });
    const clock = at.toLocaleString("en-US", { hour: "numeric", minute: "2-digit", timeZone });
    return { kind: "absolute", text: `Resets ${weekday} ${clock}` };
  }
  const totalMinutes = Math.floor(remain / 60_000);
  return {
    kind: "relative",
    hours: Math.floor(totalMinutes / 60),
    minutes: totalMinutes % 60,
  };
}

export function nextTickDelay(remain: number) {
  if (remain > WEEK_MS) return Math.min(remain - WEEK_MS, MAX_TIMEOUT_MS);
  if (remain > 86_400_000) return remain - 86_400_000;
  if (remain <= 60_000) return Math.max(0, remain);
  return remain % 60_000 || 60_000;
}

type CompactResetDisplay =
  | { kind: "relative"; hours: number; minutes: number }
  | { kind: "days"; days: number; hours: number };

export function formatCompactReset(
  resetsAt: number | null,
  referenceTime: number,
): CompactResetDisplay | null {
  if (resetsAt == null) return null;
  const remain = resetsAt * 1000 - referenceTime;
  if (remain <= 0) return null;
  if (remain >= 86_400_000) {
    return {
      kind: "days",
      days: Math.floor(remain / 86_400_000),
      hours: Math.floor((remain % 86_400_000) / 3_600_000),
    };
  }
  const totalMinutes = Math.floor(remain / 60_000);
  return {
    kind: "relative",
    hours: Math.floor(totalMinutes / 60),
    minutes: totalMinutes % 60,
  };
}

// 倒计时可能几天不醒，配速指示器必须独立排期。
export function paceTickInterval(windowMs: number) {
  return Math.min(Math.max(windowMs / 500, 60_000), 10 * 60_000);
}

// 分组名不是窗口时长，不能从 weekly 推断起点。
export function limitPace(limit: VibeCodingLimit, now: number): number | null {
  if (!now || limit.windowMinutes == null || limit.resetsAt == null) return null;
  const windowMs = limit.windowMinutes * 60_000;
  if (windowMs <= 0) return null;
  const remain = limit.resetsAt * 1000 - now;
  if (remain <= 0) return 0;
  return Math.min(1, Math.max(0, 1 - remain / windowMs));
}

export function nextCompactTickDelay(remain: number) {
  if (remain > 86_400_000) return remain % 3_600_000 || 3_600_000;
  if (remain <= 60_000) return Math.max(0, remain);
  return remain % 60_000 || 60_000;
}

export const LIMITS_SILENT = "Limits reporter is silent";

export type ResetCardKind = keyof ClaudeResetCards;

export function usableCardKinds(limits: VibeCodingLimit[], cards: ClaudeResetCards | null | undefined): ResetCardKind[] {
  if (!cards) return [];
  return (["fable", "standard"] as const).filter((kind) => cards[kind] > 0 && (kind !== "fable" || limits.some(isFableLimit)));
}
