export type MountSceneOptions = {
  socketUrl: string;
  onError: (message: string) => void;
};

export type SceneModule = {
  mountScene: (host: HTMLElement, options: MountSceneOptions) => () => void;
};

let cachedScenePromise: Promise<SceneModule> | null = null;

export function preloadSceneModule(): Promise<SceneModule> {
  if (!cachedScenePromise) {
    cachedScenePromise = import("./scene").then(
      (mod) => {
        if (typeof mod?.mountScene !== "function") {
          cachedScenePromise = null;
          throw new Error("The 3D live viewer module is missing its mount entry.");
        }
        return mod as SceneModule;
      },
      (error: unknown) => {
        cachedScenePromise = null;
        throw error;
      },
    );
  }
  return cachedScenePromise;
}

export function resetSceneModuleCache(): void {
  cachedScenePromise = null;
}

export function checkWebGlSupport(): string | null {
  if (typeof document === "undefined") return null;
  if (typeof WebGL2RenderingContext === "undefined") {
    return "WebGL2 is required for the 3D live viewer, but this browser does not support it. Try a modern browser with hardware acceleration enabled.";
  }
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2");
    if (!gl) {
      return "WebGL2 is required for the 3D live viewer, but a WebGL2 context could not be created. Enable hardware acceleration in your browser settings or try another device.";
    }
    const lose = gl.getExtension("WEBGL_lose_context");
    lose?.loseContext();
    return null;
  } catch {
    return "WebGL2 is required for the 3D live viewer, but graphics initialization failed on this device.";
  }
}

export function formatViewerError(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}
