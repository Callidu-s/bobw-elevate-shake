# BOBW Elevate & Shake — unified stack

Single **Node** server: WebSocket device protocol + static dashboard, **one run folder layout**, and **post-run SciPy analysis** (bandpass → integrate → FFT/stats).

## Run

```bash
npm install
npm start
```

**ESP32 firmware** (optional): PlatformIO project in [`firmware/bobw-elevate-device/`](firmware/bobw-elevate-device/). Copy `include/config_secrets.example.h` → `include/config_secrets.h`, set Wi‑Fi and the host running `npm start`, then build and flash with PlatformIO from that directory.

**Preview the dashboard with simulated live telemetry** (no ESP32): charts, metrics, packet rate, and dominant-frequency estimates all update on the real WebSocket path.

```bash
npm run start:demo
```

Then open the dashboard and click **Start Run**. **Stop Run** ends the session early (same control with real hardware once the firmware handles `stop_run`). **Recalibrate** also works in demo mode (synthetic calibration broadcast — no device socket). A short amber banner indicates demo mode. To skip SciPy after each simulated run (faster reloads), use `SKIP_RUN_ANALYSIS=1` the same way as below.

Optional: disable automatic analysis after each run:

```bash
SKIP_RUN_ANALYSIS=1 npm start
```

Post-run analysis needs Python 3 with NumPy/SciPy:

```bash
pip install -r requirements.txt
```

## Run artifacts (`data/runs/<runId>/`)

| File | Role |
|------|------|
| `telemetry.csv` / `telemetry.jsonl` | Raw samples (device contract) |
| `summary.json` | Live metrics + run metadata |
| `analysis.json` | SciPy pipeline output (or `status: skipped`) |
| `analysis_error.txt` | Present only if analysis threw |

## APIs

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/events` | Run history: `id`, `team`, `label`, `timestamp`, `n_samples`, `duration_s`, `hasAnalysis` |
| GET | `/api/event/<runId>` | Full merged payload when `analysis.json` is **complete** (time series + `stats` + `fourier` + `summary`); otherwise metadata + `analysis` / `status` |
| GET | `/api/export/<runId>` | Processed CSV (`time_s`, `acc_raw_*`, `acc_filt_*`, `vel_*`, `disp_*`) |
| GET/POST | `/api/runs/<runId>/seismic` | Read or re-run SciPy analysis |

## Re-analyze a run

`POST /api/runs/<runId>/seismic` — optional JSON body `{ "f_low": 0.2, "f_high": 10 }`.  
`GET /api/runs/<runId>/seismic` — `{ status: pending \| ready \| error, analysis? }`

### `analysis.json` (complete runs)

Per-axis **filtered acceleration**, **velocity**, **displacement** time series; **Fourier** spectra per axis; **`stats`** with `peak`, `peak_signed`, `peak_time`, `rms` for acc / vel / disp on X, Y, Z.

Additionally (for live **Axy** alignment and richer scoring):

- **Horizontal plane:** `acc_filtered_xy`, `vel_xy`, `disp_xy` (magnitude time series), `stats.acc_xy` / `vel_xy` / `disp_xy`, and `fourier.xy`.
- **Event block:** `event.team`, `event.label` (EQ1/EQ2 from dashboard `eventLabel`), `event.n_samples`, `event.duration_s`, `event.run_id`, `event.timestamp`.

## Units

Treat **ax, ay, az as cm/s²** in the recorded CSV so post-run analysis and the live dashboard stay consistent (**cm/s²** labels). If firmware reports m/s², scale before ingest or adjust `tools/analyze_run.py`.
