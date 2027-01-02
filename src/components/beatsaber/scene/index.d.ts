export interface MountSceneOptions {
  socketUrl: string;
  onError: (message: string) => void;
}

export function preloadSceneAssets(): Promise<void>;
export function mountScene(host: HTMLElement, options: MountSceneOptions): () => void;
