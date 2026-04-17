const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { listRuns, loadRunDetail, buildProcessedCsv, getRunDirectory } = require("../src/server/runs-store");

test("listRuns returns duration_s from analysis.event when present", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-runs-"));
  const runDir = path.join(dataDirectory, "run-a");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "summary.json"),
    JSON.stringify({
      generatedAtIso: "2026-01-15T12:00:00.000Z",
      run: { runId: "run-a", teamName: "A", sampleCount: 100, sampleRateHz: 50 },
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(runDir, "analysis.json"),
    JSON.stringify({ status: "complete", event: { duration_s: 2.5 } }),
    "utf8",
  );

  const rows = listRuns(dataDirectory);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].duration_s, 2.5);
  assert.equal(rows[0].hasAnalysis, true);
});

test("listRuns estimates duration_s from sampleCount and sampleRateHz when no analysis duration", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-runs-"));
  const runDir = path.join(dataDirectory, "run-b");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(
    path.join(runDir, "summary.json"),
    JSON.stringify({
      generatedAtIso: "2026-01-15T11:00:00.000Z",
      run: { runId: "run-b", teamName: "B", sampleCount: 250, sampleRateHz: 50 },
    }),
    "utf8",
  );

  const rows = listRuns(dataDirectory);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].duration_s, 5);
  assert.equal(rows[0].hasAnalysis, false);
});

test("loadRunDetail returns null for missing run", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-runs-"));
  assert.equal(loadRunDetail(dataDirectory, "nope"), null);
});

test("loadRunDetail merges summary and analysis when present", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-runs-"));
  const runDir = path.join(dataDirectory, "run-c");
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify({ run: { runId: "run-c" } }), "utf8");
  fs.writeFileSync(path.join(runDir, "analysis.json"), JSON.stringify({ status: "complete" }), "utf8");

  const detail = loadRunDetail(dataDirectory, "run-c");
  assert.ok(detail);
  assert.equal(detail.summary.run.runId, "run-c");
  assert.equal(detail.analysis.status, "complete");
});

test("buildProcessedCsv returns null unless analysis is complete with aligned series", () => {
  assert.equal(buildProcessedCsv(null, "r"), null);
  assert.equal(buildProcessedCsv({ status: "pending" }, "r"), null);
  const t = [0, 0.02];
  const short = { status: "complete", time: t, acc_raw: { x: [1], y: [2], z: [3] } };
  assert.equal(buildProcessedCsv(short, "r"), null);
});

test("buildProcessedCsv builds CSV body and filename", () => {
  const t = [0, 0.02];
  const n = t.length;
  const axis = (v) => Array(n).fill(v);
  const analysis = {
    status: "complete",
    time: t,
    acc_raw: { x: axis(1), y: axis(2), z: axis(3) },
    acc_filtered: { x: axis(4), y: axis(5), z: axis(6) },
    vel: { x: axis(7), y: axis(8), z: axis(9) },
    disp: { x: axis(10), y: axis(11), z: axis(12) },
  };
  const out = buildProcessedCsv(analysis, "run-xyz");
  assert.ok(out);
  assert.match(out.filename, /processed\.csv$/);
  assert.match(out.body, /^time_s,/m);
  assert.match(out.body, /0\.0200/);
});

test("getRunDirectory resolves sanitized id", () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "elevate-runs-"));
  const runDir = path.join(dataDirectory, "safe-id");
  fs.mkdirSync(runDir);
  assert.ok(getRunDirectory(dataDirectory, "safe-id"));
  assert.equal(getRunDirectory(dataDirectory, "missing"), null);
});
