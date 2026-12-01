"use client";

import { finishSession } from "@/app/projects/[id]/rehearse/actions";
import { createClient } from "@/lib/supabase/client";
import { completeVideo, confirmAudio, discardMedia, signPart } from "./actions";
import { isLiveHere, recordingLockName } from "./live";
import { GONE, audioContentType, audioPath } from "./shared";
import {
  type RecordingMeta,
  addVideoChunk,
  audioChunks,
  deleteAudioChunks,
  deletePart,
  deleteRecording,
  getRecording,
  listRecordings,
  pendingBytes,
  pendingParts,
  updateRecording,
} from "./store";

/**
 * Uploads what the recorder buffered (F-31). One per tab. For each rehearsal on this device that
 * belongs to the signed-in user it:
 *   1. uploads sealed video parts as they appear, even while the talk is still going;
 *   2. once recording has stopped (or the recording tab crashed), stores the session's finish;
 *   3. sends the audio file, then completes the video;
 *   4. deletes the local copy only after the server confirms each piece.
 * Network failures are retried with backoff and as soon as the browser is back online. A Web Lock
 * per session keeps two tabs from uploading the same rehearsal.
 */

export type UploadPhase = "uploading" | "offline" | "retrying" | "error" | "done" | "discarded";

export type UploadState = {
  sessionId: string;
  projectId: string;
  phase: UploadPhase;
  /** Bytes still on this device, waiting to upload. */
  pendingBytes: number;
  sentBytes: number;
  recording: boolean;
};

export type UploaderDeps = {
  signPart: typeof signPart;
  completeVideo: typeof completeVideo;
  confirmAudio: typeof confirmAudio;
  discardMedia: typeof discardMedia;
  finishSession: typeof finishSession;
  uploadAudio: (path: string, blob: Blob, contentType: string) => Promise<boolean>;
  put: (url: string, blob: Blob) => Promise<boolean>;
  online: () => boolean;
  locks: LockManager | null;
};

/** Seconds to wait before retry n (then stays at the last value). */
const BACKOFF_S = [2, 5, 15, 30, 60];
/** After this many failed attempts in a row the UI offers a manual retry (auto retry continues). */
const ERROR_AFTER = 4;

class Retry extends Error {}

function defaultDeps(): UploaderDeps {
  return {
    signPart,
    completeVideo,
    confirmAudio,
    discardMedia,
    finishSession,
    async uploadAudio(path, blob, contentType) {
      const { error } = await createClient()
        .storage.from("recordings")
        .upload(path, blob, { upsert: true, contentType });
      return !error;
    },
    async put(url, blob) {
      try {
        const res = await fetch(url, { method: "PUT", body: blob });
        return res.ok;
      } catch {
        return false;
      }
    },
    online: () => navigator.onLine,
    locks: typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null,
  };
}

export class Uploader {
  private userId: string | null = null;
  private states = new Map<string, UploadState>();
  private listeners = new Set<() => void>();
  private running = new Set<string>();
  /** Asked to run again while running: re-run once the current pass ends. */
  private again = new Set<string>();
  private failures = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private snapshot: UploadState[] = [];
  private onOnline = () => void this.kick();

  constructor(private deps: UploaderDeps = defaultDeps()) {}

  /** Starts uploading this user's rehearsals; safe to call again (e.g. from several components). */
  start(userId: string) {
    if (this.userId === userId) {
      void this.kick();
      return;
    }
    this.userId = userId;
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onOnline);
      window.addEventListener("online", this.onOnline);
    }
    void this.kick();
  }

  stop() {
    if (typeof window !== "undefined") window.removeEventListener("online", this.onOnline);
    this.timers.forEach((t) => clearTimeout(t));
    this.timers.clear();
    this.userId = null;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  get(sessionId: string): UploadState | undefined {
    return this.states.get(sessionId);
  }

  /** Forget a finished entry (the UI dismissed it). */
  dismiss(sessionId: string) {
    const s = this.states.get(sessionId);
    if (s && (s.phase === "done" || s.phase === "discarded")) {
      this.states.delete(sessionId);
      this.emit();
    }
  }

  /** Looks for work on every rehearsal stored on this device. */
  async kick(): Promise<void> {
    if (!this.userId) return;
    let metas: RecordingMeta[];
    try {
      metas = await listRecordings();
    } catch {
      return; // IndexedDB unavailable: nothing was buffered here.
    }
    await Promise.all(
      metas.filter((m) => m.userId === this.userId).map((m) => this.process(m.sessionId)),
    );
  }

  /** Runs one rehearsal's upload now (e.g. a new part was sealed, or the user pressed retry). */
  async process(sessionId: string): Promise<void> {
    if (this.running.has(sessionId)) {
      this.again.add(sessionId);
      return;
    }
    const timer = this.timers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.timers.delete(sessionId);
    this.running.add(sessionId);
    try {
      do {
        this.again.delete(sessionId);
        await this.withLock(`ptp-upload-${sessionId}`, () => this.run(sessionId));
      } while (this.again.has(sessionId));
    } finally {
      this.running.delete(sessionId);
    }
  }

  private async withLock(name: string, fn: () => Promise<void>) {
    const locks = this.deps.locks;
    if (!locks) return fn();
    await locks.request(name, { ifAvailable: true }, async (lock) => {
      // Another tab is uploading this rehearsal.
      if (lock) await fn();
    });
  }

  /** True when no tab is recording this session any more. */
  private async recordingStopped(sessionId: string): Promise<boolean> {
    if (isLiveHere(sessionId)) return false;
    const locks = this.deps.locks;
    if (!locks) return true;
    return locks.request(recordingLockName(sessionId), { ifAvailable: true }, async (l) => !!l);
  }

  private set(meta: RecordingMeta, patch: Partial<UploadState>) {
    const prev = this.states.get(meta.sessionId);
    this.states.set(meta.sessionId, {
      sessionId: meta.sessionId,
      projectId: meta.projectId,
      phase: "uploading",
      pendingBytes: 0,
      sentBytes: 0,
      recording: !meta.recordingDone,
      ...prev,
      ...patch,
    });
    this.emit();
  }

  private emit() {
    this.snapshot = [...this.states.values()];
    this.listeners.forEach((l) => l());
  }

  private async run(sessionId: string) {
    let meta = await getRecording(sessionId);
    if (!meta || meta.userId !== this.userId) return;
    try {
      this.set(meta, {
        phase: "uploading",
        recording: !meta.recordingDone,
        pendingBytes: await pendingBytes(sessionId),
      });

      if (!meta.recordingDone) {
        if (!(await this.recordingStopped(sessionId))) {
          // Still recording in some tab: send the parts that are ready and come back later.
          await this.sendParts(meta);
          this.failures.delete(sessionId);
          return;
        }
        meta = await this.recover(meta);
      }

      if (meta.sessionStatus === null) meta = await this.finish(meta);

      if (meta.sessionStatus === "too_short") {
        const r = await this.deps.discardMedia(sessionId);
        if (!r.ok) throw new Retry(r.message);
        await deleteRecording(sessionId);
        this.set(meta, { phase: "discarded", pendingBytes: 0, recording: false });
        this.failures.delete(sessionId);
        return;
      }

      if (meta.hasVideo && !meta.videoDone) meta = await this.finishVideo(meta);
      if (!meta.audioDone) meta = await this.sendAudio(meta);

      await deleteRecording(sessionId);
      this.failures.delete(sessionId);
      this.set(meta, { phase: "done", pendingBytes: 0, recording: false });
    } catch (error) {
      this.fail(meta, error);
    }
  }

  /** The recording tab went away mid-talk: keep what was recorded and finish from the timeline. */
  private async recover(meta: RecordingMeta): Promise<RecordingMeta> {
    if (meta.hasVideo) await addVideoChunk(meta.sessionId, Number.MAX_SAFE_INTEGER, null, true);
    const next = await updateRecording(meta.sessionId, (m) => ({
      recordingDone: true,
      finish: m.finish ?? { ...m.timeline, endedBy: "user" },
    }));
    return next ?? meta;
  }

  private async finish(meta: RecordingMeta): Promise<RecordingMeta> {
    const f = meta.finish ?? { ...meta.timeline, endedBy: "user" as const };
    const r = await this.deps.finishSession({
      projectId: meta.projectId,
      sessionId: meta.sessionId,
      durationMs: Math.max(0, Math.round(f.durationMs)),
      endedBy: f.endedBy,
      events: f.events.length ? f.events : [{ t_ms: 0, slide: 1, kind: "enter" }],
    });
    if (!r.ok) throw new Retry(r.message);
    return (
      (await updateRecording(meta.sessionId, () => ({ sessionStatus: r.data.status }))) ?? meta
    );
  }

  private async sendParts(meta: RecordingMeta) {
    if (!meta.hasVideo || meta.videoDone) return;
    for (const part of await pendingParts(meta.sessionId)) {
      const signed = await this.deps.signPart({
        sessionId: meta.sessionId,
        partNumber: part.partNumber,
        size: part.blob.size,
      });
      if (!signed.ok) {
        if (signed.message === GONE) {
          await this.dropVideo(meta);
          return;
        }
        throw new Retry(signed.message);
      }
      if (!(await this.deps.put(signed.data.url, part.blob))) throw new Retry("part upload failed");
      await deletePart(meta.sessionId, part.partNumber);
      this.progress(meta, part.blob.size);
    }
  }

  private async finishVideo(meta: RecordingMeta): Promise<RecordingMeta> {
    await this.sendParts(meta);
    const fresh = (await getRecording(meta.sessionId)) ?? meta;
    if (fresh.videoDone) return fresh;
    const parts = fresh.nextPart - 1;
    if (parts > 0) {
      const r = await this.deps.completeVideo({ sessionId: meta.sessionId, parts });
      if (!r.ok && r.message !== GONE) throw new Retry(r.message);
    }
    return (await updateRecording(meta.sessionId, () => ({ videoDone: true }))) ?? fresh;
  }

  private async dropVideo(meta: RecordingMeta) {
    for (const part of await pendingParts(meta.sessionId)) {
      await deletePart(meta.sessionId, part.partNumber);
    }
    await updateRecording(meta.sessionId, () => ({ videoDone: true }));
  }

  private async sendAudio(meta: RecordingMeta): Promise<RecordingMeta> {
    const chunks = await audioChunks(meta.sessionId);
    if (chunks.length) {
      const type = audioContentType(meta.audioType);
      const blob = new Blob(
        chunks.map((c) => c.blob),
        { type },
      );
      if (!(await this.deps.uploadAudio(audioPath(meta.userId, meta.sessionId), blob, type))) {
        throw new Retry("audio upload failed");
      }
      const r = await this.deps.confirmAudio(meta.sessionId);
      if (!r.ok && r.message !== GONE) throw new Retry(r.message);
      await deleteAudioChunks(meta.sessionId);
      this.progress(meta, blob.size);
    }
    return (await updateRecording(meta.sessionId, () => ({ audioDone: true }))) ?? meta;
  }

  private progress(meta: RecordingMeta, bytes: number) {
    const prev = this.states.get(meta.sessionId);
    this.set(meta, {
      sentBytes: (prev?.sentBytes ?? 0) + bytes,
      pendingBytes: Math.max(0, (prev?.pendingBytes ?? 0) - bytes),
    });
  }

  private fail(meta: RecordingMeta, error: unknown) {
    const n = (this.failures.get(meta.sessionId) ?? 0) + 1;
    this.failures.set(meta.sessionId, n);
    const offline = !this.deps.online();
    // Being offline is expected and handled; anything else is worth a real error in the console.
    if (!(error instanceof Retry)) {
      if (offline) console.warn("recording upload paused: offline");
      else console.error("recording upload failed", error);
    }
    this.set(meta, { phase: offline ? "offline" : n >= ERROR_AFTER ? "error" : "retrying" });
    // Offline: the "online" event restarts it. Otherwise back off and try again.
    if (!offline) {
      const delay = BACKOFF_S[Math.min(n - 1, BACKOFF_S.length - 1)] * 1000;
      this.timers.set(
        meta.sessionId,
        setTimeout(() => void this.process(meta.sessionId), delay),
      );
    }
  }
}

let shared: Uploader | null = null;

/** The tab's uploader. */
export function uploader(): Uploader {
  shared ??= new Uploader();
  return shared;
}
