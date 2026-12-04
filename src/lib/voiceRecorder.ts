// One recorded turn. Framework-free because the turn can end inside a React unmount,
// and the save must not depend on a mounted component.

import { isIOSDevice } from "./audioRoutes";
import { detectBrowser } from "./browser";
import { createLogger } from "./logger";
import { warmRecordingStore, writeRecording, type RecordingMeta } from "./recordingStore";
import {
  appendConfigChange,
  diffConfig,
  latencyOffsetMs,
  type RecordingConfig,
} from "./recordingTimeline";

const log = createLogger("Recording");

const CHUNK_MS = 1000;
const STOP_FALLBACK_MS = 3000;

// What the singing pipeline lends a recorder. It only reads the stream, so the published
// track and the capture behind it stay owned by the pipeline.
export interface VoiceTap {
  stream: MediaStream;
  ctx: AudioContext;
  micGain: () => number;
  inputLatency?: number;
}

export type RecordingRoomConfig = Omit<RecordingConfig, "micGain">;

export interface VoiceRecording {
  readonly id: string;
  readonly videoId: string;
  elapsed: () => number;
  // ageSec: how long ago the player position was read, so a slow read is not drift
  mark: (videoSeconds: number, playing: boolean, ageSec: number) => void;
  setConfig: (config: RecordingRoomConfig) => void;
  setTitle: (title: string | null) => void;
  stop: () => void;
}

interface StartOptions {
  tap: VoiceTap;
  mimeType: string;
  videoId: string;
  title: string | null;
  config: RecordingRoomConfig;
  onSaved: (id: string) => void;
  // savedSec: the length of what the store kept before it refused a write, 0 for nothing
  onFailed: (savedSec: number) => void;
  onEnded: () => void;
}

// Every iOS browser is WebKit, and home screen apps and in-app browsers drop the Safari
// token, so iOS is matched by device; WebKit records AAC in MP4 everywhere.
export function prefersMp4Recording(): boolean {
  return isIOSDevice() || detectBrowser().name === "Safari";
}

function finitePositive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function startVoiceRecording({ tap, mimeType, videoId, title, config, onSaved, onFailed, onEnded }: StartOptions): VoiceRecording | null {
  const { ctx } = tap;
  if (ctx.state !== "running") return null;
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(tap.stream, { mimeType });
  } catch (err) {
    log.warn("MediaRecorder refused the voice stream:", err);
    return null;
  }
  warmRecordingStore();

  // The context's clock renders the recorded audio, so the timeline is written on it;
  // a context that stops rendering ends the recording before the two can diverge.
  const startedAt = ctx.currentTime;
  let endedAt: number | null = null;
  const elapsed = () => Math.max(0, (endedAt ?? ctx.currentTime) - startedAt);
  // The audio ends at stop() or the recorder's own stop, not when the last write lands
  const freeze = () => { endedAt ??= ctx.currentTime; };

  let roomConfig = config;
  let micGain = tap.micGain();
  const meta: RecordingMeta = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    videoId,
    title,
    mimeType: recorder.mimeType || mimeType,
    durationMs: 0,
    bytes: 0,
    complete: false,
    timeline: [],
    config: { ...config, micGain },
    configEvents: [],
    latency: {
      base: finitePositive(ctx.baseLatency),
      output: finitePositive(ctx.outputLatency),
      input: finitePositive(tap.inputLatency),
    },
    defaultOffsetMs: 0,
    syncOffsetMs: null,
    balanceDb: 0,
  };
  meta.defaultOffsetMs = latencyOffsetMs(meta.latency);

  let seq = 0;
  let storedBytes = 0;
  let storedMs = 0;
  let failed = false;
  let stopping = false;
  let finished = false;
  let queue: Promise<void> = Promise.resolve();

  // Bytes count only once written, so the meta never claims a chunk the store lost
  const persist = (chunk?: { seq: number; blob: Blob }, complete = false) => {
    queue = queue.then(async () => {
      if (failed) return;
      const bytes = storedBytes + (chunk?.blob.size ?? 0);
      if (bytes === 0) return;
      const durationMs = Math.round(elapsed() * 1000);
      const snapshot: RecordingMeta = {
        ...meta,
        bytes,
        durationMs,
        complete,
        timeline: [...meta.timeline],
        configEvents: [...meta.configEvents],
        latency: { ...meta.latency },
      };
      try {
        await writeRecording(snapshot, chunk);
        storedBytes = bytes;
        storedMs = durationMs;
      } catch (err) {
        failed = true;
        log.error("Saving a recording failed:", err);
        stop();
      }
    });
    return queue;
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    freeze();
    ctx.removeEventListener("statechange", onContextState);
    void persist(undefined, true).then(() => {
      if (failed) onFailed(storedBytes > 0 ? storedMs / 1000 : 0);
      else if (storedBytes > 0) onSaved(meta.id);
    });
    onEnded();
  };

  // The final chunk lands in a later task than stop(), so only onstop finishes
  function stop() {
    if (finished || stopping) return;
    stopping = true;
    freeze();
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // already stopping
      }
    }
    setTimeout(finish, STOP_FALLBACK_MS);
  }

  function onContextState() {
    if (ctx.state !== "running") stop();
  }

  recorder.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0) return;
    // A chunk that lands after the stop fallback already finished still belongs to a whole take
    void persist({ seq: seq++, blob: event.data }, finished);
  };
  recorder.onstop = finish;
  recorder.onerror = () => {
    log.warn("MediaRecorder error, saving what was recorded");
    stop();
  };
  ctx.addEventListener("statechange", onContextState);

  try {
    recorder.start(CHUNK_MS);
  } catch (err) {
    ctx.removeEventListener("statechange", onContextState);
    log.warn("MediaRecorder failed to start:", err);
    return null;
  }

  return {
    id: meta.id,
    videoId,
    elapsed,
    mark: (videoSeconds, playing, ageSec) => {
      if (finished || stopping) return;
      const now = elapsed();
      meta.timeline.push({ rec: Math.max(0, now - Math.max(0, ageSec)), video: videoSeconds, playing });
      const gain = tap.micGain();
      if (gain !== micGain) {
        micGain = gain;
        meta.configEvents = appendConfigChange(meta.configEvents, now, { micGain });
      }
      const output = finitePositive(ctx.outputLatency);
      if (output !== undefined && output !== meta.latency.output) {
        meta.latency.output = output;
        meta.defaultOffsetMs = latencyOffsetMs(meta.latency);
      }
    },
    setConfig: (next) => {
      if (finished || stopping) return;
      const change = diffConfig({ ...roomConfig, micGain }, { ...next, micGain });
      roomConfig = next;
      if (change) meta.configEvents = appendConfigChange(meta.configEvents, elapsed(), change);
    },
    setTitle: (next) => {
      if (!finished && next) meta.title = next;
    },
    stop,
  };
}
