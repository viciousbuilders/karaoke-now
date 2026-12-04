// One recorded turn: a MediaRecorder on the published voice signal plus the timeline
// and config it was sung against. Framework-free, because the turn can end inside a
// React unmount and the save must not depend on a mounted component.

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

/**
 * What the singing pipeline lends a recorder: the stream it publishes, the context that
 * renders it and the gain baked into it. The recorder only reads the stream, so the
 * published track and the capture behind it stay owned by the pipeline.
 */
export interface VoiceTap {
  stream: MediaStream;
  ctx: AudioContext;
  micGain: number;
  inputLatency?: number;
}

export type RecordingRoomConfig = Omit<RecordingConfig, "micGain">;

export interface VoiceRecording {
  readonly id: string;
  readonly videoId: string;
  elapsed: () => number;
  mark: (videoSeconds: number, playing: boolean) => void;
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
  onSaved: (meta: RecordingMeta) => void;
  onEnded: () => void;
}

function finitePositive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function startVoiceRecording({ tap, mimeType, videoId, title, config, onSaved, onEnded }: StartOptions): VoiceRecording | null {
  if (tap.ctx.state !== "running") return null;
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(tap.stream, { mimeType });
  } catch (err) {
    log.warn("MediaRecorder refused the voice stream:", err);
    return null;
  }
  warmRecordingStore();

  const { ctx } = tap;
  // The context's clock is the one that renders the recorded audio, so a suspended
  // context freezes both together; the recording stops on any such state anyway.
  const startedAt = ctx.currentTime;
  const elapsed = () => Math.max(0, ctx.currentTime - startedAt);

  let roomConfig = config;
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
    config: { ...config, micGain: tap.micGain },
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
  let finished = false;
  let queue: Promise<void> = Promise.resolve();

  const persist = (chunk?: { seq: number; blob: Blob }) => {
    meta.durationMs = Math.round(elapsed() * 1000);
    const snapshot: RecordingMeta = {
      ...meta,
      timeline: [...meta.timeline],
      configEvents: [...meta.configEvents],
      latency: { ...meta.latency },
    };
    queue = queue.then(() => writeRecording(snapshot, chunk)).catch((err) => {
      log.error("Saving a recording failed:", err);
    });
    return queue;
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    ctx.removeEventListener("statechange", onContextState);
    meta.complete = true;
    const saved = meta.bytes > 0;
    void persist().then(() => { if (saved) onSaved(meta); });
    onEnded();
  };

  const stop = () => {
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
        return;
      } catch {
        // already stopping; finish below covers it
      }
    }
    finish();
  };

  // A context that leaves "running" stops rendering, and a recording that went on past
  // that point would drift from the wall clock its timeline was written against.
  function onContextState() {
    if (ctx.state !== "running") stop();
  }

  recorder.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0) return;
    meta.bytes += event.data.size;
    void persist({ seq: seq++, blob: event.data });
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
    mark: (videoSeconds, playing) => {
      if (finished) return;
      meta.timeline.push({ rec: elapsed(), video: videoSeconds, playing });
      const output = finitePositive(ctx.outputLatency);
      if (output !== undefined && output !== meta.latency.output) {
        meta.latency.output = output;
        meta.defaultOffsetMs = latencyOffsetMs(meta.latency);
      }
    },
    setConfig: (next) => {
      if (finished) return;
      const change = diffConfig({ ...roomConfig, micGain: tap.micGain }, { ...next, micGain: tap.micGain });
      roomConfig = next;
      if (change) meta.configEvents = appendConfigChange(meta.configEvents, elapsed(), change);
    },
    setTitle: (next) => {
      if (!finished && next) meta.title = next;
    },
    stop,
  };
}
