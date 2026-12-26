
export interface AppleMusicParsed {
  storefront: string;
  albumId?: string;
  songId?: string;
}

const STOREFRONT_REGEX = /^[a-z]{2}$/;
// 资源 ID 会进入上游 URL 路径，必须限定数字，防止路径注入。
const RESOURCE_ID_REGEX = /^\d{1,20}$/;
const TRACK_URL_TYPES: ReadonlySet<string> = new Set(["album", "song", "music-video"]);

function isAppleMusicHost(hostname: string): boolean {
  // 整段匹配主机名：光 endsWith('music.apple.com') 会放过 evilmusic.apple.com
  return hostname === "music.apple.com" || hostname.endsWith(".music.apple.com");
}

// 仅在链接明确带两位店面与曲目类路径时返回店面；无店面路径返回 null，由调用方退回默认店面而非猜 us。
export function appleMusicUrlStorefront(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (!isAppleMusicHost(u.hostname)) return null;
    const parts = u.pathname.split("/").filter(Boolean);
    const storefront = parts[0]?.toLowerCase();
    const type = parts[1]?.toLowerCase();
    if (!storefront || !STOREFRONT_REGEX.test(storefront)) return null;
    if (!type || !TRACK_URL_TYPES.has(type)) return null;
    return storefront;
  } catch {
    return null;
  }
}

export function parseAppleMusicUrl(rawUrl: string): AppleMusicParsed | null {
  try {
    const u = new URL(rawUrl);
    if (!isAppleMusicHost(u.hostname)) {
      return null;
    }

    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return null;

    let storefront = "us";
    let typeIndex = 0;

    const firstPart = parts[0];
    if (firstPart && STOREFRONT_REGEX.test(firstPart.toLowerCase())) {
      storefront = firstPart.toLowerCase();
      typeIndex = 1;
    }

    const type = parts[typeIndex];
    const lastId = parts[parts.length - 1];
    if (!lastId || !RESOURCE_ID_REGEX.test(lastId)) return null;

    if (type === "album") {
      return { storefront, albumId: lastId };
    } else if (type === "song") {
      return { storefront, songId: lastId };
    }

    return null;
  } catch {
    return null;
  }
}
