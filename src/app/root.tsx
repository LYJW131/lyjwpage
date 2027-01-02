import { useEffect, useLayoutEffect, useState } from "react";
import {
  isRouteErrorResponse,
  Links,
  matchPath,
  Meta,
  Outlet,
  ScrollRestoration,
  Scripts,
  useLocation,
  useRouteError,
  type LinkDescriptor,
  type MetaArgs,
  type MetaDescriptor,
} from "react-router";

import { ExternalLinkGuard } from "@/components/external-link-guard";
import { Footer } from "@/components/footer";
import { HomeLink } from "@/components/home-link";
import Maintenance from "@/app/maintenance";
import NotFound from "@/app/not-found";
import { PwaRegistration } from "@/components/pwa-registration";
import { RestReady } from "@/components/rest-ready";
import { SiteAnalytics } from "@/components/site-analytics";
import { SiteWebMcp } from "@/components/site-webmcp";
import { WEBMCP_ORIGIN_TRIAL_TOKEN } from "@/lib/webmcp";
import { SpaceBackdrop } from "@/components/space-backdrop";
import { ThemeProvider } from "@/components/theme-provider";
import { ThemeToggle } from "@/components/theme-toggle";
import { PsPlusSprite } from "@/components/trophies/ps-plus";
import { Card } from "@/components/ui/card";
import { useStaleAutoReload } from "@/hooks/use-stale-auto-reload";
import { DOCUMENT_COMMIT_META } from "@/lib/app-version";
import { assetRecoveryScript } from "@/lib/asset-recovery-boot";
import { commitSha } from "@/lib/build-info";
import { reportError } from "@/lib/error-report";
import { HEATMAP_STORAGE_KEY, syncHeatmapToDocument } from "@/lib/heatmap-preference";
import { liveSocketUrl } from "@/lib/live-socket";
import { MAINTENANCE, maintenanceResponse } from "@/lib/maintenance";
import { earlyLiveSocketScript } from "@/lib/live-socket-boot";
import { offscreenRestoreScript, syncOffscreenToDocument } from "@/lib/offscreen-boot";
import { ogImage, site } from "@shared/site";
import { readSystemDark, readThemeChoice, syncThemeToDocument, THEME_COLOR, themeBootScript } from "@/lib/theme";

// 须与 src/app/styles/theme.css 的 Geist Mono 子集指向同一个文件，预加载才会被字体规则复用。
import geistMonoUrl from "@/assets/fonts/GeistMono-LatinUi-Variable.woff2?url";
import "./site.css";

function bootScript(): string {
  return (
    themeBootScript() +
    `try{var h=localStorage.getItem(${JSON.stringify(HEATMAP_STORAGE_KEY)});document.documentElement.dataset.heatmap=h==="commit"?"commit":"tokens"}catch(e){}` +
    offscreenRestoreScript()
  );
}

function errorTitle(error: unknown): string {
  if (!error) return site.name;
  if (MAINTENANCE) return `Maintenance — ${site.name}`;
  if (isRouteErrorResponse(error) && error.status === 404) return `404 — ${site.name}`;
  return `Something went wrong — ${site.name}`;
}

export function loader() {
  if (MAINTENANCE) throw maintenanceResponse();
  return null;
}

export function meta({ error }: MetaArgs): MetaDescriptor[] {
  return [
    { title: errorTitle(error) },
    { name: "description", content: site.description },
    { property: "og:title", content: site.name },
    { property: "og:description", content: site.description },
    { property: "og:url", content: site.url },
    { property: "og:site_name", content: site.name },
    { property: "og:locale", content: "en_US" },
    { property: "og:type", content: "website" },
    { property: "og:image", content: `${site.url}/opengraph-image` },
    { property: "og:image:width", content: String(ogImage.width) },
    { property: "og:image:height", content: String(ogImage.height) },
    { property: "og:image:type", content: ogImage.type },
    { property: "og:image:alt", content: ogImage.alt },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:title", content: site.name },
    { name: "twitter:description", content: site.description },
    { name: "twitter:image", content: `${site.url}/opengraph-image` },
    { name: "apple-mobile-web-app-capable", content: "yes" },
    { name: "apple-mobile-web-app-title", content: site.shortName },
    { name: "apple-mobile-web-app-status-bar-style", content: "default" },
    { name: "robots", content: "index, follow" },
  ];
}

export function links(): LinkDescriptor[] {
  return [
    { rel: "canonical", href: site.url },
    { rel: "manifest", href: "/manifest.webmanifest" },
    { rel: "alternate", type: "application/rss+xml", title: `${site.name} (RSS)`, href: "/rss.xml" },
    { rel: "alternate", type: "application/atom+xml", title: `${site.name} (Atom)`, href: "/atom.xml" },
    { rel: "preload", href: geistMonoUrl, as: "font", type: "font/woff2", crossOrigin: "anonymous" },
    { rel: "icon", href: "/icon", type: "image/png", sizes: "32x32" },
    { rel: "apple-touch-icon", href: "/apple-icon" },
    // 普通图片使用 no-cors；带 crossOrigin 的预连接无法被它复用。
    { rel: "preconnect", href: "https://is1-ssl.mzstatic.com" },
  ];
}

// 水合不一致时 React 退回整页客户端渲染，会清空 <html> 上全部属性（react-dom 的 commitHostSingletonAcquisition），
// 启动脚本写的主题、热力图选择和屏外占位的撤除随之丢失；在同一次提交、绘制之前按存储补回。
function BootAttributes() {
  useLayoutEffect(() => {
    syncThemeToDocument(readThemeChoice(), readSystemDark());
    syncHeatmapToDocument();
    syncOffscreenToDocument();
  }, []);
  return null;
}

export function Layout({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation();
  // 预连接脚本只随首份文档执行。客户端从观战页返回首页时，由首页的实时订阅建立连接。
  const [earlyLiveSocket] = useState(() => (pathname === "/" && !MAINTENANCE ? liveSocketUrl() : null));
  const suppressBackdrop = Boolean(matchPath("/beatsaber", pathname));

  return (
    <html lang="en" suppressHydrationWarning className="h-full">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta httpEquiv="origin-trial" content={WEBMCP_ORIGIN_TRIAL_TOKEN} />
        {commitSha ? <meta name={DOCUMENT_COMMIT_META} content={commitSha} /> : null}
        <meta name="theme-color" content={THEME_COLOR} />
        <Meta />
        <script dangerouslySetInnerHTML={{ __html: assetRecoveryScript() }} />
        <Links />
        <script dangerouslySetInnerHTML={{ __html: bootScript() }} />
        {earlyLiveSocket ? (
          <script dangerouslySetInnerHTML={{ __html: earlyLiveSocketScript(earlyLiveSocket) }} />
        ) : null}
      </head>
      <body className="flex min-h-full flex-col">
        <BootAttributes />
        <PsPlusSprite />
        {suppressBackdrop ? null : <SpaceBackdrop />}
        <ThemeProvider>{children}</ThemeProvider>
        <ExternalLinkGuard />
        <PwaRegistration />
        <RestReady />
        <SiteAnalytics />
        <SiteWebMcp />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

function PageError({ error }: { error: unknown }) {
  useEffect(() => {
    console.error(error);
    reportError(error, "route");
  }, [error]);
  useStaleAutoReload("page-crash");

  return (
    <>
      <header className="sticky top-0 z-50 bg-background/95 backdrop-blur-sm">
        <div className="mx-auto w-[calc(100%-2rem)] max-w-5xl py-3 sm:py-4">
          <div className="flex min-h-10 items-center justify-between gap-3">
            <HomeLink />
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center py-12">
        <div className="mx-auto w-[calc(100%-2rem)] max-w-md">
          <Card label="ERROR" tone="off">
            <div className="flex flex-col items-center p-6 text-center sm:p-8">
              <div className="label-mono text-3xl font-bold tracking-widest text-foreground sm:text-4xl">
                Something went wrong
              </div>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                An unexpected error occurred while rendering this page. Try reloading.
              </p>
              <div className="mt-6 flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="paper-card inline-flex h-8 items-center justify-center rounded-md border border-line-strong bg-surface px-4 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
                >
                  Retry
                </button>
                <a
                  href="/"
                  className="paper-card inline-flex h-8 items-center justify-center rounded-md border border-line-strong bg-surface px-4 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover"
                >
                  Back to home
                </a>
              </div>
            </div>
          </Card>
        </div>
      </main>

      <Footer />
    </>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  if (MAINTENANCE) return <Maintenance />;
  if (isRouteErrorResponse(error) && error.status === 404) return <NotFound />;
  return <PageError error={error} />;
}
