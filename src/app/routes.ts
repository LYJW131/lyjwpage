import { index, route, type RouteConfig } from "@react-router/dev/routes";

export default [
  index("page.tsx"),
  route("beatsaber", "beatsaber/page.tsx"),
  route("github-callback", "github-callback/page.tsx"),
  route("local/charging", "local/charging/page.tsx"),
  route("manifest.webmanifest", "manifest.ts"),
  route("feed", "feed/route.ts"),
  route("rss.xml", "feed/rss.ts"),
  route("atom.xml", "feed/atom.ts"),
  route("api/version", "api/version/route.ts"),
  route("cards/:card", "cards/route.tsx"),
  route("*", "not-found.tsx"),
] satisfies RouteConfig;
