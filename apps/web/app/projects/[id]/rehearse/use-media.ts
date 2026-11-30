"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  type LightingCheck,
  type MediaProblem,
  averageLuma,
  MIC_OK_LEVEL,
  lightingFromLuma,
  mediaProblem,
  micLevel,
} from "@/lib/rehearsal";

export type MediaState =
  | { status: "idle" | "asking" }
  | { status: "ready"; stream: MediaStream; audioOnly: boolean }
  | { status: "problem"; problem: MediaProblem; audioStream: MediaStream | null };

const DEVICE_KEY = "ptp.rehearsal.devices";

type DeviceChoice = { cameraId?: string; micId?: string };

function loadChoice(): DeviceChoice {
  if (typeof window === "undefined") return {};
  try {
    return JSON.parse(localStorage.getItem(DEVICE_KEY) ?? "{}") as DeviceChoice;
  } catch {
    return {};
  }
}

function saveChoice(choice: DeviceChoice) {
  try {
    localStorage.setItem(DEVICE_KEY, JSON.stringify(choice));
  } catch {
    // Remembering devices is a convenience only.
  }
}

function stop(stream: MediaStream | null | undefined) {
  stream?.getTracks().forEach((t) => t.stop());
}

/**
 * Camera and microphone for a rehearsal (F-20/F-22). Asks for both; if the camera is blocked
 * but the mic works, reports `camera_blocked` and keeps the audio stream for an audio-only run.
 */
export function useMedia() {
  const [state, setState] = useState<MediaState>({ status: "asking" });
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [choice, setChoice] = useState<DeviceChoice>(loadChoice);
  const streamRef = useRef<MediaStream | null>(null);

  const listDevices = useCallback(async () => {
    const all = await navigator.mediaDevices.enumerateDevices();
    setCameras(all.filter((d) => d.kind === "videoinput" && d.deviceId));
    setMics(all.filter((d) => d.kind === "audioinput" && d.deviceId));
  }, []);

  const request = useCallback(
    async (wanted: DeviceChoice, audioOnly = false) => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setState({ status: "problem", problem: "unsupported", audioStream: null });
        return;
      }
      setState({ status: "asking" });
      stop(streamRef.current);
      streamRef.current = null;
      const audio: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        ...(wanted.micId ? { deviceId: { exact: wanted.micId } } : {}),
      };
      const video: MediaTrackConstraints = {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        ...(wanted.cameraId ? { deviceId: { exact: wanted.cameraId } } : {}),
      };
      try {
        const stream = await navigator.mediaDevices.getUserMedia(
          audioOnly ? { audio } : { audio, video },
        );
        streamRef.current = stream;
        setState({ status: "ready", stream, audioOnly });
        await listDevices();
        return;
      } catch (error) {
        if (audioOnly) {
          setState({ status: "problem", problem: mediaProblem(error, false), audioStream: null });
          return;
        }
        // Both failed together; find out whether the microphone alone works.
        try {
          const audioStream = await navigator.mediaDevices.getUserMedia({ audio });
          streamRef.current = audioStream;
          setState({ status: "problem", problem: "camera_blocked", audioStream });
          await listDevices();
        } catch (audioError) {
          setState({
            status: "problem",
            problem: mediaProblem(audioError, false),
            audioStream: null,
          });
        }
      }
    },
    [listDevices],
  );

  // Ask once on open, with the devices chosen last time.
  useEffect(() => {
    // Deferred a tick so the request (which updates state) doesn't run inside the effect body.
    const ask = setTimeout(() => void request(loadChoice()), 0);
    return () => {
      clearTimeout(ask);
      stop(streamRef.current);
    };
  }, [request]);

  const choose = useCallback(
    (next: DeviceChoice) => {
      const merged = { ...choice, ...next };
      setChoice(merged);
      saveChoice(merged);
      void request(merged, state.status === "ready" && state.audioOnly);
    },
    [choice, request, state],
  );

  /** Continue without the camera (from the camera-blocked screen). */
  const continueAudioOnly = useCallback(() => {
    if (state.status === "problem" && state.audioStream) {
      setState({ status: "ready", stream: state.audioStream, audioOnly: true });
    } else {
      void request(choice, true);
    }
  }, [state, request, choice]);

  const retry = useCallback(() => void request(choice), [request, choice]);

  /** Hands the stream to the caller (e.g. at the end of the run) so it can be stopped. */
  const release = useCallback(() => {
    stop(streamRef.current);
    streamRef.current = null;
  }, []);

  return { state, cameras, mics, choice, choose, continueAudioOnly, retry, release };
}

/** Live microphone level (0..1) and whether a speaking voice has been heard recently. */
export function useMicLevel(stream: MediaStream | null) {
  const [level, setLevel] = useState(0);
  const [heardAt, setHeardAt] = useState<number | null>(null);

  useEffect(() => {
    if (!stream || !stream.getAudioTracks().length) return;
    const AudioCtx = window.AudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    // Browsers may start an AudioContext suspended until the user interacts with the page;
    // a suspended analyser reads silence, so resume now and again on the first click or key.
    const resume = () => {
      if (ctx.state === "suspended") void ctx.resume();
    };
    resume();
    window.addEventListener("pointerdown", resume);
    window.addEventListener("keydown", resume);
    const samples = new Float32Array(analyser.fftSize);
    const tick = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const value = micLevel(samples);
      setLevel(value);
      if (value >= MIC_OK_LEVEL) setHeardAt(Date.now());
    }, 120);
    return () => {
      clearInterval(tick);
      window.removeEventListener("pointerdown", resume);
      window.removeEventListener("keydown", resume);
      source.disconnect();
      void ctx.close();
    };
  }, [stream]);

  return { level, heardAt };
}

/** Samples the camera once a second and judges the lighting. */
export function useLighting(video: HTMLVideoElement | null, active: boolean) {
  const [lighting, setLighting] = useState<LightingCheck | null>(null);

  useEffect(() => {
    if (!video || !active) return;
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 24;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    const tick = setInterval(() => {
      if (video.readyState < 2) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      setLighting(lightingFromLuma(averageLuma(ctx.getImageData(0, 0, 32, 24).data)));
    }, 1000);
    return () => clearInterval(tick);
  }, [video, active]);

  return lighting;
}
