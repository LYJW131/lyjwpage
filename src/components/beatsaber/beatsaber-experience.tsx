"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";

import { EntryWarning } from "@/components/beatsaber/entry-warning";
import { FirstPersonModal } from "@/components/beatsaber/first-person-modal";
import { LiveStageDom } from "@/components/beatsaber/live-stage-dom";
import {
  checkWebGlSupport,
  formatViewerError,
  loadSceneModule,
} from "@/components/beatsaber/scene-loader";
import { Card } from "@/components/ui/card";
import { beatSaberSocketUrl, stripCameraSearchParam } from "@/lib/beatsaber-socket";

const SCENE_HOTKEYS = new Set(["1", "2", "3", "4", "5", "h", "H"]);
const CONTEXT_RESTORE_TIMEOUT_MS = 4000;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function BeatSaberExperience() {
  const location = useLocation();
  const navigate = useNavigate();

  const [consented, setConsented] = useState(false);
  const [mountAttempt, setMountAttempt] = useState(0);
  const [firstPersonPromptOpen, setFirstPersonPromptOpen] = useState(false);
  const [stageError, setStageError] = useState<string | null>(null);

  const hostRef = useRef<HTMLDivElement>(null);
  const firstPersonConfirmedRef = useRef(false);
  const firstPersonPromptOpenRef = useRef(false);

  const openFirstPersonPrompt = useCallback(() => {
    firstPersonPromptOpenRef.current = true;
    setFirstPersonPromptOpen(true);
  }, []);

  const closeFirstPersonPrompt = useCallback(() => {
    firstPersonPromptOpenRef.current = false;
    setFirstPersonPromptOpen(false);
  }, []);

  useEffect(() => {
    const cleaned = stripCameraSearchParam(location.search, location.pathname, location.hash);
    if (cleaned) {
      void navigate(cleaned, { replace: true, state: location.state });
    }
  }, [location.hash, location.pathname, location.search, location.state, navigate]);

  useEffect(() => {
    // Preloading is optional. Mount retries missing models and reports failures to the viewer.
    void loadSceneModule()
      .then((scene) => scene.preloadSceneAssets())
      .catch((error: unknown) => console.warn("[beatsaber] Scene preload failed", error));
  }, []);

  useEffect(() => {
    if (!consented) return;
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let disposeScene: (() => void) | null = null;
    let restoreTimer: ReturnType<typeof setTimeout> | null = null;

    const clearRestoreTimer = () => {
      if (restoreTimer !== null) {
        clearTimeout(restoreTimer);
        restoreTimer = null;
      }
    };

    const previousBodyOverflow = document.body.style.overflow;
    const previousGutter = document.documentElement.style.scrollbarGutter;
    document.body.style.overflow = "hidden";
    document.documentElement.style.scrollbarGutter = "auto";

    // Attach capture-phase guards before mountScene so camera clicks and key 3 cannot reach scene listeners unconfirmed.
    const onHostClickCapture = (event: MouseEvent) => {
      if (firstPersonConfirmedRef.current) return;
      const target = event.target instanceof Element ? event.target.closest('[data-cam="first"]') : null;
      if (!target || !host.contains(target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      openFirstPersonPrompt();
    };

    const onWindowKeyDownCapture = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) return;
      if (firstPersonPromptOpenRef.current) {
        if (SCENE_HOTKEYS.has(event.key)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      if (
        !firstPersonConfirmedRef.current &&
        event.key === "3" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        openFirstPersonPrompt();
      }
    };

    // webglcontextlost and webglcontextrestored do not bubble from <canvas>; capture on #canvas-host and defer inspection until target listeners finish.
    const onWebGlContextLostCapture = (event: Event) => {
      if (disposed) return;
      queueMicrotask(() => {
        if (disposed) return;
        clearRestoreTimer();
        if (!event.defaultPrevented) {
          setStageError("WebGL2 graphics context was lost. Retry to reload the 3D viewer.");
          return;
        }
        restoreTimer = setTimeout(() => {
          restoreTimer = null;
          if (!disposed) {
            setStageError(
              "WebGL2 graphics context could not be restored. Retry to reload the 3D viewer.",
            );
          }
        }, CONTEXT_RESTORE_TIMEOUT_MS);
      });
    };

    const onWebGlContextRestoredCapture = () => {
      clearRestoreTimer();
      if (!disposed) setStageError(null);
    };

    host.addEventListener("click", onHostClickCapture, { capture: true });
    window.addEventListener("keydown", onWindowKeyDownCapture, { capture: true });
    const canvasHost = host.querySelector("#canvas-host");
    canvasHost?.addEventListener("webglcontextlost", onWebGlContextLostCapture, { capture: true });
    canvasHost?.addEventListener("webglcontextrestored", onWebGlContextRestoredCapture, {
      capture: true,
    });

    const reportStageError = (message: string) => {
      if (disposed) return;
      clearRestoreTimer();
      setStageError(formatViewerError(message, "The 3D live viewer encountered an error."));
    };

    const start = async () => {
      const webglError = checkWebGlSupport();
      if (webglError) {
        reportStageError(webglError);
        return;
      }

      const socketUrl = beatSaberSocketUrl();
      if (!socketUrl) {
        reportStageError("Live stream endpoint is unavailable in this environment.");
        return;
      }

      try {
        const sceneModule = await loadSceneModule();
        if (disposed) return;
        disposeScene = sceneModule.mountScene(host, {
          socketUrl,
          onError: reportStageError,
        });
      } catch (error: unknown) {
        reportStageError(
          formatViewerError(
            error,
            "Failed to load the 3D live viewer. Check your connection and try again.",
          ),
        );
      }
    };

    void start();

    return () => {
      disposed = true;
      clearRestoreTimer();
      host.removeEventListener("click", onHostClickCapture, { capture: true });
      window.removeEventListener("keydown", onWindowKeyDownCapture, { capture: true });
      canvasHost?.removeEventListener("webglcontextlost", onWebGlContextLostCapture, {
        capture: true,
      });
      canvasHost?.removeEventListener("webglcontextrestored", onWebGlContextRestoredCapture, {
        capture: true,
      });
      if (disposeScene) {
        try {
          disposeScene();
        } catch (error: unknown) {
          console.error("[beatsaber] Failed to dispose scene", error);
        }
        disposeScene = null;
      }
      if (canvasHost) canvasHost.replaceChildren();
      host.classList.remove("clean-mode", "clean", "in-session");
      document.body.style.overflow = previousBodyOverflow;
      document.documentElement.style.scrollbarGutter = previousGutter;
    };
  }, [consented, mountAttempt, openFirstPersonPrompt]);

  const handleContinue = () => {
    setStageError(null);
    setConsented(true);
  };

  const handleRetry = () => {
    setStageError(null);
    setMountAttempt((attempt) => attempt + 1);
  };

  const handleConfirmFirstPerson = () => {
    firstPersonConfirmedRef.current = true;
    closeFirstPersonPrompt();
    const firstBtn = hostRef.current?.querySelector<HTMLButtonElement>('[data-cam="first"]');
    firstBtn?.click();
    firstBtn?.focus();
  };

  if (!consented) {
    return <EntryWarning onContinue={handleContinue} />;
  }

  return (
    <>
      <div
        ref={hostRef}
        className="bs-host"
        data-error={stageError ? "true" : undefined}
        data-testid="beatsaber-host"
      >
        <LiveStageDom key={mountAttempt} />
      </div>

      {firstPersonPromptOpen ? (
        <FirstPersonModal
          onCancel={closeFirstPersonPrompt}
          onConfirm={handleConfirmFirstPerson}
        />
      ) : null}

      {stageError ? (
        <div
          role="alert"
          className="fixed inset-0 z-40 flex items-center justify-center bg-background/85 p-4"
        >
          <Card label="BEAT SABER LIVE" tone="off" className="w-full max-w-md">
            <div className="flex flex-col gap-4 p-4 lg:p-5">
              <div className="flex items-start gap-3">
                <TriangleAlert
                  className="size-5 shrink-0 translate-y-0.5 text-signal-red"
                  aria-hidden="true"
                />
                <div className="flex min-w-0 flex-col gap-1.5">
                  <h2 className="text-base font-semibold text-foreground">Viewer unavailable</h2>
                  <p className="text-sm leading-relaxed break-words text-muted-foreground">
                    {stageError}
                  </p>
                </div>
              </div>
              <div className="flex flex-col-reverse gap-3 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-end">
                <Link
                  to="/"
                  className="inline-flex min-h-11 items-center justify-center border border-line-strong bg-surface px-4 py-2 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground sm:min-h-9"
                >
                  Return to home
                </Link>
                <button
                  type="button"
                  onClick={handleRetry}
                  className="paper-card inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 border border-line-strong bg-foreground px-4 py-2 text-xs font-semibold text-surface transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground sm:min-h-9"
                >
                  <RotateCcw className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Retry</span>
                </button>
              </div>
            </div>
          </Card>
        </div>
      ) : null}
    </>
  );
}
