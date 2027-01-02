"use client";

import type { ReactNode } from "react";

import { elapsed, useNow } from "@/components/live/focus-now-card";
import { StatusDot } from "@/components/ui/status-dot";
import { cn } from "@/lib/utils";

export function NowGameRow({
  cover,
  platform,
  title,
  titleMeta,
  detail,
  compactMobileDetail,
  startedAt,
}: {
  cover: ReactNode;
  platform: string;
  title: string;
  titleMeta?: string | null;
  detail: string | null;
  compactMobileDetail?: boolean;
  startedAt: number | null;
}) {
  const now = useNow();
  const desktopDetail = [detail, titleMeta].filter(Boolean).join(" · ") || null;
  const compact = Boolean(compactMobileDetail && (detail || titleMeta));

  return (
    <div className="flex items-center gap-3 p-4 sm:gap-4 lg:px-5">
      <div className="relative flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-line bg-muted text-muted-foreground sm:size-16">
        {cover}
      </div>
      <div className={cn("flex min-w-0 flex-1 flex-col", compact ? "gap-0.5 sm:gap-1" : "gap-1")}>
        <div className="flex min-w-0 items-center gap-1.5">
          <StatusDot tone="live" />
          <span className="label-mono shrink-0 text-live-ink">In Game</span>
          <span className="label-mono min-w-0 truncate text-muted-foreground">· {platform}</span>
        </div>
        {titleMeta ? (
          <div className="flex min-w-0 items-baseline gap-2">
            <div className="min-w-0 truncate text-lg font-semibold leading-tight" title={title}>
              {title}
            </div>
            <span className="max-w-1/2 shrink-0 truncate text-xs leading-tight text-muted-foreground sm:hidden" title={titleMeta}>
              {titleMeta}
            </span>
          </div>
        ) : (
          <div className="truncate text-lg font-semibold leading-tight" title={title}>
            {title}
          </div>
        )}
        {desktopDetail && (
          <div
            className={cn(
              "truncate text-sm text-muted-foreground",
              compact && "leading-tight",
              !detail && titleMeta && "hidden sm:block",
            )}
            title={desktopDetail}
          >
            {detail}
            {titleMeta && (
              <span className="hidden sm:inline">
                {detail ? ` · ${titleMeta}` : titleMeta}
              </span>
            )}
          </div>
        )}
      </div>
      {startedAt != null && (
        <div
          className={cn("shrink-0 text-2xl font-medium leading-none sm:text-3xl", compactMobileDetail && "max-w-11 text-right sm:max-w-none")}
          suppressHydrationWarning
        >
          {elapsed(Math.max(0, now - startedAt))}
        </div>
      )}
    </div>
  );
}
