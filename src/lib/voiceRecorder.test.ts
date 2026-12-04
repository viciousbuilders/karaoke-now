import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./recordingStore", () => ({ warmRecordingStore: vi.fn(), writeRecording: vi.fn() }));

import { detectBrowser } from "./browser";
import { writeRecording, type RecordingMeta } from "./recordingStore";
import { pickRecordingMimeType, type RecordingConfig } from "./recordingTimeline";
import { prefersMp4Recording, startVoiceRecording, type VoiceTap } from "./voiceRecorder";

const write = vi.mocked(writeRecording);

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

function onDevice(userAgent: string, maxTouchPoints = 0) {
  vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
}

describe("prefersMp4Recording", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("picks MP4 on iOS where the UA carries no Safari token", () => {
    for (const ua of [`${IPHONE} Mobile/15E148`, `${IPHONE} Mobile/15E148 Instagram 350.0.0.0`]) {
      onDevice(ua, 5);
      expect(detectBrowser().name).toBe("Unknown");
      expect(prefersMp4Recording()).toBe(true);
    }
  });

  it("picks MP4 for every iOS browser and an iPad asking for the desktop site", () => {
    onDevice(`${IPHONE} CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1`, 5);
    expect(prefersMp4Recording()).toBe(true);
    onDevice(MAC, 5);
    expect(prefersMp4Recording()).toBe(true);
  });

  it("picks MP4 in desktop Safari", () => {
    onDevice(`${MAC} Version/18.4 Safari/605.1.15`);
    expect(prefersMp4Recording()).toBe(true);
  });

  it("keeps WebM for Chromium and Firefox", () => {
    onDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
    expect(prefersMp4Recording()).toBe(false);
    onDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", 5);
    expect(prefersMp4Recording()).toBe(false);
    onDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:133.0) Gecko/20100101 Firefox/133.0");
    expect(prefersMp4Recording()).toBe(false);
  });

  it("gives an iOS 18.4 home screen app AAC in MP4 although it also records WebM", () => {
    onDevice(`${IPHONE} Mobile/15E148`, 5);
    expect(pickRecordingMimeType(() => true, prefersMp4Recording())).toBe("audio/mp4;codecs=mp4a.40.2");
  });
});

class FakeRecorder {
  static last: FakeRecorder;
  state: RecordingState = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(_stream: MediaStream, options: { mimeType: string }) {
    this.mimeType = options.mimeType;
    FakeRecorder.last = this;
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.state = "inactive";
  }

  chunk(bytes: number) {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) });
  }
}

const CONFIG: Omit<RecordingConfig, "micGain"> = {
  effect: "none",
  wetDry: 0,
  micOn: true,
  noiseCancellation: false,
  master: 1,
  music: 0.7,
  deafened: false,
  micChecking: false,
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function startSession() {
  const ctx = {
    state: "running",
    currentTime: 100,
    baseLatency: 0.005,
    outputLatency: 0.02,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const onSaved = vi.fn();
  const onFailed = vi.fn();
  const session = startVoiceRecording({
    tap: { stream: {} as MediaStream, ctx: ctx as unknown as AudioContext, micGain: () => 1 } satisfies VoiceTap,
    mimeType: "audio/webm;codecs=opus",
    videoId: "abc",
    title: "Song",
    config: CONFIG,
    onSaved,
    onFailed,
    onEnded: vi.fn(),
  });
  if (!session) throw new Error("recording did not start");
  return { ctx, session, recorder: FakeRecorder.last, onSaved, onFailed };
}

function lastMeta(): RecordingMeta {
  const call = write.mock.calls[write.mock.calls.length - 1];
  if (!call) throw new Error("nothing written");
  return call[0];
}

describe("startVoiceRecording", () => {
  beforeEach(() => {
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    write.mockReset();
    write.mockResolvedValue(undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("ends the duration at stop, not when a slow final write lands", async () => {
    const { ctx, session, recorder, onSaved } = startSession();
    let release: () => void = () => {};
    write.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    ctx.currentTime = 103;
    recorder.chunk(10);
    await settle();
    ctx.currentTime = 105;
    session.stop();
    session.mark(42, true, 0);
    ctx.currentTime = 105.4;
    recorder.chunk(10);
    recorder.onstop?.();
    ctx.currentTime = 108;
    release();
    await settle();
    expect(write.mock.calls.map(([meta]) => meta.complete)).toEqual([false, false, true]);
    expect(lastMeta()).toMatchObject({ durationMs: 5000, bytes: 20, complete: true });
    expect(lastMeta().timeline.some((sample) => sample.video === 42)).toBe(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("ends the duration when the recorder stops by itself, as it does when the track is unpublished", async () => {
    const { ctx, recorder } = startSession();
    ctx.currentTime = 102;
    recorder.chunk(10);
    ctx.currentTime = 104;
    recorder.onstop?.();
    ctx.currentTime = 107;
    await settle();
    expect(lastMeta()).toMatchObject({ durationMs: 4000, complete: true });
  });

  it("keeps a take whole when its last chunk lands after the stop fallback finished it", async () => {
    vi.useFakeTimers();
    try {
      const { ctx, session, recorder, onSaved } = startSession();
      ctx.currentTime = 101;
      recorder.chunk(10);
      await vi.advanceTimersByTimeAsync(0);
      ctx.currentTime = 102;
      session.stop();
      await vi.advanceTimersByTimeAsync(3000);
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(lastMeta()).toMatchObject({ bytes: 10, complete: true });
      recorder.chunk(10);
      await vi.advanceTimersByTimeAsync(0);
      expect(lastMeta()).toMatchObject({ bytes: 20, complete: true, durationMs: 2000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports how much was kept when the store refuses a later chunk", async () => {
    const { ctx, recorder, onSaved, onFailed } = startSession();
    write.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("quota"));
    for (const at of [101, 102, 103]) {
      ctx.currentTime = at;
      recorder.chunk(10);
      await settle();
    }
    expect(recorder.state).toBe("inactive");
    recorder.onstop?.();
    await settle();
    expect(onFailed).toHaveBeenCalledWith(2);
    expect(onSaved).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(3);
  });

  it("reports nothing kept when the first chunk fails", async () => {
    const { ctx, recorder, onFailed } = startSession();
    write.mockRejectedValueOnce(new Error("quota"));
    ctx.currentTime = 101;
    recorder.chunk(10);
    await settle();
    recorder.onstop?.();
    await settle();
    expect(onFailed).toHaveBeenCalledWith(0);
  });
});
