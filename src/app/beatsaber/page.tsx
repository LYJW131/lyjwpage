import type { MetaDescriptor } from "react-router";

import { BeatSaberExperience } from "@/components/beatsaber/beatsaber-experience";
import { site } from "@shared/site";

import "@/components/beatsaber/beatsaber.css";

export function headers(): HeadersInit {
  return {
    "X-Robots-Tag": "noindex, nofollow",
  };
}

export function meta(): MetaDescriptor[] {
  return [
    { title: `Beat Saber Live — ${site.name}` },
    {
      name: "description",
      content: "Experimental read-only 3D Beat Saber live spectator view.",
    },
    { name: "robots", content: "noindex, nofollow" },
  ];
}

export default function BeatSaberPage() {
  return <BeatSaberExperience />;
}
