const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { URL } = require("node:url");

const { WebSocketServer } = require("ws");

const { beginDemoRunAfterPrepare, clearDemoSampleTimer, injectDemoRecalibrate } = require("./demo-telemetry");
const { TelemetryHub, sanitizeRunDirectoryName } = require("./telemetry-hub");
const { analyzeRunDirectory } = require("./run-analyzer");
const { listRuns, loadRunDetail, buildProcessedCsv } = require("./runs-store");

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function createTelemetryServer({
  port = 3000,
  host = "0.0.0.0",
  publicDirectory = path.join(process.cwd(), "public"),
  dataDirectory = path.join(process.cwd(), "data", "runs"),
  now = Date.now,
  afterRunFinalized = null,
  runDurationMs,
  demoTelemetry = false,
} = {}) {
  const hub = new TelemetryHub({
    dataDirectory,
    now,
    afterRunFinalized,
    ...(runDurationMs !== undefined ? { runDurationMs } : {}),
  });
  let activeDeviceSocket = null;
  const sendDeviceCommand = (action, extra = {}) => {
    if (!activeDeviceSocket || activeDeviceSocket.readyState !== activeDeviceSocket.OPEN) {
      return false;
    }

    activeDeviceSocket.send(JSON.stringify({ type: "command", action, ...extra }));
    return true;
  };

  const server = http.createServer((request, response) => {
    handleHttpRequest({
      request,
      response,
      hub,
      publicDirectory,
      sendDeviceCommand,
      dataDirectory,
      now,
      demoTelemetry,
    }).catch(
      (error) => {
        console.error("[HTTP] Unhandled error:", error);
        if (!response.headersSent) {
          writeJson(response, 500, { error: "Internal server error" });
        }
      },
    );
  });

  const deviceSocketServer = new WebSocketServer({ noServer: true });
  const dashboardSocketServer = new WebSocketServer({ noServer: true });

  deviceSocketServer.on("connection", (socket) => {
    if (activeDeviceSocket && activeDeviceSocket.readyState === activeDeviceSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: "error",
          message: "A device is already connected",
        }),
      );
      socket.close();
      return;
    }

    activeDeviceSocket = socket;

    socket.on("message", (payload) => {
      let data;
      try {
        data = JSON.parse(payload.toString());
      } catch {
        socket.send(JSON.stringify({ type: "error", message: "Invalid JSON" }));
        return;
      }

      try {
        hub.handleDeviceMessage(data);
        if (data && data.type === "hello") {
          socket.send(JSON.stringify({ type: "hello_ack", epochMs: now() }));
        }
      } catch (error) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: error.message,
          }),
        );
      }
    });

    socket.on("close", () => {
      if (activeDeviceSocket === socket) {
        activeDeviceSocket = null;
      }
      hub.finalizeActiveRunIfLive("device_disconnected");
      hub.markDeviceDisconnected();
    });

    socket.on("error", () => {
      if (activeDeviceSocket === socket) {
        activeDeviceSocket = null;
      }
      hub.finalizeActiveRunIfLive("device_disconnected");
      hub.markDeviceDisconnected();
    });
  });

  dashboardSocketServer.on("connection", (socket) => {
    hub.attachDashboard(socket);
  });

  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url, "http://localhost");

    if (pathname === "/ws/device") {
      deviceSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        deviceSocketServer.emit("connection", webSocket, request);
      });
      return;
    }

    if (pathname === "/ws/dashboard") {
      dashboardSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        dashboardSocketServer.emit("connection", webSocket, request);
      });
      return;
    }

    socket.destroy();
  });

  return new Promise((resolve, reject) => {
    const handleListenError = (error) => {
      server.off("listening", handleListening);
      reject(error);
    };

    const handleListening = () => {
      server.off("error", handleListenError);
      const address = server.address();
      resolve({
        server,
        hub,
        host,
        port: typeof address === "object" && address ? address.port : port,
        close: () =>
          new Promise((closeResolve, closeReject) => {
            if (demoTelemetry) {
              clearDemoSampleTimer();
            }
            dashboardSocketServer.close();
            deviceSocketServer.close();
            server.close((error) => {
              if (error) {
                closeReject(error);
                return;
              }

              closeResolve();
            });
          }),
      });
    };

    server.once("error", handleListenError);
    server.once("listening", handleListening);
    server.listen(port, host, () => {
      return;
    });
  });
}

async function handleHttpRequest({
  request,
  response,
  hub,
  publicDirectory,
  sendDeviceCommand,
  dataDirectory,
  now,
  demoTelemetry,
}) {
  const { pathname } = new URL(request.url, "http://localhost");

  const seismicMatch = pathname.match(/^\/api\/runs\/([^/]+)\/seismic$/);
  if (seismicMatch && request.method === "GET") {
    const runId = decodeURIComponent(seismicMatch[1]);
    const runDir = path.join(dataDirectory, sanitizeRunDirectoryName(runId));
    if (!fs.existsSync(runDir)) {
      return writeJson(response, 404, { status: "unknown_run" });
    }
    const analysisPath = path.join(runDir, "analysis.json");
    const errPath = path.join(runDir, "analysis_error.txt");
    if (fs.existsSync(analysisPath)) {
      try {
        const analysis = JSON.parse(fs.readFileSync(analysisPath, "utf8"));
        return writeJson(response, 200, { status: "ready", analysis });
      } catch {
        return writeJson(response, 200, {
          status: "error",
          error: "analysis.json is not valid JSON",
        });
      }
    }
    if (fs.existsSync(errPath)) {
      return writeJson(response, 200, {
        status: "error",
        error: fs.readFileSync(errPath, "utf8"),
      });
    }
    return writeJson(response, 200, { status: "pending" });
  }

  if (pathname === "/api/events" && request.method === "GET") {
    return writeJson(response, 200, listRuns(dataDirectory));
  }

  const eventDetailMatch = pathname.match(/^\/api\/event\/(.+)$/);
  if (eventDetailMatch && request.method === "GET") {
    const runId = decodeURIComponent(eventDetailMatch[1]);
    const detail = loadRunDetail(dataDirectory, runId);
    if (!detail) {
      return writeJson(response, 404, { error: "Not found" });
    }
    const run = detail.summary.run || {};
    if (detail.analysis && detail.analysis.status === "complete") {
      const payload = {
        ...detail.analysis,
        id: run.runId || runId,
        team: run.teamName,
        label: run.eventLabel || null,
        summary: detail.summary,
      };
      return writeJson(response, 200, payload);
    }
    return writeJson(response, 200, {
      id: run.runId || runId,
      team: run.teamName,
      label: run.eventLabel || null,
      timestamp: detail.summary.generatedAtIso || run.startedAtIso,
      n_samples: run.sampleCount ?? 0,
      summary: detail.summary,
      analysis: detail.analysis,
      status: detail.analysis?.status || "pending",
    });
  }

  const exportMatch = pathname.match(/^\/api\/export\/(.+)$/);
  if (exportMatch && request.method === "GET") {
    const runId = decodeURIComponent(exportMatch[1]);
    const detail = loadRunDetail(dataDirectory, runId);
    if (!detail || !detail.analysis) {
      return writeJson(response, 404, { error: "Not found" });
    }
    const csv = buildProcessedCsv(detail.analysis, runId);
    if (!csv) {
      return writeJson(response, 404, { error: "No processed data" });
    }
    response.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${csv.filename}"`,
      "Cache-Control": "no-store",
    });
    response.end(csv.body);
    return;
  }

  if (seismicMatch && request.method === "POST") {
    const runId = decodeURIComponent(seismicMatch[1]);
    const runDir = path.join(dataDirectory, sanitizeRunDirectoryName(runId));
    if (!fs.existsSync(runDir)) {
      return writeJson(response, 404, { ok: false, error: "unknown_run" });
    }
    let fLow;
    let fHigh;
    let applyBandpass;
    try {
      const body = await readJsonBody(request);
      if (body && typeof body === "object") {
        if (body.f_low != null) fLow = Number(body.f_low);
        if (body.f_high != null) fHigh = Number(body.f_high);
        if (body.apply_bandpass != null) {
          applyBandpass = Boolean(body.apply_bandpass);
        }
      }
    } catch {
      // empty body is fine
    }
    try {
      await analyzeRunDirectory(runDir, { fLow, fHigh, applyBandpass });
      return writeJson(response, 200, { ok: true });
    } catch (error) {
      return writeJson(response, 500, { ok: false, error: error.message });
    }
  }

  if (pathname === "/api/status") {
    return writeJson(response, 200, { ...hub.getStatus(), demoTelemetry: Boolean(demoTelemetry) });
  }

  if (pathname === "/api/runs/latest") {
    return writeJson(response, 200, hub.getLatestSummary() || { run: null, metrics: null, device: hub.getStatus().device });
  }

  if (request.method === "POST" && pathname === "/api/config") {
    try {
      const body = await readJsonBody(request);
      hub.setConfig(body);
      return writeJson(response, 200, { ok: true });
    } catch {
      return writeJson(response, 400, { ok: false, error: "Invalid JSON body" });
    }
  }

  if (request.method === "POST" && pathname === "/api/device/start-run") {
    const runId = `run-${now()}`;
    hub.prepareRun(runId);
    const ok = sendDeviceCommand("start_run", { runId });
    if (ok) {
      return writeJson(response, 200, { ok: true, runId });
    }
    if (demoTelemetry) {
      try {
        beginDemoRunAfterPrepare(hub, runId, { now });
        return writeJson(response, 200, { ok: true, runId, demo: true });
      } catch (error) {
        return writeJson(response, 500, { ok: false, runId, error: error.message });
      }
    }
    return writeJson(response, 503, { ok: false, runId });
  }

  if (request.method === "POST" && pathname === "/api/device/stop-run") {
    sendDeviceCommand("stop_run", {});
    if (demoTelemetry) {
      clearDemoSampleTimer();
    }
    hub.clearPendingRunPrepare();
    hub.finalizeActiveRunIfLive("operator_stop");
    return writeJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && pathname === "/api/device/recalibrate") {
    const ok = sendDeviceCommand("recalibrate");
    if (ok) {
      return writeJson(response, 200, { ok: true });
    }
    if (demoTelemetry) {
      try {
        injectDemoRecalibrate(hub, now);
        return writeJson(response, 200, { ok: true, demo: true });
      } catch (error) {
        return writeJson(response, 500, { ok: false, error: error.message });
      }
    }
    return writeJson(response, 503, { ok: false });
  }

  if (request.method === "POST" && pathname === "/api/device/mark-survived") {
    const applied = hub.markSurvived();
    return writeJson(response, applied ? 200 : 409, { ok: applied });
  }

  const assetPath = pathname === "/" ? "/index.html" : pathname;
  const filePath = safePublicPath(publicDirectory, assetPath);
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return writeJson(response, 404, { error: "Not found" });
  }

  response.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(filePath).pipe(response);
}

function safePublicPath(publicDirectory, assetPath) {
  const normalizedPath = path.normalize(assetPath).replace(/^(\.\.[/\\])+/, "");
  const fullPath = path.join(publicDirectory, normalizedPath);
  if (!fullPath.startsWith(publicDirectory)) {
    return null;
  }

  return fullPath;
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function writeJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

module.exports = {
  createTelemetryServer,
  analyzeRunDirectory,
};
