const MAX_HISTORY_MS = 20000;
const PACKET_RATE_WINDOW_MS = 2000;
/** Throttle metric DOM updates during telemetry bursts (~50 Hz → ~6–7 Hz). */
const DISPLAY_UPDATE_MIN_MS = 150;

/** Canvas + Plotly text/stroke scale for projector and wide venue displays. */
function venueUiScale() {
  const w = typeof window !== "undefined" ? window.innerWidth : 1280;
  if (w >= 2200) return 1.42;
  if (w >= 1800) return 1.25;
  if (w >= 1400) return 1.1;
  if (w < 480) return 0.82;
  if (w < 700) return 0.9;
  if (w < 1040) return 0.95;
  return 1;
}

let seismicPollTimer = null;
let chartMaxSmoothed = 5;
let lastDisplayUpdateAt = 0;
let displayUpdateTimeoutId = null;

const state = {
  connectionState: "offline",
  displaySocketConnected: false,
  device: {
    connected: false,
    sensors: ["top"],
  },
  run: null,
  metrics: null,
  calibration: null,
  samples: [],
  packetTimes: [],
  lastUpdatedAt: null,
  latestSummary: null,
  fftSamples: [],
  dominantFreqHz: null,
  awaitingCalibration: false,
  seismicPipelineLabel: "—",
  postRunExportId: null,
  selectedHistoryRunId: null,
  demoTelemetry: false,
  postRunFilter: {
    enabled: true,
    fLow: 0.2,
    fHigh: 10,
    activeRunId: null,
    inFlight: false,
    debounceId: null,
  },
};

const refs = {
  runId: document.getElementById("run-id"),
  teamName: document.getElementById("team-name"),
  sensorMode: document.getElementById("sensor-mode"),
  currentAxy: document.getElementById("current-axy"),
  peakAxy: document.getElementById("peak-axy"),
  axValue: document.getElementById("ax-value"),
  ayValue: document.getElementById("ay-value"),
  azValue: document.getElementById("az-value"),
  rmsAxValue: document.getElementById("rms-ax-value"),
  rmsAyValue: document.getElementById("rms-ay-value"),
  rmsAzValue: document.getElementById("rms-az-value"),
  rmsXyValue: document.getElementById("rms-xy-value"),
  sampleRate: document.getElementById("sample-rate"),
  packetRate: document.getElementById("packet-rate"),
  connectionChip: document.getElementById("connection-chip"),
  calibrationChip: document.getElementById("calibration-chip"),
  streamChip: document.getElementById("stream-chip"),
  futureChip: document.getElementById("future-chip"),
  runTimer: document.getElementById("run-timer"),
  runTimerHms: document.getElementById("run-timer-hms"),
  runTimerFract: document.getElementById("run-timer-fract"),
  deviceId: document.getElementById("device-id"),
  wifiRssi: document.getElementById("wifi-rssi"),
  lastUpdate: document.getElementById("last-update"),
  chart: document.getElementById("telemetry-chart"),
  startRunButton: document.getElementById("start-run-button"),
  stopRunButton: document.getElementById("stop-run-button"),
  recalibrateButton: document.getElementById("recalibrate-button"),
  commandError: document.getElementById("command-error"),
  peakAxValue: document.getElementById("peak-ax-value"),
  peakAyValue: document.getElementById("peak-ay-value"),
  peakAzValue: document.getElementById("peak-az-value"),
  timeToPeak: document.getElementById("time-to-peak"),
  survivedButton: document.getElementById("survived-button"),
  survivedChip: document.getElementById("survived-chip"),
  dominantFreqValue: document.getElementById("dominant-freq-value"),
  seismicPipelineStatus: document.getElementById("seismic-pipeline-status"),
  sampleCount: document.getElementById("sample-count"),
  runStart: document.getElementById("run-start"),
  teamInput: document.getElementById("team-input"),
  eventLabelInput: document.getElementById("event-label-input"),
  eventLabelDisplay: document.getElementById("event-label-display"),
  setTeamButton: document.getElementById("set-team-button"),
  teamInputHint: document.getElementById("team-input-hint"),
  demoBanner: document.getElementById("demo-banner"),
  liveBadge: document.getElementById("live-badge"),
  liveTeamName: document.getElementById("live-team-name"),
  liveTeamSep: document.getElementById("live-team-sep"),
  postrunFilterEnabled: document.getElementById("postrun-filter-enabled"),
  postrunFilterLow: document.getElementById("postrun-filter-low"),
  postrunFilterHigh: document.getElementById("postrun-filter-high"),
  postrunFilterStatus: document.getElementById("postrun-filter-status"),
};

function getCssVar(name) {
  if (typeof document === "undefined") {
    return "";
  }
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function withAlpha(color, alpha) {
  if (!color || !color.startsWith("#")) {
    return color;
  }

  const normalized = color.replace("#", "");
  const value = normalized.length === 3
    ? normalized
        .split("")
        .map((digit) => digit + digit)
        .join("")
    : normalized;

  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

const POST_PLOT_IDS = [
  "postplot-vel-x",
  "postplot-vel-y",
  "postplot-vel-z",
  "postplot-disp-x",
  "postplot-disp-y",
  "postplot-disp-z",
  "postplot-fft-x",
  "postplot-fft-y",
  "postplot-fft-z",
  "postplot-fft-xy",
];

const LS_LOWER_PANELS_H = "bobwLowerPanelsHeightPx";
const LS_HISTORY_COL_W = "bobwHistoryColWidthPx";
const LS_HISTORY_STACK_H = "bobwHistoryStackHeightPx";
const LS_THEME = "bobwTheme";
const THEME_IDS = ["navy", "ember", "ice", "venue", "light"];
const POSTRUN_FILTER_DEFAULT_LOW_HZ = 0.2;
const POSTRUN_FILTER_DEFAULT_HIGH_HZ = 10;

function clampNumber(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function readStoredPx(key) {
  const raw = localStorage.getItem(key);
  if (raw == null) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

function schedulePostRunPlotResize() {
  if (typeof Plotly === "undefined") {
    return;
  }
  window.clearTimeout(schedulePostRunPlotResize._t);
  schedulePostRunPlotResize._t = window.setTimeout(() => {
    for (const id of POST_PLOT_IDS) {
      const el = document.getElementById(id);
      if (el) {
        try {
          Plotly.Plots.resize(el);
        } catch {
          /* ignore */
        }
      }
    }
  }, 100);
}

function bindLowerPanelsResize() {
  const root = document.getElementById("lower-panels");
  const inner = document.getElementById("lower-panels-inner");
  const heightGrip = document.getElementById("lower-panels-height-grip");
  const resizerX = document.getElementById("lower-panels-resizer-x");
  const resizerY = document.getElementById("lower-panels-resizer-y");
  const historyBlock = root?.querySelector(".history-block");
  if (!root || !inner || !heightGrip || !historyBlock) {
    return;
  }

  const maxLowerHeightPx = () => Math.min(window.innerHeight * 0.92, 960);

  const hSaved = readStoredPx(LS_LOWER_PANELS_H);
  if (hSaved != null) {
    root.style.setProperty("--lp-height", `${clampNumber(hSaved, 100, maxLowerHeightPx())}px`);
  }
  const wSaved = readStoredPx(LS_HISTORY_COL_W);
  if (wSaved != null) {
    const maxW = Math.max(120, Math.floor(inner.getBoundingClientRect().width * 0.55) || 220);
    root.style.setProperty("--history-width", `${clampNumber(wSaved, 120, maxW)}px`);
  }
  const stackSaved = readStoredPx(LS_HISTORY_STACK_H);
  if (stackSaved != null) {
    root.style.setProperty("--history-stack-h", `${clampNumber(stackSaved, 72, 500)}px`);
  }

  function syncHeightAria() {
    const h = Math.round(root.getBoundingClientRect().height);
    heightGrip.setAttribute("aria-valuenow", String(h));
    heightGrip.setAttribute("aria-valuemax", String(Math.round(maxLowerHeightPx())));
  }

  function clampHistoryWidthToLayout() {
    const rect = inner.getBoundingClientRect();
    if (rect.width < 40) return;
    const maxW = Math.floor(rect.width * 0.55);
    if (maxW < 120) return;
    const cur = historyBlock.getBoundingClientRect().width;
    if (cur > maxW) {
      root.style.setProperty("--history-width", `${maxW}px`);
      localStorage.setItem(LS_HISTORY_COL_W, String(maxW));
    }
  }

  function clampStackHeightToLayout() {
    const innerRect = inner.getBoundingClientRect();
    const postMin = 96;
    const gap = 7;
    const maxH = Math.max(72, innerRect.height - postMin - gap);
    const cur = historyBlock.getBoundingClientRect().height;
    if (cur > maxH) {
      root.style.setProperty("--history-stack-h", `${Math.round(maxH)}px`);
      localStorage.setItem(LS_HISTORY_STACK_H, String(Math.round(maxH)));
    }
  }

  syncHeightAria();
  window.addEventListener("resize", () => {
    syncHeightAria();
    clampHistoryWidthToLayout();
    if (window.matchMedia("(max-width: 960px)").matches) {
      clampStackHeightToLayout();
    }
    schedulePostRunPlotResize();
  });

  let drag = null;

  function finishPointerDrag() {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    drag = null;
    schedulePostRunPlotResize();
  }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (drag.kind === "lower-height") {
      const next = clampNumber(
        drag.startH + (drag.startY - e.clientY),
        100,
        maxLowerHeightPx(),
      );
      root.style.setProperty("--lp-height", `${Math.round(next)}px`);
      localStorage.setItem(LS_LOWER_PANELS_H, String(Math.round(next)));
      syncHeightAria();
    } else if (drag.kind === "history-width") {
      const rect = inner.getBoundingClientRect();
      const maxW = Math.max(120, Math.floor(rect.width * 0.55));
      const next = clampNumber(drag.startW + (e.clientX - drag.startX), 120, maxW);
      root.style.setProperty("--history-width", `${Math.round(next)}px`);
      localStorage.setItem(LS_HISTORY_COL_W, String(Math.round(next)));
    } else if (drag.kind === "history-stack") {
      const innerRect = inner.getBoundingClientRect();
      const maxH = Math.max(72, innerRect.height - 96 - 7);
      const next = clampNumber(drag.startHistH + (e.clientY - drag.startY), 72, maxH);
      root.style.setProperty("--history-stack-h", `${Math.round(next)}px`);
      localStorage.setItem(LS_HISTORY_STACK_H, String(Math.round(next)));
    }
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    finishPointerDrag();
  }

  function armPointerDrag(e, payload) {
    if (!e.isPrimary || e.button !== 0) return false;
    e.preventDefault();
    drag = { ...payload, pointerId: e.pointerId };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return true;
  }

  heightGrip.addEventListener("pointerdown", (e) => {
    if (
      !armPointerDrag(e, {
        kind: "lower-height",
        startY: e.clientY,
        startH: root.getBoundingClientRect().height,
      })
    ) {
      return;
    }
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  });

  resizerX?.addEventListener("pointerdown", (e) => {
    if (
      !armPointerDrag(e, {
        kind: "history-width",
        startX: e.clientX,
        startW: historyBlock.getBoundingClientRect().width,
      })
    ) {
      return;
    }
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });

  resizerY?.addEventListener("pointerdown", (e) => {
    if (
      !armPointerDrag(e, {
        kind: "history-stack",
        startY: e.clientY,
        startHistH: historyBlock.getBoundingClientRect().height,
      })
    ) {
      return;
    }
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  });

  heightGrip.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 48 : 16;
    let h = root.getBoundingClientRect().height;
    if (e.key === "ArrowUp") {
      e.preventDefault();
      h = clampNumber(h + step, 100, maxLowerHeightPx());
      root.style.setProperty("--lp-height", `${Math.round(h)}px`);
      localStorage.setItem(LS_LOWER_PANELS_H, String(Math.round(h)));
      syncHeightAria();
      schedulePostRunPlotResize();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      h = clampNumber(h - step, 100, maxLowerHeightPx());
      root.style.setProperty("--lp-height", `${Math.round(h)}px`);
      localStorage.setItem(LS_LOWER_PANELS_H, String(Math.round(h)));
      syncHeightAria();
      schedulePostRunPlotResize();
    }
  });

  resizerX?.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 24 : 8;
    const rect = inner.getBoundingClientRect();
    const maxW = Math.max(120, Math.floor(rect.width * 0.55));
    let w = historyBlock.getBoundingClientRect().width;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      w = clampNumber(w - step, 120, maxW);
      root.style.setProperty("--history-width", `${Math.round(w)}px`);
      localStorage.setItem(LS_HISTORY_COL_W, String(Math.round(w)));
      schedulePostRunPlotResize();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      w = clampNumber(w + step, 120, maxW);
      root.style.setProperty("--history-width", `${Math.round(w)}px`);
      localStorage.setItem(LS_HISTORY_COL_W, String(Math.round(w)));
      schedulePostRunPlotResize();
    }
  });

  resizerY?.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 24 : 8;
    const innerRect = inner.getBoundingClientRect();
    const maxH = Math.max(72, innerRect.height - 96 - 7);
    let sh = historyBlock.getBoundingClientRect().height;
    if (e.key === "ArrowUp") {
      e.preventDefault();
      sh = clampNumber(sh + step, 72, maxH);
      root.style.setProperty("--history-stack-h", `${Math.round(sh)}px`);
      localStorage.setItem(LS_HISTORY_STACK_H, String(Math.round(sh)));
      schedulePostRunPlotResize();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      sh = clampNumber(sh - step, 72, maxH);
      root.style.setProperty("--history-stack-h", `${Math.round(sh)}px`);
      localStorage.setItem(LS_HISTORY_STACK_H, String(Math.round(sh)));
      schedulePostRunPlotResize();
    }
  });
}

function bindThemeSelector() {
  const sel = document.getElementById("theme-select");
  if (!sel) {
    return;
  }
  const current = document.documentElement.getAttribute("data-theme") || "navy";
  if (THEME_IDS.includes(current)) {
    sel.value = current;
  }
  sel.addEventListener("change", () => {
    const v = sel.value;
    if (!THEME_IDS.includes(v)) {
      return;
    }
    document.documentElement.setAttribute("data-theme", v);
    try {
      localStorage.setItem(LS_THEME, v);
    } catch {
      /* ignore quota / private mode */
    }
    schedulePostRunPlotResize();
    if (state.selectedHistoryRunId) {
      void selectHistoryRun(state.selectedHistoryRunId);
    }
  });
}

async function boot() {
  bindThemeSelector();
  await hydrateInitialState();
  bindControls();
  bindHistoryPanel();
  bindPostRunExpand();
  bindPostRunFilterControls();
  bindLowerPanelsResize();
  connectDashboardSocket();
  updateDisplay();
  requestAnimationFrame(renderLoop);
  setInterval(updateDominantFreq, 1000);
  await refreshEventsList();
}

async function hydrateInitialState() {
  try {
    const response = await fetch("/api/status");
    const payload = await response.json();
    applyStatus(payload);
  } catch (error) {
    console.error("Failed to load initial status", error);
  }
}

function connectDashboardSocket() {
  const protocol = window.location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${protocol}://${window.location.host}/ws/dashboard`);

  socket.addEventListener("open", () => {
    state.displaySocketConnected = true;
    state.connectionState = deriveConnectionState();
    updateDisplay();
  });

  socket.addEventListener("close", () => {
    state.displaySocketConnected = false;
    state.connectionState = deriveConnectionState();
    updateDisplay();
    window.setTimeout(connectDashboardSocket, 1500);
  });

  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch (error) {
      console.error("Ignoring malformed dashboard payload", error);
      return;
    }

    switch (message.type) {
      case "status":
        applyStatus(message);
        break;
      case "calibration":
        state.calibration = message.calibration;
        state.device = message.device || state.device;
        state.lastUpdatedAt = new Date();
        state.awaitingCalibration = false;
        addLogEntry(getCssVar("--info") || "#5eb5ff", "SENSOR CALIBRATED");
        break;
      case "run":
        applyRunEvent(message);
        break;
      case "telemetry":
        applyTelemetry(message);
        break;
      default:
        break;
    }

    scheduleDisplayUpdate(message.type === "telemetry");
  });
}

function scheduleDisplayUpdate(fromTelemetry) {
  if (!fromTelemetry) {
    if (displayUpdateTimeoutId != null) {
      window.clearTimeout(displayUpdateTimeoutId);
      displayUpdateTimeoutId = null;
    }
    lastDisplayUpdateAt = Date.now();
    updateDisplay();
    return;
  }

  const now = Date.now();
  const elapsed = now - lastDisplayUpdateAt;
  if (elapsed >= DISPLAY_UPDATE_MIN_MS) {
    lastDisplayUpdateAt = now;
    updateDisplay();
    return;
  }

  if (displayUpdateTimeoutId != null) {
    return;
  }
  displayUpdateTimeoutId = window.setTimeout(() => {
    displayUpdateTimeoutId = null;
    lastDisplayUpdateAt = Date.now();
    updateDisplay();
  }, DISPLAY_UPDATE_MIN_MS - elapsed);
}

function applyStatus(message) {
  state.device = message.device || state.device;
  state.run = message.run || null;
  state.metrics = message.summary?.metrics || state.metrics;
  state.latestSummary = message.summary !== undefined ? message.summary : state.latestSummary;
  if (message.demoTelemetry !== undefined) {
    state.demoTelemetry = Boolean(message.demoTelemetry);
  }
  state.connectionState = deriveConnectionState();
}

function stopSeismicPoll() {
  if (seismicPollTimer != null) {
    window.clearInterval(seismicPollTimer);
    seismicPollTimer = null;
  }
}

function startSeismicPoll(runId) {
  stopSeismicPoll();
  state.seismicPipelineLabel = "Pending…";
  updateDisplay();
  let attempts = 0;
  seismicPollTimer = window.setInterval(async () => {
    attempts += 1;
    try {
      const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/seismic`);
      const payload = await response.json();
      if (payload.status === "ready" && payload.analysis) {
        const st = payload.analysis.status;
        if (st === "complete") {
          state.seismicPipelineLabel = "Complete (vel/disp/FFT)";
        } else if (st === "skipped") {
          state.seismicPipelineLabel = "Skipped (low N)";
        } else {
          state.seismicPipelineLabel = String(st);
        }
        stopSeismicPoll();
        addLogEntry(getCssVar("--success") || "#34d399", `Post-run analysis: ${state.seismicPipelineLabel}`);
        state.postRunExportId = runId;
        state.selectedHistoryRunId = runId;
        renderPostRunView(payload.analysis, runId);
        refreshEventsList();
        updateDisplay();
        return;
      }
      if (payload.status === "error") {
        state.seismicPipelineLabel = "Error";
        stopSeismicPoll();
        updateDisplay();
        return;
      }
      if (attempts >= 90) {
        state.seismicPipelineLabel = "Timeout";
        stopSeismicPoll();
        updateDisplay();
      }
    } catch {
      if (attempts >= 90) {
        state.seismicPipelineLabel = "Unreachable";
        stopSeismicPoll();
        updateDisplay();
      }
    }
  }, 1000);
}

function applyRunEvent(message) {
  state.run = message.run || null;
  state.device = message.device || state.device;
  state.lastUpdatedAt = new Date();

  if (message.event === "start") {
    state.samples = [];
    state.packetTimes = [];
    chartMaxSmoothed = 5;
    state.latestSummary = null;
    state.fftSamples = [];
    state.dominantFreqHz = null;
    state.seismicPipelineLabel = "—";
    stopSeismicPoll();
    state.awaitingCalibration = false;
    clearCalibrationWait();
    addLogEntry(getCssVar("--success") || "#34d399", `RUN STARTED  ${message.run?.runId ?? ""}`);
    // Clear the team input now that the name has been consumed by the server
    if (refs.teamInput) refs.teamInput.value = "";
    if (refs.eventLabelInput) refs.eventLabelInput.value = "";
    if (refs.teamInputHint) refs.teamInputHint.setAttribute("hidden", "");
  }

  if (message.event === "stop") {
    const completedRunId = message.summary?.run?.runId ?? message.run?.runId ?? null;
    state.run = null;
    state.metrics = message.metrics || state.metrics;
    state.latestSummary = message.summary || state.latestSummary;
    state.dominantFreqHz = null;
    addLogEntry(getCssVar("--info") || "#5eb5ff", "RUN COMPLETE");
    if (completedRunId) {
      startSeismicPoll(completedRunId);
    }
  }
}

function applyTelemetry(message) {
  state.device = message.device || state.device;
  state.run = message.run || state.run;
  state.metrics = message.metrics || state.metrics;
  state.lastUpdatedAt = new Date(message.sample.timestampIso);
  state.samples.push(message.sample);
  state.packetTimes.push(Date.now());
  state.connectionState = deriveConnectionState();

  const newestTime = message.sample.tMs;
  state.samples = state.samples.filter((sample) => newestTime - sample.tMs <= MAX_HISTORY_MS);
  state.packetTimes = state.packetTimes.filter((timestamp) => Date.now() - timestamp <= PACKET_RATE_WINDOW_MS);
  state.fftSamples.push(message.sample.axy);
  if (state.fftSamples.length > 256) {
    state.fftSamples.shift();
  }
}

function bindControls() {
  refs.startRunButton?.addEventListener("click", async () => {
    refs.startRunButton.disabled = true;
    refs.startRunButton.textContent = "Sending…";
    try {
      const response = await fetch("/api/device/start-run", { method: "POST" });
      if (!response.ok) {
        throw new Error(`Start run failed with status ${response.status}`);
      }
      const body = await response.json();
      const runId = body.runId;

      // Demo (and very fast devices) can emit run start before this fetch returns; do not
      // re-lock the UI in "Calibrating…" once that run is already active.
      const alreadyLive = Boolean(runId && state.run?.runId === runId);
      if (alreadyLive) {
        state.awaitingCalibration = false;
        clearCalibrationWait();
      } else {
        state.awaitingCalibration = true;
        refs.startRunButton.disabled = true;
        refs.startRunButton.textContent = "Calibrating…";
      }
      updateDisplay();
    } catch (error) {
      console.error("Start run failed:", error);
      state.awaitingCalibration = false;
      showCommandError("Start run failed — is the device connected?");
      refs.startRunButton.disabled = false;
      refs.startRunButton.textContent = "Start Run";
    }
  });

  refs.stopRunButton?.addEventListener("click", async () => {
    refs.stopRunButton.disabled = true;
    try {
      const response = await fetch("/api/device/stop-run", { method: "POST" });
      if (!response.ok) {
        throw new Error(`Stop run failed with status ${response.status}`);
      }
      addLogEntry(getCssVar("--accent") || "#ff8c1a", "RUN STOPPED (operator)");
    } catch (error) {
      console.error("Stop run failed:", error);
      showCommandError("Stop run failed — try again.");
    } finally {
      refs.stopRunButton.disabled = false;
    }
  });

  refs.recalibrateButton?.addEventListener("click", async () => {
    refs.recalibrateButton.disabled = true;
    try {
      await postDeviceCommand("/api/device/recalibrate");
    } catch (error) {
      console.error("Recalibrate failed:", error);
      showCommandError("Recalibrate failed — is the device connected?");
    } finally {
      refs.recalibrateButton.disabled = false;
    }
  });

  refs.survivedButton?.addEventListener("click", async () => {
    refs.survivedButton.disabled = true;
    try {
      await postDeviceCommand("/api/device/mark-survived");
      addLogEntry(getCssVar("--success") || "#34d399", "STRUCTURE SURVIVED");
    } catch (error) {
      console.error("Mark survived failed:", error);
      showCommandError("Failed to record survival.");
    } finally {
      refs.survivedButton.disabled = false;
    }
  });

  // Team name — set on button click or Enter key
  async function submitTeamName() {
    const name = refs.teamInput?.value.trim() ?? "";
    const eventLabel = refs.eventLabelInput?.value.trim() ?? "";
    if (!name && !eventLabel) return;
    try {
      const response = await fetch("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(name ? { teamName: name } : {}),
          ...(eventLabel ? { eventLabel } : {}),
        }),
      });
      if (!response.ok) throw new Error("Server rejected config");
      const parts = [];
      if (name) parts.push(`Team "${name}"`);
      if (eventLabel) parts.push(`event ${eventLabel}`);
      showTeamHint(`${parts.join(" · ")} saved for the next run.`, "ok");
    } catch (error) {
      console.error("Set team failed:", error);
      showTeamHint("Could not save config — server error.", "error");
    }
  }

  refs.setTeamButton?.addEventListener("click", submitTeamName);

  refs.teamInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") submitTeamName();
  });
}

async function postDeviceCommand(path) {
  const response = await fetch(path, { method: "POST" });
  if (!response.ok) {
    throw new Error(`Device command failed with status ${response.status}`);
  }
}

function showCommandError(message) {
  if (!refs.commandError) return;
  refs.commandError.textContent = message;
  refs.commandError.removeAttribute("hidden");
  window.setTimeout(() => {
    refs.commandError.setAttribute("hidden", "");
  }, 4000);
}

function showTeamHint(message, variant) {
  if (!refs.teamInputHint) return;
  refs.teamInputHint.textContent = message;
  refs.teamInputHint.className = `team-input-hint ${variant}`;
  refs.teamInputHint.removeAttribute("hidden");
  window.setTimeout(() => {
    refs.teamInputHint.setAttribute("hidden", "");
  }, 4000);
}

function clearCalibrationWait() {
  if (!refs.startRunButton) return;
  state.awaitingCalibration = false;
  refs.startRunButton.disabled = false;
  refs.startRunButton.textContent = "Start Run";
}

function updateRunControlButtons() {
  if (!refs.startRunButton || !refs.stopRunButton) {
    return;
  }
  if (state.run) {
    refs.stopRunButton.hidden = false;
    refs.startRunButton.hidden = true;
    return;
  }
  refs.stopRunButton.hidden = true;
  refs.startRunButton.hidden = false;
  if (state.awaitingCalibration) {
    refs.startRunButton.disabled = true;
    refs.startRunButton.textContent = "Calibrating…";
  } else {
    refs.startRunButton.disabled = false;
    refs.startRunButton.textContent = "Start Run";
  }
}

function bindHistoryPanel() {
  document.getElementById("refresh-events-btn")?.addEventListener("click", () => {
    refreshEventsList();
  });
}

function bindPostRunExpand() {
  const block = document.getElementById("postrun-block");
  const btn = document.getElementById("postrun-expand-btn");
  const backdrop = document.getElementById("postrun-expand-backdrop");
  const label = btn?.querySelector(".postrun-expand-label");
  if (!block || !btn || !backdrop) {
    return;
  }

  function setPostRunExpanded(on) {
    const expanded = Boolean(on);
    block.classList.toggle("is-expanded", expanded);
    document.body.classList.toggle("postrun-expand-open", expanded);
    backdrop.hidden = !expanded;
    backdrop.setAttribute("aria-hidden", String(!expanded));
    btn.setAttribute("aria-expanded", String(expanded));
    if (label) {
      label.textContent = expanded ? "Collapse" : "Expand";
    }
    window.setTimeout(() => schedulePostRunPlotResize(), 50);
    window.setTimeout(() => schedulePostRunPlotResize(), 200);
    window.setTimeout(() => schedulePostRunPlotResize(), 500);
  }

  btn.addEventListener("click", () => {
    setPostRunExpanded(!block.classList.contains("is-expanded"));
  });

  backdrop.addEventListener("click", () => {
    setPostRunExpanded(false);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && block.classList.contains("is-expanded")) {
      setPostRunExpanded(false);
    }
  });
}

function setPostRunFilterStatus(message, variant = "info") {
  if (!refs.postrunFilterStatus) return;
  if (!message) {
    refs.postrunFilterStatus.textContent = "";
    refs.postrunFilterStatus.className = "postrun-filter-status";
    refs.postrunFilterStatus.setAttribute("hidden", "");
    return;
  }
  refs.postrunFilterStatus.textContent = message;
  refs.postrunFilterStatus.className = `postrun-filter-status ${variant}`;
  refs.postrunFilterStatus.removeAttribute("hidden");
}

function setPostRunFilterInputsDisabled(disabled) {
  if (refs.postrunFilterEnabled) refs.postrunFilterEnabled.disabled = disabled;
  if (refs.postrunFilterLow) refs.postrunFilterLow.disabled = disabled;
  if (refs.postrunFilterHigh) refs.postrunFilterHigh.disabled = disabled;
}

function syncPostRunFilterControlsFromAnalysis(ev, runId) {
  const fLow = Number(ev?.f_low);
  const fHigh = Number(ev?.f_high);
  state.postRunFilter.enabled = ev?.apply_bandpass == null ? true : Boolean(ev.apply_bandpass);
  state.postRunFilter.fLow = Number.isFinite(fLow) ? fLow : POSTRUN_FILTER_DEFAULT_LOW_HZ;
  state.postRunFilter.fHigh = Number.isFinite(fHigh) ? fHigh : POSTRUN_FILTER_DEFAULT_HIGH_HZ;
  state.postRunFilter.activeRunId = runId || null;

  if (refs.postrunFilterEnabled) refs.postrunFilterEnabled.checked = state.postRunFilter.enabled;
  if (refs.postrunFilterLow) refs.postrunFilterLow.value = String(state.postRunFilter.fLow);
  if (refs.postrunFilterHigh) refs.postrunFilterHigh.value = String(state.postRunFilter.fHigh);
  setPostRunFilterStatus("");
}

function readPostRunFilterInputs() {
  const enabled = refs.postrunFilterEnabled ? refs.postrunFilterEnabled.checked : true;
  const fLow = Number(refs.postrunFilterLow?.value);
  const fHigh = Number(refs.postrunFilterHigh?.value);
  if (!Number.isFinite(fLow) || fLow <= 0) throw new Error("Low cut must be > 0 Hz.");
  if (!Number.isFinite(fHigh) || fHigh <= 0) throw new Error("High cut must be > 0 Hz.");
  if (fHigh <= fLow) throw new Error("High cut must be greater than low cut.");
  return { enabled, fLow, fHigh };
}

async function recomputePostRunWithFilter() {
  const runId = state.postRunFilter.activeRunId || state.selectedHistoryRunId;
  if (!runId || state.postRunFilter.inFlight) {
    return;
  }
  let parsed;
  try {
    parsed = readPostRunFilterInputs();
  } catch (error) {
    setPostRunFilterStatus(error.message || "Invalid filter values.", "error");
    return;
  }
  state.postRunFilter.inFlight = true;
  setPostRunFilterInputsDisabled(true);
  setPostRunFilterStatus("Recomputing analysis…", "info");
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/seismic`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        f_low: parsed.fLow,
        f_high: parsed.fHigh,
        apply_bandpass: parsed.enabled,
      }),
    });
    if (!response.ok) {
      throw new Error(`Recompute failed (${response.status})`);
    }
    await selectHistoryRun(runId);
    setPostRunFilterStatus("Analysis updated.", "ok");
  } catch (error) {
    console.error("Post-run filter recompute failed", error);
    setPostRunFilterStatus("Could not recompute post-run analysis.", "error");
  } finally {
    state.postRunFilter.inFlight = false;
    setPostRunFilterInputsDisabled(false);
  }
}

function schedulePostRunFilterRecompute(delayMs = 350) {
  if (state.postRunFilter.debounceId != null) {
    window.clearTimeout(state.postRunFilter.debounceId);
  }
  state.postRunFilter.debounceId = window.setTimeout(() => {
    state.postRunFilter.debounceId = null;
    void recomputePostRunWithFilter();
  }, delayMs);
}

function bindPostRunFilterControls() {
  refs.postrunFilterEnabled?.addEventListener("change", () => {
    schedulePostRunFilterRecompute(0);
  });
  refs.postrunFilterLow?.addEventListener("input", () => {
    schedulePostRunFilterRecompute();
  });
  refs.postrunFilterHigh?.addEventListener("input", () => {
    schedulePostRunFilterRecompute();
  });
}

function fmtPostRunNum(n, decimals = 4) {
  if (typeof n !== "number" || Number.isNaN(n)) {
    return "—";
  }
  const a = Math.abs(n);
  if (a >= 1000) return n.toFixed(1);
  if (a >= 100) return n.toFixed(2);
  if (a >= 10) return n.toFixed(3);
  return n.toFixed(decimals);
}

/** One post-run metric: label, numeric value string, optional unit, footnote, axis tint (x|y|z|xy). */
function metricCard({ label, value, unit = "", note = "", axis = "" }) {
  const axisMod =
    axis && ["x", "y", "z", "xy"].includes(axis)
      ? ` metric-cell--axis metric-cell--axis-${axis}`
      : "";
  const unitHtml = unit ? `<span class="mc-unit">${escapeHtml(unit)}</span>` : "";
  const noteHtml = note ? `<small class="mc-sub">${escapeHtml(note)}</small>` : "";
  return `<div class="metric-cell${axisMod}"><span class="mc-lbl">${escapeHtml(label)}</span><div class="mc-val-row"><strong class="mc-val">${escapeHtml(String(value))}</strong>${unitHtml}</div>${noteHtml}</div>`;
}

function purgePostRunPlots() {
  if (typeof Plotly === "undefined") {
    return;
  }
  for (const id of POST_PLOT_IDS) {
    const el = document.getElementById(id);
    if (el) {
      Plotly.purge(el);
    }
  }
}

function plotLayoutTheme() {
  return {
    grid: getCssVar("--plot-grid") || "#1a2a3e",
    zero: getCssVar("--plot-zero") || "#35506e",
    plotBg: getCssVar("--chart-bg") || "#070c16",
    tick: getCssVar("--plot-tick") || "#8eb4cc",
  };
}

function plotTraceColors() {
  return {
    x: getCssVar("--x-axis") || "#ffa64d",
    y: getCssVar("--y-axis") || "#60a5fa",
    z: getCssVar("--z-axis") || "#818cf8",
    xy: getCssVar("--xy-axis") || "#38bdf8",
  };
}

function postRunTimeLayout(yTitle) {
  const s = venueUiScale();
  const fs = Math.round(9 * s);
  const th = plotLayoutTheme();
  const axisTitle = { standoff: Math.round(8 * s) };
  const tickfont = { size: Math.max(8, fs - 1) };
  return {
    autosize: true,
    paper_bgcolor: "rgba(0,0,0,0)",
    plot_bgcolor: th.plotBg,
    margin: { l: Math.round(48 * s), r: Math.round(10 * s), t: Math.round(24 * s), b: Math.round(34 * s) },
    font: { family: "JetBrains Mono, monospace", size: fs, color: th.tick },
    xaxis: {
      title: { text: "Time (s)", ...axisTitle },
      gridcolor: th.grid,
      zerolinecolor: th.zero,
      tickfont,
    },
    yaxis: {
      title: { text: yTitle, ...axisTitle },
      gridcolor: th.grid,
      zerolinecolor: th.zero,
      tickfont,
    },
    showlegend: false,
  };
}

function postRunFftLayout() {
  const s = venueUiScale();
  const fs = Math.round(9 * s);
  const th = plotLayoutTheme();
  const axisTitle = { standoff: Math.round(8 * s) };
  const tickfont = { size: Math.max(8, fs - 1) };
  return {
    autosize: true,
    paper_bgcolor: "rgba(0,0,0,0)",
    plot_bgcolor: th.plotBg,
    margin: { l: Math.round(48 * s), r: Math.round(10 * s), t: Math.round(24 * s), b: Math.round(34 * s) },
    font: { family: "JetBrains Mono, monospace", size: fs, color: th.tick },
    xaxis: {
      title: { text: "Frequency (Hz)", ...axisTitle },
      gridcolor: th.grid,
      zerolinecolor: th.zero,
      tickfont,
    },
    yaxis: {
      title: { text: "Amplitude", ...axisTitle },
      gridcolor: th.grid,
      zerolinecolor: th.zero,
      tickfont,
    },
    showlegend: false,
  };
}

function renderPostRunView(ev, exportRunId) {
  purgePostRunPlots();
  const placeholder = document.getElementById("postrun-placeholder");
  const content = document.getElementById("postrun-content");
  const exportLink = document.getElementById("export-processed-link");
  const meta = document.getElementById("postrun-meta");
  if (!placeholder || !content || !exportLink) {
    return;
  }

  if (!ev || ev.status !== "complete" || !ev.stats) {
    content.hidden = true;
    exportLink.hidden = true;
    placeholder.hidden = false;
    if (ev?.status === "skipped") {
      placeholder.textContent = ev.reason || "SciPy analysis skipped for this run.";
    } else if (ev?.status === "pending" || ev?.status === "no_analysis") {
      placeholder.textContent = "No processed analysis yet — wait for the pipeline or re-run POST /api/runs/…/seismic.";
    } else if (!ev) {
      placeholder.textContent = "Select a run from history, or finish a live run to load SciPy metrics and plots.";
    } else {
      placeholder.textContent = "Processed analysis is not available yet for this run.";
    }
    state.postRunFilter.activeRunId = null;
    setPostRunFilterStatus("");
    setPostRunFilterInputsDisabled(true);
    return;
  }

  placeholder.hidden = true;
  content.hidden = false;
  const rid = exportRunId || ev.id || ev.event?.run_id || "";
  syncPostRunFilterControlsFromAnalysis(ev, rid);
  setPostRunFilterInputsDisabled(false);
  exportLink.href = `/api/export/${encodeURIComponent(rid)}`;
  exportLink.hidden = !rid;

  const evn = ev.event || {};
  const team = ev.team ?? evn.team ?? "—";
  const label = ev.label ?? evn.label ?? "—";
  const nSamp = ev.n_samples ?? evn.n_samples ?? "—";
  const dur = ev.duration_s ?? evn.duration_s;
  const dt = Number(ev.dt);
  const srHz = Number.isFinite(dt) && dt > 0 ? 1 / dt : null;

  if (meta) {
    const summaryRows = [
      ["Team", team],
      ["Event", label],
      ["Samples", String(nSamp)],
      ["Duration", dur != null ? `${fmtPostRunNum(Number(dur), 2)} s` : "—"],
      ["Δt (step)", Number.isFinite(dt) ? `${dt.toFixed(4)} s` : "—"],
      ["Sample rate", srHz != null ? `${srHz.toFixed(1)} Hz` : "—"],
      ["Band-pass", ev.apply_bandpass === false ? "Disabled" : `${ev.f_low}–${ev.f_high} Hz`],
    ];
    meta.innerHTML = summaryRows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(String(v))}</dd>`).join("");
  }

  const bandHint = document.getElementById("postrun-rms-band-hint");
  if (bandHint) {
    bandHint.textContent = ev.apply_bandpass === false ? "Filter disabled" : `${ev.f_low}–${ev.f_high} Hz`;
  }

  const S = ev.stats;
  const F = ev.fourier || {};

  const dispEl = document.getElementById("postrun-disp-peaks");
  const accEl = document.getElementById("postrun-acc-peaks");
  const rmsAccEl = document.getElementById("postrun-rms-acc");
  const rmsVelEl = document.getElementById("postrun-rms-vel");
  const rmsDispEl = document.getElementById("postrun-rms-disp");
  const fftEl = document.getElementById("postrun-fft-grid");

  if (dispEl) {
    dispEl.innerHTML = ["disp_x", "disp_y", "disp_z", "disp_xy"]
      .map((k) => {
        const st = S[k];
        if (!st) return "";
        const ax = k.replace("disp_", "").toLowerCase();
        return metricCard({
          label: `Peak · ${ax.toUpperCase()}`,
          value: fmtPostRunNum(st.peak),
          unit: "cm",
          note: `at ${fmtPostRunNum(st.peak_time, 3)} s · RMS ${fmtPostRunNum(st.rms)} cm`,
          axis: ax,
        });
      })
      .join("");
  }
  if (accEl) {
    accEl.innerHTML = ["acc_x", "acc_y", "acc_z", "acc_xy"]
      .map((k) => {
        const st = S[k];
        if (!st) return "";
        const ax = k.replace("acc_", "").toLowerCase();
        return metricCard({
          label: `Peak · ${ax.toUpperCase()}`,
          value: fmtPostRunNum(st.peak),
          unit: "cm/s²",
          note: `at ${fmtPostRunNum(st.peak_time, 3)} s · RMS ${fmtPostRunNum(st.rms)} cm/s²`,
          axis: ax,
        });
      })
      .join("");
  }

  function fillRmsGroup(el, prefix) {
    if (!el) return;
    el.innerHTML = [`${prefix}_x`, `${prefix}_y`, `${prefix}_z`, `${prefix}_xy`]
      .map((k) => {
        const st = S[k];
        if (!st) return "";
        const ax = k.split("_")[1].toLowerCase();
        const unit = prefix === "acc" ? "cm/s²" : prefix === "vel" ? "cm/s" : "cm";
        return metricCard({
          label: ax === "xy" ? "Horizontal XY" : `Axis ${ax.toUpperCase()}`,
          value: fmtPostRunNum(st.rms),
          unit,
          axis: ax,
        });
      })
      .join("");
  }
  fillRmsGroup(rmsAccEl, "acc");
  fillRmsGroup(rmsVelEl, "vel");
  fillRmsGroup(rmsDispEl, "disp");

  if (fftEl) {
    fftEl.innerHTML = ["x", "y", "z", "xy"]
      .map((axis) => {
        const spec = F[axis];
        if (!spec) return "";
        const ax = axis.toLowerCase();
        return metricCard({
          label: ax === "xy" ? "Horizontal XY" : `Axis ${ax.toUpperCase()}`,
          value: fmtPostRunNum(Number(spec.dominant_freq), 2),
          unit: "Hz",
          note: `peak amp ${fmtPostRunNum(Number(spec.dominant_amp), 5)} cm/s²`,
          axis: ax,
        });
      })
      .join("");
  }

  const t = ev.time;
  const plotCfg = { responsive: true, displayModeBar: false };
  const lwTime = Math.max(1.2, 1.2 * venueUiScale());
  const lwFft = Math.max(1.4, 1.4 * venueUiScale());
  if (typeof Plotly !== "undefined" && Array.isArray(t) && t.length) {
    const colors = plotTraceColors();
    const vel = ev.vel || {};
    const disp = ev.disp || {};
    [["vel", vel, "postplot-vel", "cm/s"], ["disp", disp, "postplot-disp", "cm"]].forEach(([kind, series, prefix, yu]) => {
      ["x", "y", "z"].forEach((axis) => {
        const div = document.getElementById(`${prefix}-${axis}`);
        const y = series[axis];
        if (!div || !Array.isArray(y) || y.length !== t.length) return;
        Plotly.react(
          div,
          [{ x: t, y, type: "scatter", mode: "lines", line: { color: colors[axis], width: lwTime } }],
          postRunTimeLayout(`${axis.toUpperCase()} (${yu})`),
          plotCfg,
        );
      });
    });
    ["x", "y", "z"].forEach((axis) => {
      const div = document.getElementById(`postplot-fft-${axis}`);
      const spec = F[axis];
      if (!div || !spec?.freq?.length) return;
      Plotly.react(
        div,
        [
          {
            x: spec.freq,
            y: spec.amp,
            type: "scatter",
            mode: "lines",
            line: { color: colors[axis], width: lwFft },
            fill: "tozeroy",
            fillcolor: withAlpha(colors[axis], 0.14),
          },
        ],
        postRunFftLayout(),
        plotCfg,
      );
    });
    const fftXy = document.getElementById("postplot-fft-xy");
    const specXy = F.xy;
    if (fftXy && specXy?.freq?.length && typeof Plotly !== "undefined") {
      const xyC = colors.xy;
      Plotly.react(
        fftXy,
        [
          {
            x: specXy.freq,
            y: specXy.amp,
            type: "scatter",
            mode: "lines",
            line: { color: xyC, width: lwFft },
            fill: "tozeroy",
            fillcolor: withAlpha(xyC, 0.14),
          },
        ],
        postRunFftLayout(),
        plotCfg,
      );
    }
    window.setTimeout(() => {
      POST_PLOT_IDS.forEach((id) => {
        const el = document.getElementById(id);
        if (el && typeof Plotly !== "undefined") {
          Plotly.Plots.resize(el);
        }
      });
    }, 80);
  }
}

async function refreshEventsList() {
  const ul = document.getElementById("events-list");
  if (!ul) return;
  try {
    const response = await fetch("/api/events");
    const items = await response.json();
    if (!Array.isArray(items)) return;
    ul.innerHTML = items
      .map((e) => {
        const active = e.id === state.selectedHistoryRunId ? " on" : "";
        const lab = e.label ? ` · ${e.label}` : "";
        const dur = e.duration_s != null ? ` · ${e.duration_s}s` : "";
        const an = e.hasAnalysis ? "" : " · no analysis";
        return `<li class="events-li${active}" data-run-id="${encodeURIComponent(e.id)}"><span class="events-li-name">${escapeHtml(e.team)}${lab}</span><span class="events-li-meta">${e.n_samples} samples${dur}${an}</span></li>`;
      })
      .join("");
    ul.querySelectorAll(".events-li").forEach((li) => {
      li.addEventListener("click", () => {
        const id = decodeURIComponent(li.getAttribute("data-run-id") || "");
        if (id) selectHistoryRun(id);
      });
    });
  } catch (error) {
    console.error("Failed to load /api/events", error);
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function selectHistoryRun(runId) {
  state.selectedHistoryRunId = runId;
  await refreshEventsList();
  try {
    const response = await fetch(`/api/event/${encodeURIComponent(runId)}`);
    if (!response.ok) {
      renderPostRunView(null, null);
      return;
    }
    const data = await response.json();
    const ev = data.status === "complete" && data.stats ? data : data.analysis;
    const exportId = data.status === "complete" && data.stats ? runId : null;
    renderPostRunView(ev || { status: data.status || "no_analysis" }, exportId);
  } catch (error) {
    console.error("Failed to load event", error);
    renderPostRunView(null, null);
  }
}

function updateDisplay() {
  const latestSample = state.samples.at(-1) || state.metrics?.overall?.lastSample || null;
  const overallMetrics = state.metrics?.overall || {};
  const topMetrics = state.metrics?.bySensor?.top || overallMetrics;

  refs.runId.textContent = state.run?.runId || "—";
  refs.teamName.textContent = state.run?.teamName || state.latestSummary?.run?.teamName || "—";

  const liveTeam = state.run ? String(state.run.teamName || "").trim() : "";
  if (refs.liveTeamName && refs.liveTeamSep) {
    if (liveTeam) {
      refs.liveTeamName.textContent = liveTeam;
      refs.liveTeamName.removeAttribute("hidden");
      refs.liveTeamSep.removeAttribute("hidden");
    } else {
      refs.liveTeamName.textContent = "";
      refs.liveTeamName.setAttribute("hidden", "");
      refs.liveTeamSep.setAttribute("hidden", "");
    }
  }
  if (refs.liveBadge) {
    if (state.run && liveTeam) {
      refs.liveBadge.setAttribute("aria-label", `Live acceleration, team ${liveTeam}`);
    } else if (state.run) {
      refs.liveBadge.setAttribute("aria-label", "Live acceleration, run in progress");
    } else {
      refs.liveBadge.setAttribute("aria-label", "Acceleration timeline");
    }
  }
  if (refs.eventLabelDisplay) {
    refs.eventLabelDisplay.textContent =
      state.run?.eventLabel || state.latestSummary?.run?.eventLabel || "—";
  }
  refs.sensorMode.textContent = Array.isArray(state.run?.sensors) ? state.run.sensors.join(" + ") : "Top only";
  if (refs.sampleCount) {
    refs.sampleCount.textContent = state.run?.sampleCount != null ? state.run.sampleCount.toLocaleString() : "—";
  }
  if (refs.runStart) {
    const iso = state.run?.startedAtIso;
    refs.runStart.textContent = iso ? new Date(iso).toLocaleTimeString() : "—";
  }
  refs.currentAxy.textContent = formatNumber(latestSample?.axy);
  refs.peakAxy.textContent = formatNumber(topMetrics.peakAxy);
  refs.axValue.textContent = formatNumber(latestSample?.ax);
  refs.ayValue.textContent = formatNumber(latestSample?.ay);
  refs.azValue.textContent = formatNumber(latestSample?.az);
  if (refs.rmsAxValue) refs.rmsAxValue.textContent = formatNumber(topMetrics.rmsAx);
  if (refs.rmsAyValue) refs.rmsAyValue.textContent = formatNumber(topMetrics.rmsAy);
  if (refs.rmsAzValue) refs.rmsAzValue.textContent = formatNumber(topMetrics.rmsAz);
  if (refs.rmsXyValue) refs.rmsXyValue.textContent = formatNumber(topMetrics.rmsAxy);
  refs.sampleRate.textContent = state.run?.sampleRateHz ? `${state.run.sampleRateHz.toFixed(0)} Hz` : "--";
  refs.packetRate.textContent = `${computePacketRate().toFixed(1)} Hz`;
  refs.peakAxValue.textContent = formatNumber(topMetrics.peakAx);
  refs.peakAyValue.textContent = formatNumber(topMetrics.peakAy);
  if (refs.peakAzValue) {
    refs.peakAzValue.textContent = formatNumber(topMetrics.peakAz);
  }
  refs.timeToPeak.textContent =
    topMetrics.tMsAtPeak != null ? formatDurationMsWithCs(topMetrics.tMsAtPeak) : "--:--:--:--";
  refs.dominantFreqValue.textContent =
    state.dominantFreqHz != null ? `${state.dominantFreqHz.toFixed(2)} Hz` : "--";
  if (refs.seismicPipelineStatus) {
    refs.seismicPipelineStatus.textContent = state.seismicPipelineLabel;
  }
  refs.deviceId.textContent = state.device.deviceId || "Waiting for ESP32";
  refs.wifiRssi.textContent =
    typeof state.device.wifiRssi === "number" ? `${state.device.wifiRssi} dBm` : "--";
  refs.lastUpdate.textContent = state.lastUpdatedAt ? state.lastUpdatedAt.toLocaleTimeString() : "No data yet";

  const connectionVariant =
    state.connectionState === "live" ? "live" : state.connectionState === "watching" ? "warn" : "error";
  setChip(refs.connectionChip, connectionLabel(), connectionVariant);
  setChip(refs.calibrationChip, state.calibration ? "Calibrated" : "Awaiting calibration", state.calibration ? "live" : "warn");
  setChip(refs.streamChip, state.run ? "Streaming" : "Idle", state.run ? "live" : "warn");
  if (state.device.bufferOverflowed) {
    setChip(refs.futureChip, "Buffer overflow — samples lost", "error");
  } else {
    setChip(refs.futureChip, "Base sensor upgrade path", "warn");
  }

  const runFinished =
    state.latestSummary?.status === "completed" || state.latestSummary?.status === "operator_stop";
  const isCompleted = runFinished && !state.run;
  const isSurvived = state.latestSummary?.survived === true;
  if (refs.survivedButton) {
    refs.survivedButton.hidden = !isCompleted || isSurvived;
  }
  if (isSurvived) {
    setChip(refs.survivedChip, "Survived!", "live");
  } else if (isCompleted) {
    setChip(refs.survivedChip, "Not recorded", "warn");
  } else {
    setChip(refs.survivedChip, "—", "warn");
  }

  if (refs.demoBanner) {
    if (state.demoTelemetry) {
      refs.demoBanner.removeAttribute("hidden");
    } else {
      refs.demoBanner.setAttribute("hidden", "");
    }
  }

  updateRunControlButtons();
}

let lastRunTimerHms = "";
let lastRunTimerFract = "";

function getRunElapsedMs() {
  if (!state.run) {
    return 0;
  }
  if (state.run.startedAtIso) {
    const t0 = new Date(state.run.startedAtIso).getTime();
    if (!Number.isFinite(t0)) {
      return 0;
    }
    return Math.max(0, Date.now() - t0);
  }
  const latest = state.samples.at(-1);
  return typeof latest?.tMs === "number" ? latest.tMs : 0;
}

function syncRunTimerDisplay() {
  const ms = state.run ? getRunElapsedMs() : 0;
  const { hms, fract } = splitRunClockMs(ms);
  if (hms !== lastRunTimerHms) {
    lastRunTimerHms = hms;
    if (refs.runTimerHms) refs.runTimerHms.textContent = hms;
  }
  if (fract !== lastRunTimerFract) {
    lastRunTimerFract = fract;
    if (refs.runTimerFract) refs.runTimerFract.textContent = fract;
  }
}

function renderLoop() {
  drawChart();
  syncRunTimerDisplay();
  requestAnimationFrame(renderLoop);
}

function drawChart() {
  const context = refs.chart.getContext("2d");
  const devicePixelRatio = window.devicePixelRatio || 1;
  const width = refs.chart.clientWidth;
  const height = refs.chart.clientHeight;

  if (!width || !height) {
    return;
  }

  if (refs.chart.width !== width * devicePixelRatio || refs.chart.height !== height * devicePixelRatio) {
    refs.chart.width = width * devicePixelRatio;
    refs.chart.height = height * devicePixelRatio;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.scale(devicePixelRatio, devicePixelRatio);
  }

  context.clearRect(0, 0, width, height);
  context.fillStyle = getCssVar("--chart-bg") || "#070c16";
  context.fillRect(0, 0, width, height);

  drawGrid(context, width, height);

  if (!state.samples.length) {
    const vs = venueUiScale();
    context.fillStyle = getCssVar("--muted") || "#6d879f";
    context.font = `500 ${Math.round(13 * vs)}px "JetBrains Mono", monospace`;
    context.letterSpacing = "0.1em";
    context.fillText("WAITING FOR LIVE TELEMETRY", Math.round(24 * vs), height / 2);
    return;
  }

  // Autoscale from horizontal axes + Axy only — Az often has ~1g DC (~981 cm/s²) while the chart
  // plots X, Y, and horizontal resultant (matches firmware / CSV cm/s² convention).
  const rawMax = Math.max(
    5,
    ...state.samples.map((sample) =>
      Math.max(Math.abs(sample.ax), Math.abs(sample.ay), Math.abs(sample.axy)),
    ),
  );
  const rise = 0.14;
  const fall = 0.06;
  const k = rawMax > chartMaxSmoothed ? rise : fall;
  chartMaxSmoothed += k * (rawMax - chartMaxSmoothed);
  chartMaxSmoothed = Math.max(5, chartMaxSmoothed);
  const maxMagnitude = chartMaxSmoothed;

  const startTime = state.samples[0].tMs;
  const endTime = state.samples[state.samples.length - 1].tMs || startTime + 1;
  const timeSpan = Math.max(1, endTime - startTime);

  drawSeries(context, state.samples, {
    width,
    height,
    startTime,
    timeSpan,
    maxMagnitude,
    accessor: (sample) => sample.ax,
    color: getCssVar("--x-axis"),
  });

  drawSeries(context, state.samples, {
    width,
    height,
    startTime,
    timeSpan,
    maxMagnitude,
    accessor: (sample) => sample.ay,
    color: getCssVar("--y-axis"),
  });

  drawSeries(context, state.samples, {
    width,
    height,
    startTime,
    timeSpan,
    maxMagnitude,
    accessor: (sample) => sample.axy,
    color: getCssVar("--xy-axis"),
    alpha: 0.65,
  });
}

function drawGrid(context, width, height) {
  const vs = venueUiScale();
  const gridHex = getCssVar("--plot-grid") || "#1a2a3e";
  const zeroHex = getCssVar("--plot-zero") || "#35506e";
  context.save();
  context.strokeStyle = withAlpha(gridHex, vs > 1.05 ? 0.94 : 0.88);
  context.lineWidth = vs > 1.05 ? 1.25 : 1;

  for (let column = 0; column <= 6; column += 1) {
    const x = (column / 6) * width;
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, height);
    context.stroke();
  }

  for (let row = 0; row <= 4; row += 1) {
    const y = (row / 4) * height;
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(width, y);
    context.stroke();
  }

  // Brighter centre line
  context.strokeStyle = withAlpha(zeroHex, vs > 1.05 ? 1 : 0.92);
  context.lineWidth = vs > 1.05 ? 1.5 : 1;
  context.beginPath();
  context.moveTo(0, height / 2);
  context.lineTo(width, height / 2);
  context.stroke();
  context.restore();
}

function drawSeries(context, samples, options) {
  if (samples.length === 0) {
    return;
  }

  const pts = samples.map((sample) => {
    const x = ((sample.tMs - options.startTime) / options.timeSpan) * options.width;
    const y =
      options.height / 2 -
      (options.accessor(sample) / options.maxMagnitude) * (options.height * 0.36);
    return { x, y };
  });

  context.save();
  context.lineWidth = Math.max(2, 2 * venueUiScale());
  context.lineJoin = "round";
  context.lineCap = "round";
  context.strokeStyle = withAlpha(options.color, options.alpha ?? 1);
  context.beginPath();
  context.moveTo(pts[0].x, pts[0].y);

  if (pts.length === 1) {
    context.stroke();
    context.restore();
    return;
  }

  if (pts.length === 2) {
    context.lineTo(pts[1].x, pts[1].y);
    context.stroke();
    context.restore();
    return;
  }

  for (let i = 1; i < pts.length - 2; i += 1) {
    const xc = (pts[i].x + pts[i + 1].x) / 2;
    const yc = (pts[i].y + pts[i + 1].y) / 2;
    context.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
  }
  context.quadraticCurveTo(
    pts[pts.length - 2].x,
    pts[pts.length - 2].y,
    pts[pts.length - 1].x,
    pts[pts.length - 1].y,
  );

  context.stroke();
  context.restore();
}

function setChip(element, label, variant) {
  element.textContent = label;
  // Preserve modifier classes (e.g. "sm") while swapping the variant class.
  const preserved = [...element.classList].filter((c) => !["live", "warn", "error", "status-chip"].includes(c));
  element.className = ["status-chip", variant, ...preserved].join(" ").trim();
}

/* ── Event log ──────────────────────────────── */
const eventLog = [];

function addLogEntry(color, text) {
  const time = new Date().toLocaleTimeString("en", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  eventLog.unshift({ color, text: `${time} · ${text}` });
  if (eventLog.length > 6) eventLog.pop();
  renderEventLog();
}

function renderEventLog() {
  const list = document.getElementById("event-log-list");
  if (!list) return;
  list.innerHTML = eventLog
    .map(
      (e) =>
        `<div class="log-entry"><span class="log-dot" style="background:${e.color}"></span><span class="log-text">${e.text}</span></div>`,
    )
    .join("");
}

function connectionLabel() {
  if (state.connectionState === "live") {
    return "Device online";
  }

  if (state.connectionState === "watching") {
    return "Display connected";
  }

  return "Offline";
}

function deriveConnectionState() {
  if (state.device.connected) {
    return "live";
  }

  if (state.displaySocketConnected) {
    return "watching";
  }

  return "offline";
}

function computePacketRate() {
  if (state.packetTimes.length <= 1) {
    return 0;
  }

  const windowStart = state.packetTimes[0];
  const windowEnd = state.packetTimes[state.packetTimes.length - 1];
  const elapsedMs = Math.max(1, windowEnd - windowStart);
  return (state.packetTimes.length - 1) / (elapsedMs / 1000);
}

/** HH:MM:SS + centiseconds (00–99) for live clock; hours expand past 99 without padding. */
function splitRunClockMs(milliseconds) {
  const x = Math.max(0, Math.floor(milliseconds));
  const cs = Math.floor((x % 1000) / 10);
  const totalSec = Math.floor(x / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const hs = h <= 99 ? String(h).padStart(2, "0") : String(h);
  const hms = `${hs}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  const fract = String(cs).padStart(2, "0");
  return { hms, fract };
}

function formatDurationMsWithCs(milliseconds) {
  const { hms, fract } = splitRunClockMs(milliseconds);
  return `${hms}:${fract}`;
}

function formatNumber(value) {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return "0.00";
  }

  return value.toFixed(2);
}

// Cooley-Tukey in-place FFT. re and im must be plain arrays of length N (power of 2).
function fft(re, im) {
  const N = re.length;
  let j = 0;
  for (let i = 1; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let i = 0; i < N; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + len / 2] * curRe - im[i + k + len / 2] * curIm;
        const vIm = re[i + k + len / 2] * curIm + im[i + k + len / 2] * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + len / 2] = uRe - vRe;
        im[i + k + len / 2] = uIm - vIm;
        const newRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = newRe;
      }
    }
  }
}

// Returns dominant frequency in Hz using a 256-point Hann-windowed FFT.
// Returns null when fewer than 64 samples are available.
function computeDominantFrequency(samples, sampleRateHz) {
  const N = 256;
  if (samples.length < 64) return null;
  const re = new Array(N).fill(0);
  const im = new Array(N).fill(0);
  const offset = Math.max(0, samples.length - N);
  const count = Math.min(N, samples.length);
  for (let i = 0; i < count; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (count - 1)));
    re[i] = samples[offset + i] * w;
  }
  fft(re, im);
  let peakMag = 0;
  let peakBin = 1;
  for (let bin = 1; bin < N / 2; bin++) {
    const mag = re[bin] * re[bin] + im[bin] * im[bin];
    if (mag > peakMag) {
      peakMag = mag;
      peakBin = bin;
    }
  }
  return (peakBin * sampleRateHz) / N;
}

function updateDominantFreq() {
  if (!state.run || !state.run.sampleRateHz || state.fftSamples.length < 64) {
    return;
  }
  state.dominantFreqHz = computeDominantFrequency(state.fftSamples, state.run.sampleRateHz);
  updateDisplay();
}

boot();
