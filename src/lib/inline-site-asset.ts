import { parseBeatSaberCoverToken } from "@shared/quest";
import { FIRST_SCREEN_FETCH_TIMEOUT_MS } from "@/lib/first-screen";
import { remoteImageDataUri } from "@/lib/remote-image";
import { imageObjectKeyFromPath, imageObjectRequest } from "@/lib/site-policy";

type ReadAsset = (request: Request) => Promise<Response>;

export async function inlineSiteAsset(src: string, read: { core: ReadAsset; image: ReadAsset; asset: ReadAsset }): Promise<string | null> {
  let host: string | undefined;
  try {
    const target = new URL(src, "https://site.internal");
    host = target.host;
    if (target.origin !== "https://site.internal") return await remoteImageDataUri(target.href);
    const request = new Request(target, { signal: AbortSignal.timeout(FIRST_SCREEN_FETCH_TIMEOUT_MS) });
    if (parseBeatSaberCoverToken(src)) {
      const cover = await read.core(request);
      // 换曲后旧封面返回 404。读取途中超时也要回落到游戏图，不能拖垮整张 SVG。
      return await dataUri(cover, "image/jpeg");
    }
    const response = imageObjectKeyFromPath(target.pathname)
      ? await read.image(imageObjectRequest(request))
      : await read.asset(request);
    if (!response.ok) console.warn("[site-asset] inline failed", { host, status: response.status });
    return await dataUri(response, "application/octet-stream");
  } catch (error) {
    console.warn("[site-asset] inline failed", { host, error: String(error) });
    return null;
  }
}

export async function dataUri(response: Response, fallbackType: string): Promise<string | null> {
  if (!response.ok) return null;
  const base64 = Buffer.from(await response.arrayBuffer()).toString("base64");
  return `data:${response.headers.get("Content-Type") ?? fallbackType};base64,${base64}`;
}
