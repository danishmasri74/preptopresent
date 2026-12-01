// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The real actions talk to the server; the uploader gets fakes through its deps instead.
vi.mock("./actions", () => ({}));
vi.mock("@/app/projects/[id]/rehearse/actions", () => ({}));
vi.mock("@/lib/supabase/client", () => ({}));

import { markRecordingLive } from "./live";
import { PART_SIZE } from "./shared";
import {
  addAudioChunk,
  addVideoChunk,
  createRecording,
  getRecording,
  pendingBytes,
  resetDbForTests,
  updateRecording,
} from "./store";
import { Uploader, type UploaderDeps } from "./uploader";

const SESSION = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const USER = "11111111-1111-4111-8111-111111111111";
const bytes = (n: number) => new Blob([new Uint8Array(n)]);
const ok = <T>(data: T) => ({ ok: true as const, data });
const fail = (message: string) => ({ ok: false as const, message });

function fakeDeps(over: Partial<UploaderDeps> = {}) {
  const deps = {
    signPart: vi.fn(async ({ partNumber }: { partNumber: number }) =>
      ok({ url: `https://r2.test/part/${partNumber}` }),
    ),
    completeVideo: vi.fn(async () => ok({ bytes: 1 })),
    confirmAudio: vi.fn(async () => ok(null)),
    discardMedia: vi.fn(async () => ok(null)),
    finishSession: vi.fn(async () => ok({ status: "recorded" })),
    uploadAudio: vi.fn(async () => true),
    put: vi.fn(async () => true),
    online: () => true,
    locks: null,
    ...over,
  };
  return deps as unknown as UploaderDeps & typeof deps;
}

async function recorded(hasVideo = true) {
  await createRecording({
    sessionId: SESSION,
    userId: USER,
    projectId: "22222222-2222-4222-8222-222222222222",
    audioType: "audio/webm;codecs=opus",
    hasVideo,
    createdAt: 0,
  });
  await addAudioChunk(SESSION, 1, bytes(100), {
    durationMs: 75_000,
    events: [{ t_ms: 0, slide: 1, kind: "enter" }],
  });
  await addAudioChunk(SESSION, 2, bytes(50), null);
  if (hasVideo) {
    await addVideoChunk(SESSION, 1, bytes(PART_SIZE + 10));
  }
}

beforeEach(() => {
  resetDbForTests();
  globalThis.indexedDB = new IDBFactory();
  vi.useRealTimers();
});

describe("Uploader", () => {
  it("uploads parts while recording, then finishes, sends audio, completes video and cleans up", async () => {
    await recorded();
    markRecordingLive(SESSION, true);
    const deps = fakeDeps();
    const up = new Uploader(deps);
    up.start(USER);
    await up.process(SESSION);

    // Still recording: the sealed part went up, nothing else.
    expect(deps.put).toHaveBeenCalledTimes(1);
    expect(deps.signPart).toHaveBeenCalledWith({
      sessionId: SESSION,
      partNumber: 1,
      size: PART_SIZE,
    });
    expect(deps.finishSession).not.toHaveBeenCalled();
    expect(up.get(SESSION)?.recording).toBe(true);

    // Recording stops: the last part is sealed and the finish stored.
    markRecordingLive(SESSION, false);
    await addVideoChunk(SESSION, 2, null, true);
    await updateRecording(SESSION, () => ({
      recordingDone: true,
      finish: {
        durationMs: 80_000,
        endedBy: "user",
        events: [{ t_ms: 0, slide: 1, kind: "enter" }],
      },
    }));
    await up.process(SESSION);

    expect(deps.finishSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SESSION, durationMs: 80_000, endedBy: "user" }),
    );
    expect(deps.put).toHaveBeenCalledTimes(2);
    expect(deps.completeVideo).toHaveBeenCalledWith({ sessionId: SESSION, parts: 2 });
    expect(deps.uploadAudio).toHaveBeenCalledWith(
      `${USER}/${SESSION}/audio.webm`,
      expect.any(Blob),
      "audio/webm",
    );
    const audio = vi.mocked(deps.uploadAudio).mock.calls[0][1];
    expect(audio.size).toBe(150);
    expect(deps.confirmAudio).toHaveBeenCalledWith(SESSION);
    expect(await getRecording(SESSION)).toBeUndefined();
    expect(up.get(SESSION)?.phase).toBe("done");
    up.stop();
  });

  it("recovers a recording whose tab went away, using the saved timeline", async () => {
    await recorded(false);
    const deps = fakeDeps();
    const up = new Uploader(deps);
    up.start(USER);
    await up.process(SESSION);
    expect(deps.finishSession).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 75_000, endedBy: "user" }),
    );
    expect(deps.uploadAudio).toHaveBeenCalled();
    expect(deps.completeVideo).not.toHaveBeenCalled();
    expect(up.get(SESSION)?.phase).toBe("done");
    up.stop();
  });

  it("keeps everything on the device when offline and resumes", async () => {
    await recorded(false);
    let online = false;
    const deps = fakeDeps({
      online: () => online,
      uploadAudio: vi.fn(async () => online),
    });
    const up = new Uploader(deps);
    up.start(USER);
    await up.process(SESSION);
    expect(up.get(SESSION)?.phase).toBe("offline");
    expect(await pendingBytes(SESSION)).toBe(150);

    online = true;
    await up.process(SESSION);
    expect(up.get(SESSION)?.phase).toBe("done");
    expect(await getRecording(SESSION)).toBeUndefined();
    up.stop();
  });

  it("backs off on server errors and offers a manual retry after repeated failures", async () => {
    await recorded(false);
    const deps = fakeDeps({ confirmAudio: vi.fn(async () => fail("try later")) });
    const up = new Uploader(deps);
    up.start(USER);
    await up.process(SESSION);
    expect(up.get(SESSION)?.phase).toBe("retrying");
    // Each attempt (normally fired by the backoff timer) counts another failure.
    for (let i = 0; i < 3; i++) await up.process(SESSION);
    expect(up.get(SESSION)?.phase).toBe("error");
    // The audio is still here until the server confirms it.
    expect(await pendingBytes(SESSION)).toBe(150);
    up.stop();
  });

  it("discards a talk under a minute instead of uploading it", async () => {
    await recorded();
    await updateRecording(SESSION, () => ({ recordingDone: true }));
    const deps = fakeDeps({ finishSession: vi.fn(async () => ok({ status: "too_short" })) });
    const up = new Uploader(deps);
    up.start(USER);
    await up.process(SESSION);
    expect(deps.discardMedia).toHaveBeenCalledWith(SESSION);
    expect(deps.put).not.toHaveBeenCalled();
    expect(deps.uploadAudio).not.toHaveBeenCalled();
    expect(await getRecording(SESSION)).toBeUndefined();
    expect(up.get(SESSION)?.phase).toBe("discarded");
    up.stop();
  });

  it("never touches another user's recordings on a shared browser", async () => {
    await recorded(false);
    const deps = fakeDeps();
    const up = new Uploader(deps);
    up.start("33333333-3333-4333-8333-333333333333");
    await up.kick();
    await up.process(SESSION);
    expect(deps.finishSession).not.toHaveBeenCalled();
    expect(await pendingBytes(SESSION)).toBe(150);
    up.stop();
  });
});
