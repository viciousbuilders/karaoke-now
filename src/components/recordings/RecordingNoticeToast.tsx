"use client";

import { useEffect, useSyncExternalStore } from "react";
import { Check, CircleAlert, X } from "lucide-react";

import { dismissRecordingNotice, readRecordingNotice, subscribeRecordingNotice } from "~/lib/recordingNotice";

const SHOW_MS = 6000;

export function RecordingNoticeToast() {
  const notice = useSyncExternalStore(subscribeRecordingNotice, readRecordingNotice, () => null);

  // Hiding the page is one way a recording ends, so the countdown only runs while visible
  useEffect(() => {
    if (!notice) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = document.visibilityState === "visible" ? setTimeout(() => dismissRecordingNotice(notice.id), SHOW_MS) : null;
    };
    arm();
    document.addEventListener("visibilitychange", arm);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", arm);
    };
  }, [notice]);

  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 bottom-[max(env(safe-area-inset-bottom),1rem)] z-50 flex justify-center px-4"
    >
      {notice && (
        <div
          data-testid="recording-notice"
          className="pointer-events-auto flex max-w-md items-center gap-2 rounded-lg px-3 py-2 text-xs shadow-[var(--shadow-elevation-2)]"
          style={{ background: "var(--color-dark-raised)", color: "var(--color-text-secondary)" }}
        >
          {notice.ok
            ? <Check size={14} className="shrink-0" style={{ color: "var(--color-success)" }} aria-hidden="true" />
            : <CircleAlert size={14} className="shrink-0" style={{ color: "var(--color-danger)" }} aria-hidden="true" />}
          <span className="min-w-0 flex-1">{notice.text}</span>
          <button
            type="button"
            onClick={() => dismissRecordingNotice(notice.id)}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-[filter] duration-150 hover:brightness-125"
            style={{ color: "var(--color-text-muted)" }}
            aria-label="Dismiss recording notice"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
