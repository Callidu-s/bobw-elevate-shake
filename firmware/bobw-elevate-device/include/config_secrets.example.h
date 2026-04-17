#pragma once

// Copy this file to config_secrets.h (same folder) and fill in your network and server.

#define WIFI_SSID "your-wifi-ssid"
#define WIFI_PASSWORD "your-wifi-password"

// Host running `npm start` (same LAN as the ESP32)
#define WS_SERVER_HOST "192.168.1.100"
#define WS_SERVER_PORT 3000

// Shown in the dashboard
#define DEVICE_NAME "esp32-top-1"

// I2C for ADXL345 (change if your wiring differs)
#define PIN_SDA 21
#define PIN_SCL 22
// 0x53 = SDO tied to GND; use 0x1D if SDO is tied to VCC
#define ADXL345_I2C_ADDRESS 0x53

// Target sample rate (Hz, 1–400) — must match hello.sampleRateHz
#define SAMPLE_RATE_HZ 50
