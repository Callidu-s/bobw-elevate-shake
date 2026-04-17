/**
 * Feeds synthetic device packets through TelemetryHub so the dashboard sees
 * the same WebSocket messages as a real ESP32 (hello → calibration → samples).
 */

const DEFAULT_INTERVAL_MS = 20; // ~50 Hz

let sampleTimer = null;

function clearDemoSampleTimer() {
  if (sampleTimer != null) {
    clearInterval(sampleTimer);
    sampleTimer = null;
  }
}

const DEMO_DEVICE_ID = "demo-esp32";

function primeDemoDevice(hub) {
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "hello",
      deviceId: DEMO_DEVICE_ID,
      firmwareVersion: "demo-sim",
      sensors: ["top"],
      sampleRateHz: 50,
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "heartbeat",
      deviceId: DEMO_DEVICE_ID,
      freeHeap: 185000,
      wifiRssi: -48,
    }),
  );
}

function syntheticSample(runId, seq, tMs) {
  const phase = tMs / 1000;
  const pulseCenter = 8000;
  const pulseW = 2800;
  const envelope = Math.exp(-(((tMs - pulseCenter) / pulseW) ** 2));
  const carrier = 12 + envelope * 88;
  const ax = carrier * Math.sin(phase * Math.PI * 2 * 3.2) + (Math.random() - 0.5) * 5;
  const ay = carrier * Math.cos(phase * Math.PI * 2 * 2.7) + (Math.random() - 0.5) * 5;
  // cm/s²: ~1g vertical bias + event modulation (same convention as device firmware / CSV)
  const az =
    980 +
    envelope * 28 * Math.sin(phase * Math.PI * 2 * 4.0) +
    (Math.random() - 0.5) * 4;
  return {
    type: "sample",
    runId,
    seq,
    sensorId: "top",
    tMs,
    ax,
    ay,
    az,
  };
}

/**
 * Call after hub.prepareRun(runId). Injects calibration so beginRun opens,
 * then streams samples until the run ends.
 */
function beginDemoRunAfterPrepare(hub, runId, { now = Date.now, intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  clearDemoSampleTimer();
  primeDemoDevice(hub);
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "calibration",
      runId,
      sensorId: "top",
      offsets: { x: 0, y: 0, z: 0 },
    }),
  );

  let seq = 0;
  let lastHeartbeatMs = 0;
  const t0 = now();

  sampleTimer = setInterval(() => {
    const status = hub.getStatus();
    if (!status.run || status.run.runId !== runId) {
      clearDemoSampleTimer();
      return;
    }

    const tMs = now() - t0;
    if (tMs - lastHeartbeatMs >= 900) {
      lastHeartbeatMs = tMs;
      hub.handleDeviceMessage(
        JSON.stringify({
          type: "heartbeat",
          deviceId: DEMO_DEVICE_ID,
          freeHeap: 175000 + Math.floor(Math.random() * 12000),
          wifiRssi: -42 - Math.floor(Math.random() * 10),
        }),
      );
    }

    seq += 1;
    hub.handleDeviceMessage(JSON.stringify(syntheticSample(runId, seq, tMs)));
  }, intervalMs);
}

/**
 * Stand-alone calibration for Recalibrate when no device socket (demo UX).
 * Uses a runId that will not match hub.pendingRunId so beginRun is not opened.
 */
function injectDemoRecalibrate(hub, now = Date.now) {
  primeDemoDevice(hub);
  const calRunId = `demo-recal-${now()}`;
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "calibration",
      runId: calRunId,
      sensorId: "top",
      offsets: {
        x: Number(((Math.random() - 0.5) * 0.06).toFixed(4)),
        y: Number(((Math.random() - 0.5) * 0.06).toFixed(4)),
        z: Number(((Math.random() - 0.5) * 0.02).toFixed(4)),
      },
    }),
  );
}

module.exports = {
  beginDemoRunAfterPrepare,
  clearDemoSampleTimer,
  injectDemoRecalibrate,
};
