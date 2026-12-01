"""Pitch (F0) and loudness tracks with Praat (parselmouth), for pitch variety and volume."""

from dataclasses import dataclass

import numpy as np
import parselmouth

HOP_MS = 20
PITCH_FLOOR_HZ = 75.0
PITCH_CEILING_HZ = 500.0
REFERENCE_HZ = 100.0


@dataclass(frozen=True)
class Prosody:
    hop_ms: int
    # Semitones re 100 Hz per frame; None where unvoiced. Frame i is centred at (i + 0.5) * hop.
    f0: list[float | None]
    # dB per frame (Praat intensity; relative, not calibrated SPL).
    intensity: list[float]


def analyse(samples: np.ndarray, sample_rate: int, hop_ms: int = HOP_MS) -> Prosody:
    sound = parselmouth.Sound(samples.astype(np.float64), sampling_frequency=sample_rate)
    step = hop_ms / 1000
    n = int(len(samples) / sample_rate / step)
    grid = (np.arange(n) + 0.5) * step

    pitch = sound.to_pitch_ac(
        time_step=step, pitch_floor=PITCH_FLOOR_HZ, pitch_ceiling=PITCH_CEILING_HZ
    )
    p_times = np.asarray(pitch.xs())
    p_hz = np.asarray(pitch.selected_array["frequency"])
    # Nearest pitch frame for each grid point (0 Hz means unvoiced).
    idx = np.clip(np.searchsorted(p_times, grid), 0, max(len(p_times) - 1, 0))
    hz = p_hz[idx] if len(p_hz) else np.zeros(n)
    with np.errstate(divide="ignore", invalid="ignore"):
        st = np.where(hz > 0, 12 * np.log2(hz / REFERENCE_HZ), np.nan)

    intensity = sound.to_intensity(minimum_pitch=PITCH_FLOOR_HZ, time_step=step)
    i_times = np.asarray(intensity.xs())
    i_db = np.asarray(intensity.values[0])
    db = np.interp(grid, i_times, i_db) if len(i_times) else np.zeros(n)

    return Prosody(
        hop_ms=hop_ms,
        f0=[None if np.isnan(v) else round(float(v), 2) for v in st],
        intensity=[round(float(v), 1) for v in np.nan_to_num(db)],
    )
