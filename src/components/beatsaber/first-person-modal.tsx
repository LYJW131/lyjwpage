"use client";

import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { TriangleAlert, X } from "lucide-react";

import { MODAL_ACTION_CLASS } from "@/components/ui/modal";

export function FirstPersonModal({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmedRef = useRef(false);

  useEffect(() => {
    const panel = panelRef.current;
    const restoreTo = document.activeElement as HTMLElement | null;
    // Default focus stays on Cancel so keyboard activation never enters first person accidentally.
    cancelRef.current?.focus({ preventScroll: true });

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const items = Array.from(
        panel.querySelectorAll<HTMLElement>(
          "button:not([disabled]), a[href], input:not([disabled])",
        ),
      );
      const active = document.activeElement;
      const inside = panel.contains(active);
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (!inside || active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKey);
    // Parent BeatSaberExperience owns body scroll locking while the live stage is mounted.
    return () => {
      window.removeEventListener("keydown", onKey);
      if (!confirmedRef.current) restoreTo?.focus?.();
    };
  }, [onCancel]);

  const handleConfirm = () => {
    confirmedRef.current = true;
    onConfirm();
  };

  return createPortal(
    <div className="dark bs-stage-modal fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="bs-stage-modal-backdrop absolute inset-0" aria-hidden onClick={onCancel} />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className="paper-card relative flex w-full max-w-md flex-col gap-3 border border-line-strong bg-surface pt-3 text-foreground outline-none"
      >
        <header className="flex items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <TriangleAlert className="size-4 shrink-0 text-signal-red" aria-hidden="true" />
            <h2 id={titleId} className="text-sm font-semibold text-foreground">
              Switch to First Person?
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onCancel}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </header>

        <p id={descriptionId} className="px-4 pb-1 text-sm leading-relaxed text-foreground">
          The camera follows the player’s head as it turns and tilts. This can cause motion
          sickness or dizziness. Stop watching if you feel unwell.
        </p>

        <div className="flex divide-x divide-line border-t border-line">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            className={`${MODAL_ACTION_CLASS} min-h-11 cursor-pointer bg-surface text-muted-foreground hover:text-foreground focus-visible:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground sm:min-h-10`}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            className={`${MODAL_ACTION_CLASS} bs-stage-modal-confirm min-h-11 cursor-pointer font-semibold focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground sm:min-h-10`}
          >
            Switch view
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
