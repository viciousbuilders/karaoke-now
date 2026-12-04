"use client";

import { LoaderCircle, Play, VideoOff } from "lucide-react";

interface VideoStageProps {
  mountRef: React.RefObject<HTMLDivElement | null>;
  hasVideo: boolean;
  ready: boolean;
  embedBlocked: boolean;
  errorCode: number | null;
  isSinger: boolean;
  showTapToPlay?: boolean;
  onTapToPlay?: () => void;
  // Shown at the top of the picture, which takes no input, so it covers no control
  notice?: React.ReactNode;
}

// The player is created once on the audio-unlock gesture and never unmounted, so an
// empty stage parks the container off-screen instead of destroying the iframe.
export function VideoStage({ mountRef, hasVideo, ready, embedBlocked, errorCode, isSinger, showTapToPlay = false, onTapToPlay, notice }: VideoStageProps) {
  const failed = embedBlocked || errorCode !== null;

  return (
    <div
      className={
        hasVideo
          ? "relative w-full shrink-0 rounded-2xl"
          : "pointer-events-none absolute -left-[9999px] top-0 h-px w-px overflow-hidden opacity-0"
      }
      style={
        hasVideo
          ? { aspectRatio: "16 / 9", maxHeight: "46dvh", background: "#000", boxShadow: "var(--shadow-elevation-1)" }
          : undefined
      }
      aria-hidden={!hasVideo}
    >
      {/* inert keeps the iframe out of the tab order; the blocker below stops clicks */}
      <div ref={mountRef} className="absolute inset-0 overflow-hidden rounded-2xl" inert />

      <div className="atmo-frame pointer-events-none absolute inset-0 z-10 rounded-2xl" aria-hidden="true" />

      <div className="absolute inset-0 z-10 rounded-2xl" aria-hidden="true" />

      {hasVideo && notice && (
        <div className="pointer-events-none absolute inset-x-0 top-2 z-30 flex justify-center px-3">
          {notice}
        </div>
      )}

      {hasVideo && !failed && ready && showTapToPlay && onTapToPlay && (
        <button
          onClick={onTapToPlay}
          className="absolute inset-0 z-30 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl"
          style={{ background: "color-mix(in srgb, #000 55%, transparent)" }}
        >
          <span
            className="flex size-14 items-center justify-center rounded-full"
            style={{ background: "var(--color-primary)", color: "#fff", boxShadow: "0 0 24px color-mix(in srgb, var(--color-primary) 50%, transparent)" }}
          >
            <Play size={24} fill="currentColor" />
          </span>
          <span className="text-sm font-semibold text-white" style={{ fontFamily: "var(--font-display)" }}>
            Tap to play
          </span>
          <span className="text-xs" style={{ color: "var(--color-text-muted)" }}>
            Your browser needs a tap to start the music
          </span>
        </button>
      )}

      {hasVideo && (failed || !ready) && (
        <div
          className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-2xl px-6 text-center"
          style={{ background: "color-mix(in srgb, var(--color-dark-surface) 90%, transparent)" }}
        >
          {failed ? (
            <>
              <VideoOff size={26} style={{ color: "var(--color-danger)" }} />
              <p className="text-sm font-semibold" style={{ fontFamily: "var(--font-display)", color: "var(--color-text-primary)" }}>
                {embedBlocked ? "This video cannot be embedded" : "Video unavailable"}
              </p>
              <p className="text-xs" style={{ color: "var(--color-text-muted)" }}>
                {isSinger ? "Paste another YouTube link to keep going." : "Waiting for the singer to pick another video."}
              </p>
            </>
          ) : (
            <>
              <LoaderCircle size={22} className="animate-spin" style={{ color: "var(--color-primary)" }} />
              <p className="text-xs" style={{ color: "var(--color-text-muted)" }}>
                Loading video
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
