"use client";

import { ArrowLeft, TriangleAlert } from "lucide-react";
import { Link } from "react-router";

import { HomeLink } from "@/components/home-link";
import { ThemeToggle } from "@/components/theme-toggle";
import { Card } from "@/components/ui/card";
import { useMounted } from "@/hooks/use-mounted-at";

export function EntryWarning({ onContinue }: { onContinue: () => void }) {
  const mounted = useMounted();
  return (
    <div className="relative z-10 flex min-h-dvh flex-col dark:bg-background">
      <header className="border-b border-line bg-background">
        <div className="mx-auto flex min-h-14 w-[calc(100%-2rem)] max-w-5xl items-center justify-between gap-3 py-2">
          <HomeLink />
          <ThemeToggle />
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center py-4 sm:py-8">
        <Card
          label="BEAT SABER LIVE"
          action="EXPERIMENTAL"
          className="mx-auto w-[calc(100%-2rem)] max-w-lg"
        >
          <div className="flex flex-col gap-4 p-4 lg:gap-5 lg:p-5">
            <div className="flex items-start gap-3">
              <TriangleAlert
                className="size-5 shrink-0 translate-y-0.5 text-signal-red"
                aria-hidden="true"
              />
              <h1 className="text-lg font-semibold tracking-tight text-balance text-foreground lg:text-xl">
                Photosensitive Epilepsy Warning
              </h1>
            </div>

            <div className="flex flex-col gap-3 border-t border-line pt-4 text-sm leading-relaxed text-foreground">
              <p>
                Flashing lights and rapid patterns may trigger seizures, even if you’ve never had
                one before. If you’re sensitive to flashing lights, avoid watching.
              </p>
              <p>
                Fast camera movement can cause dizziness or nausea. Stop watching if you feel
                unwell.
              </p>
              <p className="text-xs text-muted-foreground">You’ll start in third person.</p>
            </div>

            <div className="flex flex-col-reverse gap-3 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-between">
              <Link
                to="/"
                className="inline-flex min-h-11 items-center justify-center gap-2 border border-line-strong bg-surface px-4 py-2 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground sm:min-h-9"
              >
                <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Return to home</span>
              </Link>

              <button
                type="button"
                disabled={!mounted}
                onClick={onContinue}
                className="paper-card inline-flex min-h-11 cursor-pointer items-center justify-center border border-line-strong bg-foreground px-5 py-2 text-xs font-semibold text-surface transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground disabled:transform-none disabled:cursor-progress disabled:opacity-45 disabled:hover:opacity-45 sm:min-h-9"
              >
                Continue to live view
              </button>
            </div>
          </div>
        </Card>
      </main>
    </div>
  );
}
