const fs = require("node:fs");
const path = require("node:path");

const {
  CSV_HEADER,
  createCsvRow,
  createRunMetrics,
  ingestSampleMetrics,
  parseIncomingMessage,
  snapshotMetrics,
} = require("../shared/telemetry");

class TelemetryHub {
  constructor({
    dataDirectory,
    rmsWindowSize = 100,
    writeBufferFlushSize = 25,
    runDurationMs = 90000,
    now = Date.now,
    setTimeout: _setTimeout = setTimeout,
    clearTimeout: _clearTimeout = clearTimeout,
    afterRunFinalized = null,
  } = {}) {
    this.dataDirectory = dataDirectory || path.join(process.cwd(), "data", "runs");
    this.rmsWindowSize = rmsWindowSize;
    this.writeBufferFlushSize = writeBufferFlushSize;
    this.runDurationMs = runDurationMs;
    this.now = now;
    this._setTimeout = _setTimeout;
    this._clearTimeout = _clearTimeout;
    this.afterRunFinalized = typeof afterRunFinalized === "function" ? afterRunFinalized : null;
    this.dashboards = new Set();
    this.latestDevice = {
      deviceId: "unregistered",
      firmwareVersion: "unknown",
      sensors: ["top"],
      sampleRateHz: 0,
      lastHeartbeatAt: null,
      connected: false,
    };
    this.activeRun = null;
    this.latestSummary = null;
    this.pendingTeamName = null;
    this.pendingEventLabel = null;
    this.pendingRunId = null;
    this._runTimer = null;

    fs.mkdirSync(this.dataDirectory, { recursive: true });
  }

  attachDashboard(socket) {
    this.dashboards.add(socket);
    socket.on("close", () => this.dashboards.delete(socket));
    socket.on("error", () => this.dashboards.delete(socket));
    this.send(socket, {
      type: "status",
      device: this.latestDevice,
      run: this.activeRun ? this.serializeRun() : null,
      summary: this.latestSummary,
    });
  }

  handleDeviceMessage(rawMessage) {
    const packet = parseIncomingMessage(rawMessage);

    switch (packet.type) {
      case "hello":
        this.latestDevice = {
          ...this.latestDevice,
          ...packet,
          connected: true,
          lastHeartbeatAt: new Date(this.now()).toISOString(),
        };
        this.broadcast({
          type: "status",
          device: this.latestDevice,
          run: this.activeRun ? this.serializeRun() : null,
          summary: this.latestSummary,
        });
        break;
      case "heartbeat":
        this.latestDevice = {
          ...this.latestDevice,
          deviceId: packet.deviceId,
          freeHeap: packet.freeHeap,
          wifiRssi: packet.wifiRssi,
          connected: true,
          lastHeartbeatAt: new Date(this.now()).toISOString(),
        };
        this.broadcast({
          type: "status",
          device: this.latestDevice,
          run: this.activeRun ? this.serializeRun() : null,
          summary: this.latestSummary,
        });
        break;
      case "sample":
        this.ingestSample(packet);
        break;
      case "calibration":
        // If this calibration is the response to a pending start_run, open the run.
        if (this.pendingRunId && packet.runId === this.pendingRunId) {
          this.pendingRunId = null;
          this.beginRun(packet.runId);
        }
        this.broadcast({
          type: "calibration",
          calibration: packet,
          device: this.latestDevice,
        });
        break;
      case "run":
        if (packet.event === "start") {
          if (packet.teamName) {
            this.setConfig({ teamName: packet.teamName });
          }
          if (packet.eventLabel) {
            this.setConfig({ eventLabel: packet.eventLabel });
          }
          if (packet.sampleRateHz != null) {
            this.latestDevice = { ...this.latestDevice, sampleRateHz: packet.sampleRateHz };
          }
          if (packet.sensors) {
            this.latestDevice = { ...this.latestDevice, sensors: packet.sensors };
          }
          // HTTP "Start Run" sets pendingRunId until calibration echoes that runId.
          if (this.pendingRunId) {
            break;
          }
          // New runId supersedes an active run; duplicate start for the same runId is ignored.
          if (!this.activeRun || this.activeRun.runId !== packet.runId) {
            this.beginRun(packet.runId);
          }
        } else if (packet.event === "stop") {
          if (this.activeRun && this.activeRun.runId === packet.runId) {
            this.finalizeActiveRun("completed");
          }
        }
        break;
      default:
        throw new Error(`Unsupported device packet: ${packet.type}`);
    }
  }

  // Called by app.js after sending start_run to the device. Records the runId we
  // expect to see echoed back in the calibration packet.
  prepareRun(runId) {
    this.pendingRunId = runId;
  }

  beginRun(runId) {
    if (this.activeRun) {
      this.finalizeActiveRun("superseded");
    }

    const runDirectory = path.join(this.dataDirectory, sanitizeRunDirectoryName(runId));
    fs.mkdirSync(runDirectory, { recursive: true });

    const startedAtIso = new Date(this.now()).toISOString();
    fs.writeFileSync(path.join(runDirectory, "telemetry.csv"), `${CSV_HEADER}\n`, "utf8");
    fs.writeFileSync(path.join(runDirectory, "telemetry.jsonl"), "", "utf8");

    const teamName = this.pendingTeamName || "Unknown Team";
    this.pendingTeamName = null;
    const eventLabel = this.pendingEventLabel || null;
    this.pendingEventLabel = null;

    this.activeRun = {
      runId,
      runDirectory,
      teamName,
      eventLabel,
      sampleRateHz: this.latestDevice.sampleRateHz || 50,
      sensors: this.latestDevice.sensors?.length ? this.latestDevice.sensors : ["top"],
      startedAtIso,
      metrics: createRunMetrics({ rmsWindowSize: this.rmsWindowSize }),
      sampleCount: 0,
      endedReason: null,
      csvBuffer: [],
      jsonlBuffer: [],
    };

    // Server owns the run timer — no stop signal from the device.
    this._runTimer = this._setTimeout(() => {
      this._runTimer = null;
      this.finalizeActiveRun("completed");
    }, this.runDurationMs);

    this.broadcast({
      type: "run",
      event: "start",
      run: this.serializeRun(),
      device: this.latestDevice,
    });
  }

  ingestSample(sample) {
    if (!this.activeRun || this.activeRun.runId !== sample.runId) {
      console.warn(`Dropping sample for inactive run ${sample.runId} (active: ${this.activeRun?.runId ?? "none"})`);
      return;
    }

    const timestampIso = new Date(this.now()).toISOString();
    const sampleRecord = {
      timestampIso,
      ...sample,
    };

    this.activeRun.sampleCount += 1;
    const metrics = ingestSampleMetrics(this.activeRun.metrics, sampleRecord);

    this.activeRun.csvBuffer.push(`${createCsvRow(sampleRecord)}\n`);
    this.activeRun.jsonlBuffer.push(`${JSON.stringify(sampleRecord)}\n`);

    if (this.activeRun.csvBuffer.length >= this.writeBufferFlushSize) {
      this.flushWriteBuffers();
    }

    const telemetryMessage = {
      type: "telemetry",
      device: this.latestDevice,
      run: this.serializeRun(),
      sample: sampleRecord,
      metrics,
    };

    this.latestSummary = {
      status: "in_progress",
      run: telemetryMessage.run,
      metrics,
      device: this.latestDevice,
    };

    this.broadcast(telemetryMessage);
  }

  serializeRun() {
    if (!this.activeRun) {
      return null;
    }

    const run = {
      runId: this.activeRun.runId,
      teamName: this.activeRun.teamName,
      sampleRateHz: this.activeRun.sampleRateHz,
      sensors: this.activeRun.sensors,
      startedAtIso: this.activeRun.startedAtIso,
      sampleCount: this.activeRun.sampleCount,
    };
    if (this.activeRun.eventLabel) {
      run.eventLabel = this.activeRun.eventLabel;
    }
    return run;
  }

  setConfig({ teamName, eventLabel } = {}) {
    if (typeof teamName === "string") {
      this.pendingTeamName = teamName.trim().slice(0, 80) || null;
    }
    if (typeof eventLabel === "string") {
      this.pendingEventLabel = eventLabel.trim().slice(0, 32) || null;
    }
  }

  getStatus() {
    return {
      device: this.latestDevice,
      run: this.serializeRun(),
      summary: this.latestSummary,
    };
  }

  getLatestSummary() {
    return this.latestSummary;
  }

  /** Clears HTTP start_run → calibration handshake so a new device run can start. */
  clearPendingRunPrepare() {
    this.pendingRunId = null;
  }

  markDeviceDisconnected() {
    this.clearPendingRunPrepare();
    this.latestDevice = {
      ...this.latestDevice,
      connected: false,
    };

    this.broadcast({
      type: "status",
      device: this.latestDevice,
      run: this.serializeRun(),
      summary: this.latestSummary,
    });
  }

  finalizeActiveRunIfLive(endedReason) {
    if (this.activeRun) {
      this.finalizeActiveRun(endedReason);
    }
  }

  finalizeActiveRun(endedReason) {
    if (!this.activeRun) {
      return;
    }

    if (this._runTimer) {
      this._clearTimeout(this._runTimer);
      this._runTimer = null;
    }

    this.flushWriteBuffers();

    this.activeRun.endedReason = endedReason;

    const summary = {
      status: endedReason,
      generatedAtIso: new Date(this.now()).toISOString(),
      run: {
        ...this.serializeRun(),
        endedReason,
      },
      metrics: snapshotMetrics(this.activeRun.metrics),
      device: this.latestDevice,
    };

    if (this.activeRun.sampleCount === 0) {
      summary.metrics = {
        overall: {
          sampleCount: 0,
          peakAxy: 0,
          peakAx: 0,
          peakAy: 0,
          peakAz: 0,
          tMsAtPeak: null,
          rmsAxy: 0,
          rmsAx: 0,
          rmsAy: 0,
          rmsAz: 0,
          fullRunRmsAxy: 0,
          lastSample: null,
        },
        bySensor: {},
      };
    }

    fs.writeFileSync(
      path.join(this.activeRun.runDirectory, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );

    this.latestSummary = summary;
    this.broadcast({
      type: "run",
      event: "stop",
      run: summary.run,
      metrics: summary.metrics,
      summary,
      device: this.latestDevice,
    });

    const runDirectory = this.activeRun.runDirectory;
    const finalizedContext = { runDirectory, summary };
    this.activeRun = null;

    if (this.afterRunFinalized) {
      Promise.resolve(this.afterRunFinalized(finalizedContext)).catch((error) => {
        console.error("[TelemetryHub] afterRunFinalized error:", error);
      });
    }
  }

  markSurvived() {
    const finished =
      this.latestSummary?.status === "completed" || this.latestSummary?.status === "operator_stop";
    if (!this.latestSummary || !finished) {
      return false;
    }

    const runDirectory = path.join(
      this.dataDirectory,
      sanitizeRunDirectoryName(this.latestSummary.run.runId),
    );
    const nextSummary = { ...this.latestSummary, survived: true };
    try {
      fs.writeFileSync(
        path.join(runDirectory, "summary.json"),
        `${JSON.stringify(nextSummary, null, 2)}\n`,
        "utf8",
      );
    } catch {
      return false;
    }

    this.latestSummary = nextSummary;

    this.broadcast({
      type: "status",
      device: this.latestDevice,
      run: null,
      summary: this.latestSummary,
    });

    return true;
  }

  flushWriteBuffers() {
    if (!this.activeRun || this.activeRun.csvBuffer.length === 0) {
      return;
    }

    fs.appendFileSync(
      path.join(this.activeRun.runDirectory, "telemetry.csv"),
      this.activeRun.csvBuffer.join(""),
      "utf8",
    );
    fs.appendFileSync(
      path.join(this.activeRun.runDirectory, "telemetry.jsonl"),
      this.activeRun.jsonlBuffer.join(""),
      "utf8",
    );
    this.activeRun.csvBuffer = [];
    this.activeRun.jsonlBuffer = [];
  }

  broadcast(payload) {
    for (const dashboard of this.dashboards) {
      this.send(dashboard, payload);
    }
  }

  send(socket, payload) {
    if (socket.readyState === socket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }
}

function sanitizeRunDirectoryName(runId) {
  return runId
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "run";
}

module.exports = {
  TelemetryHub,
  sanitizeRunDirectoryName,
};
