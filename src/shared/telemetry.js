const VALID_SENSOR_IDS = new Set(["top", "base"]);
const VALID_MESSAGE_TYPES = new Set(["hello", "calibration", "sample", "heartbeat", "run"]);

const CSV_HEADER = "timestampIso,runId,seq,sensorId,tMs,ax,ay,az,axy";

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function ensureFiniteNumber(value, fieldName) {
  if (!isFiniteNumber(value)) {
    throw new Error(`${fieldName} must be a finite number`);
  }

  return value;
}

function ensureString(value, fieldName) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${fieldName} must be a non-empty string`);
  }

  return value.trim();
}

function ensureSensorId(value) {
  const sensorId = ensureString(value, "sensorId");
  if (!VALID_SENSOR_IDS.has(sensorId)) {
    throw new Error(`sensorId must be one of: ${Array.from(VALID_SENSOR_IDS).join(", ")}`);
  }

  return sensorId;
}

function parseIncomingMessage(rawMessage) {
  const candidate =
    typeof rawMessage === "string" || Buffer.isBuffer(rawMessage)
      ? JSON.parse(rawMessage.toString())
      : rawMessage;

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("Incoming message must be a JSON object");
  }

  const type = ensureString(candidate.type, "type");
  if (!VALID_MESSAGE_TYPES.has(type)) {
    throw new Error(`Unsupported telemetry message type: ${type}`);
  }

  switch (type) {
    case "hello":
      return {
        type,
        deviceId: ensureString(candidate.deviceId, "deviceId"),
        firmwareVersion: typeof candidate.firmwareVersion === "string" ? candidate.firmwareVersion : "unknown",
        sensors: normalizeSensors(candidate.sensors),
        sampleRateHz: ensureFiniteNumber(candidate.sampleRateHz, "sampleRateHz"),
      };
    case "calibration":
      return {
        type,
        runId: ensureString(candidate.runId, "runId"),
        sensorId: ensureSensorId(candidate.sensorId),
        offsets: normalizeOffsets(candidate.offsets),
      };
    case "sample": {
      const ax = ensureFiniteNumber(candidate.ax, "ax");
      const ay = ensureFiniteNumber(candidate.ay, "ay");
      const az = ensureFiniteNumber(candidate.az, "az");
      return {
        type,
        runId: ensureString(candidate.runId, "runId"),
        seq: ensureFiniteNumber(candidate.seq, "seq"),
        sensorId: ensureSensorId(candidate.sensorId),
        tMs: ensureFiniteNumber(candidate.tMs, "tMs"),
        ax,
        ay,
        az,
        axy: isFiniteNumber(candidate.axy) ? candidate.axy : Math.hypot(ax, ay),
      };
    }
    case "heartbeat":
      return {
        type,
        deviceId: ensureString(candidate.deviceId, "deviceId"),
        freeHeap: candidate.freeHeap == null ? null : ensureFiniteNumber(candidate.freeHeap, "freeHeap"),
        wifiRssi: candidate.wifiRssi == null ? null : ensureFiniteNumber(candidate.wifiRssi, "wifiRssi"),
      };
    case "run": {
      const event = ensureString(candidate.event, "event");
      if (event !== "start" && event !== "stop") {
        throw new Error('run.event must be "start" or "stop"');
      }
      const runId = ensureString(candidate.runId, "runId");
      if (event === "stop") {
        return { type, event, runId };
      }
      return {
        type,
        event,
        runId,
        teamName: typeof candidate.teamName === "string" ? candidate.teamName.trim() : null,
        eventLabel:
          typeof candidate.eventLabel === "string" ? candidate.eventLabel.trim().slice(0, 32) || null : null,
        sampleRateHz: isFiniteNumber(candidate.sampleRateHz) ? candidate.sampleRateHz : null,
        sensors: Array.isArray(candidate.sensors) ? normalizeSensors(candidate.sensors) : null,
      };
    }
    default:
      throw new Error(`Unhandled telemetry message type: ${type}`);
  }
}

function normalizeOffsets(offsets) {
  if (!offsets || typeof offsets !== "object") {
    throw new Error("offsets must be an object with x, y, z");
  }

  return {
    x: ensureFiniteNumber(offsets.x, "offsets.x"),
    y: ensureFiniteNumber(offsets.y, "offsets.y"),
    z: ensureFiniteNumber(offsets.z, "offsets.z"),
  };
}

function normalizeSensors(candidateSensors) {
  if (!Array.isArray(candidateSensors) || candidateSensors.length === 0) {
    return ["top"];
  }

  return [...new Set(candidateSensors.map((sensorId) => ensureSensorId(sensorId)))];
}

function createRunMetrics({ rmsWindowSize = 100 } = {}) {
  return {
    rmsWindowSize,
    bySensor: {},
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
  };
}

function ingestSampleMetrics(metrics, sample) {
  const sensorMetrics =
    metrics.bySensor[sample.sensorId] ||
    (metrics.bySensor[sample.sensorId] = {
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
      windowAxy: [],
      windowAx: [],
      windowAy: [],
      windowAz: [],
      sumOfSquares: 0,
    });

  sensorMetrics.sampleCount += 1;
  sensorMetrics.lastSample = sample;
  if (sample.axy > sensorMetrics.peakAxy) {
    sensorMetrics.peakAxy = sample.axy;
    sensorMetrics.tMsAtPeak = sample.tMs;
  }
  sensorMetrics.peakAx = Math.max(sensorMetrics.peakAx, Math.abs(sample.ax));
  sensorMetrics.peakAy = Math.max(sensorMetrics.peakAy, Math.abs(sample.ay));
  sensorMetrics.peakAz = Math.max(sensorMetrics.peakAz, Math.abs(sample.az));
  pushRolling(sensorMetrics.windowAxy, sample.axy, metrics.rmsWindowSize);
  pushRolling(sensorMetrics.windowAx, sample.ax, metrics.rmsWindowSize);
  pushRolling(sensorMetrics.windowAy, sample.ay, metrics.rmsWindowSize);
  pushRolling(sensorMetrics.windowAz, sample.az, metrics.rmsWindowSize);
  sensorMetrics.rmsAxy = computeRms(sensorMetrics.windowAxy);
  sensorMetrics.rmsAx = computeRms(sensorMetrics.windowAx);
  sensorMetrics.rmsAy = computeRms(sensorMetrics.windowAy);
  sensorMetrics.rmsAz = computeRms(sensorMetrics.windowAz);
  sensorMetrics.sumOfSquares += sample.axy * sample.axy;
  sensorMetrics.fullRunRmsAxy = Math.sqrt(sensorMetrics.sumOfSquares / sensorMetrics.sampleCount);

  metrics.overall.sampleCount += 1;
  metrics.overall.lastSample = sample;
  if (sample.axy > metrics.overall.peakAxy) {
    metrics.overall.peakAxy = sample.axy;
    metrics.overall.tMsAtPeak = sample.tMs;
  }
  metrics.overall.peakAx = Math.max(metrics.overall.peakAx, Math.abs(sample.ax));
  metrics.overall.peakAy = Math.max(metrics.overall.peakAy, Math.abs(sample.ay));
  metrics.overall.peakAz = Math.max(metrics.overall.peakAz, Math.abs(sample.az));
  const primary = getPrimarySensorMetrics(metrics.bySensor);
  metrics.overall.rmsAxy = primary?.rmsAxy || 0;
  metrics.overall.rmsAx = primary?.rmsAx || 0;
  metrics.overall.rmsAy = primary?.rmsAy || 0;
  metrics.overall.rmsAz = primary?.rmsAz || 0;
  metrics.overall.fullRunRmsAxy = primary?.fullRunRmsAxy || 0;

  return snapshotMetrics(metrics);
}

function pushRolling(buffer, value, maxLen) {
  buffer.push(value);
  if (buffer.length > maxLen) {
    buffer.shift();
  }
}

function computeRms(values) {
  if (!values.length) {
    return 0;
  }

  const sumSquares = values.reduce((sum, value) => sum + value * value, 0);
  return Math.sqrt(sumSquares / values.length);
}

function createCsvRow(sampleRecord) {
  return [
    sampleRecord.timestampIso,
    sampleRecord.runId,
    sampleRecord.seq,
    sampleRecord.sensorId,
    sampleRecord.tMs,
    sampleRecord.ax.toFixed(3),
    sampleRecord.ay.toFixed(3),
    sampleRecord.az.toFixed(3),
    sampleRecord.axy.toFixed(3),
  ].join(",");
}

function snapshotMetrics(metrics) {
  return {
    overall: {
      ...metrics.overall,
    },
    bySensor: Object.fromEntries(
      Object.entries(metrics.bySensor).map(([sensorId, entry]) => [
        sensorId,
        {
          sampleCount: entry.sampleCount,
          peakAxy: entry.peakAxy,
          peakAx: entry.peakAx,
          peakAy: entry.peakAy,
          peakAz: entry.peakAz,
          tMsAtPeak: entry.tMsAtPeak,
          rmsAxy: entry.rmsAxy,
          rmsAx: entry.rmsAx,
          rmsAy: entry.rmsAy,
          rmsAz: entry.rmsAz,
          fullRunRmsAxy: entry.fullRunRmsAxy,
          lastSample: entry.lastSample,
        },
      ]),
    ),
  };
}

function getPrimarySensorMetrics(bySensor) {
  return bySensor.top || bySensor[Object.keys(bySensor)[0]] || null;
}

module.exports = {
  CSV_HEADER,
  VALID_SENSOR_IDS,
  createCsvRow,
  createRunMetrics,
  ingestSampleMetrics,
  parseIncomingMessage,
  snapshotMetrics,
};
