import { describe, expect, it } from "vitest";
import { computeSyncAction } from "~/lib/syncMath";
import {
  appendConfigChange,
  buildRuns,
  clampBalanceDb,
  configAt,
  CONFIG_COALESCE_S,
  describeConfig,
  diffConfig,
  followVoice,
  formatDuration,
  latencyOffsetMs,
  pickRecordingMimeType,
  recordingFileExtension,
  recordingPositionFor,
  replayLevels,
  replayStartVideoTime,
  RUN_BREAK_S,
  SYNC_OFFSET_LIMIT_MS,
  VOICE_FOLLOW_RESET,
  type RecordingConfig,
  type TimelineSample,
} from "~/lib/recordingTimeline";

const CONFIG: RecordingConfig = {
  effect: "hall",
  wetDry: 0.4,
  micGain: 1,
  micOn: true,
  noiseCancellation: false,
  master: 1,
  music: 0.7,
  deafened: false,
  micChecking: false,
};

function playing(rec: number, video: number): TimelineSample {
  return { rec, video, playing: true };
}

function paused(rec: number, video: number): TimelineSample {
  return { rec, video, playing: false };
}

describe("pickRecordingMimeType", () => {
  it("gives WebKit AAC in MP4 even when it also records WebM", () => {
    expect(pickRecordingMimeType(() => true, true)).toBe("audio/mp4;codecs=mp4a.40.2");
  });

  it("gives Chromium Opus in WebM", () => {
    expect(pickRecordingMimeType(() => true, false)).toBe("audio/webm;codecs=opus");
  });

  it("falls through to the first type the browser supports", () => {
    expect(pickRecordingMimeType((type) => type === "audio/mp4", false)).toBe("audio/mp4");
    expect(pickRecordingMimeType((type) => type.startsWith("audio/webm"), true)).toBe("audio/webm;codecs=opus");
  });

  it("returns null when nothing is supported or the probe throws", () => {
    expect(pickRecordingMimeType(() => false, false)).toBeNull();
    expect(pickRecordingMimeType(() => { throw new Error("no"); }, true)).toBeNull();
  });
});

describe("recordingFileExtension", () => {
  it("maps the reported container, codecs and all", () => {
    expect(recordingFileExtension("audio/mp4;codecs=mp4a.40.2")).toBe("m4a");
    expect(recordingFileExtension("audio/webm;codecs=opus")).toBe("webm");
    expect(recordingFileExtension("audio/ogg; codecs=opus")).toBe("ogg");
  });
});

describe("latencyOffsetMs", () => {
  it("sums the reported latencies into a positive lead for the voice", () => {
    expect(latencyOffsetMs({ base: 0.01, output: 0.04, input: 0.012 })).toBe(62);
  });

  it("ignores latencies the browser does not report", () => {
    expect(latencyOffsetMs({ base: 0.005 })).toBe(5);
    expect(latencyOffsetMs({ base: Number.NaN, output: -1, input: undefined })).toBe(0);
  });

  it("caps at the control's range", () => {
    expect(latencyOffsetMs({ output: 3 })).toBe(SYNC_OFFSET_LIMIT_MS);
  });
});

describe("buildRuns", () => {
  it("joins continuous playback into one slope-1 run that ends at the recording end", () => {
    const runs = buildRuns([playing(0, 30), playing(1, 31.02), playing(2, 31.98), playing(3, 33)], 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ recStart: 0, recEnd: 10 });
    expect(runs[0]!.offset).toBeCloseTo(30, 1);
  });

  it("takes the median so one stale position read cannot bend the run", () => {
    const runs = buildRuns([playing(0, 10), playing(1, 11), playing(2, 11.8), playing(3, 13), playing(4, 14)], 5);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.offset).toBe(10);
  });

  it("ends a run at a pause and skips the paused span", () => {
    const runs = buildRuns([playing(0, 0), paused(5, 5), playing(8, 5)], 12);
    expect(runs).toEqual([
      { recStart: 0, recEnd: 5, offset: 0 },
      { recStart: 8, recEnd: 12, offset: -3 },
    ]);
  });

  it("starts a new run when the video jumps further than the break threshold", () => {
    const runs = buildRuns([playing(0, 0), playing(1, 1), playing(2, 2 + RUN_BREAK_S + 0.5)], 4);
    expect(runs).toHaveLength(2);
    expect(runs[1]).toMatchObject({ recStart: 2, recEnd: 4 });
  });

  it("sorts samples that arrived out of order and drops non-finite ones", () => {
    const runs = buildRuns([playing(2, 2), playing(0, 0), { rec: Number.NaN, video: 1, playing: true }], 3);
    expect(runs).toEqual([{ recStart: 0, recEnd: 3, offset: 0 }]);
  });

  it("has no runs when the video never played", () => {
    expect(buildRuns([paused(0, 0), paused(3, 0)], 5)).toEqual([]);
  });
});

describe("recordingPositionFor", () => {
  const pausedRuns = buildRuns([playing(0, 0), paused(5, 5), playing(8, 5)], 12);

  it("maps video time through the run that covers it", () => {
    expect(recordingPositionFor(pausedRuns, 2, null)).toBe(2);
    expect(recordingPositionFor(pausedRuns, 6, null)).toBe(9);
  });

  it("jumps over the span the video was paused", () => {
    expect(recordingPositionFor(pausedRuns, 4.9, null)).toBeCloseTo(4.9, 10);
    expect(recordingPositionFor(pausedRuns, 5.1, null)).toBeCloseTo(8.1, 10);
  });

  it("is silent outside every run", () => {
    expect(recordingPositionFor(pausedRuns, 20, null)).toBeNull();
    const lateStart = buildRuns([playing(0, 60)], 10);
    expect(recordingPositionFor(lateStart, 30, null)).toBeNull();
  });

  it("after a seek back, prefers the take nearest the voice already playing", () => {
    const runs = buildRuns([playing(0, 0), paused(30, 30), playing(30.5, 10)], 100);
    expect(recordingPositionFor(runs, 20, null)).toBe(20);
    expect(recordingPositionFor(runs, 20, 19)).toBe(20);
    expect(recordingPositionFor(runs, 20, 39)).toBeCloseTo(40.5, 10);
    expect(recordingPositionFor(runs, 35, 29)).toBeCloseTo(55.5, 10);
  });

  it("returns null for a non-finite video time", () => {
    expect(recordingPositionFor(pausedRuns, Number.NaN, null)).toBeNull();
  });
});

describe("followVoice", () => {
  const runs = buildRuns([playing(0, 30)], 20);
  const pausedVoice = { paused: true, time: 0 };

  it("plays the voice early by a positive offset", () => {
    const result = followVoice(runs, 35, 120, 20, pausedVoice, VOICE_FOLLOW_RESET);
    expect(result.step.kind).toBe("start");
    expect(result.step.kind === "start" && result.step.target).toBeCloseTo(5.12, 10);
    expect(result.position).toBeCloseTo(5, 10);
  });

  it("plays the voice late by a negative offset", () => {
    const result = followVoice(runs, 35, -200, 20, pausedVoice, VOICE_FOLLOW_RESET);
    expect(result.step.kind === "start" && result.step.target).toBeCloseTo(4.8, 10);
  });

  it("waits rather than clamping when a late offset puts the target before the start", () => {
    expect(followVoice(runs, 30.1, -200, 20, pausedVoice, VOICE_FOLLOW_RESET).step).toEqual({ kind: "pause" });
  });

  it("stops at the end of the recording", () => {
    expect(followVoice(runs, 49.95, 100, 20, pausedVoice, VOICE_FOLLOW_RESET).step).toEqual({ kind: "pause" });
  });

  it("uses the playing voice minus the offset as the continuity hint", () => {
    const seekBack = buildRuns([playing(0, 0), paused(30, 30), playing(30.5, 10)], 100);
    const later = followVoice(seekBack, 20, 500, 100, { paused: false, time: 41 }, VOICE_FOLLOW_RESET);
    expect(later.position).toBeCloseTo(40.5, 10);
    expect(later.follow.run).toBe(1);
    const earlier = followVoice(seekBack, 20, 500, 100, { paused: false, time: 20.5 }, VOICE_FOLLOW_RESET);
    expect(earlier.position).toBeCloseTo(20, 10);
    expect(earlier.follow.run).toBe(0);
  });

  it("moves the voice straight across a 0.8 s pause boundary that a nudge would take seconds to close", () => {
    const stretched = buildRuns([playing(0, 0), playing(5, 5), paused(10, 10), playing(10.8, 10), playing(15, 14.2)], 20);
    const before = followVoice(stretched, 9.9, 0, 20, { paused: false, time: 9.9 }, VOICE_FOLLOW_RESET);
    expect(before.follow.run).toBe(0);
    const after = followVoice(stretched, 10.15, 0, 20, { paused: false, time: 10.15 }, before.follow);
    expect(after.step.kind).toBe("seek");
    expect(after.step.kind === "seek" && after.step.target).toBeCloseTo(10.95, 10);
    expect(after.follow.run).toBe(1);
    expect(computeSyncAction(10.95, 10.15, true, 0).action.kind).toBe("nudge");
  });

  it("moves the voice straight across a jump smaller than the run break too", () => {
    const stretched = buildRuns([playing(0, 0), paused(10, 10), playing(10.3, 10)], 20);
    const before = followVoice(stretched, 9.95, 0, 20, { paused: false, time: 9.95 }, VOICE_FOLLOW_RESET);
    const after = followVoice(stretched, 10.2, 0, 20, { paused: false, time: 10.2 }, before.follow);
    expect(after.step.kind === "seek" && after.step.target).toBeCloseTo(10.5, 10);
  });

  it("still nudges small drift inside one stretch", () => {
    const first = followVoice(runs, 35, 0, 20, { paused: false, time: 5 }, VOICE_FOLLOW_RESET);
    const next = followVoice(runs, 35.45, 0, 20, { paused: false, time: 5.25 }, first.follow);
    expect(next.step).toEqual({ kind: "nudge", rate: 1.05 });
    expect(next.follow.run).toBe(0);
  });

  it("keeps the nearest take while the voice is paused for a pause or buffer", () => {
    const seekBack = buildRuns([playing(0, 0), paused(30, 30), playing(30.5, 10)], 100);
    const playingLate = followVoice(seekBack, 19.9, 0, 100, { paused: false, time: 40.4 }, VOICE_FOLLOW_RESET);
    const resumed = followVoice(seekBack, 20, 0, 100, { paused: true, time: 40.4 }, playingLate.follow);
    expect(resumed.step.kind === "start" && resumed.step.target).toBeCloseTo(40.5, 10);
    const fresh = followVoice(seekBack, 20, 0, 100, { paused: true, time: 0 }, VOICE_FOLLOW_RESET);
    expect(fresh.step.kind === "start" && fresh.step.target).toBeCloseTo(20, 10);
  });

  it("remembers where the voice was when the video leaves every stretch", () => {
    const result = followVoice(runs, 60, 0, 20, { paused: false, time: 19.9 }, { run: 0, voice: 19.6, persistTicks: 0 });
    expect(result.step).toEqual({ kind: "pause" });
    expect(result.follow).toEqual({ run: null, voice: 19.9, persistTicks: 0 });
  });
});

describe("replayStartVideoTime", () => {
  it("starts where the singing started", () => {
    expect(replayStartVideoTime(buildRuns([paused(0, 42), playing(2, 42)], 10))).toBe(42);
  });

  it("falls back to the top of the video", () => {
    expect(replayStartVideoTime([])).toBe(0);
  });
});

describe("config timeline", () => {
  it("diffs only the fields that moved", () => {
    expect(diffConfig(CONFIG, { ...CONFIG, music: 0.5, effect: "echo" })).toEqual({ music: 0.5, effect: "echo" });
    expect(diffConfig(CONFIG, { ...CONFIG })).toBeNull();
  });

  it("coalesces a drag on one control into its last value", () => {
    let events = appendConfigChange([], 1, { music: 0.6 });
    events = appendConfigChange(events, 1 + CONFIG_COALESCE_S / 2, { music: 0.5 });
    expect(events).toEqual([{ rec: 1 + CONFIG_COALESCE_S / 2, change: { music: 0.5 } }]);
  });

  it("keeps separate events for different controls or after a gap", () => {
    let events = appendConfigChange([], 1, { music: 0.6 });
    events = appendConfigChange(events, 1.1, { master: 1.2 });
    events = appendConfigChange(events, 5, { master: 1.5 });
    expect(events).toHaveLength(3);
  });

  it("replays the events up to a recording time", () => {
    const events = [
      { rec: 2, change: { music: 0.5 } },
      { rec: 4, change: { effect: "echo" as const, music: 0.3 } },
    ];
    expect(configAt(CONFIG, events, 1)).toEqual(CONFIG);
    expect(configAt(CONFIG, events, 2).music).toBe(0.5);
    expect(configAt(CONFIG, events, 9)).toMatchObject({ effect: "echo", music: 0.3, wetDry: 0.4 });
  });
});

describe("replayLevels", () => {
  it("sets the music the way the room set it and the voice as one person at default volume", () => {
    expect(replayLevels(CONFIG, 0)).toEqual({ music: 70, voice: 1 });
  });

  it("follows master into both, capping music at YouTube's scale", () => {
    expect(replayLevels({ ...CONFIG, master: 1.5 }, 0)).toEqual({ music: 70, voice: 1.5 });
    expect(replayLevels({ ...CONFIG, master: 0.5 }, 0)).toEqual({ music: 35, voice: 0.5 });
  });

  it("silences what deafen and the mic check silenced", () => {
    expect(replayLevels({ ...CONFIG, deafened: true }, 0)).toEqual({ music: 0, voice: 0 });
    expect(replayLevels({ ...CONFIG, micChecking: true }, 0).music).toBe(0);
  });

  it("moves only the voice with the balance, in clamped dB", () => {
    expect(replayLevels(CONFIG, 6).voice).toBeCloseTo(1.995, 3);
    expect(replayLevels(CONFIG, -6).voice).toBeCloseTo(0.501, 3);
    expect(replayLevels(CONFIG, 40).voice).toBeCloseTo(replayLevels(CONFIG, 12).voice, 10);
    expect(clampBalanceDb(Number.NaN)).toBe(0);
  });
});

describe("describeConfig", () => {
  it("says the effect and the mix in plain words", () => {
    expect(describeConfig(CONFIG, [])).toEqual(["Hall, 40% wet", "Music 70%"]);
  });

  it("names the fields that differ from the defaults and a mid-song effect change", () => {
    const parts = describeConfig(
      { ...CONFIG, effect: "none", master: 1.5, micGain: 0.8, noiseCancellation: true },
      [{ rec: 3, change: { wetDry: 0.9 } }],
    );
    expect(parts).toEqual(["No effect", "Music 70%", "Master 150%", "Mic 80%", "Noise cancel on", "Effect changed during the song"]);
  });
});

describe("formatDuration", () => {
  it("formats minutes and seconds", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(65.9)).toBe("1:05");
    expect(formatDuration(Number.NaN)).toBe("0:00");
  });
});
