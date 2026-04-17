const path = require("node:path");

const { createTelemetryServer, analyzeRunDirectory } = require("./app");

process.on("uncaughtException", (error) => {
  console.error("[FATAL] Uncaught exception — server will exit:", error);
  process.exitCode = 1;
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("[ERROR] Unhandled promise rejection:", reason);
});

async function main() {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "0.0.0.0";
  const demoTelemetry =
    process.env.DEMO_TELEMETRY === "1" || /^true$/i.test(String(process.env.DEMO_TELEMETRY || ""));

  const telemetryServer = await createTelemetryServer({
    port,
    host,
    publicDirectory: path.join(process.cwd(), "public"),
    dataDirectory: path.join(process.cwd(), "data", "runs"),
    demoTelemetry,
    afterRunFinalized: async ({ runDirectory }) => {
      if (process.env.SKIP_RUN_ANALYSIS === "1") {
        return;
      }
      try {
        await analyzeRunDirectory(runDirectory);
        console.log(`[analysis] SciPy pipeline finished → ${runDirectory}`);
      } catch (error) {
        console.warn(`[analysis] ${error.message}`);
      }
    },
  });

  console.log(`Elevate and Shake dashboard ready at http://127.0.0.1:${telemetryServer.port}`);
  console.log(`Device WebSocket endpoint: ws://127.0.0.1:${telemetryServer.port}/ws/device`);
  if (demoTelemetry) {
    console.log("Demo telemetry enabled — Start Run streams synthetic data without a device.");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
