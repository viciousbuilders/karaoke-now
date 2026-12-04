"use client";

import { useEffect, useSyncExternalStore } from "react";
import { Check, CircleAlert } from "lucide-react";

import {
  dismissRecordingNotice,
  readInitialRecordingNotice,
  readRecordingNotice,
  subscribeRecordingNotice,
} from "~/lib/recordingNotice";

const SHOW_MS = 6000;

// One pill for every page, mounted once in the root layout. It takes no pointer events
// at all, so it never eats a tap on whatever it floats over, and it leaves on its own.
export function RecordingNoticeToast() {
  const notice = useSyncExternalStore(subscribeRecordingNotice, readRecordingNotice, readInitialRecordingNotice);

  // Hiding the page is one way a recording ends, so the 6 s start over each time it is visible again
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
      className="pointer-events-none fixed inset-x-0 top-[max(env(safe-area-inset-top),0.75rem)] z-50 flex justify-center px-4"
    >
      {notice && (
        <div
          key={notice.id}
          data-testid="recording-notice"
          className="pointer-events-none flex max-w-md items-center gap-2 rounded-lg px-3 py-2 text-xs shadow-[var(--shadow-elevation-2)]"
          style={{ background: "var(--color-dark-raised)", color: "var(--color-text-secondary)" }}
        >
          {notice.ok
            ? <Check size={13} className="shrink-0" style={{ color: "var(--color-success)" }} aria-hidden="true" />
            : <CircleAlert size={13} className="shrink-0" style={{ color: "var(--color-danger)" }} aria-hidden="true" />}
          <span className="min-w-0">{notice.text}</span>
        </div>
      )}
    </div>
  );
}
