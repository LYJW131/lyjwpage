import { workerUrl } from "@/lib/worker-url";

export const BEATSABER_LIVE_SOCKET_PATH = "/api/beatsaber/live";

export function resolveBeatSaberSocketUrl(
  backendUrl: string | undefined,
  pageOrigin?: string,
): string | null {
  return (
    workerUrl(backendUrl, BEATSABER_LIVE_SOCKET_PATH, { websocket: true }) ??
    workerUrl(pageOrigin, BEATSABER_LIVE_SOCKET_PATH, { websocket: true })
  );
}

export function beatSaberSocketUrl(): string | null {
  const pageOrigin = typeof window !== "undefined" ? window.location.origin : undefined;
  return resolveBeatSaberSocketUrl(process.env.PUBLIC_BACKEND_URL, pageOrigin);
}

export function stripCameraSearchParam(
  search: string,
  pathname: string,
  hash = "",
): string | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  if (!params.has("cam")) return null;
  params.delete("cam");
  const nextQuery = params.toString();
  return `${pathname}${nextQuery ? `?${nextQuery}` : ""}${hash}`;
}
