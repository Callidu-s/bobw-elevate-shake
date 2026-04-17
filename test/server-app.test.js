const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

const WebSocket = require("ws");
const { createTelemetryServer } = require("../src/server/app");

function waitFor(condition, timeoutMs = 2000) {
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const timer = setInterval(async () => {
      if (await Promise.resolve(condition())) {
        clearInterval(timer);
        resolve();
        return;
      }

      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for condition"));
      }
    }, 25);
  });
}

test("GET /api/events returns an array (possibly empty)", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const response = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/events`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(Array.isArray(body));
  } finally {
    await telemetryServer.close();
  }
});

test("server exposes status api and relays device telemetry to dashboard clients", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const statusResponse = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/status`);
    const status = await statusResponse.json();
    assert.equal(status.device.connected, false);

    const dashboard = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/dashboard`);
    const device = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);

    await Promise.all([once(dashboard, "open"), once(device, "open")]);

    const dashboardMessages = [];
    dashboard.on("message", (payload) => {
      dashboardMessages.push(JSON.parse(payload.toString()));
    });

    device.send(
      JSON.stringify({
        type: "hello",
        deviceId: "esp32-top-1",
        firmwareVersion: "1.1.0",
        sensors: ["top"],
        sampleRateHz: 50,
      }),
    );
    device.send(
      JSON.stringify({
        type: "run",
        event: "start",
        runId: "run-123",
        teamName: "Quake Crew",
        sampleRateHz: 50,
        sensors: ["top"],
      }),
    );
    device.send(
      JSON.stringify({
        type: "sample",
        runId: "run-123",
        seq: 1,
        sensorId: "top",
        tMs: 20,
        ax: 6,
        ay: 8,
        az: 0,
      }),
    );

    await waitFor(() => dashboardMessages.some((message) => message.type === "telemetry"));

    const telemetryMessage = dashboardMessages.find((message) => message.type === "telemetry");
    assert.ok(telemetryMessage);
    assert.equal(telemetryMessage.metrics.overall.peakAxy, 10);

    const latestRunResponse = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/runs/latest`);
    const latestRun = await latestRunResponse.json();
    assert.equal(latestRun.run.runId, "run-123");
    assert.equal(latestRun.metrics.overall.sampleCount, 1);

    dashboard.close();
    device.close();
    await Promise.all([once(dashboard, "close"), once(device, "close")]);
  } finally {
    await telemetryServer.close();
  }
});

test("server marks the device offline after the device socket closes", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const device = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    await once(device, "open");

    device.send(
      JSON.stringify({
        type: "hello",
        deviceId: "esp32-top-1",
        firmwareVersion: "1.1.0",
        sensors: ["top"],
        sampleRateHz: 50,
      }),
    );

    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/status`);
      const payload = await response.json();
      return payload.device.connected === true;
    });

    device.close();
    await once(device, "close");

    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/status`);
      const payload = await response.json();
      return payload.device.connected === false;
    });
  } finally {
    await telemetryServer.close();
  }
});

test("server rejects a second device socket while one is already active", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const primary = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    await once(primary, "open");

    const secondary = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    const closeEvent = once(secondary, "close");
    await once(secondary, "open");
    await closeEvent;

    assert.equal(primary.readyState, WebSocket.OPEN);

    primary.close();
    await once(primary, "close");
  } finally {
    await telemetryServer.close();
  }
});

test("server creation rejects cleanly when the port is already in use", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const firstServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    await assert.rejects(
      () =>
        createTelemetryServer({
          port: firstServer.port,
          dataDirectory: fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-")),
          now: () => 1712743200000,
          runDurationMs: 50,
        }),
      /EADDRINUSE/,
    );
  } finally {
    await firstServer.close();
  }
});

test("server can send a start-run command to the connected device", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const device = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    await once(device, "open");

    const messages = [];
    device.on("message", (payload) => {
      messages.push(JSON.parse(payload.toString()));
    });

    const response = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/device/start-run`, {
      method: "POST",
    });
    const body = await response.json();

    assert.equal(body.ok, true);
    assert.match(body.runId, /^run-/);
    await waitFor(() => messages.some((message) => message.type === "command" && message.action === "start_run"));

    device.close();
    await once(device, "close");
  } finally {
    await telemetryServer.close();
  }
});

test("demo telemetry: start-run without device streams samples to the dashboard", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 3000,
    demoTelemetry: true,
  });

  try {
    const dashboard = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/dashboard`);
    await once(dashboard, "open");

    const dashboardMessages = [];
    dashboard.on("message", (payload) => {
      dashboardMessages.push(JSON.parse(payload.toString()));
    });

    const response = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/device/start-run`, {
      method: "POST",
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.demo, true);

    const statusPayload = await (
      await fetch(`http://127.0.0.1:${telemetryServer.port}/api/status`)
    ).json();
    assert.equal(statusPayload.demoTelemetry, true);

    await waitFor(() => dashboardMessages.filter((m) => m.type === "telemetry").length >= 8, 4000);

    dashboard.close();
    await once(dashboard, "close");
  } finally {
    await telemetryServer.close();
  }
});

test("POST /api/device/recalibrate succeeds in demo mode without a device socket", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
    demoTelemetry: true,
  });

  try {
    const dashboard = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/dashboard`);
    await once(dashboard, "open");

    const messages = [];
    dashboard.on("message", (payload) => {
      messages.push(JSON.parse(payload.toString()));
    });

    const response = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/device/recalibrate`, {
      method: "POST",
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.demo, true);

    await waitFor(() => messages.some((m) => m.type === "calibration"), 2000);

    dashboard.close();
    await once(dashboard, "close");
  } finally {
    await telemetryServer.close();
  }
});

test("POST /api/device/stop-run ends an active demo run", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 120_000,
    demoTelemetry: true,
  });

  try {
    const startRes = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/device/start-run`, {
      method: "POST",
    });
    const { runId } = await startRes.json();

    await waitFor(async () => {
      const payload = await (
        await fetch(`http://127.0.0.1:${telemetryServer.port}/api/status`)
      ).json();
      return payload.run != null && payload.run.runId === runId;
    }, 4000);

    const stopRes = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/device/stop-run`, {
      method: "POST",
    });
    assert.equal(stopRes.status, 200);

    const finalStatus = await (
      await fetch(`http://127.0.0.1:${telemetryServer.port}/api/status`)
    ).json();
    assert.equal(finalStatus.run, null);
    assert.equal(finalStatus.summary?.status, "operator_stop");
  } finally {
    await telemetryServer.close();
  }
});

test("server sends hello_ack with epochMs after receiving a hello packet", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const device = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    await once(device, "open");

    const received = [];
    device.on("message", (payload) => {
      received.push(JSON.parse(payload.toString()));
    });

    device.send(
      JSON.stringify({
        type: "hello",
        deviceId: "esp32-top-1",
        firmwareVersion: "2.0.0",
        sensors: ["top"],
        sampleRateHz: 50,
      }),
    );

    await waitFor(() => received.some((m) => m.type === "hello_ack"));

    const ack = received.find((m) => m.type === "hello_ack");
    assert.ok(ack, "hello_ack must be sent");
    assert.equal(typeof ack.epochMs, "number", "epochMs must be a number");
    assert.equal(ack.epochMs, 1712743200000, "epochMs must match the injected now()");

    device.close();
    await once(device, "close");
  } finally {
    await telemetryServer.close();
  }
});

test("POST /api/device/stop-run clears pending start so a later device run.start opens a run", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 120_000,
  });

  try {
    const device = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    await once(device, "open");

    const startRes = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/device/start-run`, {
      method: "POST",
    });
    const { runId } = await startRes.json();
    assert.ok(runId);

    const stopRes = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/device/stop-run`, {
      method: "POST",
    });
    assert.equal(stopRes.status, 200);

    device.send(
      JSON.stringify({
        type: "run",
        event: "start",
        runId: "run-after-stop",
        teamName: "Late Start",
        sampleRateHz: 50,
        sensors: ["top"],
      }),
    );

    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/status`);
      const payload = await r.json();
      return payload.run?.runId === "run-after-stop";
    }, 3000);

    device.close();
    await once(device, "close");
  } finally {
    await telemetryServer.close();
  }
});

test("device WebSocket returns error for invalid JSON", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const device = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    await once(device, "open");

    const received = [];
    device.on("message", (payload) => {
      received.push(JSON.parse(payload.toString()));
    });

    device.send("{not-json");

    await waitFor(() => received.some((m) => m.type === "error"), 2000);
    const err = received.find((m) => m.type === "error");
    assert.match(String(err.message), /invalid json/i);

    device.close();
    await once(device, "close");
  } finally {
    await telemetryServer.close();
  }
});

test("POST /api/device/mark-survived sets survived:true on the completed run summary", async () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-server-"));
  const telemetryServer = await createTelemetryServer({
    port: 0,
    dataDirectory,
    now: () => 1712743200000,
    runDurationMs: 50,
  });

  try {
    const device = new WebSocket(`ws://127.0.0.1:${telemetryServer.port}/ws/device`);
    await once(device, "open");

    device.send(
      JSON.stringify({
        type: "run",
        event: "start",
        runId: "run-sv",
        teamName: "SV Team",
        sampleRateHz: 50,
        sensors: ["top"],
      }),
    );
    device.send(
      JSON.stringify({ type: "run", event: "stop", runId: "run-sv" }),
    );

    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${telemetryServer.port}/api/runs/latest`);
      const payload = await r.json();
      return payload.status === "completed";
    });

    const response = await fetch(
      `http://127.0.0.1:${telemetryServer.port}/api/device/mark-survived`,
      { method: "POST" },
    );
    assert.equal(response.status, 200);

    const latestRun = await (
      await fetch(`http://127.0.0.1:${telemetryServer.port}/api/runs/latest`)
    ).json();
    assert.equal(latestRun.survived, true);

    device.close();
    await once(device, "close");
  } finally {
    await telemetryServer.close();
  }
});
