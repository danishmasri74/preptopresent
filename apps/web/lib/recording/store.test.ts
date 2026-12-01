// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { PART_SIZE, checkParts, fullParts, pickMimeType } from "./shared";
import {
  addAudioChunk,
  addVideoChunk,
  audioChunks,
  createRecording,
  deleteRecording,
  getRecording,
  pendingBytes,
  pendingParts,
  resetDbForTests,
} from "./store";

const SESSION = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const bytes = (n: number, fill = 1) => new Blob([new Uint8Array(n).fill(fill)]);

beforeEach(async () => {
  resetDbForTests();
  globalThis.indexedDB = new IDBFactory();
  await createRecording({
    sessionId: SESSION,
    userId: "u1",
    projectId: "p1",
    audioType: "audio/webm;codecs=opus",
    hasVideo: true,
    createdAt: 0,
  });
});

describe("part rules", () => {
  it("cuts whole 5 MiB parts and keeps the rest", () => {
    expect(fullParts(PART_SIZE * 2 + 10)).toEqual({ parts: 2, remainder: 10 });
    expect(fullParts(PART_SIZE - 1)).toEqual({ parts: 0, remainder: PART_SIZE - 1 });
  });

  it("accepts only gap-free parts of the exact size, the last one smaller", () => {
    const ok = [
      { partNumber: 1, size: PART_SIZE },
      { partNumber: 2, size: 100 },
    ];
    expect(checkParts(ok, 2)).toBeNull();
    expect(checkParts(ok, 3)).toMatch(/expected 3/);
    expect(checkParts([{ partNumber: 2, size: 5 }], 1)).toMatch(/missing/);
    expect(
      checkParts(
        [
          { partNumber: 1, size: PART_SIZE - 1 },
          { partNumber: 2, size: 5 },
        ],
        2,
      ),
    ).toMatch(/wrong size/);
    expect(checkParts([], 0)).toMatch(/count/);
  });

  it("picks the first supported recording type", () => {
    expect(pickMimeType(["a", "b", "c"], (t) => t !== "a")).toBe("b");
    expect(pickMimeType(["a"], () => false)).toBeNull();
  });
});

describe("on-device buffer", () => {
  it("keeps audio chunks in order and saves the latest timeline with them", async () => {
    const timeline = {
      durationMs: 10_000,
      events: [{ t_ms: 0, slide: 1, kind: "enter" as const }],
    };
    await addAudioChunk(SESSION, 2, bytes(3, 2), timeline);
    await addAudioChunk(SESSION, 1, bytes(3, 1), null);
    expect((await audioChunks(SESSION)).map((c) => c.seq)).toEqual([1, 2]);
    expect((await getRecording(SESSION))?.timeline).toEqual(timeline);
  });

  it("seals exact 5 MiB video parts as bytes arrive, and the rest when recording stops", async () => {
    const chunk = Math.floor(PART_SIZE / 3) + 1000; // three chunks slightly exceed one part
    expect(await addVideoChunk(SESSION, 1, bytes(chunk))).toBe(0);
    expect(await addVideoChunk(SESSION, 2, bytes(chunk))).toBe(0);
    expect(await addVideoChunk(SESSION, 3, bytes(chunk))).toBe(1);
    expect(await addVideoChunk(SESSION, 4, bytes(chunk))).toBe(0);

    let parts = await pendingParts(SESSION);
    expect(parts.map((p) => [p.partNumber, p.blob.size])).toEqual([[1, PART_SIZE]]);
    expect(await pendingBytes(SESSION)).toBe(chunk * 4);

    expect(await addVideoChunk(SESSION, 5, null, true)).toBe(1);
    parts = await pendingParts(SESSION);
    expect(parts.map((p) => [p.partNumber, p.blob.size])).toEqual([
      [1, PART_SIZE],
      [2, chunk * 4 - PART_SIZE],
    ]);
    expect((await getRecording(SESSION))?.nextPart).toBe(3);
    // Nothing left behind as loose chunks: every byte is in exactly one part.
    expect(await pendingBytes(SESSION)).toBe(chunk * 4);
  });

  it("keeps the recorded bytes intact across the cut", async () => {
    await addVideoChunk(SESSION, 1, bytes(PART_SIZE - 2, 7));
    await addVideoChunk(SESSION, 2, bytes(4, 9));
    await addVideoChunk(SESSION, 3, null, true);
    const [first, last] = await pendingParts(SESSION);
    const a = new Uint8Array(await first.blob.arrayBuffer());
    const b = new Uint8Array(await last.blob.arrayBuffer());
    expect([a[a.length - 3], a[a.length - 2], a[a.length - 1]]).toEqual([7, 9, 9]);
    expect([...b]).toEqual([9, 9]);
  });

  it("deletes everything for a session", async () => {
    await addAudioChunk(SESSION, 1, bytes(10), null);
    await addVideoChunk(SESSION, 1, bytes(10), true);
    await deleteRecording(SESSION);
    expect(await getRecording(SESSION)).toBeUndefined();
    expect(await pendingBytes(SESSION)).toBe(0);
  });
});
