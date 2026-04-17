# BOBW Elevate & Shake — ESP32 device

Implements the same WebSocket JSON protocol as `src/shared/telemetry.js`: connects to `ws://<server>:<port>/ws/device`, responds to `start_run` / `stop_run` / `recalibrate`, and streams `sample` packets at **50 Hz** (configurable).

## Setup

1. Install [PlatformIO](https://platformio.org/) (IDE extension or CLI).
2. Copy `include/config_secrets.example.h` to `include/config_secrets.h`.
3. Edit `config_secrets.h`: Wi‑Fi SSID/password, `WS_SERVER_HOST` (LAN IP of the machine running `npm start`), and `WS_SERVER_PORT` (default `3000`).

Wi‑Fi connects in 45 s attempts: if association fails (wrong password, weak signal), the firmware disconnects, waits 5 s, and retries indefinitely so the board never hangs silently in `setup()`.

## Hardware

- **ESP32** dev board (default env: `esp32dev`; change `board` in `platformio.ini` for S3 / C3, etc.).
- **ADXL345** on I2C: **SDA** → `21`, **SCL** → `22` (defaults in `config_secrets.h`), **VCC** 3.3 V, **GND** common. **SDO** to GND → address **0x53**; SDO to VCC → **0x1D** (set `ADXL345_I2C_ADDRESS` accordingly).

If the sensor is missing or wiring fails, firmware still runs and sends **synthetic** acceleration in **cm/s²** for dashboard testing.

The Adafruit driver reports acceleration in m/s²; firmware scales by **×100** to match the Node server / SciPy **cm/s²** convention. The live web dashboard uses the same **cm/s²** labels for instant / RMS / peak values.

**Calibration (v1.2+):** X/Y offsets are the mean bias; Z offset is **mean(Z) − g** so at rest **ax, ay ≈ 0** and **az ≈ 981 cm/s²**. Sample **`tMs`** and nominal rate use **`micros()`** for steadier timing than `millis()` alone. Serial prints a short post-cal check and **dt / peak** summary when a run stops or the socket drops mid-run.

## Build and flash

```bash
cd firmware/bobw-elevate-device
pio run -t upload
pio device monitor
```

Power-cycle or reset after flashing. With the server up, the dashboard should show the device online; use **Start Run** as usual.
