/**
 * BOBW Elevate & Shake — ESP32 device firmware
 *
 * WebSocket client for ws://<host>:<port>/ws/device
 * Protocol matches src/shared/telemetry.js (hello, heartbeat, calibration, sample, run).
 *
 * Copy include/config_secrets.example.h → include/config_secrets.h before building.
 *
 * Calibration: offsets in m/s² with Z bias = mean(Z) − 9.81 so X/Y ≈ 0 at rest and
 * Z ≈ 1g (~981 cm/s²). Samples remain cm/s².
 *
 * Wire format matches Node parseIncomingMessage (src/shared/telemetry.js): JSON numbers for
 * sampleRateHz, seq, tMs, ax, ay, az, offsets; sensorId "top"|"base"; ignores hello_ack/error.
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_ADXL345_U.h>
#include <Adafruit_Sensor.h>
#include <math.h>

#if __has_include("config_secrets.h")
#include "config_secrets.h"
#else
#error "Create firmware/bobw-elevate-device/include/config_secrets.h from config_secrets.example.h"
#endif

#ifndef ADXL345_I2C_ADDRESS
#define ADXL345_I2C_ADDRESS 0x53
#endif

#ifndef DEVICE_NAME
#define DEVICE_NAME "esp32-device"
#endif

#if !defined(SAMPLE_RATE_HZ) || SAMPLE_RATE_HZ < 1 || SAMPLE_RATE_HZ > 400
#error SAMPLE_RATE_HZ must be defined in config_secrets.h (1–400 Hz)
#endif

static constexpr char kFirmwareVersion[] = "1.2.1";
static const uint32_t kSamplePeriodUs = 1000000u / static_cast<unsigned>(SAMPLE_RATE_HZ);
static const uint32_t kHeartbeatMs = 1000;
static const uint32_t kCalibSamples = 80;
static constexpr size_t kJsonBufferBytes = 512;

WebSocketsClient webSocket;
Adafruit_ADXL345_Unified adxl = Adafruit_ADXL345_Unified(0xAD01);
bool adxlOk = false;

/** Offsets in m/s² (Z offset = mean(Z) − g so rest Z still ≈ 9.81 m/s²). */
float offX_ms2 = 0, offY_ms2 = 0, offZ_ms2 = 0;

String deviceId;
bool wsConnected = false;
bool sampling = false;
String activeRunId;
uint32_t sampleSeq = 0;
uint32_t runStartMicros = 0;
uint32_t nextSampleMicros = 0;

unsigned long lastHeartbeat = 0;

// Run diagnostics; reset each start_run
uint32_t lastEmitMicros = 0;
uint32_t minDtUs = UINT32_MAX;
uint32_t maxDtUs = 0;
uint64_t sumDtUs = 0;
float peakAbsAx = 0, peakAbsAy = 0, peakAbsAz = 0;

void sendJson(const JsonDocument& doc) {
  if (!webSocket.isConnected()) {
    return;
  }
  char buf[kJsonBufferBytes];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  if (n == 0) {
    return;
  }
  if (n >= sizeof(buf)) {
    Serial.printf("[WS] sendJson: payload >= %u bytes — increase kJsonBufferBytes or shorten fields\n",
                  static_cast<unsigned>(sizeof(buf)));
    return;
  }
  webSocket.sendTXT(buf, n);
}

void sendHello() {
  JsonDocument doc;
  doc["type"] = "hello";
  doc["deviceId"] = deviceId;
  doc["firmwareVersion"] = kFirmwareVersion;
  JsonArray sensors = doc["sensors"].to<JsonArray>();
  sensors.add("top");
  doc["sampleRateHz"] = SAMPLE_RATE_HZ;
  sendJson(doc);
}

void sendHeartbeat() {
  JsonDocument doc;
  doc["type"] = "heartbeat";
  doc["deviceId"] = deviceId;
  doc["freeHeap"] = static_cast<double>(ESP.getFreeHeap());
  doc["wifiRssi"] = static_cast<double>(WiFi.RSSI());
  sendJson(doc);
}

void sendCalibration(const String& runId) {
  JsonDocument doc;
  doc["type"] = "calibration";
  doc["runId"] = runId;
  doc["sensorId"] = "top";
  JsonObject o = doc["offsets"].to<JsonObject>();
  o["x"] = offX_ms2 * 100.0f;
  o["y"] = offY_ms2 * 100.0f;
  o["z"] = offZ_ms2 * 100.0f;
  sendJson(doc);
}

void sendSample(float ax, float ay, float az, uint32_t tMs, uint32_t nowMicros) {
  if (sampleSeq > 0) {
    uint32_t dt = nowMicros - lastEmitMicros;
    if (dt < minDtUs) {
      minDtUs = dt;
    }
    if (dt > maxDtUs) {
      maxDtUs = dt;
    }
    sumDtUs += dt;
  }
  lastEmitMicros = nowMicros;

  float axa = fabsf(ax);
  float aya = fabsf(ay);
  float aza = fabsf(az);
  if (axa > peakAbsAx) {
    peakAbsAx = axa;
  }
  if (aya > peakAbsAy) {
    peakAbsAy = aya;
  }
  if (aza > peakAbsAz) {
    peakAbsAz = aza;
  }

  sampleSeq += 1;
  JsonDocument doc;
  doc["type"] = "sample";
  doc["runId"] = activeRunId;
  doc["seq"] = static_cast<double>(sampleSeq);
  doc["sensorId"] = "top";
  doc["tMs"] = static_cast<double>(tMs);
  doc["ax"] = ax;
  doc["ay"] = ay;
  doc["az"] = az;
  sendJson(doc);
}

void sendRunStop() {
  if (!activeRunId.length()) {
    return;
  }
  JsonDocument doc;
  doc["type"] = "run";
  doc["event"] = "stop";
  doc["runId"] = activeRunId;
  sendJson(doc);
}

void printRunDiagnostics(const char* reason) {
  if (sampleSeq < 2) {
    if (sampleSeq == 1) {
      Serial.printf("[RUN] %s: 1 sample (no dt stats)\n", reason);
    }
    return;
  }
  uint32_t nDt = sampleSeq - 1;
  double avgDt = static_cast<double>(sumDtUs) / static_cast<double>(nDt);
  Serial.printf(
      "[RUN] %s: samples=%u  dt_us avg=%.1f min=%lu max=%lu (target=%lu)  "
      "peak|a| cm/s² X=%.1f Y=%.1f Z=%.1f\n",
      reason,
      static_cast<unsigned>(sampleSeq),
      avgDt,
      static_cast<unsigned long>(minDtUs),
      static_cast<unsigned long>(maxDtUs),
      static_cast<unsigned long>(kSamplePeriodUs),
      peakAbsAx,
      peakAbsAy,
      peakAbsAz);
}

/** Corrected acceleration cm/s² (Z axis gravity-aligned after cal). */
void readCorrectedCmS2(float* ax, float* ay, float* az) {
  if (adxlOk) {
    sensors_event_t ev;
    adxl.getEvent(&ev);
    *ax = (ev.acceleration.x - offX_ms2) * 100.0f;
    *ay = (ev.acceleration.y - offY_ms2) * 100.0f;
    *az = (ev.acceleration.z - offZ_ms2) * 100.0f;
    return;
  }
  const float t = millis() / 1000.0f;
  *ax = 40.0f * sinf(t * 6.2831853f * 2.2f);
  *ay = 35.0f * cosf(t * 6.2831853f * 1.9f);
  *az = 980.0f + 25.0f * sinf(t * 6.2831853f * 3.0f);
}

void measureOffsets() {
  if (!adxlOk) {
    offX_ms2 = offY_ms2 = offZ_ms2 = 0;
    return;
  }
  float sx = 0, sy = 0, sz = 0;
  for (uint32_t i = 0; i < kCalibSamples; i++) {
    sensors_event_t ev;
    adxl.getEvent(&ev);
    sx += ev.acceleration.x;
    sy += ev.acceleration.y;
    sz += ev.acceleration.z;
    delay(5);
  }
  float inv = 1.0f / static_cast<float>(kCalibSamples);
  offX_ms2 = sx * inv;
  offY_ms2 = sy * inv;
  offZ_ms2 = sz * inv - 9.81f;
}

/** Short stillness check after cal (Serial only). */
void verifyCalibrationSerial() {
  if (!adxlOk) {
    return;
  }
  Serial.println("[CAL] Verify still: expect ax, ay ≈ 0; az ≈ 981 cm/s²");
  for (int i = 0; i < 3; i++) {
    float ax, ay, az;
    readCorrectedCmS2(&ax, &ay, &az);
    Serial.printf("       ax=%.1f  ay=%.1f  az=%.1f cm/s²\n", ax, ay, az);
    delay(50);
  }
}

void resetRunStats() {
  lastEmitMicros = 0;
  minDtUs = UINT32_MAX;
  maxDtUs = 0;
  sumDtUs = 0;
  peakAbsAx = peakAbsAy = peakAbsAz = 0;
}

void handleStartRun(const String& runId) {
  Serial.println("[CAL] Keep board still…");
  measureOffsets();
  Serial.printf("[CAL] Offsets m/s²: X=%.4f Y=%.4f Z=%.4f (Z = meanZ - g)\n", offX_ms2, offY_ms2, offZ_ms2);
  verifyCalibrationSerial();

  activeRunId = runId;
  sampleSeq = 0;
  resetRunStats();
  uint32_t t0 = micros();
  runStartMicros = t0;
  nextSampleMicros = t0;
  sampling = true;
  sendCalibration(runId);
}

void handleStopRun() {
  printRunDiagnostics("stop");
  sampling = false;
  sendRunStop();
  activeRunId = "";
}

void handleRecalibrate() {
  Serial.println("[CAL] Recalibrate (idle)");
  measureOffsets();
  verifyCalibrationSerial();
  String calId = "recal-" + String(static_cast<unsigned long>(millis()));
  sendCalibration(calId);
}

void handleCommand(JsonDocument& doc) {
  const char* action = doc["action"];
  if (!action) {
    return;
  }
  if (!strcmp(action, "start_run")) {
    const char* rid = doc["runId"];
    if (rid && rid[0]) {
      handleStartRun(String(rid));
    }
    return;
  }
  if (!strcmp(action, "stop_run")) {
    handleStopRun();
    return;
  }
  if (!strcmp(action, "recalibrate")) {
    handleRecalibrate();
    return;
  }
}

void webSocketEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_DISCONNECTED:
      wsConnected = false;
      if (sampling && sampleSeq > 0) {
        printRunDiagnostics("disconnect");
      }
      sampling = false;
      activeRunId = "";
      break;
    case WStype_CONNECTED:
      wsConnected = true;
      sendHello();
      lastHeartbeat = millis();
      break;
    case WStype_TEXT: {
      JsonDocument doc;
      DeserializationError err =
          deserializeJson(doc, reinterpret_cast<const char*>(payload), length);
      if (err) {
        return;
      }
      const char* t = doc["type"];
      if (!t) {
        break;
      }
      if (!strcmp(t, "hello_ack") || !strcmp(t, "pong")) {
        break;
      }
      if (!strcmp(t, "error")) {
        const char* msg = doc["message"];
        Serial.printf("[WS] server error: %s\n", msg ? msg : "(no message)");
        break;
      }
      if (!strcmp(t, "command")) {
        handleCommand(doc);
      }
      break;
    }
    default:
      break;
  }
}

void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  constexpr uint32_t kAttemptMs = 45000;
  constexpr uint32_t kRetryPauseMs = 5000;

  for (;;) {
    Serial.printf("WiFi: connecting to \"%s\"…\n", WIFI_SSID);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    uint32_t t0 = millis();
    while (WiFi.status() != WL_CONNECTED) {
      if (millis() - t0 > kAttemptMs) {
        break;
      }
      delay(250);
      Serial.print(".");
    }
    Serial.println();
    if (WiFi.status() == WL_CONNECTED) {
      Serial.print("WiFi OK, IP ");
      Serial.println(WiFi.localIP());
      return;
    }
    Serial.println("WiFi failed (wrong password, AP missing, or out of range). Retrying…");
    WiFi.disconnect();
    delay(kRetryPauseMs);
  }
}

void connectWebSocket() {
  webSocket.begin(WS_SERVER_HOST, WS_SERVER_PORT, "/ws/device");
  webSocket.onEvent(webSocketEvent);
  webSocket.setReconnectInterval(3000);
  webSocket.enableHeartbeat(15000, 3000, 2);
}

void setupAdxl() {
  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(400000);
  adxlOk = adxl.begin(ADXL345_I2C_ADDRESS);
  if (adxlOk) {
    adxl.setRange(ADXL345_RANGE_16_G);
    adxl.setDataRate(ADXL345_DATARATE_200_HZ);
    Serial.println("ADXL345 OK — ±16g, 200 Hz ODR, cm/s² out (Z gravity-aligned)");
  } else {
    Serial.println("ADXL345 not found — using synthetic acceleration");
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);
  uint64_t mac = ESP.getEfuseMac();
  deviceId = String(DEVICE_NAME) + "-" + String(static_cast<uint32_t>(mac), HEX);

  setupAdxl();
  connectWifi();
  connectWebSocket();
}

void loop() {
  webSocket.loop();

  if (!wsConnected) {
    return;
  }

  unsigned long nowMs = millis();
  if (nowMs - lastHeartbeat >= kHeartbeatMs) {
    lastHeartbeat = nowMs;
    sendHeartbeat();
  }

  if (sampling && activeRunId.length()) {
    uint32_t nowU = micros();
    if (static_cast<int32_t>(nowU - nextSampleMicros) >= 0) {
      float ax, ay, az;
      readCorrectedCmS2(&ax, &ay, &az);
      uint32_t tMs = (nowU - runStartMicros) / 1000u;
      sendSample(ax, ay, az, tMs, nowU);

      nextSampleMicros += kSamplePeriodUs;
      if (static_cast<int32_t>(nowU - nextSampleMicros) >= 0) {
        nextSampleMicros = nowU + kSamplePeriodUs;
      }
    }
  }
}
