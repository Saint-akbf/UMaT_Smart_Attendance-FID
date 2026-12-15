#pragma once

// ---------- Wi-Fi ----------
#define WIFI_SSID     "YOUR_WIFI_NAME"
#define WIFI_PASSWORD "YOUR_WIFI_PASSWORD"

// ---------- Backend ----------
// Easiest: register the reader on the web app's Devices page and download the generated config.h.
// Local PC: use its LAN IP (run `ipconfig` / `ifconfig`), NOT localhost, e.g. http://192.168.1.100:3000
// Hosted (Render etc.): use the https:// address, no trailing slash.
#define SERVER_BASE   "http://192.168.1.100:3000"
// The key shown once when the device is registered (starts with dev_)
#define DEVICE_KEY    "dev_paste-the-key-from-the-web-app"
// For https:// the connection is encrypted but the certificate is not checked unless you define
// SERVER_ROOT_CA as the PEM text of your host's root certificate:
// #define SERVER_ROOT_CA "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"

// ---------- Pins ----------
// Fingerprint sensor (R307 / AS608 / FPM10A) on UART2
#define FP_RX_PIN 16   // ESP32 RX2  <- sensor TX (green/yellow wire)
#define FP_TX_PIN 17   // ESP32 TX2  -> sensor RX (white wire)
#define FP_BAUD   57600

// 7-pin SPI OLED (SSD1306 128x64) on the ESP32 hardware SPI (VSPI)
//   OLED pin  ->  ESP32
//   GND       ->  GND
//   VCC       ->  3.3V
//   D0 (SCK)  ->  GPIO18  (fixed by VSPI)
//   D1 (MOSI) ->  GPIO23  (fixed by VSPI)
//   RES       ->  OLED_RST_PIN
//   DC        ->  OLED_DC_PIN
//   CS        ->  OLED_CS_PIN
#define OLED_WIDTH   128
#define OLED_HEIGHT  64
#define OLED_RST_PIN 4
#define OLED_DC_PIN  19
#define OLED_CS_PIN  5

// 4x4 matrix keypad
#define KP_ROW_PINS { 13, 12, 14, 27 }
#define KP_COL_PINS { 26, 25, 33, 32 }

// ---------- Behaviour ----------
#define MAX_FINGER_ATTEMPTS 3
#define FINGER_WAIT_MS      8000
#define INPUT_TIMEOUT_MS    30000
#define HTTP_TIMEOUT_MS     8000
#define HEARTBEAT_MS         30000   // how often the reader tells the server it is online
#define HEARTBEAT_TIMEOUT_MS 3000    // short, so a down server never freezes the keypad for long


// ---------- Scan feedback ----------
// Passive buzzer: connect buzzer + to GPIO2 through a suitable driver/resistor as required,
// and buzzer - to GND. Avoid powering a high-current buzzer directly from an ESP32 pin.
#define BUZZER_PIN 2

