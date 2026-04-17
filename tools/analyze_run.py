#!/usr/bin/env python3
"""
Post-run seismic analysis (SciPy).
Reads data/runs/<run>/telemetry.csv + summary.json; writes analysis.json (or analysis_error.txt).
Acceleration is assumed to be in cm/s²; scale upstream if firmware uses other units.
"""
from __future__ import annotations

import csv
import datetime
import json
import os
import sys
from pathlib import Path

import numpy as np
from scipy.fft import rfft, rfftfreq
from scipy.signal import butter, detrend, filtfilt


def butterworth_bandpass(data, fs, low, high, order=4):
    nyq = 0.5 * fs
    lo = max(low / nyq, 0.001)
    hi = min(high / nyq, 0.999)
    b, a = butter(order, [lo, hi], btype="band")
    return filtfilt(b, a, data)


def acc_to_vel_disp(acc_cm_s2, dt, f_low, f_high, order=4, apply_bandpass=True):
    fs = 1.0 / dt
    acc = detrend(acc_cm_s2, type="linear")
    if apply_bandpass:
        acc = butterworth_bandpass(acc, fs, f_low, f_high, order)
    vel = detrend(np.cumsum(acc) * dt, type="linear")
    if apply_bandpass:
        vel = butterworth_bandpass(vel, fs, f_low, f_high, order)
    dsp = detrend(np.cumsum(vel) * dt, type="linear")
    if apply_bandpass:
        dsp = butterworth_bandpass(dsp, fs, f_low, f_high, order)
    return acc, vel, dsp


def compute_fourier(signal, dt, f_low, f_high):
    n = len(signal)
    freq = rfftfreq(n, d=dt)
    amp = np.abs(rfft(signal)) * 2.0 / n
    mask = (freq >= f_low) & (freq <= f_high)
    f_t, a_t = freq[mask], amp[mask]
    if len(a_t) > 0:
        pk = int(np.argmax(a_t))
        dom_f, dom_a = float(f_t[pk]), float(a_t[pk])
    else:
        dom_f, dom_a = 0.0, 0.0
    return f_t.tolist(), a_t.tolist(), dom_f, dom_a


def axis_stats(arr, time_arr):
    a = np.asarray(arr)
    ab = np.abs(a)
    pk = int(np.argmax(ab))
    return {
        "peak": round(float(ab[pk]), 4),
        "peak_signed": round(float(a[pk]), 4),
        "peak_time": round(float(time_arr[pk]), 4),
        "rms": round(float(np.sqrt(np.mean(a**2))), 4),
    }


def compute_seismic_series(acc_x, acc_y, acc_z, time_arr, dt, f_low=0.2, f_high=10.0, apply_bandpass=True):
    ax_f, vx, dx = acc_to_vel_disp(acc_x, dt, f_low, f_high, apply_bandpass=apply_bandpass)
    ay_f, vy, dy = acc_to_vel_disp(acc_y, dt, f_low, f_high, apply_bandpass=apply_bandpass)
    az_f, vz, dz = acc_to_vel_disp(acc_z, dt, f_low, f_high, apply_bandpass=apply_bandpass)

    fx, afx, dfx, dax = compute_fourier(ax_f, dt, f_low, f_high)
    fy, afy, dfy, day = compute_fourier(ay_f, dt, f_low, f_high)
    fz, afz, dfz, daz = compute_fourier(az_f, dt, f_low, f_high)

    # Horizontal plane magnitude (matches √(ax²+ay²) on filtered components; same class as live Axy).
    acc_xy = np.hypot(ax_f, ay_f)
    vel_xy = np.hypot(vx, vy)
    disp_xy = np.hypot(dx, dy)
    fxy, afxy, dfxy, daxy = compute_fourier(acc_xy, dt, f_low, f_high)

    t = time_arr
    return {
        "time": t.tolist(),
        "dt": dt,
        "acc_raw": {"x": acc_x.tolist(), "y": acc_y.tolist(), "z": acc_z.tolist()},
        "acc_filtered": {"x": ax_f.tolist(), "y": ay_f.tolist(), "z": az_f.tolist()},
        "acc_filtered_xy": acc_xy.tolist(),
        "vel": {"x": vx.tolist(), "y": vy.tolist(), "z": vz.tolist()},
        "vel_xy": vel_xy.tolist(),
        "disp": {"x": dx.tolist(), "y": dy.tolist(), "z": dz.tolist()},
        "disp_xy": disp_xy.tolist(),
        "fourier": {
            "x": {"freq": fx, "amp": afx, "dominant_freq": dfx, "dominant_amp": dax},
            "y": {"freq": fy, "amp": afy, "dominant_freq": dfy, "dominant_amp": day},
            "z": {"freq": fz, "amp": afz, "dominant_freq": dfz, "dominant_amp": daz},
            "xy": {"freq": fxy, "amp": afxy, "dominant_freq": dfxy, "dominant_amp": daxy},
        },
        "stats": {
            "acc_x": axis_stats(ax_f, t),
            "acc_y": axis_stats(ay_f, t),
            "acc_z": axis_stats(az_f, t),
            "acc_xy": axis_stats(acc_xy, t),
            "disp_x": axis_stats(dx, t),
            "disp_y": axis_stats(dy, t),
            "disp_z": axis_stats(dz, t),
            "disp_xy": axis_stats(disp_xy, t),
            "vel_x": axis_stats(vx, t),
            "vel_y": axis_stats(vy, t),
            "vel_z": axis_stats(vz, t),
            "vel_xy": axis_stats(vel_xy, t),
        },
        "f_low": f_low,
        "f_high": f_high,
        "apply_bandpass": bool(apply_bandpass),
    }


def load_run_csv(run_dir: Path, sensor_id: str):
    csv_path = run_dir / "telemetry.csv"
    rows = []
    with csv_path.open(newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            if row.get("sensorId") != sensor_id:
                continue
            rows.append(
                {
                    "seq": float(row["seq"]),
                    "tMs": float(row["tMs"]),
                    "ax": float(row["ax"]),
                    "ay": float(row["ay"]),
                    "az": float(row["az"]),
                }
            )
    rows.sort(key=lambda r: (r["seq"], r["tMs"]))
    if not rows:
        return None
    t_ms = np.array([r["tMs"] for r in rows], dtype=float)
    time_s = t_ms / 1000.0
    acc_x = np.array([r["ax"] for r in rows], dtype=float)
    acc_y = np.array([r["ay"] for r in rows], dtype=float)
    acc_z = np.array([r["az"] for r in rows], dtype=float)
    return time_s, acc_x, acc_y, acc_z


def main():
    if len(sys.argv) < 2:
        print("usage: analyze_run.py <run_directory>", file=sys.stderr)
        sys.exit(2)

    run_dir = Path(sys.argv[1]).resolve()
    err_path = run_dir / "analysis_error.txt"
    out_path = run_dir / "analysis.json"

    if err_path.exists():
        err_path.unlink()

    try:
        summary_path = run_dir / "summary.json"
        summary = {}
        sample_rate_hz = 50.0
        sensor_id = "top"
        run = {}
        if summary_path.exists():
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
            run = summary.get("run") or {}
            sample_rate_hz = float(run.get("sampleRateHz") or 50)
            sensors = run.get("sensors") or ["top"]
            sensor_id = sensors[0] if sensors else "top"

        loaded = load_run_csv(run_dir, sensor_id)
        if loaded is None:
            payload = {
                "status": "skipped",
                "reason": f"no samples for sensorId={sensor_id} in telemetry.csv",
                "sensorId": sensor_id,
            }
            out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
            return 0

        time_s, acc_x, acc_y, acc_z = loaded
        n = len(time_s)
        if n < 16:
            payload = {
                "status": "skipped",
                "reason": "too few samples for stable bandpass / filtfilt",
                "n_samples": n,
                "sensorId": sensor_id,
            }
            out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
            return 0

        dts = np.diff(time_s)
        dt = float(np.median(dts)) if len(dts) else 1.0 / sample_rate_hz
        if dt <= 0 or not np.isfinite(dt):
            dt = 1.0 / sample_rate_hz

        f_low = float(os.environ.get("F_LOW", "0.2"))
        f_high = float(os.environ.get("F_HIGH", "10.0"))
        apply_bandpass_env = os.environ.get("APPLY_BANDPASS", "1").strip().lower()
        apply_bandpass = apply_bandpass_env not in ("0", "false", "off", "no")
        processed = compute_seismic_series(
            acc_x,
            acc_y,
            acc_z,
            time_s,
            dt,
            f_low,
            f_high,
            apply_bandpass=apply_bandpass,
        )

        duration_s = round(float(time_s[-1] - time_s[0]), 4) if n > 1 else 0.0

        payload = {
            "status": "complete",
            "generatedAtIso": datetime.datetime.now(tz=datetime.timezone.utc).isoformat(),
            "sensorId": sensor_id,
            "event": {
                "run_id": run.get("runId"),
                "team": run.get("teamName"),
                "label": run.get("eventLabel"),
                "n_samples": n,
                "duration_s": duration_s,
                "timestamp": run.get("startedAtIso"),
            },
            "units": {
                "acceleration": "cm/s²",
                "velocity": "cm/s (integrated)",
                "displacement": "cm (integrated)",
                "time": "s",
            },
            **processed,
        }
        out_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        return 0
    except Exception as e:
        err_path.write_text(str(e) + "\n", encoding="utf-8")
        if out_path.exists():
            out_path.unlink()
        print(e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
