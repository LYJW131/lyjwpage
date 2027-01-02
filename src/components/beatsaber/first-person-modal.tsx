"use client";

import { useId } from "react";
import { TriangleAlert, X } from "lucide-react";

import { Modal, MODAL_ACTION_CLASS } from "@/components/ui/modal";

export function FirstPersonModal({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();

  return (
    <Modal
      titleId={titleId}
      onClose={onCancel}
      className="paper-card max-w-md border border-line-strong"
    >
      <div aria-describedby={descriptionId} className="flex flex-col gap-3">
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
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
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
            type="button"
            onClick={onCancel}
            className={`${MODAL_ACTION_CLASS} min-h-11 cursor-pointer sm:min-h-9`}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`${MODAL_ACTION_CLASS} min-h-11 cursor-pointer bg-muted font-semibold sm:min-h-9`}
          >
            Switch view
          </button>
        </div>
      </div>
    </Modal>
  );
}
