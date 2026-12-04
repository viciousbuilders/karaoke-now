import { expect, test, type Browser, type Page } from "@playwright/test";
import {
  joinRoom,
  openQueuePanel,
  playerState,
  playerTime,
  playerVideoId,
  probeLiveKitToken,
  seekPlayer,
  startOtherVideo,
  uniqueRoomCode,
  type RoomClient,
} from "./fixtures/room";
import { stubVideoTitle } from "./fixtures/youtubeStub";

const VIDEO_ID = "dQw4w9WgXcQ";
const OTHER_VIDEO_ID = "9bZkp7q19f0";
const PLAYING = 1;
const SYNC_TOLERANCE_S = 0.5;

const clients: RoomClient[] = [];

test.afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.context.close()));
});

async function singWithVideo(browser: Browser, name: string): Promise<RoomClient> {
  const client = await joinRoom(browser, uniqueRoomCode(), name);
  clients.push(client);
  const queue = await openQueuePanel(client);
  await queue.getByRole("button", { name: "Add to Queue" }).click();
  await expect(client.stage.getByRole("heading", { name: "Your turn to sing" })).toBeVisible();
  await client.stage.getByLabel("Search YouTube or paste a link").fill(`https://www.youtube.com/watch?v=${VIDEO_ID}`);
  await client.stage.getByRole("button", { name: "Put on stage" }).click();
  await expect.poll(() => playerVideoId(client.page)).toBe(VIDEO_ID);
  await client.stage.getByRole("button", { name: "Play for everyone" }).click();
  await expect.poll(() => playerState(client.page)).toBe(PLAYING);
  return client;
}

interface StoredRecording {
  syncOffsetMs: number | null;
  complete: boolean;
  bytes: number;
  mimeType: string;
  defaultOffsetMs: number;
  latency: Record<string, number | undefined>;
  configEvents: { change: Record<string, unknown> }[];
}

// Never creates the database: aborting the upgrade leaves a fresh profile untouched
function storedRecordings(page: Page): Promise<StoredRecording[]> {
  return page.evaluate(() => new Promise<StoredRecording[]>((resolve) => {
    const open = indexedDB.open("karaoke-recordings");
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onerror = () => resolve([]);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction("recordings").objectStore("recordings").getAll();
      request.onsuccess = () => {
        db.close();
        resolve(request.result as StoredRecording[]);
      };
      request.onerror = () => {
        db.close();
        resolve([]);
      };
    };
  }));
}

function voiceTime(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const audio = document.querySelector<HTMLAudioElement>('[data-testid="voice-audio"]');
    return audio ? audio.currentTime : null;
  });
}

// Hit testing skips pointer-events: none, so a point on the pill resolving to something
// outside it means a tap there lands on the page beneath
function noticeLetsTapsThrough(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const pill = document.querySelector('[data-testid="recording-notice"]');
    if (!pill) return false;
    const box = pill.getBoundingClientRect();
    const points = [
      [box.left + box.width / 2, box.top + box.height / 2],
      [box.left + 3, box.top + 3],
      [box.right - 3, box.bottom - 3],
    ];
    return points.every(([x, y]) => {
      const hit = document.elementFromPoint(x ?? 0, y ?? 0);
      return hit !== null && !pill.contains(hit);
    });
  });
}

function voicePaused(page: Page): Promise<boolean | null> {
  return page.evaluate(() => document.querySelector<HTMLAudioElement>('[data-testid="voice-audio"]')?.paused ?? null);
}

// The time is part of the Stop button's text but not of its accessible name
function stopButton(client: RoomClient) {
  return client.stage.getByRole("button", { name: "Stop recording", exact: true });
}

async function recordFor(client: RoomClient, elapsed: RegExp): Promise<void> {
  await client.stage.getByRole("button", { name: "Record my turn", exact: true }).click();
  await expect(stopButton(client)).toContainText(elapsed, { timeout: 15_000 });
  await expect(client.stage.getByRole("status")).toHaveText("Recording your turn");
}

test("a singer records a turn and listens back to it over the video", async ({ browser, request }) => {
  const probe = await probeLiveKitToken(request);
  test.skip(probe.credentialsMissing, "LiveKit credentials are not configured for this environment");
  expect(probe.status, probe.body.error ?? "").toBe(200);

  const alice = await singWithVideo(browser, "Alice");
  const record = alice.stage.getByRole("button", { name: "Record my turn", exact: true });
  await expect(record).toBeVisible();

  const recordedFrom = (await playerTime(alice.page)) ?? 0;
  await record.click();
  await expect(stopButton(alice)).toContainText(/0:0[3-9]/, { timeout: 15_000 });
  // The live region says the state once; the ticking time stays out of it and out of the button's name
  await expect(stopButton(alice)).toHaveAccessibleName("Stop recording");
  await expect(stopButton(alice)).toHaveAccessibleDescription(/^Recorded 0:\d\d$/);
  await expect(alice.stage.getByRole("status")).toHaveText("Recording your turn");
  await alice.stage.getByRole("button", { name: "Stop recording", exact: true }).click();
  await expect(alice.page.getByTestId("recording-notice")).toContainText("Saved to My recordings");

  await alice.page.goto("/recordings");
  const card = alice.page.getByTestId("recording-card");
  await expect(card).toHaveCount(1);
  await expect(card).toContainText(stubVideoTitle(VIDEO_ID));
  await expect(card.getByTestId("recording-duration")).toHaveText(/0:0[2-9]/);
  expect(Number(await card.getAttribute("data-bytes"))).toBeGreaterThan(0);

  // Parked before the first tap, so the hidden player can never take keyboard focus
  await expect(alice.page.getByTestId("listen-back")).toHaveAttribute("inert", "");
  await card.getByRole("button", { name: "Listen back" }).click();
  await expect(alice.page.getByTestId("listen-back")).not.toHaveAttribute("inert");
  const player = alice.page.getByTestId("listen-back").locator("iframe");
  await expect(player).toBeVisible();
  await expect.poll(() => playerState(alice.page)).toBe(PLAYING);
  await expect.poll(() => voiceTime(alice.page)).toBeGreaterThan(1);
  await expect(player).toBeVisible();

  // The replay starts the video where the singing started, so the voice runs that far behind it
  const [voice, video] = await Promise.all([voiceTime(alice.page), playerTime(alice.page)]);
  expect(Math.abs((voice ?? 0) - ((video ?? 0) - recordedFrom))).toBeLessThan(SYNC_TOLERANCE_S);
});

test("a recording keeps going through a mute and saves when the singer leaves the stage", async ({ browser, request }) => {
  const probe = await probeLiveKitToken(request);
  test.skip(probe.credentialsMissing, "LiveKit credentials are not configured for this environment");
  expect(probe.status, probe.body.error ?? "").toBe(200);

  const bob = await singWithVideo(browser, "Bob");
  await recordFor(bob, /0:0[1-9]/);

  // exact: "Mute microphone" is a substring of "Unmute microphone"
  await bob.page.getByRole("button", { name: "Mute microphone", exact: true }).click();
  await expect(bob.page.getByRole("button", { name: "Unmute microphone", exact: true })).toBeVisible();
  await expect(stopButton(bob)).toContainText(/0:0[3-9]/, { timeout: 15_000 });

  await bob.stage.getByRole("button", { name: "Finish Turn" }).click();
  await expect(bob.stage.getByRole("heading", { name: "The stage is ready" })).toBeVisible();
  const notice = bob.page.getByTestId("recording-notice");
  await expect(notice).toContainText("Saved to My recordings");
  // The toolbar still answers while the notice floats over the page
  expect(await noticeLetsTapsThrough(bob.page)).toBe(true);
  await bob.page.getByRole("button", { name: "Unmute microphone", exact: true }).click();
  await expect(bob.page.getByRole("button", { name: "Mute microphone", exact: true })).toBeVisible();
  await expect(notice).toBeVisible();

  await expect.poll(async () => (await storedRecordings(bob.page)).filter((r) => r.complete && r.bytes > 0).length).toBe(1);
  const [stored] = await storedRecordings(bob.page);
  expect(stored?.configEvents.some((event) => event.change.micOn === false)).toBe(true);
  test.info().annotations.push({
    type: "recorded",
    description: JSON.stringify({ mimeType: stored?.mimeType, defaultOffsetMs: stored?.defaultOffsetMs, latency: stored?.latency }),
  });

  await bob.page.goto("/recordings");
  const card = bob.page.getByTestId("recording-card");
  await expect(card).toHaveCount(1);
  expect(Number(await card.getAttribute("data-bytes"))).toBeGreaterThan(0);
  await expect(card.getByTestId("recording-duration")).toHaveText(/0:0[3-9]/);
});

test("leaving the room mid-recording saves what was recorded", async ({ browser, request }) => {
  const probe = await probeLiveKitToken(request);
  test.skip(probe.credentialsMissing, "LiveKit credentials are not configured for this environment");
  expect(probe.status, probe.body.error ?? "").toBe(200);

  const carol = await singWithVideo(browser, "Carol");
  await recordFor(carol, /0:0[2-9]/);
  await carol.page.getByRole("button", { name: "Exit Room" }).click();
  await expect(carol.page).toHaveURL(/\/$/);
  const notice = carol.page.getByTestId("recording-notice");
  await expect(notice).toContainText("Saved to My recordings");

  // Still up after an in-app move to /recordings, and Back to Home under it still works
  await carol.page.getByRole("link", { name: "My recordings" }).click();
  await expect(carol.page).toHaveURL(/\/recordings$/);
  await expect(notice).toBeVisible();
  expect(await noticeLetsTapsThrough(carol.page)).toBe(true);
  await carol.page.getByRole("link", { name: "Back to Home" }).click();
  await expect(carol.page).toHaveURL(/\/$/);

  await expect.poll(async () => (await storedRecordings(carol.page)).filter((r) => r.complete && r.bytes > 0).length).toBe(1);
});

test("listen back keeps a timing change made just before closing and never plays over another video", async ({ browser, request }) => {
  const probe = await probeLiveKitToken(request);
  test.skip(probe.credentialsMissing, "LiveKit credentials are not configured for this environment");
  expect(probe.status, probe.body.error ?? "").toBe(200);

  const dana = await singWithVideo(browser, "Dana");
  await recordFor(dana, /0:0[5-9]/);
  await dana.stage.getByRole("button", { name: "Stop recording", exact: true }).click();
  await expect.poll(async () => (await storedRecordings(dana.page)).filter((r) => r.complete).length).toBe(1);

  await dana.page.goto("/recordings");
  const card = dana.page.getByTestId("recording-card");
  const stage = dana.page.getByTestId("listen-back");
  await card.getByRole("button", { name: "Listen back" }).click();
  await expect.poll(() => voiceTime(dana.page)).toBeGreaterThan(0.5);

  // Reopening inside the save delay keeps the newest value on screen
  const [before] = await storedRecordings(dana.page);
  const base = before?.syncOffsetMs ?? before?.defaultOffsetMs ?? 0;
  const nudge = stage.getByRole("button", { name: "Play the voice 10 ms earlier" });
  await nudge.click();
  await card.getByRole("button", { name: "Listen back" }).click();
  await expect(stage).toContainText(`Voice ${base + 10} ms earlier`);

  // Closing inside the save delay must still store the change
  const expected = base + 20;
  await nudge.click();
  await stage.getByRole("button", { name: "Close listen back" }).click();
  await expect.poll(async () => (await storedRecordings(dana.page))[0]?.syncOffsetMs).toBe(expected);

  // A refused save reopens on the stored value, and its alert stays until that recording saves
  type PutWindow = Window & { restorePut?: () => void };
  await dana.page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    (window as PutWindow).restorePut = () => { IDBObjectStore.prototype.put = put; };
    IDBObjectStore.prototype.put = () => { throw new DOMException("refused", "QuotaExceededError"); };
  });
  await card.getByRole("button", { name: "Listen back" }).click();
  await expect(stage).toContainText(`Voice ${expected} ms earlier`);
  await nudge.click();
  await stage.getByRole("button", { name: "Close listen back" }).click();
  const refused = dana.page.getByText("Could not save the voice timing and balance on this device.");
  await expect(refused).toBeVisible();
  await card.getByRole("button", { name: "Listen back" }).click();
  await expect(stage).toContainText(`Voice ${expected} ms earlier`);
  await dana.page.evaluate(() => (window as PutWindow).restorePut?.());
  await nudge.click();
  await stage.getByRole("button", { name: "Close listen back" }).click();
  await expect.poll(async () => (await storedRecordings(dana.page))[0]?.syncOffsetMs).toBe(expected + 10);
  await expect(refused).toBeHidden();

  await card.getByRole("button", { name: "Listen back" }).click();
  await expect(stage).toContainText(`Voice ${expected + 10} ms earlier`);
  await expect.poll(() => voiceTime(dana.page)).toBeGreaterThan(0.5);
  expect(await voicePaused(dana.page)).toBe(false);

  // A suggested video started from the player's controls, at a moment the voice covers
  await startOtherVideo(dana.page, OTHER_VIDEO_ID, (await playerTime(dana.page)) ?? 0);
  await expect.poll(() => playerVideoId(dana.page)).toBe(OTHER_VIDEO_ID);
  await expect.poll(() => playerState(dana.page)).toBe(PLAYING);
  await expect.poll(() => voicePaused(dana.page), { timeout: 1500 }).toBe(true);
  const heldAt = await voiceTime(dana.page);
  await dana.page.waitForTimeout(800);
  expect(await voicePaused(dana.page)).toBe(true);
  expect(await voiceTime(dana.page)).toBe(heldAt);
});

test("a new listen back starts with the first take even after a later take played", async ({ browser, request }) => {
  const probe = await probeLiveKitToken(request);
  test.skip(probe.credentialsMissing, "LiveKit credentials are not configured for this environment");
  expect(probe.status, probe.body.error ?? "").toBe(200);

  // Recording from 0:02, restarting the song and singing past 0:02 again gives two takes
  // over the video time where listen back starts
  const erin = await singWithVideo(browser, "Erin");
  await expect.poll(() => playerTime(erin.page)).toBeGreaterThan(2);
  await recordFor(erin, /0:0[3-9]/);
  await erin.stage.getByRole("button", { name: "Restart from the beginning for everyone" }).click();
  await expect.poll(() => playerTime(erin.page)).toBeLessThan(1);
  await expect(stopButton(erin)).toContainText(/0:0[8-9]/, { timeout: 15_000 });
  await erin.stage.getByRole("button", { name: "Stop recording", exact: true }).click();
  await expect.poll(async () => (await storedRecordings(erin.page)).filter((r) => r.complete).length).toBe(1);

  await erin.page.goto("/recordings");
  const card = erin.page.getByTestId("recording-card");
  const stage = erin.page.getByTestId("listen-back");
  await card.getByRole("button", { name: "Listen back" }).click();
  await expect.poll(() => voiceTime(erin.page)).toBeGreaterThan(0.3);
  expect(await voiceTime(erin.page)).toBeLessThan(2);

  // Before 0:02 only the second take exists, so seeking there moves the voice into it
  await seekPlayer(erin.page, 1);
  await expect.poll(() => voiceTime(erin.page)).toBeGreaterThan(3);
  await stage.getByRole("button", { name: "Close listen back" }).click();

  await card.getByRole("button", { name: "Listen back" }).click();
  await expect.poll(() => playerState(erin.page)).toBe(PLAYING);
  await expect.poll(() => voicePaused(erin.page)).toBe(false);
  expect(await voiceTime(erin.page)).toBeLessThan(2);
});

test("a second save in a row is announced again, and a refused save stays flagged until that recording saves", async ({ browser, request }) => {
  const probe = await probeLiveKitToken(request);
  test.skip(probe.credentialsMissing, "LiveKit credentials are not configured for this environment");
  expect(probe.status, probe.body.error ?? "").toBe(200);

  type MarkWindow = Window & { firstNotice?: Element | null; restorePut?: () => void };
  const fay = await singWithVideo(browser, "Fay");
  await recordFor(fay, /0:0[1-9]/);
  await stopButton(fay).click();
  const notice = fay.page.getByTestId("recording-notice");
  await expect(notice).toContainText("Saved to My recordings");
  await fay.page.evaluate(() => { (window as MarkWindow).firstNotice = document.querySelector('[data-testid="recording-notice"]'); });

  // Same text while the first is still up: only a new node makes the status region speak
  await recordFor(fay, /0:0[1-9]/);
  expect(await fay.page.evaluate(() => (window as MarkWindow).firstNotice?.isConnected)).toBe(true);
  await stopButton(fay).click();
  await expect.poll(() => fay.page.evaluate(() => {
    const now = document.querySelector('[data-testid="recording-notice"]');
    return now !== null && now !== (window as MarkWindow).firstNotice;
  })).toBe(true);
  await expect(notice).toContainText("Saved to My recordings");
  await expect.poll(async () => (await storedRecordings(fay.page)).filter((r) => r.complete).length).toBe(2);

  await fay.page.goto("/recordings");
  const cards = fay.page.getByTestId("recording-card");
  await expect(cards).toHaveCount(2);
  const stage = fay.page.getByTestId("listen-back");
  const refused = fay.page.getByText("Could not save the voice timing and balance on this device.");
  const nudgeAndClose = async (index: number) => {
    await cards.nth(index).getByRole("button", { name: "Listen back" }).click();
    await stage.getByRole("button", { name: "Play the voice 10 ms earlier" }).click();
    await stage.getByRole("button", { name: "Close listen back" }).click();
  };

  await fay.page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    (window as MarkWindow).restorePut = () => { IDBObjectStore.prototype.put = put; };
    IDBObjectStore.prototype.put = () => { throw new DOMException("refused", "QuotaExceededError"); };
  });
  await nudgeAndClose(0);
  await expect(refused).toBeVisible();
  await nudgeAndClose(1);
  await fay.page.evaluate(() => (window as MarkWindow).restorePut?.());

  // The second recording saving does not clear the first one's failure
  await nudgeAndClose(1);
  await expect.poll(async () => (await storedRecordings(fay.page)).filter((r) => r.syncOffsetMs !== null).length).toBe(1);
  await expect(refused).toBeVisible();
  await nudgeAndClose(0);
  await expect.poll(async () => (await storedRecordings(fay.page)).filter((r) => r.syncOffsetMs !== null).length).toBe(2);
  await expect(refused).toBeHidden();
});
