"use client";

import { useEffect, useSyncExternalStore } from "react";
import { Check, CircleAlert, X } from "lucide-react";

import {
  dismissRecordingNotice,
  hostRecordingNotice,
  readInitialRecordingNotice,
  readRecordingNotice,
  subscribeRecordingNotice,
  topRecordingNoticeHost,
} from "~/lib/recordingNotice";

const SHOW_MS = 6000;

// Where the notice sits. None of them may cover a control: the stage line takes the place
// of the recording timer, the room box is in flow under the header, and the floating one
// is for pages that host neither.
type Placement = "floating" | "room" | "stage";

const RANK: Record<Placement, number> = { floating: 0, room: 1, stage: 2 };

export function RecordingNoticeToast({ placement = "floating" }: { placement?: Placement }) {
  const noticeState = useSyncExternalStore(subscribeRecordingNotice, readRecordingNotice, readInitialRecordingNotice);
  const rank = RANK[placement];
  const shown = topRecordingNoticeHost(noticeState) === rank ? noticeState.notice : null;

  useEffect(() => (rank > 0 ? hostRecordingNotice(rank) : undefined), [rank]);

  // Hiding the page is one way a recording ends, so the countdown only runs while visible
  useEffect(() => {
    if (!shown) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = document.visibilityState === "visible" ? setTimeout(() => dismissRecordingNotice(shown.id), SHOW_MS) : null;
    };
    arm();
    document.addEventListener("visibilitychange", arm);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", arm);
    };
  }, [shown]);

  const icon = shown?.ok
    ? <Check size={13} className="shrink-0" style={{ color: "var(--color-success)" }} aria-hidden="true" />
    : <CircleAlert size={13} className="shrink-0" style={{ color: "var(--color-danger)" }} aria-hidden="true" />;
  const dismiss = shown && (
    <button
      type="button"
      onClick={() => dismissRecordingNotice(shown.id)}
      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-[filter] duration-150 hover:brightness-125"
      style={{ color: "var(--color-text-muted)" }}
      aria-label="Dismiss recording notice"
    >
      <X size={14} />
    </button>
  );

  if (placement === "stage") {
    return (
      <p role="status" className={shown ? "flex items-center gap-2 text-xs" : "sr-only"} style={{ color: "var(--color-text-secondary)" }}>
        {shown && (
          <>
            {icon}
            <span data-testid="recording-notice">{shown.text}</span>
          </>
        )}
      </p>
    );
  }

  return (
    <div
      role="status"
      className={placement === "room" ? undefined : "pointer-events-none fixed inset-x-0 top-[max(env(safe-area-inset-top),0.75rem)] z-50 flex justify-center px-4"}
    >
      {shown && (
        <div
          data-testid="recording-notice"
          className={placement === "room"
            ? "relative z-10 mx-4 mt-2 flex items-center gap-2 rounded-lg py-0.5 pl-3 pr-1 text-xs lg:mx-6"
            : "pointer-events-auto flex max-w-md items-center gap-2 rounded-lg py-1 pl-3 pr-1 text-xs shadow-[var(--shadow-elevation-2)]"}
          style={{ background: "var(--color-dark-raised)", color: "var(--color-text-secondary)" }}
        >
          {icon}
          <span className="min-w-0 flex-1">{shown.text}</span>
          {dismiss}
        </div>
      )}
    </div>
  );
}
