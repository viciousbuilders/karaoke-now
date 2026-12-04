import { expect, test, type Browser, type Page } from "@playwright/test";
import {
  joinRoom,
  openQueuePanel,
  playerState,
  playerTime,
  playerVideoId,
  probeLiveKitToken,
  uniqueRoomCode,
  type RoomClient,
} from "./fixtures/room";
import { stubVideoTitle } from "./fixtures/youtubeStub";

const VIDEO_ID = "dQw4w9WgXcQ";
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

test("a singer records a turn and listens back to it over the video", async ({ browser, request }) => {
  const probe = await probeLiveKitToken(request);
  test.skip(probe.credentialsMissing, "LiveKit credentials are not configured for this environment");
  expect(probe.status, probe.body.error ?? "").toBe(200);

  const alice = await singWithVideo(browser, "Alice");
  const record = alice.stage.getByRole("button", { name: "Record my turn", exact: true });
  await expect(record).toBeVisible();

  const recordedFrom = (await playerTime(alice.page)) ?? 0;
  await record.click();
  await expect(alice.stage.getByRole("status")).toHaveText(/Recording 0:0[3-9]/, { timeout: 15_000 });
  await alice.stage.getByRole("button", { name: "Stop recording", exact: true }).click();
  await expect(alice.stage.getByRole("status")).toContainText("Saved to My recordings");

  await alice.page.goto("/recordings");
  const card = alice.page.getByTestId("recording-card");
  await expect(card).toHaveCount(1);
  await expect(card).toContainText(stubVideoTitle(VIDEO_ID));
  await expect(card.getByTestId("recording-duration")).toHaveText(/0:0[2-9]/);
  expect(Number(await card.getAttribute("data-bytes"))).toBeGreaterThan(0);

  await card.getByRole("button", { name: "Listen back" }).click();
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
  await bob.stage.getByRole("button", { name: "Record my turn", exact: true }).click();
  await expect(bob.stage.getByRole("status")).toHaveText(/Recording 0:0[1-9]/, { timeout: 15_000 });

  // exact: "Mute microphone" is a substring of "Unmute microphone"
  await bob.page.getByRole("button", { name: "Mute microphone", exact: true }).click();
  await expect(bob.page.getByRole("button", { name: "Unmute microphone", exact: true })).toBeVisible();
  await expect(bob.stage.getByRole("status")).toHaveText(/Recording 0:0[3-9]/, { timeout: 15_000 });

  await bob.stage.getByRole("button", { name: "Finish Turn" }).click();
  await expect(bob.stage.getByRole("heading", { name: "The stage is ready" })).toBeVisible();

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
  await carol.stage.getByRole("button", { name: "Record my turn", exact: true }).click();
  await expect(carol.stage.getByRole("status")).toHaveText(/Recording 0:0[2-9]/, { timeout: 15_000 });
  await carol.page.getByRole("button", { name: "Exit Room" }).click();
  await expect(carol.page).toHaveURL(/\/$/);

  await expect.poll(async () => (await storedRecordings(carol.page)).filter((r) => r.complete && r.bytes > 0).length).toBe(1);
});
