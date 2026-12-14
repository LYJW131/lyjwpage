"use client";

import NumberFlow from "@/components/ui/number-flow";
import { useState, type ReactNode } from "react";

import { kiloMega } from "@/components/live/vibecoding/agent-panel";
import { ActiveBadge, FeaturedMark, ModelProviderIcon } from "@/components/live/vibecoding/marks";
import { SourceIssue } from "@/components/live/vibecoding/total-usage";
import { useAgentActive, type FirstFrameClocks } from "@/components/live/vibecoding/use-agent-active";
import { FlowDash } from "@/components/ui/flow-dash";
import { codingSourceHealth, describeCodingSources, type CodingAgentRow } from "@/lib/coding-agents";
import { formatModelName } from "@/lib/model-name";
import type { CodingUsageAgentDay, CodingUsageAgentModel } from "@shared/types";
import { cn } from "@/lib/utils";

const MODELS_SHOWN = 4;
const MODEL_BAR_COLORS = [
  "bg-signal-blue",
  "bg-signal-violet",
  "bg-signal-green",
  "bg-signal-orange",
] as const;

function formatSiteDay(date: string) {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function formatCompactTokens(value: number) {
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

function formatAxisTokens(value: number) {
  if (value >= 1e9) return `${Number((value / 1e9).toFixed(1))}B`;
  if (value >= 1e6) return `${Number((value / 1e6).toFixed(1))}M`;
  if (value >= 1e3) return `${Number((value / 1e3).toFixed(1))}K`;
  return String(Math.round(value));
}

function niceAxisMax(peak: number) {
  if (peak <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(peak));
  const scaled = peak / magnitude;
  const step = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 3 ? 3 : scaled <= 5 ? 5 : 10;
  return step * magnitude;
}

function Stat({ label, title, children }: { label: ReactNode; title?: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-1" title={title}>
      <div className="label-mono truncate text-muted-foreground">{label}</div>
      <div className="truncate text-3xl font-medium tracking-tight tabular-nums md:text-4xl">{children}</div>
    </div>
  );
}

function ModelDistribution({ models, total }: { models: readonly CodingUsageAgentModel[]; total: number }) {
  const shown = models.slice(0, MODELS_SHOWN);
  if (shown.length === 0 || total <= 0) {
    return (
      <div className="grid gap-2">
        <div className="label-mono text-muted-foreground">Models · 14d</div>
        <div className="border border-dashed border-line px-3 py-4 text-xs text-muted-foreground">
          No model breakdown in the last 14 days
        </div>
      </div>
    );
  }
  const maxTokens = Math.max(...shown.map((entry) => entry.tokens), 1);

  return (
    <div className="grid gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="label-mono text-muted-foreground">Models · 14d</span>
        <span className="label-mono text-muted-foreground">Tokens</span>
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_3rem_auto] items-center gap-x-2 gap-y-2 md:grid-cols-[minmax(0,auto)_minmax(3rem,1fr)_auto] md:gap-x-3">
        {shown.map((entry, index) => {
          const name = formatModelName(entry.model);
          const share = (entry.tokens / total) * 100;
          const fill = Math.max(2, (entry.tokens / maxTokens) * 100);
          const shareLabel = share >= 1 ? `${Math.round(share)}%` : "<1%";
          return (
            <div key={entry.model} className="col-span-3 grid grid-cols-subgrid items-center">
              <div className="flex min-w-0 items-center gap-2">
                <ModelProviderIcon model={entry.model} label={name} />
                <span className="truncate text-xs font-medium" title={entry.model}>
                  {name}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden bg-muted" aria-hidden>
                <span
                  className={cn("block h-full", MODEL_BAR_COLORS[index % MODEL_BAR_COLORS.length])}
                  style={{ width: `${fill}%` }}
                />
              </div>
              <div className="flex items-baseline justify-end gap-1 whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                <span className="text-foreground">{formatCompactTokens(entry.tokens)}</span>
                <span className="min-w-6 shrink-0 text-right">{shareLabel}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DailyBurnChart({ days, today }: { days: readonly CodingUsageAgentDay[]; today: string | null }) {
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const peak = days.reduce<CodingUsageAgentDay | null>(
    (best, day) => (best == null || day.totalTokens > best.totalTokens ? day : best),
    null,
  );
  const axisMax = niceAxisMax(peak?.totalTokens ?? 0);
  const hovered = hoveredDate ? (days.find((day) => day.date === hoveredDate) ?? null) : null;
  const readoutDay = hovered ?? (peak && peak.totalTokens > 0 ? peak : null);
  const first = days[0];
  const mid = days[Math.floor(days.length / 2)];
  const last = days.at(-1);

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="label-mono text-muted-foreground">Daily tokens · 14d</span>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {readoutDay ? (
            <>
              <span className="text-foreground">
                {readoutDay.date === today ? "Today" : formatSiteDay(readoutDay.date)}
              </span>{" "}
              · {formatCompactTokens(readoutDay.totalTokens)}
            </>
          ) : "—"}
        </span>
      </div>

      {days.length > 0 && peak && peak.totalTokens > 0 ? (
        <div className="flex min-h-36 flex-1 flex-col gap-1">
          <div className="grid min-h-28 flex-1 grid-cols-[2.5rem_minmax(0,1fr)] gap-x-1">
            <div className="relative" aria-hidden>
              {[
                { label: formatAxisTokens(axisMax), top: "0%" },
                { label: formatAxisTokens(axisMax / 2), top: "50%" },
                { label: "0", top: "100%" },
              ].map((tick) => (
                <span
                  key={tick.top}
                  className="absolute right-1 -translate-y-1/2 text-2xs leading-none tabular-nums text-muted-foreground"
                  style={{ top: tick.top }}
                >
                  {tick.label}
                </span>
              ))}
            </div>

            <div
              className="relative flex items-end gap-1 border-b border-l border-line px-1"
              onMouseLeave={() => setHoveredDate(null)}
            >
              <span aria-hidden className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-line" />
              <span aria-hidden className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-line" />

              {days.map((day) => {
                const isToday = day.date === today;
                const isActive = day.date === hoveredDate;
                const heightPercent = day.totalTokens > 0 ? (day.totalTokens / axisMax) * 100 : 0;
                const label = `${day.date === today ? "Today" : formatSiteDay(day.date)}: ${formatCompactTokens(day.totalTokens)} tokens`;
                return (
                  <button
                    key={day.date}
                    type="button"
                    aria-label={label}
                    onMouseEnter={() => setHoveredDate(day.date)}
                    onFocus={() => setHoveredDate(day.date)}
                    onBlur={() => setHoveredDate((current) => (current === day.date ? null : current))}
                    className="flex h-full min-w-0 flex-1 cursor-pointer items-end focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-live"
                  >
                    {day.totalTokens > 0 ? (
                      <span
                        className={cn(
                          "block w-full transition-opacity duration-150",
                          isActive || isToday ? "bg-signal-blue" : "bg-foreground/75",
                          hoveredDate && !isActive && "opacity-45",
                        )}
                        style={{ height: `${heightPercent}%`, minHeight: "3px" }}
                      />
                    ) : (
                      <span
                        className={cn(
                          "block h-px w-full bg-line transition-opacity duration-150",
                          isActive && "bg-signal-blue",
                        )}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-x-1" aria-hidden>
            <span />
            <div className="flex items-center justify-between text-2xs leading-none text-muted-foreground">
              <span>{first ? formatSiteDay(first.date) : ""}</span>
              <span>{mid ? formatSiteDay(mid.date) : ""}</span>
              <span className={cn(last?.date === today && "text-foreground")}>
                {last ? (last.date === today ? "Today" : formatSiteDay(last.date)) : ""}
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div className="grid min-h-36 flex-1 place-items-center border border-dashed border-line px-4 text-center text-xs text-muted-foreground">
          Daily usage appears once sessions are reported
        </div>
      )}
    </div>
  );
}

export function T3HeroPanel({
  row,
  macDeclaredOffline,
  clocks,
  today,
}: {
  row: CodingAgentRow;
  macDeclaredOffline: boolean;
  clocks: FirstFrameClocks;
  today: string | null;
}) {
  const lastDay = row.usage?.lastDay ?? null;
  const isToday = lastDay != null && today != null && lastDay.date === today;
  const { failing, notes } = codingSourceHealth(row.usage);
  const promptTokens =
    (lastDay?.inputTokens ?? 0) +
    (lastDay?.cacheCreationTokens ?? 0) +
    (lastDay?.cacheReadTokens ?? 0);
  const cacheHitRate = promptTokens
    ? ((lastDay?.cacheReadTokens ?? 0) / promptTokens) * 100
    : 0;
  const { active, sources, model } = useAgentActive(row, macDeclaredOffline, clocks);
  const displayModel = model ? formatModelName(model) : "No model";
  const recentDays = row.usage?.recentDays ?? [];
  const recentModels = row.usage?.recentModels ?? [];
  const total14d = recentDays.reduce((sum, entry) => sum + entry.totalTokens, 0);
  const activeDays14d = recentDays.filter((entry) => entry.totalTokens > 0).length;
  const peakDay = recentDays.reduce<CodingUsageAgentDay | null>(
    (best, entry) => (best == null || entry.totalTokens > best.totalTokens ? entry : best),
    null,
  );
  const tokens7d = row.usage?.recentTokens7d ?? null;
  const sessionCount = row.usage?.sessionCount ?? null;
  const avgActive = activeDays14d > 0 ? total14d / activeDays14d : 0;

  // 布局高度改了要重量 src/lib/readme-card-heights.ts#T3_HERO_PANEL_PX，README 卡按它算高度。
  return (
    <div className="grid min-w-0 gap-5 p-4 lg:p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <FeaturedMark row={row} active={active} />
          <span className="shrink-0 text-sm font-medium whitespace-nowrap">
            {row.id === "t3code" ? (
              <>
                <span className="sr-only">T3 </span>Code
              </>
            ) : (
              row.label
            )}
          </span>
          {row.id === "t3code" && (
            <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
              (Nightly)
            </span>
          )}
        </div>
        <span className="flex min-w-0 flex-col items-end gap-1">
          {active ? (
            <ActiveBadge sources={sources} />
          ) : (
            <span className="label-mono flex h-3.5 items-center text-muted-foreground">Inactive</span>
          )}
          <span
            className={cn("label-mono truncate", active ? "text-live-ink" : "text-muted-foreground")}
            title={row.usage?.models.join(" · ") || undefined}
          >
            {displayModel}
          </span>
        </span>
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-4 md:grid-cols-4 md:gap-x-4">
        <Stat
          label={
            <span title={describeCodingSources(notes) || undefined}>
              {lastDay && !isToday ? `Tokens · ${formatSiteDay(lastDay.date)}` : "Today tokens"}
              <SourceIssue failing={failing} hasValue={lastDay != null} />
            </span>
          }
        >
          {lastDay ? (
            <NumberFlow
              {...kiloMega(lastDay.totalTokens)}
              locales="en-US"
              format={{ maximumFractionDigits: 1, useGrouping: false }}
            />
          ) : (
            <FlowDash />
          )}
        </Stat>
        <Stat label="Cache hit">{lastDay ? `${cacheHitRate.toFixed(1)}%` : "—"}</Stat>
        <Stat label="7d tokens">
          {tokens7d != null ? (
            <NumberFlow
              {...kiloMega(tokens7d)}
              locales="en-US"
              format={{ maximumFractionDigits: 1, useGrouping: false }}
            />
          ) : (
            <FlowDash />
          )}
        </Stat>
        <Stat label="Sessions">
          {sessionCount != null ? <NumberFlow value={sessionCount} locales="en-US" /> : <FlowDash />}
        </Stat>
      </div>

      <div className="grid gap-6 border-t border-line pt-4 md:grid-cols-2 md:gap-8 lg:pt-5">
        <div className="flex min-w-0 flex-col justify-between gap-4">
          <div className="grid gap-1.5">
            <div className="text-lg leading-none font-semibold tracking-tight lg:text-xl">
              {total14d > 0 ? `${formatCompactTokens(total14d)} in 14 days` : "No recent usage"}
            </div>
            <div className="text-xs text-muted-foreground">
              {activeDays14d > 0 && peakDay && peakDay.totalTokens > 0
                ? `${activeDays14d} active ${activeDays14d === 1 ? "day" : "days"} · avg ${formatCompactTokens(avgActive)}/d · peak ${formatCompactTokens(peakDay.totalTokens)} on ${formatSiteDay(peakDay.date)}`
                : "Waiting for T3 Code session reports"}
            </div>
          </div>
          <ModelDistribution models={recentModels} total={total14d} />
        </div>
        <DailyBurnChart days={recentDays} today={today} />
      </div>
    </div>
  );
}
