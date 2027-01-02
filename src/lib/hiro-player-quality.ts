import type { ResolvedStream } from "amcore-hiro-ts/playback";

import type { AudioQualityInfo } from "@/lib/web-player";

export const STREAM_QUALITY_DEFAULT = "high";
export const STREAM_QUALITY_PRIORITY = ["high", "efficient"] as const;

export function parseVariantBitrateKbps(
  stream: Pick<ResolvedStream, "codec" | "bitRate" | "variant">,
): number {
  const group = stream.variant?.audio ?? "";
  const match = /-(\d{2,4})(?:-(?:binaural|downmix))?$/i.exec(group);
  if (match) {
    const parsed = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (Number.isFinite(stream.bitRate) && stream.bitRate > 0) {
    return Math.max(1, Math.round(stream.bitRate / 1000));
  }
  return stream.codec.toLowerCase().startsWith("he") ? 64 : 256;
}

export function formatAudioQuality(
  stream: Pick<ResolvedStream, "codec" | "sampleRate" | "bitDepth" | "bitRate" | "variant">,
): AudioQualityInfo {
  const codec = (stream.codec || "aac").toLowerCase();
  const sampleRate = stream.sampleRate || 44_100;
  const bitDepth = stream.bitDepth || 16;
  const kbps = parseVariantBitrateKbps(stream);
  const bitRate = stream.bitRate || kbps * 1000;

  if (codec.startsWith("he")) {
    return {
      tier: "he-aac",
      codec,
      sampleRate,
      bitDepth,
      bitRate,
      label: `HE-AAC · ${kbps} kbps`,
      detail: `High-Efficiency AAC · ${kbps} kbps`,
    };
  }

  return {
    tier: "aac",
    codec,
    sampleRate,
    bitDepth,
    bitRate,
    label: `AAC · ${kbps} kbps`,
    detail: `AAC · ${kbps} kbps`,
  };
}
