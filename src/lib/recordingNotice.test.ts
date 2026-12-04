import { describe, expect, it } from "vitest";
import {
  dismissRecordingNotice,
  readRecordingNotice,
  showRecordingNotice,
  subscribeRecordingNotice,
} from "~/lib/recordingNotice";

describe("recording notice", () => {
  it("dismisses only the notice it was shown for", () => {
    let changes = 0;
    const unsubscribe = subscribeRecordingNotice(() => { changes++; });
    showRecordingNotice(true, "first");
    const first = readRecordingNotice();
    showRecordingNotice(false, "second");
    if (first) dismissRecordingNotice(first.id);
    expect(readRecordingNotice()).toMatchObject({ ok: false, text: "second" });
    const second = readRecordingNotice();
    if (second) dismissRecordingNotice(second.id);
    expect(readRecordingNotice()).toBeNull();
    expect(changes).toBe(3);
    unsubscribe();
  });
});
