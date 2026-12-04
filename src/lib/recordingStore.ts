// Recordings live in IndexedDB on this device and nowhere else. Chunks are written as
// the recorder hands them over, so a page that dies mid-song keeps what it had.

import type { ConfigEvent, RecordingConfig, ReportedLatency, TimelineSample } from "./recordingTimeline";

const DB_NAME = "karaoke-recordings";
const DB_VERSION = 1;
const META = "recordings";
const CHUNKS = "chunks";

export interface RecordingMeta {
  id: string;
  createdAt: number;
  videoId: string;
  title: string | null;
  mimeType: string;
  durationMs: number;
  bytes: number;
  complete: boolean;
  timeline: TimelineSample[];
  config: RecordingConfig;
  configEvents: ConfigEvent[];
  latency: ReportedLatency;
  defaultOffsetMs: number;
  syncOffsetMs: number | null;
  balanceDb: number;
}

interface ChunkRow {
  id: string;
  seq: number;
  blob: Blob;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function recordingStoreAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "id" });
      if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS, { keyPath: ["id", "seq"] });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error("IndexedDB open failed"));
    };
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function chunkRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

// Opened when a recording starts, so the first chunk write does not wait on the open
export function warmRecordingStore(): void {
  if (recordingStoreAvailable()) void openDb().catch(() => {});
}

export async function writeRecording(meta: RecordingMeta, chunk?: { seq: number; blob: Blob }): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([META, CHUNKS], "readwrite");
  if (chunk) tx.objectStore(CHUNKS).put({ id: meta.id, seq: chunk.seq, blob: chunk.blob } satisfies ChunkRow);
  tx.objectStore(META).put(meta);
  await done(tx);
}

export async function listRecordings(): Promise<RecordingMeta[]> {
  const db = await openDb();
  const tx = db.transaction(META, "readonly");
  const request = tx.objectStore(META).getAll();
  await done(tx);
  return (request.result as RecordingMeta[])
    .filter((meta) => meta.bytes > 0)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export async function readRecordingBlob(meta: RecordingMeta): Promise<Blob> {
  const db = await openDb();
  const tx = db.transaction(CHUNKS, "readonly");
  const request = tx.objectStore(CHUNKS).getAll(chunkRange(meta.id));
  await done(tx);
  const rows = (request.result as ChunkRow[]).sort((a, b) => a.seq - b.seq);
  return new Blob(rows.map((row) => row.blob), { type: meta.mimeType });
}

export async function updateRecordingSettings(
  id: string,
  settings: Pick<RecordingMeta, "syncOffsetMs" | "balanceDb">,
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(META, "readwrite");
  const store = tx.objectStore(META);
  const request = store.get(id);
  request.onsuccess = () => {
    const meta = request.result as RecordingMeta | undefined;
    if (meta) store.put({ ...meta, ...settings });
  };
  await done(tx);
}

export async function deleteRecording(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([META, CHUNKS], "readwrite");
  tx.objectStore(META).delete(id);
  tx.objectStore(CHUNKS).delete(chunkRange(id));
  await done(tx);
}
