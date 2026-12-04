import { describe, expect, it } from "vitest";
import {
  dismissRecordingNotice,
  hostRecordingNotice,
  readRecordingNotice,
  showRecordingNotice,
  subscribeRecordingNotice,
  topRecordingNoticeHost,
} from "~/lib/recordingNotice";

describe("recording notice", () => {
  it("shows in the highest mounted place and falls back as places unmount", () => {
    expect(topRecordingNoticeHost(readRecordingNotice())).toBe(0);
    const leaveRoom = hostRecordingNotice(1);
    const leaveStage = hostRecordingNotice(2);
    expect(topRecordingNoticeHost(readRecordingNotice())).toBe(2);
    leaveStage();
    expect(topRecordingNoticeHost(readRecordingNotice())).toBe(1);
    leaveRoom();
    expect(topRecordingNoticeHost(readRecordingNotice())).toBe(0);
  });

  it("dismisses only the notice it was shown for", () => {
    let changes = 0;
    const unsubscribe = subscribeRecordingNotice(() => { changes++; });
    showRecordingNotice(true, "first");
    const first = readRecordingNotice().notice;
    showRecordingNotice(false, "second");
    if (first) dismissRecordingNotice(first.id);
    expect(readRecordingNotice().notice).toMatchObject({ ok: false, text: "second" });
    const second = readRecordingNotice().notice;
    if (second) dismissRecordingNotice(second.id);
    expect(readRecordingNotice().notice).toBeNull();
    expect(changes).toBe(3);
    unsubscribe();
  });
});
