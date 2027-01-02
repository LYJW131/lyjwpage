"use client";

import { useEffect, useRef, useState } from "react";
import MetaMono from "@lobehub/icons/es/Meta/components/Mono";

import Image from "@/components/app-image";
import { NowGameRow } from "@/components/live/now-game-row";
import { NowReveal } from "@/components/live/now-reveal";
import { Card } from "@/components/ui/card";
import { useLiveEvents } from "@/hooks/use-live-events";
import { useStatus } from "@/hooks/use-status";
import {
  isBrokenRenderedImage,
  questCoverAlt,
  questCoverCandidateAt,
  questNowDisplay,
} from "@/lib/quest-now-display";
import { STATUS_VIEWS } from "@shared/status-views";
import type { StatusResponse } from "@shared/types";
import type { QuestNow } from "@shared/quest";

const NOW_REFRESH_MS = 60_000;

function QuestCover({
  sourceUrl,
  songTitle,
  gameName,
}: {
  sourceUrl: string | null;
  songTitle: string | null;
  gameName: string;
}) {
  const [step, setStep] = useState(0);
  const coverRef = useRef<HTMLDivElement>(null);
  const coverSrc = questCoverCandidateAt(sourceUrl, step);

  const advance = (failedSrc: string) => {
    setStep((current) => (questCoverCandidateAt(sourceUrl, current) === failedSrc ? current + 1 : current));
  };

  // SSR 阶段封面可能在水合前已加载失败，React 不会重放 error 事件，挂载后主动补查并推进回退链。
  useEffect(() => {
    if (!coverSrc) return;
    const img = coverRef.current?.querySelector("img");
    if (isBrokenRenderedImage(img, coverSrc)) {
      setStep((current) => (questCoverCandidateAt(sourceUrl, current) === coverSrc ? current + 1 : current));
    }
  }, [sourceUrl, coverSrc]);

  if (!coverSrc) return <MetaMono size={24} aria-hidden />;

  return (
    <div ref={coverRef} className="relative size-full">
      <Image
        key={coverSrc}
        src={coverSrc}
        alt={questCoverAlt(coverSrc, songTitle, gameName)}
        fill
        sizes="64px"
        loading="eager"
        className="object-cover"
        unoptimized
        onError={() => advance(coverSrc)}
      />
    </div>
  );
}

export function QuestNowCard({ nowFallback }: { nowFallback: StatusResponse<QuestNow> }) {
  useLiveEvents();
  const { data } = useStatus<QuestNow>(STATUS_VIEWS.questNow.path, NOW_REFRESH_MS, { fallback: nowFallback });
  const playing = data?.playing ?? null;
  const display = playing ? questNowDisplay(playing) : null;

  return (
    <NowReveal revealKey="quest-now">
      {playing && display ? (
        <Card id="now-gaming" className="scroll-mt-28">
          <NowGameRow
            cover={
              <QuestCover
                key={playing.largeImageUrl ?? "none"}
                sourceUrl={playing.largeImageUrl}
                songTitle={display.songTitle}
                gameName={display.title}
              />
            }
            platform="Meta Quest"
            title={display.title}
            titleMeta={display.difficulty}
            detail={display.songTitle}
            compactMobileDetail
            startedAt={playing.startedAt}
          />
        </Card>
      ) : null}
    </NowReveal>
  );
}
