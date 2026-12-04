// Pure maths for recorded turns: the voice-to-video timeline and the room config that
// shaped what the singer heard. No player, recorder or React here.

import { computeSyncAction, type SyncAction } from "./syncMath";
import { VOICE_EFFECTS, type VoiceEffect } from "./voiceEffects";
import { resolveGains } from "./volumeModel";

export const RUN_BREAK_S = 0.35;
export const CONFIG_COALESCE_S = 0.3;
export const BALANCE_MAX_DB = 12;
export const SYNC_OFFSET_LIMIT_MS = 1000;

export interface TimelineSample {
  // Seconds on the recording's own clock
  rec: number;
  video: number;
  playing: boolean;
}

// One stretch of continuous playback: video = rec + offset for rec in [recStart, recEnd)
export interface TimelineRun {
  recStart: number;
  recEnd: number;
  offset: number;
}

export interface RecordingConfig {
  effect: VoiceEffect;
  wetDry: number;
  micGain: number;
  micOn: boolean;
  noiseCancellation: boolean;
  master: number;
  music: number;
  deafened: boolean;
  micChecking: boolean;
}

export interface ConfigEvent {
  rec: number;
  change: Partial<RecordingConfig>;
}

export interface ReportedLatency {
  base?: number;
  output?: number;
  input?: number;
}

const MIME_MP4_FIRST = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm"];
const MIME_WEBM_FIRST = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/ogg;codecs=opus"];

// WebKit records WebM only from 18.4 and AAC in MP4 everywhere, so it always gets MP4.
export function pickRecordingMimeType(isSupported: (type: string) => boolean, preferMp4: boolean): string | null {
  for (const type of preferMp4 ? MIME_MP4_FIRST : MIME_WEBM_FIRST) {
    try {
      if (isSupported(type)) return type;
    } catch {
      // a throwing probe is the same answer as "no"
    }
  }
  return null;
}

export function recordingFileExtension(mimeType: string): string {
  const container = mimeType.split(";")[0]?.trim().toLowerCase();
  if (container === "audio/mp4" || container === "video/mp4") return "m4a";
  if (container === "audio/ogg") return "ogg";
  return "webm";
}

// The singer heard the music late by the output latency and the recorder got the voice
// late by the input and graph latency; positive plays the voice that much earlier.
export function latencyOffsetMs({ base, output, input }: ReportedLatency): number {
  const seconds = [base, output, input].reduce<number>(
    (sum, value) => sum + (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0),
    0,
  );
  return clampOffsetMs(Math.round(seconds * 1000));
}

export function clampOffsetMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.max(-SYNC_OFFSET_LIMIT_MS, Math.min(SYNC_OFFSET_LIMIT_MS, Math.round(ms)));
}

export function clampBalanceDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return Math.max(-BALANCE_MAX_DB, Math.min(BALANCE_MAX_DB, Math.round(db)));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : sorted[mid] ?? 0;
}

// The singer's player is never rate-nudged, so a run has slope 1; its offset is a median
// because any one position read can be a delivery tick stale.
export function buildRuns(samples: readonly TimelineSample[], durationSec: number): TimelineRun[] {
  const ordered = samples
    .filter((sample) => Number.isFinite(sample.rec) && Number.isFinite(sample.video))
    .sort((a, b) => a.rec - b.rec);
  const runs: TimelineRun[] = [];
  let current: { recStart: number; offsets: number[] } | null = null;

  const close = (end: number) => {
    if (current && end > current.recStart) {
      runs.push({ recStart: current.recStart, recEnd: end, offset: median(current.offsets) });
    }
    current = null;
  };

  for (const sample of ordered) {
    if (!sample.playing) {
      close(sample.rec);
      continue;
    }
    const offset = sample.video - sample.rec;
    if (current && Math.abs(offset - median(current.offsets)) <= RUN_BREAK_S) {
      current.offsets.push(offset);
      continue;
    }
    close(sample.rec);
    current = { recStart: sample.rec, offsets: [offset] };
  }
  close(durationSec);
  return runs;
}

// Multivalued after a seek back: the take nearest the voice already playing wins, else
// the earliest. Null outside every run, where nothing was sung to the video.
function placeOnRuns(
  runs: readonly TimelineRun[],
  videoTime: number,
  hint: number | null,
): { rec: number; run: number } | null {
  if (!Number.isFinite(videoTime)) return null;
  let best: { rec: number; run: number } | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index];
    if (!run) continue;
    const rec = videoTime - run.offset;
    if (rec < run.recStart || rec >= run.recEnd) continue;
    const score = hint === null || !Number.isFinite(hint) ? rec : Math.abs(rec - hint);
    if (score < bestScore) {
      best = { rec, run: index };
      bestScore = score;
    }
  }
  return best;
}

export function recordingPositionFor(
  runs: readonly TimelineRun[],
  videoTime: number,
  hint: number | null,
): number | null {
  return placeOnRuns(runs, videoTime, hint)?.rec ?? null;
}

// What replay remembers between ticks: the stretch the voice was last placed on, and
// where the voice last was, which stays the take hint while the voice is paused.
export interface VoiceFollow {
  run: number | null;
  voice: number | null;
  persistTicks: number;
}

export const VOICE_FOLLOW_RESET: VoiceFollow = { run: null, voice: null, persistTicks: 0 };

export type VoiceStep = { kind: "pause" } | { kind: "start"; target: number } | SyncAction;

export interface VoiceFollowResult {
  step: VoiceStep;
  // Where the recording is at this video time, for the levels in force there
  position: number | null;
  follow: VoiceFollow;
}

// Crossing into another stretch jumps the target by the gap the video spent paused or
// stalled while the singer sang on, so the voice is moved there instead of rate-nudged.
export function followVoice(
  runs: readonly TimelineRun[],
  videoTime: number,
  offsetMs: number,
  durationSec: number,
  voice: { paused: boolean; time: number },
  follow: VoiceFollow,
): VoiceFollowResult {
  const offsetSec = clampOffsetMs(offsetMs) / 1000;
  const known = voice.paused ? follow.voice : voice.time;
  const placed = placeOnRuns(runs, videoTime, known === null ? null : known - offsetSec);
  const target = placed ? placed.rec + offsetSec : null;
  if (!placed || target === null || target < 0 || target >= durationSec) {
    return { step: { kind: "pause" }, position: null, follow: { run: null, voice: known, persistTicks: 0 } };
  }
  const placedFollow: VoiceFollow = { run: placed.run, voice: target, persistTicks: 0 };
  if (voice.paused) return { step: { kind: "start", target }, position: placed.rec, follow: placedFollow };
  if (follow.run !== null && follow.run !== placed.run) {
    return { step: { kind: "seek", target }, position: placed.rec, follow: placedFollow };
  }
  const decision = computeSyncAction(target, voice.time, true, follow.persistTicks);
  return {
    step: decision.action,
    position: placed.rec,
    follow: { run: placed.run, voice: voice.time, persistTicks: decision.persistTicks },
  };
}

export function replayStartVideoTime(runs: readonly TimelineRun[]): number {
  const first = runs[0];
  return first ? Math.max(0, first.recStart + first.offset) : 0;
}

export function diffConfig(prev: RecordingConfig, next: RecordingConfig): Partial<RecordingConfig> | null {
  const change: Partial<RecordingConfig> = {};
  let changed = false;
  for (const key of Object.keys(next) as (keyof RecordingConfig)[]) {
    if (prev[key] !== next[key]) {
      (change as Record<string, unknown>)[key] = next[key];
      changed = true;
    }
  }
  return changed ? change : null;
}

// A slider drag fires on every step, so a change to the same fields within the
// coalesce window replaces the previous event instead of piling up beside it.
export function appendConfigChange(
  events: readonly ConfigEvent[],
  rec: number,
  change: Partial<RecordingConfig>,
): ConfigEvent[] {
  const last = events[events.length - 1];
  const keys = Object.keys(change).sort().join(",");
  if (last && rec - last.rec <= CONFIG_COALESCE_S && Object.keys(last.change).sort().join(",") === keys) {
    return [...events.slice(0, -1), { rec, change: { ...last.change, ...change } }];
  }
  return [...events, { rec, change }];
}

export function configAt(snapshot: RecordingConfig, events: readonly ConfigEvent[], rec: number): RecordingConfig {
  let config = snapshot;
  for (const event of events) {
    if (event.rec > rec) break;
    config = { ...config, ...event.change };
  }
  return config;
}

// Effect, wet/dry, mic gain and mute are already in the audio. The listening side goes
// through the room's own mix model, the voice standing in as one person at default volume.
export function replayLevels(config: RecordingConfig, balanceDb: number): { music: number; voice: number } {
  const gains = resolveGains({
    people: {},
    tracked: new Map(),
    master: config.master,
    music: config.music,
    micChecking: config.micChecking,
    deafened: config.deafened,
  });
  return { music: Math.round(gains.music), voice: gains.master * 10 ** (clampBalanceDb(balanceDb) / 20) };
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function describeConfig(config: RecordingConfig, events: readonly ConfigEvent[]): string[] {
  const label = VOICE_EFFECTS.find((effect) => effect.id === config.effect)?.label ?? "None";
  const parts = [config.effect === "none" ? "No effect" : `${label}, ${percent(config.wetDry)} wet`];
  parts.push(`Music ${percent(config.music)}`);
  if (config.master !== 1) parts.push(`Master ${percent(config.master)}`);
  if (config.micGain !== 1) parts.push(`Mic ${percent(config.micGain)}`);
  if (config.noiseCancellation) parts.push("Noise cancel on");
  if (events.some((event) => "effect" in event.change || "wetDry" in event.change)) {
    parts.push("Effect changed during the song");
  }
  return parts;
}

export function formatDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
