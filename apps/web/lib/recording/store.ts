import type { SlideEvent } from "@/lib/rehearsal";
import { PART_SIZE, fullParts } from "./shared";

/**
 * The on-device buffer for rehearsal recordings (F-31): every recorder chunk lands here first and
 * is deleted only after the server confirms it, so a dropped connection or a closed tab loses
 * nothing. Plain IndexedDB, no library.
 *
 * Stores:
 *   recordings  one row per rehearsal: who it belongs to, how far recording and upload have got
 *   chunks      recorder chunks not yet uploaded, keyed [sessionId, track, seq]
 *   parts       sealed video parts waiting to upload, keyed [sessionId, partNumber]
 */
const DB_NAME = "ptp-recordings";
const DB_VERSION = 1;

export type Track = "audio" | "video";

export type Timeline = { durationMs: number; events: SlideEvent[] };

export type FinishPayload = Timeline & { endedBy: "user" | "time_limit" };

export type RecordingMeta = {
  sessionId: string;
  userId: string;
  projectId: string;
  audioType: string;
  hasVideo: boolean;
  createdAt: number;
  /** Latest timeline, saved with each chunk, so a crashed tab can still finish the session. */
  timeline: Timeline;
  /** Set when the recorder stopped cleanly or was recovered; nothing more will be recorded. */
  recordingDone: boolean;
  finish: FinishPayload | null;
  /** The status finish_session returned ('recorded', 'too_short', …) once it succeeded. */
  sessionStatus: string | null;
  nextPart: number;
  audioDone: boolean;
  videoDone: boolean;
};

export type ChunkRow = { sessionId: string; track: Track; seq: number; blob: Blob };
export type PartRow = { sessionId: string; partNumber: number; blob: Blob };

let dbPromise: Promise<IDBDatabase> | null = null;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });
}

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not available"));
      return;
    }
    const open = indexedDB.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore("recordings", { keyPath: "sessionId" });
      db.createObjectStore("chunks", { keyPath: ["sessionId", "track", "seq"] });
      db.createObjectStore("parts", { keyPath: ["sessionId", "partNumber"] });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

/** Tests only: forget the open connection (fake-indexeddb is reset between tests). */
export function resetDbForTests() {
  void dbPromise?.then((db) => db.close()).catch(() => {});
  dbPromise = null;
}

const chunkRange = (sessionId: string, track: Track) =>
  IDBKeyRange.bound([sessionId, track, 0], [sessionId, track, Number.MAX_SAFE_INTEGER]);
const partRange = (sessionId: string) =>
  IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);

export async function createRecording(
  meta: Omit<
    RecordingMeta,
    | "timeline"
    | "recordingDone"
    | "finish"
    | "sessionStatus"
    | "nextPart"
    | "audioDone"
    | "videoDone"
  >,
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("recordings", "readwrite");
  tx.objectStore("recordings").put({
    ...meta,
    timeline: { durationMs: 0, events: [] },
    recordingDone: false,
    finish: null,
    sessionStatus: null,
    nextPart: 1,
    audioDone: false,
    videoDone: false,
  } satisfies RecordingMeta);
  await done(tx);
}

export async function getRecording(sessionId: string): Promise<RecordingMeta | undefined> {
  const db = await openDb();
  return req<RecordingMeta | undefined>(
    db.transaction("recordings").objectStore("recordings").get(sessionId),
  );
}

export async function listRecordings(): Promise<RecordingMeta[]> {
  const db = await openDb();
  return req<RecordingMeta[]>(db.transaction("recordings").objectStore("recordings").getAll());
}

/** Read-modify-write of one recording row in a single transaction. */
export async function updateRecording(
  sessionId: string,
  change: (meta: RecordingMeta) => Partial<RecordingMeta>,
): Promise<RecordingMeta | undefined> {
  const db = await openDb();
  const tx = db.transaction("recordings", "readwrite");
  const store = tx.objectStore("recordings");
  const meta = await req<RecordingMeta | undefined>(store.get(sessionId));
  let next: RecordingMeta | undefined;
  if (meta) {
    next = { ...meta, ...change(meta) };
    store.put(next);
  }
  await done(tx);
  return next;
}

/** Saves an audio chunk (and the latest timeline with it). */
export async function addAudioChunk(
  sessionId: string,
  seq: number,
  blob: Blob,
  timeline: Timeline | null,
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["chunks", "recordings"], "readwrite");
  tx.objectStore("chunks").put({ sessionId, track: "audio", seq, blob } satisfies ChunkRow);
  if (timeline) {
    const recordings = tx.objectStore("recordings");
    const meta = await req<RecordingMeta | undefined>(recordings.get(sessionId));
    if (meta && !meta.recordingDone) recordings.put({ ...meta, timeline });
  }
  await done(tx);
}

/**
 * Saves a video chunk, then cuts every full 5 MiB part out of the waiting video bytes. With
 * `final`, whatever remains becomes the last part. One transaction, so a crash never leaves a
 * byte in both a chunk and a part (or in neither).
 */
export async function addVideoChunk(
  sessionId: string,
  seq: number,
  blob: Blob | null,
  final = false,
): Promise<number> {
  const db = await openDb();
  const tx = db.transaction(["chunks", "parts", "recordings"], "readwrite");
  const chunks = tx.objectStore("chunks");
  const recordings = tx.objectStore("recordings");
  if (blob && blob.size) {
    chunks.put({ sessionId, track: "video", seq, blob } satisfies ChunkRow);
  }
  const waiting = await req<ChunkRow[]>(chunks.getAll(chunkRange(sessionId, "video")));
  const meta = await req<RecordingMeta | undefined>(recordings.get(sessionId));
  const total = waiting.reduce((n, c) => n + c.blob.size, 0);
  const { parts } = fullParts(total);
  let sealed = 0;
  if (meta && (parts > 0 || (final && total > 0))) {
    const all = new Blob(
      waiting.sort((a, b) => a.seq - b.seq).map((c) => c.blob),
      { type: "video/webm" },
    );
    let next = meta.nextPart;
    let offset = 0;
    const partsStore = tx.objectStore("parts");
    for (let i = 0; i < parts; i++) {
      partsStore.put({
        sessionId,
        partNumber: next++,
        blob: all.slice(offset, offset + PART_SIZE, "video/webm"),
      } satisfies PartRow);
      offset += PART_SIZE;
      sealed++;
    }
    chunks.delete(chunkRange(sessionId, "video"));
    const rest = all.slice(offset, total, "video/webm");
    if (rest.size) {
      if (final) {
        partsStore.put({ sessionId, partNumber: next++, blob: rest } satisfies PartRow);
        sealed++;
      } else {
        // Keep the leftover bytes as one chunk, numbered after the last chunk seen.
        const lastSeq = waiting.reduce((m, c) => Math.max(m, c.seq), 0);
        chunks.put({ sessionId, track: "video", seq: lastSeq, blob: rest } satisfies ChunkRow);
      }
    }
    recordings.put({ ...meta, nextPart: next });
  }
  await done(tx);
  return sealed;
}

export async function audioChunks(sessionId: string): Promise<ChunkRow[]> {
  const db = await openDb();
  const rows = await req<ChunkRow[]>(
    db.transaction("chunks").objectStore("chunks").getAll(chunkRange(sessionId, "audio")),
  );
  return rows.sort((a, b) => a.seq - b.seq);
}

export async function deleteAudioChunks(sessionId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("chunks", "readwrite");
  tx.objectStore("chunks").delete(chunkRange(sessionId, "audio"));
  await done(tx);
}

export async function pendingParts(sessionId: string): Promise<PartRow[]> {
  const db = await openDb();
  const rows = await req<PartRow[]>(
    db.transaction("parts").objectStore("parts").getAll(partRange(sessionId)),
  );
  return rows.sort((a, b) => a.partNumber - b.partNumber);
}

export async function deletePart(sessionId: string, partNumber: number): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("parts", "readwrite");
  tx.objectStore("parts").delete([sessionId, partNumber]);
  await done(tx);
}

/** Bytes still waiting on this device for a session (for progress and the "safe here" note). */
export async function pendingBytes(sessionId: string): Promise<number> {
  const db = await openDb();
  const tx = db.transaction(["chunks", "parts"]);
  const [a, v, p] = await Promise.all([
    req<ChunkRow[]>(tx.objectStore("chunks").getAll(chunkRange(sessionId, "audio"))),
    req<ChunkRow[]>(tx.objectStore("chunks").getAll(chunkRange(sessionId, "video"))),
    req<PartRow[]>(tx.objectStore("parts").getAll(partRange(sessionId))),
  ]);
  return [...a, ...v, ...p].reduce((n, r) => n + r.blob.size, 0);
}

/** Removes everything kept on the device for a session. */
export async function deleteRecording(sessionId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["recordings", "chunks", "parts"], "readwrite");
  tx.objectStore("chunks").delete(chunkRange(sessionId, "audio"));
  tx.objectStore("chunks").delete(chunkRange(sessionId, "video"));
  tx.objectStore("parts").delete(partRange(sessionId));
  tx.objectStore("recordings").delete(sessionId);
  await done(tx);
}
