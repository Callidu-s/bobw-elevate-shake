const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseIncomingMessage,
  createRunMetrics,
  ingestSampleMetrics,
  createCsvRow,
  CSV_HEADER,
} = require("../src/shared/telemetry");

test("parses a valid sample message and derives horizontal resultant", () => {
  const parsed = parseIncomingMessage(
    JSON.stringify({
      type: "sample",
      runId: "run-001",
      seq: 7,
      sensorId: "top",
      tMs: 120,
      ax: 3,
      ay: 4,
      az: 1.5,
    }),
  );

  assert.equal(parsed.type, "sample");
  assert.equal(parsed.sensorId, "top");
  assert.equal(parsed.axy, 5);
});

test("rejects unsupported sensor ids so top/base stay explicit", () => {
  assert.throws(
    () =>
      parseIncomingMessage({
        type: "sample",
        runId: "run-001",
        seq: 1,
        sensorId: "roof",
        tMs: 20,
        ax: 1,
        ay: 2,
        az: 3,
      }),
    /sensorId/i,
  );
});

test("tracks per-sensor peak and rolling RMS", () => {
  const metrics = createRunMetrics({ rmsWindowSize: 3 });

  const first = ingestSampleMetrics(metrics, {
    runId: "run-001",
    sensorId: "top",
    seq: 1,
    tMs: 20,
    ax: 3,
    ay: 4,
    az: 0,
    axy: 5,
  });
  const second = ingestSampleMetrics(metrics, {
    runId: "run-001",
    sensorId: "top",
    seq: 2,
    tMs: 40,
    ax: 0,
    ay: 8,
    az: 0,
    axy: 8,
  });

  assert.equal(first.overall.peakAxy, 5);
  assert.equal(second.overall.peakAxy, 8);
  assert.equal(second.bySensor.top.sampleCount, 2);
  assert.equal(Number(second.bySensor.top.rmsAxy.toFixed(3)), Number(Math.sqrt((25 + 64) / 2).toFixed(3)));
  assert.equal(Number(second.bySensor.top.rmsAx.toFixed(3)), Number(Math.sqrt((9 + 0) / 2).toFixed(3)));
  assert.equal(Number(second.bySensor.top.rmsAy.toFixed(3)), Number(Math.sqrt((16 + 64) / 2).toFixed(3)));
});

test("creates csv rows in the server export format", () => {
  assert.equal(CSV_HEADER, "timestampIso,runId,seq,sensorId,tMs,ax,ay,az,axy");
  assert.equal(
    createCsvRow({
      timestampIso: "2026-04-10T10:00:00.000Z",
      runId: "run-001",
      seq: 3,
      sensorId: "top",
      tMs: 60,
      ax: 1.25,
      ay: -2.5,
      az: 0.75,
      axy: 2.7950849719,
    }),
    "2026-04-10T10:00:00.000Z,run-001,3,top,60,1.250,-2.500,0.750,2.795",
  );
});

test("overall rms follows the primary top sensor when both top and base exist", () => {
  const metrics = createRunMetrics({ rmsWindowSize: 3 });

  ingestSampleMetrics(metrics, {
    runId: "run-001",
    sensorId: "base",
    seq: 1,
    tMs: 10,
    ax: 6,
    ay: 8,
    az: 0,
    axy: 10,
  });

  const snapshot = ingestSampleMetrics(metrics, {
    runId: "run-001",
    sensorId: "top",
    seq: 2,
    tMs: 20,
    ax: 3,
    ay: 4,
    az: 0,
    axy: 5,
  });

  assert.equal(snapshot.bySensor.base.rmsAxy, 10);
  assert.equal(snapshot.bySensor.top.rmsAxy, 5);
  assert.equal(snapshot.overall.rmsAxy, 5);
});

test("fullRunRmsAxy tracks energy-averaged RMS across the entire run, distinct from rolling RMS", () => {
  // rmsWindowSize:2 so rolling RMS only covers last 2 samples
  const metrics = createRunMetrics({ rmsWindowSize: 2 });

  ingestSampleMetrics(metrics, { runId: "r", sensorId: "top", seq: 1, tMs: 20, ax: 5, ay: 0, az: 0, axy: 5 });
  ingestSampleMetrics(metrics, { runId: "r", sensorId: "top", seq: 2, tMs: 40, ax: 8, ay: 0, az: 0, axy: 8 });
  const snap = ingestSampleMetrics(metrics, { runId: "r", sensorId: "top", seq: 3, tMs: 60, ax: 3, ay: 0, az: 0, axy: 3 });

  // Rolling RMS (window=[8,3]): sqrt((64+9)/2) ≈ 6.042
  assert.ok(Math.abs(snap.bySensor.top.rmsAxy - Math.sqrt((64 + 9) / 2)) < 0.001);

  // Full-run RMS (all 3 samples [5,8,3]): sqrt((25+64+9)/3) ≈ 5.715
  assert.ok(Math.abs(snap.bySensor.top.fullRunRmsAxy - Math.sqrt((25 + 64 + 9) / 3)) < 0.001);

  // They must differ
  assert.notEqual(
    snap.bySensor.top.rmsAxy.toFixed(3),
    snap.bySensor.top.fullRunRmsAxy.toFixed(3),
  );

  // Overall follows primary sensor
  assert.ok(Math.abs(snap.overall.fullRunRmsAxy - snap.bySensor.top.fullRunRmsAxy) < 0.001);
});

test("tracks per-axis peaks (peakAx, peakAy, peakAz) and time-to-peak (tMsAtPeak)", () => {
  const metrics = createRunMetrics({ rmsWindowSize: 10 });

  ingestSampleMetrics(metrics, {
    runId: "r", sensorId: "top", seq: 1, tMs: 100,
    ax: 3, ay: 4, az: -9, axy: 5,
  });
  const snap = ingestSampleMetrics(metrics, {
    runId: "r", sensorId: "top", seq: 2, tMs: 200,
    ax: 7, ay: 2, az: 1, axy: Math.hypot(7, 2),
  });

  // axy: seq1=5, seq2=sqrt(53)≈7.28 → new peak at seq2
  assert.ok(snap.bySensor.top.peakAxy > 5);
  assert.equal(snap.bySensor.top.peakAx, 7);       // max(|3|, |7|)
  assert.equal(snap.bySensor.top.peakAy, 4);       // max(|4|, |2|)
  assert.equal(snap.bySensor.top.peakAz, 9);      // max(|-9|, |1|)
  assert.equal(snap.bySensor.top.tMsAtPeak, 200);  // peak axy at tMs=200
  assert.equal(snap.overall.tMsAtPeak, 200);
  assert.equal(snap.overall.peakAz, 9);
});
