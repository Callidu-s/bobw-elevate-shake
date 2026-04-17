const fs = require("node:fs");
const path = require("node:path");

const { sanitizeRunDirectoryName } = require("./telemetry-hub");

function getRunDirectory(dataDirectory, runId) {
  const dir = path.join(dataDirectory, sanitizeRunDirectoryName(runId));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return null;
  }
  return dir;
}

/** Event list: id, team, label, timestamp, n_samples, duration_s, hasAnalysis */
function listRuns(dataDirectory) {
  if (!fs.existsSync(dataDirectory)) {
    return [];
  }

  const items = [];
  for (const ent of fs.readdirSync(dataDirectory, { withFileTypes: true })) {
    if (!ent.isDirectory()) {
      continue;
    }
    const runDir = path.join(dataDirectory, ent.name);
    const summaryPath = path.join(runDir, "summary.json");
    if (!fs.existsSync(summaryPath)) {
      continue;
    }
    try {
      const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
      const run = summary.run || {};
      const analysisPath = path.join(runDir, "analysis.json");
      const hasAnalysis = fs.existsSync(analysisPath);
      let duration_s = null;
      if (hasAnalysis) {
        try {
          const analysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
          if (analysis.event && analysis.event.duration_s != null) {
            duration_s = analysis.event.duration_s;
          }
        } catch {
          /* ignore */
        }
      }
      if (duration_s == null) {
        const sc = Number(run.sampleCount);
        const hz = Number(run.sampleRateHz);
        if (Number.isFinite(sc) && sc > 0 && Number.isFinite(hz) && hz > 0) {
          duration_s = Math.round((sc / hz) * 10000) / 10000;
        }
      }
      items.push({
        id: run.runId || ent.name,
        team: run.teamName || "Unknown",
        label: run.eventLabel || null,
        timestamp: summary.generatedAtIso || run.startedAtIso || null,
        n_samples: run.sampleCount ?? 0,
        duration_s,
        hasAnalysis,
      });
    } catch {
      /* skip corrupt */
    }
  }

  items.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
  return items;
}

function loadRunDetail(dataDirectory, runId) {
  const runDir = getRunDirectory(dataDirectory, runId);
  if (!runDir) {
    return null;
  }
  const summaryPath = path.join(runDir, "summary.json");
  if (!fs.existsSync(summaryPath)) {
    return null;
  }
  let summary;
  try {
    summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  } catch {
    return null;
  }
  const analysisPath = path.join(runDir, "analysis.json");
  let analysis = null;
  if (fs.existsSync(analysisPath)) {
    try {
      analysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
    } catch {
      analysis = null;
    }
  }
  return { runDir, summary, analysis };
}

/** Processed export CSV: time_s, acc_raw_*, acc_filt_*, vel_*, disp_* */
function buildProcessedCsv(analysis, runId) {
  if (!analysis || analysis.status !== "complete") {
    return null;
  }
  const t = analysis.time;
  if (!Array.isArray(t) || !t.length) {
    return null;
  }
  const n = t.length;
  const ax = analysis.acc_raw?.x;
  const ay = analysis.acc_raw?.y;
  const az = analysis.acc_raw?.z;
  const fx = analysis.acc_filtered?.x;
  const fy = analysis.acc_filtered?.y;
  const fz = analysis.acc_filtered?.z;
  const vx = analysis.vel?.x;
  const vy = analysis.vel?.y;
  const vz = analysis.vel?.z;
  const dx = analysis.disp?.x;
  const dy = analysis.disp?.y;
  const dz = analysis.disp?.z;
  if (![ax, ay, az, fx, fy, fz, vx, vy, vz, dx, dy, dz].every((a) => Array.isArray(a) && a.length >= n)) {
    return null;
  }

  const lines = [
    [
      "time_s",
      "acc_raw_x",
      "acc_raw_y",
      "acc_raw_z",
      "acc_filt_x",
      "acc_filt_y",
      "acc_filt_z",
      "vel_x",
      "vel_y",
      "vel_z",
      "disp_x",
      "disp_y",
      "disp_z",
    ].join(","),
  ];
  for (let i = 0; i < n; i += 1) {
    lines.push(
      [
        Number(t[i]).toFixed(4),
        Number(ax[i]).toFixed(4),
        Number(ay[i]).toFixed(4),
        Number(az[i]).toFixed(4),
        Number(fx[i]).toFixed(4),
        Number(fy[i]).toFixed(4),
        Number(fz[i]).toFixed(4),
        Number(vx[i]).toFixed(4),
        Number(vy[i]).toFixed(4),
        Number(vz[i]).toFixed(4),
        Number(dx[i]).toFixed(4),
        Number(dy[i]).toFixed(4),
        Number(dz[i]).toFixed(4),
      ].join(","),
    );
  }
  return { body: `${lines.join("\n")}\n`, filename: `${sanitizeRunDirectoryName(runId)}_processed.csv` };
}

module.exports = {
  listRuns,
  loadRunDetail,
  buildProcessedCsv,
  getRunDirectory,
};
