"""Decoding the rehearsal audio (WebM/Opus from the browser) to mono PCM.

PyAV bundles its own FFmpeg libraries, so the worker needs no system FFmpeg.
"""

import io

import av
import numpy as np

SAMPLE_RATE = 16_000
# 15-minute talks plus grace; anything longer is not a rehearsal we recorded.
MAX_SECONDS = 20 * 60


class AudioError(ValueError):
    pass


def decode(data: bytes, sample_rate: int = SAMPLE_RATE) -> np.ndarray:
    """Returns mono float32 samples in [-1, 1] at `sample_rate`."""
    try:
        container = av.open(io.BytesIO(data))
    except av.error.FFmpegError as exc:  # not a media file
        raise AudioError(f"could not open audio: {exc}") from exc
    with container:
        if not container.streams.audio:
            raise AudioError("no audio stream")
        resampler = av.AudioResampler(format="flt", layout="mono", rate=sample_rate)
        chunks: list[np.ndarray] = []
        total = 0
        try:
            for frame in container.decode(audio=0):
                for out in resampler.resample(frame):
                    arr = out.to_ndarray().reshape(-1)
                    chunks.append(arr)
                    total += arr.size
                    if total > MAX_SECONDS * sample_rate:
                        raise AudioError("audio is longer than a rehearsal can be")
            for out in resampler.resample(None):  # flush
                chunks.append(out.to_ndarray().reshape(-1))
        except av.error.FFmpegError as exc:
            # A truncated final chunk still leaves everything before it usable.
            if not chunks:
                raise AudioError(f"could not decode audio: {exc}") from exc
    if not chunks:
        raise AudioError("audio is empty")
    return np.clip(np.concatenate(chunks).astype(np.float32), -1.0, 1.0)
