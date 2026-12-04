"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Download, Headphones, Minus, Music, Plus, SlidersHorizontal, Timer, Trash2, VideoOff, X } from "lucide-react";

import { Slider } from "~/components/ui/slider";
import { useVoiceReplay, type ReplayTrack } from "~/hooks/useVoiceReplay";
import { useYouTubePlayer } from "~/hooks/useYouTubePlayer";
import {
  deleteRecording,
  listRecordings,
  readRecordingBlob,
  recordingStoreAvailable,
  updateRecordingSettings,
  type RecordingMeta,
} from "~/lib/recordingStore";
import {
  BALANCE_MAX_DB,
  buildRuns,
  clampBalanceDb,
  clampOffsetMs,
  describeConfig,
  formatDuration,
  recordingFileExtension,
  replayStartVideoTime,
  SYNC_OFFSET_LIMIT_MS,
} from "~/lib/recordingTimeline";
import { SURFACE_LIFT } from "~/lib/surfaces";
import { createLimiter } from "~/lib/voiceMixer";
import { youtubeThumbnailUrl } from "~/lib/youtube";

const SETTINGS_SAVE_MS = 400;
const CONFIRM_DELETE_MS = 4000;
const OFFSET_NUDGE_MS = 10;

interface RecordingItem {
  meta: RecordingMeta;
  url: string;
}

interface ReplaySettings {
  syncOffsetMs: number;
  balanceDb: number;
}

type StoreFailure = "save" | "delete";

const STORE_FAILURE_TEXT: Record<StoreFailure, string> = {
  save: "Could not save the voice timing and balance on this device.",
  delete: "Could not delete that recording. Try again.",
};

interface PendingSave {
  id: string;
  settings: ReplaySettings;
  timer: ReturnType<typeof setTimeout>;
}

function offsetLabel(ms: number): string {
  if (ms === 0) return "Voice on time";
  return ms > 0 ? `Voice ${ms} ms earlier` : `Voice ${-ms} ms later`;
}

function balanceLabel(db: number): string {
  if (db === 0) return "As recorded";
  return db > 0 ? `Voice louder by ${db} dB` : `Voice softer by ${-db} dB`;
}

function fileName(meta: RecordingMeta): string {
  const at = new Date(meta.createdAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`;
  return `karaoke-voice-${stamp}.${recordingFileExtension(meta.mimeType)}`;
}

async function requestPersistence(): Promise<void> {
  try {
    if (navigator.storage?.persisted && !(await navigator.storage.persisted())) {
      await navigator.storage.persist?.();
    }
  } catch {
    // best effort: the copy on the page already says to download what matters
  }
}

function Thumbnail({ videoId }: { videoId: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <div
      className="flex aspect-video w-24 shrink-0 items-center justify-center overflow-hidden rounded-lg sm:w-32"
      style={{ background: "var(--color-dark-card)", color: "var(--color-text-muted)" }}
    >
      {failed ? (
        <Music size={18} aria-hidden="true" />
      ) : (
        <img src={youtubeThumbnailUrl(videoId)} alt="" className="size-full object-cover" onError={() => setFailed(true)} />
      )}
    </div>
  );
}

export function RecordingsClient() {
  const [items, setItems] = useState<RecordingItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [offsetMs, setOffsetMs] = useState(0);
  const [balanceDb, setBalanceDb] = useState(0);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Unresolved store failures by recording: only a later write of that same recording clears one
  const [storeFailures, setStoreFailures] = useState<ReadonlyMap<string, StoreFailure>>(() => new Map());
  const settingsRef = useRef<ReplaySettings>({ syncOffsetMs: 0, balanceDb: 0 });
  const pendingSaveRef = useRef<PendingSave | null>(null);
  // The newest values chosen per recording, ahead of a save that is still waiting or writing;
  // a failed save drops its entry so a reopen falls back to what is stored
  const chosenRef = useRef(new Map<string, ReplaySettings>());
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const graphRef = useRef<AudioContext | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const onPlayerStateRef = useRef<(state: number) => void>(() => {});

  const { mountRef, player, ready, errorCode, embedBlocked, createPlayer } = useYouTubePlayer({
    controls: true,
    onStateChange: (state) => onPlayerStateRef.current(state),
  });

  useEffect(() => {
    if (!recordingStoreAvailable()) {
      setFailed(true);
      return;
    }
    let cancelled = false;
    const urls: string[] = [];
    void (async () => {
      try {
        const metas = await listRecordings();
        const loaded = await Promise.all(metas.map(async (meta) => {
          const url = URL.createObjectURL(await readRecordingBlob(meta));
          if (cancelled) URL.revokeObjectURL(url);
          else urls.push(url);
          return { meta, url };
        }));
        if (cancelled) return;
        setItems(loaded);
        if (loaded.length > 0) void requestPersistence();
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  useEffect(() => {
    const audio = document.createElement("audio");
    audio.preload = "auto";
    audio.hidden = true;
    audio.dataset.testid = "voice-audio";
    document.body.appendChild(audio);
    audioRef.current = audio;
    return () => {
      audio.pause();
      audio.remove();
      audioRef.current = null;
      void graphRef.current?.close();
      graphRef.current = null;
      gainRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!confirmDeleteId) return;
    const timer = setTimeout(() => setConfirmDeleteId(null), CONFIRM_DELETE_MS);
    return () => clearTimeout(timer);
  }, [confirmDeleteId]);

  const active = items?.find((item) => item.meta.id === activeId) ?? null;
  const activeMeta = active?.meta ?? null;
  const runs = useMemo(
    () => (activeMeta ? buildRuns(activeMeta.timeline, activeMeta.durationMs / 1000) : []),
    [activeMeta],
  );
  const track = useMemo<ReplayTrack | null>(() => (activeMeta
    ? {
        id: activeMeta.id,
        videoId: activeMeta.videoId,
        runs,
        durationSec: activeMeta.durationMs / 1000,
        offsetMs,
        balanceDb,
        config: activeMeta.config,
        events: activeMeta.configEvents,
      }
    : null), [activeMeta, runs, offsetMs, balanceDb]);

  const { onPlayerState, restart } = useVoiceReplay({ player, playerReady: ready, audioRef, gainRef, track });
  onPlayerStateRef.current = onPlayerState;

  const noteStoreResult = useCallback((id: string, failure: StoreFailure | null) => {
    setStoreFailures((prev) => {
      if (failure === null && !prev.has(id)) return prev;
      const next = new Map(prev);
      if (failure) next.set(id, failure);
      else next.delete(id);
      return next;
    });
  }, []);

  // The pending save carries its own id and values: by the time a switch flushes it, the
  // active recording and the sliders already belong to the next one.
  const flushSave = useCallback(async () => {
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    clearTimeout(pending.timer);
    try {
      await updateRecordingSettings(pending.id, pending.settings);
    } catch {
      if (chosenRef.current.get(pending.id) === pending.settings) chosenRef.current.delete(pending.id);
      noteStoreResult(pending.id, "save");
      return;
    }
    noteStoreResult(pending.id, null);
    setItems((prev) => prev?.map((item) => (item.meta.id === pending.id
      ? { ...item, meta: { ...item.meta, ...pending.settings } }
      : item)) ?? prev);
  }, [noteStoreResult]);

  useEffect(() => () => void flushSave(), [flushSave]);

  const changeSettings = (change: Partial<ReplaySettings>) => {
    if (!activeId) return;
    const settings = { ...settingsRef.current, ...change };
    settingsRef.current = settings;
    chosenRef.current.set(activeId, settings);
    setOffsetMs(settings.syncOffsetMs);
    setBalanceDb(settings.balanceDb);
    const pending = pendingSaveRef.current;
    if (pending && pending.id !== activeId) void flushSave();
    else if (pending) clearTimeout(pending.timer);
    pendingSaveRef.current = { id: activeId, settings, timer: setTimeout(() => void flushSave(), SETTINGS_SAVE_MS) };
  };
  const changeOffset = (ms: number) => changeSettings({ syncOffsetMs: clampOffsetMs(ms) });

  // Runs inside the tap: the voice context resumes, the element is unlocked for the later
  // play() the playing event triggers, and the player is built while the gesture is live.
  const listenBack = (item: RecordingItem) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (!graphRef.current) {
      try {
        const ctx = new AudioContext();
        const source = ctx.createMediaElementSource(audio);
        const gain = ctx.createGain();
        gain.gain.value = 0;
        const limiter = createLimiter(ctx);
        source.connect(gain);
        gain.connect(limiter);
        limiter.connect(ctx.destination);
        graphRef.current = ctx;
        gainRef.current = gain;
      } catch {
        // no Web Audio: the element plays at its own volume and the balance stays put
      }
    }
    void graphRef.current?.resume();
    audio.pause();
    if (audio.src !== item.url) audio.src = item.url;
    void audio.play().catch(() => {});
    audio.pause();

    void flushSave();
    restart();
    const settings = chosenRef.current.get(item.meta.id) ?? {
      syncOffsetMs: clampOffsetMs(item.meta.syncOffsetMs ?? item.meta.defaultOffsetMs),
      balanceDb: clampBalanceDb(item.meta.balanceDb),
    };
    settingsRef.current = settings;
    setOffsetMs(settings.syncOffsetMs);
    setBalanceDb(settings.balanceDb);
    setActiveId(item.meta.id);
    createPlayer();
    const start = replayStartVideoTime(buildRuns(item.meta.timeline, item.meta.durationMs / 1000));
    player.load(item.meta.videoId, start, true);
    requestAnimationFrame(() => stageRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };

  const close = () => {
    void flushSave();
    if (ready) player.pause();
    audioRef.current?.pause();
    setActiveId(null);
  };

  const download = (item: RecordingItem) => {
    const link = document.createElement("a");
    link.href = item.url;
    link.download = fileName(item.meta);
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const remove = async (item: RecordingItem) => {
    if (confirmDeleteId !== item.meta.id) {
      setConfirmDeleteId(item.meta.id);
      return;
    }
    setConfirmDeleteId(null);
    await flushSave();
    try {
      await deleteRecording(item.meta.id);
    } catch {
      noteStoreResult(item.meta.id, "delete");
      return;
    }
    noteStoreResult(item.meta.id, null);
    if (activeId === item.meta.id) close();
    chosenRef.current.delete(item.meta.id);
    URL.revokeObjectURL(item.url);
    setItems((prev) => prev?.filter((entry) => entry.meta.id !== item.meta.id) ?? prev);
  };

  return (
    <main className="relative flex min-h-dvh flex-col items-center overflow-x-hidden pb-[max(env(safe-area-inset-bottom),2.5rem)] pl-[max(env(safe-area-inset-left),1rem)] pr-[max(env(safe-area-inset-right),1rem)] pt-[max(env(safe-area-inset-top),2.5rem)]">
      <div className="w-full max-w-2xl">
        <Link
          href="/"
          className="mb-2 flex min-h-10 w-fit items-center gap-1.5 py-2 text-sm transition-colors hover:brightness-125"
          style={{ color: "var(--color-text-muted)", fontFamily: "var(--font-display)" }}
        >
          <ArrowLeft size={14} />
          Back to Home
        </Link>
        <h1 className="text-2xl font-bold tracking-tight" style={{ fontFamily: "var(--font-display)", color: "var(--color-text-primary)" }}>
          My recordings
        </h1>
        <p className="mt-1.5 text-xs leading-5" style={{ color: "var(--color-text-muted)" }}>
          Your voice from the turns you recorded, played back over the song. Saved on this device only, and
          Safari can clear them after 7 days without a visit, so download the ones you want to keep.
        </p>
        {storeFailures.size > 0 && (
          <p role="alert" className="mt-3 space-y-1 text-xs" style={{ color: "var(--color-danger)" }}>
            {[...new Set(storeFailures.values())].map((failure) => (
              <span key={failure} className="block">{STORE_FAILURE_TEXT[failure]}</span>
            ))}
          </p>
        )}
      </div>

      {/* The player exists before any tap so it can be built inside one; until a recording
          is open the box is parked off-screen, and it only ever plays while visible. */}
      <section
        ref={stageRef}
        data-testid="listen-back"
        aria-hidden={!active}
        inert={!active}
        className={active
          ? "mt-6 w-full max-w-2xl rounded-2xl p-3 shadow-[var(--shadow-elevation-1)] sm:p-4"
          : "pointer-events-none absolute -left-[9999px] top-0 h-px w-px overflow-hidden opacity-0"}
        style={active ? { background: "var(--color-dark-surface)" } : undefined}
      >
        {active && (
          <div className="mb-3 flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-bold" style={{ fontFamily: "var(--font-display)", color: "var(--color-text-primary)" }}>
                {active.meta.title ?? "Untitled song"}
              </p>
              <p className="text-[11px]" style={{ color: "var(--color-text-muted)" }}>
                {describeConfig(active.meta.config, active.meta.configEvents).join(", ")}
              </p>
            </div>
            <button
              onClick={close}
              className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition-[filter] duration-150 hover:brightness-125"
              style={{ background: "var(--color-dark-card)", color: "var(--color-text-secondary)" }}
              aria-label="Close listen back"
            >
              <X size={15} />
            </button>
          </div>
        )}

        <div className="relative w-full overflow-hidden rounded-xl" style={{ aspectRatio: "16 / 9", background: "#000" }}>
          <div ref={mountRef} className="absolute inset-0" />
          {active && (embedBlocked || errorCode !== null) && (
            <div
              className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center"
              style={{ background: "color-mix(in srgb, var(--color-dark-surface) 90%, transparent)" }}
            >
              <VideoOff size={24} style={{ color: "var(--color-danger)" }} />
              <p className="text-sm font-semibold" style={{ fontFamily: "var(--font-display)", color: "var(--color-text-primary)" }}>
                {embedBlocked ? "This video cannot be embedded" : "Video unavailable"}
              </p>
              <p className="text-xs" style={{ color: "var(--color-text-muted)" }}>
                Your voice is still here: download it to keep it.
              </p>
            </div>
          )}
        </div>

        {active && (
          <div className="mt-4 space-y-4">
            <div>
              <div className="flex items-center gap-2">
                <Timer size={14} style={{ color: "var(--color-primary)" }} />
                <span className="text-sm font-medium" style={{ fontFamily: "var(--font-display)", color: "var(--color-text-primary)" }}>
                  Voice timing
                </span>
                <span className="ml-auto text-[11px] tabular-nums" style={{ color: "var(--color-text-secondary)" }}>
                  {offsetLabel(offsetMs)}
                </span>
              </div>
              <div className="mt-1 flex items-center gap-2">
                <button
                  onClick={() => changeOffset(settingsRef.current.syncOffsetMs - OFFSET_NUDGE_MS)}
                  className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-lg shadow-[var(--shadow-control)] transition-[filter] duration-150 hover:brightness-125"
                  style={{ background: "var(--color-dark-card)", color: "var(--color-text-secondary)" }}
                  aria-label={`Play the voice ${OFFSET_NUDGE_MS} ms later`}
                >
                  <Minus size={14} />
                </button>
                <Slider
                  min={-SYNC_OFFSET_LIMIT_MS}
                  max={SYNC_OFFSET_LIMIT_MS}
                  step={OFFSET_NUDGE_MS}
                  value={[offsetMs]}
                  onValueChange={(next) => changeOffset(typeof next === "number" ? next : next[0] ?? offsetMs)}
                  aria-label="Voice timing in milliseconds"
                  className="[&_[data-slot=slider-control]]:h-10"
                />
                <button
                  onClick={() => changeOffset(settingsRef.current.syncOffsetMs + OFFSET_NUDGE_MS)}
                  className="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-lg shadow-[var(--shadow-control)] transition-[filter] duration-150 hover:brightness-125"
                  style={{ background: "var(--color-dark-card)", color: "var(--color-text-secondary)" }}
                  aria-label={`Play the voice ${OFFSET_NUDGE_MS} ms earlier`}
                >
                  <Plus size={14} />
                </button>
              </div>
              <p className="mt-1 text-[10px]" style={{ color: "var(--color-text-muted)" }}>
                Slide right if your voice sounds late. Starts at {active.meta.defaultOffsetMs} ms, the delay this device
                reported while you sang.{" "}
                {offsetMs !== active.meta.defaultOffsetMs && (
                  <button
                    onClick={() => changeOffset(active.meta.defaultOffsetMs)}
                    className="cursor-pointer font-semibold underline underline-offset-2"
                    style={{ color: "var(--color-primary-soft)" }}
                  >
                    Reset
                  </button>
                )}
              </p>
            </div>

            <div>
              <div className="flex items-center gap-2">
                <SlidersHorizontal size={14} style={{ color: "var(--color-primary)" }} />
                <span className="text-sm font-medium" style={{ fontFamily: "var(--font-display)", color: "var(--color-text-primary)" }}>
                  Voice vs music
                </span>
                <span className="ml-auto text-[11px] tabular-nums" style={{ color: "var(--color-text-secondary)" }}>
                  {balanceLabel(balanceDb)}
                </span>
              </div>
              <Slider
                min={-BALANCE_MAX_DB}
                max={BALANCE_MAX_DB}
                step={1}
                value={[balanceDb]}
                onValueChange={(next) => changeSettings({ balanceDb: clampBalanceDb(typeof next === "number" ? next : next[0] ?? balanceDb) })}
                aria-label="Voice level against the music in decibels"
                className="mt-1 [&_[data-slot=slider-control]]:h-10"
              />
            </div>
          </div>
        )}
      </section>

      <div className="mt-6 w-full max-w-2xl">
        {items === null && !failed && (
          <div className="flex justify-center py-20">
            <div
              className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
              style={{ borderColor: "var(--color-primary)", borderTopColor: "transparent" }}
            />
          </div>
        )}

        {failed && (
          <p className="py-20 text-center text-sm" style={{ color: "var(--color-danger)" }}>
            This browser cannot open the recordings saved on this device.
          </p>
        )}

        {items?.length === 0 && (
          <div className="py-20 text-center">
            <p className="text-sm" style={{ color: "var(--color-text-muted)" }}>
              No recordings yet
            </p>
            <p className="mt-1 text-xs" style={{ color: "var(--color-text-muted)", opacity: 0.6 }}>
              Tap Record my turn while you sing, and it shows up here.
            </p>
          </div>
        )}

        {items && items.length > 0 && (
          <ul className="space-y-3">
            {items.map((item) => {
              const isActive = item.meta.id === activeId;
              const confirming = confirmDeleteId === item.meta.id;
              return (
                <li
                  key={item.meta.id}
                  data-testid="recording-card"
                  data-bytes={item.meta.bytes}
                  className={`flex gap-3 rounded-xl p-3 shadow-[var(--shadow-elevation-1)] ${SURFACE_LIFT}`}
                  style={{
                    background: "var(--color-dark-surface)",
                    outline: isActive ? "2px solid var(--color-primary)" : undefined,
                  }}
                >
                  <Thumbnail videoId={item.meta.videoId} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-bold" style={{ fontFamily: "var(--font-display)", color: "var(--color-text-primary)" }}>
                      {item.meta.title ?? "Untitled song"}
                    </p>
                    <p className="mt-0.5 text-xs tabular-nums" style={{ color: "var(--color-text-muted)" }}>
                      {new Date(item.meta.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                      {", "}
                      <span data-testid="recording-duration">{formatDuration(item.meta.durationMs / 1000)}</span>
                      {!item.meta.complete && <span data-testid="recording-cut-short">, cut short</span>}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        onClick={() => listenBack(item)}
                        className="flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-[filter,transform] duration-150 hover:brightness-110 active:scale-[0.98]"
                        style={{
                          background: "linear-gradient(135deg, var(--color-primary), color-mix(in oklab, var(--color-primary) 78%, black))",
                          color: "#fff",
                        }}
                      >
                        <Headphones size={14} />
                        Listen back
                      </button>
                      <button
                        onClick={() => download(item)}
                        className="flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-xs font-semibold shadow-[var(--shadow-control)] transition-[filter] duration-150 hover:brightness-125"
                        style={{ background: "var(--color-dark-card)", color: "var(--color-text-secondary)" }}
                      >
                        <Download size={14} />
                        Download voice
                      </button>
                      <button
                        onClick={() => void remove(item)}
                        className="flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-xs font-semibold shadow-[var(--shadow-control)] transition-[filter] duration-150 hover:brightness-125"
                        style={{
                          background: confirming ? "var(--color-danger)" : "var(--color-dark-card)",
                          color: confirming ? "#fff" : "var(--color-danger)",
                        }}
                      >
                        <Trash2 size={14} />
                        {confirming ? "Tap again to delete" : "Delete"}
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </main>
  );
}
