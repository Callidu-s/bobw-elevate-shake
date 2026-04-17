const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { TelemetryHub } = require("../src/server/telemetry-hub");

function createMockSocket() {
  const handlers = {};
  return {
    OPEN: 1,
    readyState: 1,
    sent: [],
    send(message) {
      this.sent.push(JSON.parse(message));
    },
    on(event, handler) {
      handlers[event] = handler;
    },
    emit(event) {
      if (handlers[event]) handlers[event]();
    },
  };
}

test("telemetry hub broadcasts live status and telemetry to dashboards", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });
  const dashboard = createMockSocket();

  hub.attachDashboard(dashboard);
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "hello",
      deviceId: "esp32-top-1",
      firmwareVersion: "1.0.0",
      sensors: ["top"],
      sampleRateHz: 50,
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-001",
      teamName: "Bridge Masters",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "sample",
      runId: "run-001",
      seq: 1,
      sensorId: "top",
      tMs: 20,
      ax: 3,
      ay: 4,
      az: 0,
    }),
  );

  const lastMessage = dashboard.sent.at(-1);
  assert.equal(lastMessage.type, "telemetry");
  assert.equal(lastMessage.metrics.overall.peakAxy, 5);
  assert.equal(lastMessage.sample.sensorId, "top");
  assert.equal(lastMessage.device.deviceId, "esp32-top-1");
});

test("telemetry hub writes jsonl and csv logs for the active run", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-042",
      teamName: "Tower Team",
      sampleRateHz: 100,
      sensors: ["top", "base"],
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "sample",
      runId: "run-042",
      seq: 12,
      sensorId: "base",
      tMs: 140,
      ax: 1,
      ay: 2,
      az: 3,
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "stop",
      runId: "run-042",
    }),
  );

  const runDirectory = path.join(dataDirectory, "run-042");
  const csv = fs.readFileSync(path.join(runDirectory, "telemetry.csv"), "utf8");
  const jsonl = fs.readFileSync(path.join(runDirectory, "telemetry.jsonl"), "utf8");
  const summary = JSON.parse(fs.readFileSync(path.join(runDirectory, "summary.json"), "utf8"));

  assert.match(csv, /^timestampIso,runId,seq,sensorId,tMs,ax,ay,az,axy/m);
  assert.match(csv, /run-042,12,base,140,1.000,2.000,3.000,2.236/);
  assert.match(jsonl, /"sensorId":"base"/);
  assert.equal(summary.metrics.bySensor.base.sampleCount, 1);
  assert.equal(summary.run.teamName, "Tower Team");
});

test("starting a new run closes the previous active run with a summary", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-100",
      teamName: "First Team",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "sample",
      runId: "run-100",
      seq: 1,
      sensorId: "top",
      tMs: 20,
      ax: 2,
      ay: 0,
      az: 0,
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-101",
      teamName: "Second Team",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );

  const previousSummary = JSON.parse(
    fs.readFileSync(path.join(dataDirectory, "run-100", "summary.json"), "utf8"),
  );

  assert.equal(previousSummary.run.runId, "run-100");
  assert.equal(previousSummary.metrics.overall.sampleCount, 1);
  assert.equal(hub.getStatus().run.runId, "run-101");
});

test("run ids are sanitized before they become filesystem paths", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "../outside-folder",
      teamName: "Traversal Test",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );

  const paths = fs.readdirSync(dataDirectory);
  assert.deepEqual(paths, ["outside-folder"]);
});

test("mismatched stop packets are dropped without throwing or affecting the active run", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-200",
      teamName: "Mismatch Team",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );

  // Stale stop for a previous run — must NOT throw, must NOT finalize run-200
  assert.doesNotThrow(() =>
    hub.handleDeviceMessage(
      JSON.stringify({
        type: "run",
        event: "stop",
        runId: "wrong-run",
      }),
    ),
  );

  // run-200 is still active
  assert.equal(hub.getStatus().run.runId, "run-200");
});

test("ingestSample drops samples for a different runId without throwing", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-active",
      teamName: "Team A",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );

  // Sample for a different run — must NOT throw, must NOT be written to disk
  assert.doesNotThrow(() =>
    hub.handleDeviceMessage(
      JSON.stringify({
        type: "sample",
        runId: "run-stale",
        seq: 1,
        sensorId: "top",
        tMs: 20,
        ax: 3,
        ay: 4,
        az: 0,
      }),
    ),
  );

  // Active run has no samples (stale sample was dropped)
  assert.equal(hub.getStatus().run.sampleCount, 0);
});

test("closed dashboard sockets are removed from the broadcast set", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });
  const socket = createMockSocket();

  hub.attachDashboard(socket);
  assert.equal(hub.dashboards.size, 1);

  socket.emit("close");
  assert.equal(hub.dashboards.size, 0);
});

test("errored dashboard sockets are removed from the broadcast set", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });
  const socket = createMockSocket();

  hub.attachDashboard(socket);
  assert.equal(hub.dashboards.size, 1);

  socket.emit("error");
  assert.equal(hub.dashboards.size, 0);
});

test("batched disk writes flush all samples including a partial final batch", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  // writeBufferFlushSize:2 so we can test a flush boundary and a partial tail
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, writeBufferFlushSize: 2, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-batch",
      teamName: "Batch Team",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );

  // Three samples: flush triggers at sample 2, sample 3 is the partial tail
  for (let seq = 1; seq <= 3; seq++) {
    hub.handleDeviceMessage(
      JSON.stringify({
        type: "sample",
        runId: "run-batch",
        seq,
        sensorId: "top",
        tMs: seq * 20,
        ax: seq,
        ay: 0,
        az: 0,
      }),
    );
  }

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "stop",
      runId: "run-batch",
    }),
  );

  const runDirectory = path.join(dataDirectory, "run-batch");
  const csv = fs.readFileSync(path.join(runDirectory, "telemetry.csv"), "utf8");
  const lines = csv.trim().split("\n").slice(1); // skip header
  assert.equal(lines.length, 3, "All 3 samples must be in CSV after run stop");
});

test("latestSummary has status in_progress during a run and completed after stop", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-status",
      teamName: "Status Team",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "sample",
      runId: "run-status",
      seq: 1,
      sensorId: "top",
      tMs: 20,
      ax: 1,
      ay: 0,
      az: 0,
    }),
  );

  assert.equal(hub.getLatestSummary().status, "in_progress");

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "stop",
      runId: "run-status",
    }),
  );

  assert.equal(hub.getLatestSummary().status, "completed");
});

test("markSurvived writes survived:true to summary.json and broadcasts a status update", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });
  const socket = createMockSocket();
  hub.attachDashboard(socket);

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-survive",
      teamName: "Survivor Team",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );
  hub.handleDeviceMessage(
    JSON.stringify({ type: "run", event: "stop", runId: "run-survive" }),
  );

  hub.markSurvived();

  const summaryJson = JSON.parse(
    fs.readFileSync(path.join(dataDirectory, "run-survive", "summary.json"), "utf8"),
  );
  assert.equal(summaryJson.survived, true);

  const lastMessage = socket.sent.at(-1);
  assert.equal(lastMessage.type, "status");
  assert.equal(lastMessage.summary.survived, true);
});

test("markSurvived is a no-op when there is no completed run", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });
  const socket = createMockSocket();
  hub.attachDashboard(socket);
  const countAfterAttach = socket.sent.length;

  assert.doesNotThrow(() => hub.markSurvived());
  assert.equal(socket.sent.length, countAfterAttach, "no extra broadcasts when no completed run");
});

test("markDeviceDisconnected clears pending HTTP start so device run.start is accepted", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });

  hub.handleDeviceMessage(
    JSON.stringify({
      type: "hello",
      deviceId: "esp32-top-1",
      firmwareVersion: "1.0.0",
      sensors: ["top"],
      sampleRateHz: 50,
    }),
  );
  hub.prepareRun("run-from-http");
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-device",
      teamName: "After Pending",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );
  assert.equal(hub.getStatus().run, null, "run start must be ignored while pendingRunId is set");

  hub.markDeviceDisconnected();
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-device",
      teamName: "After Pending",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );
  assert.equal(hub.getStatus().run.runId, "run-device");
});

test("clearPendingRunPrepare allows run.start without disconnect", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-shake-"));
  const hub = new TelemetryHub({ dataDirectory, now: () => 1712743200000, runDurationMs: 50 });
  hub.prepareRun("abandoned");
  hub.clearPendingRunPrepare();
  hub.handleDeviceMessage(
    JSON.stringify({
      type: "run",
      event: "start",
      runId: "run-direct",
      teamName: "Direct",
      sampleRateHz: 50,
      sensors: ["top"],
    }),
  );
  assert.equal(hub.getStatus().run.runId, "run-direct");
});
