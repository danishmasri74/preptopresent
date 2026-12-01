"use client";

import { holdRecordingLock } from "./live";
import {
  AUDIO_BITS_PER_SECOND,
  AUDIO_TYPES,
  CHUNK_MS,
  VIDEO_BITS_PER_SECOND,
  VIDEO_TYPES,
  pickMimeType,
} from "./shared";
import {
  type FinishPayload,
  type Timeline,
  addAudioChunk,
  addVideoChunk,
  createRecording,
  updateRecording,
} from "./store";

export class RecorderError extends Error {}

type Options = {
  sessionId: string;
  userId: string;
  projectId: string;
  stream: MediaStream;
  video: boolean;
  /** Called when a video part is ready to upload. */
  onPartReady?: () => void;
};

/**
 * Records a rehearsal (architecture §5.2): audio-only Opus for analysis and, when wanted, WebM
 * video for replay. Each 5-second chunk is written to IndexedDB as it arrives; video is cut into
 * upload parts on the way in. Pausing the rehearsal pauses both recorders, so the audio lines up
 * with the slide timeline's speaking time.
 */
export class Recorder {
  private audio: MediaRecorder;
  private video: MediaRecorder | null;
  private audioSeq = 0;
  private videoSeq = 0;
  private writes: Promise<unknown> = Promise.resolve();
  private failed: unknown = null;
  private timeline: Timeline | null = null;
  private releaseLock: (() => void) | null = null;
  readonly sessionId: string;
  readonly hasVideo: boolean;

  private onPartReady: (() => void) | undefined;

  private constructor(
    sessionId: string,
    audio: MediaRecorder,
    video: MediaRecorder | null,
    releaseLock: () => void,
    onPartReady?: () => void,
  ) {
    this.sessionId = sessionId;
    this.releaseLock = releaseLock;
    this.onPartReady = onPartReady;
    this.audio = audio;
    this.video = video;
    this.hasVideo = video !== null;
  }

  /** Creates the on-device record and starts both recorders. Throws RecorderError if it can't. */
  static async start(opts: Options): Promise<Recorder> {
    if (typeof MediaRecorder === "undefined") {
      throw new RecorderError("This browser can't record. Use the latest Chrome, Edge or Firefox.");
    }
    const supported = (t: string) => MediaRecorder.isTypeSupported(t);
    const audioType = pickMimeType(AUDIO_TYPES, supported);
    if (!audioType) throw new RecorderError("This browser can't record audio in a format we use.");
    const audioTracks = opts.stream.getAudioTracks();
    if (!audioTracks.length) throw new RecorderError("No microphone is connected.");

    const audio = new MediaRecorder(new MediaStream(audioTracks), {
      mimeType: audioType,
      audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
    });
    let video: MediaRecorder | null = null;
    const videoType = opts.video ? pickMimeType(VIDEO_TYPES, supported) : null;
    if (opts.video && videoType && opts.stream.getVideoTracks().length) {
      video = new MediaRecorder(opts.stream, {
        mimeType: videoType,
        videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
        audioBitsPerSecond: 64_000,
      });
    }

    // Lock first, so no other tab mistakes the new recording for an abandoned one.
    const releaseLock = await holdRecordingLock(opts.sessionId);
    try {
      await createRecording({
        sessionId: opts.sessionId,
        userId: opts.userId,
        projectId: opts.projectId,
        audioType,
        hasVideo: video !== null,
        createdAt: Date.now(),
      });
    } catch {
      releaseLock();
      throw new RecorderError(
        "Your browser isn't letting us save the recording on this device. Check that it isn't in a strict private mode, then try again.",
      );
    }

    const rec = new Recorder(opts.sessionId, audio, video, releaseLock, opts.onPartReady);
    rec.wire();
    audio.start(CHUNK_MS);
    video?.start(CHUNK_MS);
    return rec;
  }

  private queue(write: () => Promise<unknown>) {
    this.writes = this.writes.then(write).catch((error) => {
      // A failed write (e.g. the disk is full) is reported when the recording stops.
      this.failed ??= error;
    });
  }

  private wire() {
    this.audio.ondataavailable = (e) => {
      if (!e.data.size) return;
      const seq = ++this.audioSeq;
      const timeline = this.timeline;
      this.queue(() => addAudioChunk(this.sessionId, seq, e.data, timeline));
    };
    if (this.video) {
      this.video.ondataavailable = (e) => {
        if (!e.data.size) return;
        const seq = ++this.videoSeq;
        this.queue(async () => {
          if (await addVideoChunk(this.sessionId, seq, e.data)) this.onPartReady?.();
        });
      };
    }
  }

  /** The live screen reports its timeline here; it's saved with the next audio chunk. */
  setTimeline(timeline: Timeline) {
    this.timeline = timeline;
  }

  pause() {
    if (this.audio.state === "recording") this.audio.pause();
    if (this.video?.state === "recording") this.video.pause();
  }

  resume() {
    if (this.audio.state === "paused") this.audio.resume();
    if (this.video?.state === "paused") this.video.resume();
  }

  /**
   * Stops recording, waits for the last chunks to be saved, seals the final video part and
   * stores how the talk ended. After this the uploader takes over.
   */
  async stop(finish: FinishPayload): Promise<void> {
    await Promise.all([stopRecorder(this.audio), this.video ? stopRecorder(this.video) : null]);
    await this.writes;
    if (this.video) await addVideoChunk(this.sessionId, ++this.videoSeq, null, true);
    await updateRecording(this.sessionId, () => ({
      recordingDone: true,
      finish,
      timeline: { durationMs: finish.durationMs, events: finish.events },
    }));
    this.releaseLock?.();
    this.releaseLock = null;
    if (this.failed) {
      throw new RecorderError(
        "Part of your recording couldn't be saved on this device (it may be out of space).",
      );
    }
  }

  /** Stops without keeping the finish details (the page is going away mid-run). */
  abandon() {
    for (const r of [this.audio, this.video]) {
      if (r && r.state !== "inactive") r.stop();
    }
    this.releaseLock?.();
    this.releaseLock = null;
  }
}

/** Resolves after the recorder's final dataavailable has fired. */
function stopRecorder(r: MediaRecorder): Promise<void> {
  if (r.state === "inactive") return Promise.resolve();
  return new Promise((resolve) => {
    r.addEventListener("stop", () => resolve(), { once: true });
    r.stop();
  });
}
