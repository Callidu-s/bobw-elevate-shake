const path = require("node:path");
const { spawn } = require("node:child_process");

function analyzeRunDirectory(runDirectory, { fLow, fHigh, applyBandpass } = {}) {
  const script = path.join(__dirname, "..", "..", "tools", "analyze_run.py");
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (fLow != null && Number.isFinite(Number(fLow))) {
      env.F_LOW = String(fLow);
    }
    if (fHigh != null && Number.isFinite(Number(fHigh))) {
      env.F_HIGH = String(fHigh);
    }
    if (typeof applyBandpass === "boolean") {
      env.APPLY_BANDPASS = applyBandpass ? "1" : "0";
    }
    const child = spawn("python3", [script, runDirectory], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      reject(error);
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`analyze_run.py exited ${code}: ${stderr.trim() || "(no stderr)"}`));
    });
  });
}

module.exports = {
  analyzeRunDirectory,
};
