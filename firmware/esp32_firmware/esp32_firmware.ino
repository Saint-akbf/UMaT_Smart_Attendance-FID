/*
 * UMaT Smart Attendance - ESP32 firmware (SPI OLED UI edition)
 *
 * Talks to the web app in this repository (server.js). Register the reader on the web app's
 * Devices page, download the generated config.h, put it next to this file, then upload.
 *
 * Libraries (Arduino Library Manager):
 *   - Adafruit Fingerprint Sensor Library
 *   - DFRobotDFPlayerMini (DFPlayer Mini audio module)
 *   - Keypad (Mark Stanley, Alexander Brevig)
 *   - Adafruit SSD1306  (also installs Adafruit GFX Library + BusIO)
 *   - ArduinoJson (Benoit Blanchon) VERSION 7.x  (this sketch uses JsonDocument, which v6 does not have)
 * Board: "ESP32 Dev Module" (esp32 by Espressif board package, 2.x or 3.x)
 *
 * Keypad usage:
 *   Home screen: A = take attendance     B = enrol fingerprint (first time)
 *   Typing:      0-9 digits   * = backspace (cancel when empty)   # = confirm
 *
 * Attendance (key A):  course code (digits, shown on the web app's session page) -> scan finger (3 tries)
 *                      -> if all 3 fail: Index No + PIN on the keypad
 * Enrolment (key B):   Index No + PIN (the student sets the PIN in the web app) -> scan finger twice
 *
 * Background: every HEARTBEAT_MS the reader calls GET /api/device/session/active. That keeps it
 * "Online" in the web app, shows the live class on the home screen, and collects fingerprint slots
 * the administrator reset in the web app so they are wiped from the sensor.
 *
 * Screen layout (128x64):
 *   y 0-11   inverted header bar: title + Wi-Fi signal strength
 *   y 14-51  body: icon + text, input box, or progress bar
 *   y 52-63  footer: key hints
 */
#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <Keypad.h>
#include <Adafruit_Fingerprint.h>
#include "config.h"

// ---------- Hardware objects ----------
// Hardware SPI: SCK=GPIO18, MOSI=GPIO23 (D0/D1 on the OLED)
Adafruit_SSD1306 display(OLED_WIDTH, OLED_HEIGHT, &SPI, OLED_DC_PIN, OLED_RST_PIN, OLED_CS_PIN);

const byte ROWS = 4, COLS = 4;
char keys[ROWS][COLS] = {
  {'1', '2', '3', 'A'},
  {'4', '5', '6', 'B'},
  {'7', '8', '9', 'C'},
  {'*', '0', '#', 'D'}
};
byte rowPins[ROWS] = KP_ROW_PINS;
byte colPins[COLS] = KP_COL_PINS;
Keypad keypad = Keypad(makeKeymap(keys), rowPins, colPins, ROWS, COLS);

HardwareSerial fpSerial(2);
Adafruit_Fingerprint finger = Adafruit_Fingerprint(&fpSerial);

// Passive buzzer feedback: one beep for a match, two beeps for no match.
void beepSuccess() {
  tone(BUZZER_PIN, 2200, 120);
}

void beepFailure() {
  tone(BUZZER_PIN, 1400, 120);
  delay(180);
  tone(BUZZER_PIN, 1400, 120);
}

bool sensorOk = false;
String liveCourse = "";       // course code of the class this reader is serving right now (from the heartbeat)
bool serverOk = false;        // did the last heartbeat reach the server?
unsigned long lastBeat = 0;

// =====================================================================
//                              OLED UI
// =====================================================================
#define SW OLED_WIDTH
#define SH OLED_HEIGHT
#define TEXT_X 44          // left edge of text next to the 28px icon
#define TEXT_CHARS 14      // characters that fit at size 1 beside the icon

enum Kind { K_INFO, K_OK, K_ERR, K_BUSY, K_FINGER };

// Text at size 1. bold = drawn twice, 1px apart.
void txt(const String &s, int x, int y, bool bold = false, uint16_t col = SSD1306_WHITE) {
  display.setTextSize(1);
  display.setTextColor(col);
  display.setCursor(x, y);
  display.print(s);
  if (bold) { display.setCursor(x + 1, y); display.print(s); }
}

void txtCenter(const String &s, int y, bool bold = false, uint16_t col = SSD1306_WHITE) {
  int w = s.length() * 6;
  txt(s, (SW - w) / 2, y, bold, col);
}

void drawArc(int cx, int cy, int r, int a0, int a1, uint16_t col = SSD1306_WHITE) {
  for (int a = a0; a <= a1; a += 3) {
    float t = a * DEG_TO_RAD;
    display.drawPixel(cx + (int)round(r * cos(t)), cy + (int)round(r * sin(t)), col);
  }
}

// ---- Icons (centred on cx,cy, about 28px wide) ----
void iconOk(int cx, int cy) {
  display.fillCircle(cx, cy, 14, SSD1306_WHITE);
  for (int d = 0; d < 2; d++) {  // thick check mark
    display.drawLine(cx - 7, cy + d, cx - 2, cy + 5 + d, SSD1306_BLACK);
    display.drawLine(cx - 2, cy + 5 + d, cx + 7, cy - 5 + d, SSD1306_BLACK);
  }
}

void iconErr(int cx, int cy) {
  display.fillCircle(cx, cy, 14, SSD1306_WHITE);
  for (int d = 0; d < 2; d++) {
    display.drawLine(cx - 5 + d, cy - 5, cx + 5 + d, cy + 5, SSD1306_BLACK);
    display.drawLine(cx + 5 + d, cy - 5, cx - 5 + d, cy + 5, SSD1306_BLACK);
  }
}

void iconInfo(int cx, int cy) {
  display.drawCircle(cx, cy, 13, SSD1306_WHITE);
  display.fillRect(cx - 1, cy - 7, 3, 3, SSD1306_WHITE);
  display.fillRect(cx - 1, cy - 2, 3, 9, SSD1306_WHITE);
}

void iconBusy(int cx, int cy) {  // ring of dots, one big dot that moves every call
  static uint8_t frame = 0;
  frame = (frame + 1) % 8;
  for (int i = 0; i < 8; i++) {
    float t = i * 45 * DEG_TO_RAD;
    int x = cx + (int)round(12 * cos(t)), y = cy + (int)round(12 * sin(t));
    if (i == frame) display.fillCircle(x, y, 2, SSD1306_WHITE);
    else display.drawPixel(x, y, SSD1306_WHITE);
  }
}

void iconFinger(int cx, int cy) {  // stylised fingerprint: concentric arcs with staggered gaps
  drawArc(cx, cy, 13, 155, 385);
  drawArc(cx, cy, 10, 205, 515);
  drawArc(cx, cy, 7, 150, 390);
  drawArc(cx, cy, 4, 200, 520);
  display.fillCircle(cx, cy, 1, SSD1306_WHITE);
  display.drawLine(cx, cy + 3, cx, cy + 12, SSD1306_WHITE);
  display.drawLine(cx - 7, cy + 4, cx - 7, cy + 11, SSD1306_WHITE);
  display.drawLine(cx + 7, cy + 4, cx + 7, cy + 10, SSD1306_WHITE);
}

// ---- Chrome ----
void drawWifi(int x, int y) {  // drawn in BLACK on the white header
  if (WiFi.status() != WL_CONNECTED) {
    display.drawLine(x, y, x + 8, y + 8, SSD1306_BLACK);
    display.drawLine(x + 8, y, x, y + 8, SSD1306_BLACK);
    return;
  }
  int rssi = WiFi.RSSI();
  int bars = rssi > -55 ? 4 : rssi > -65 ? 3 : rssi > -75 ? 2 : 1;
  for (int i = 0; i < 4; i++) {
    int h = 2 + i * 2;
    int bx = x + i * 4;
    if (i < bars) display.fillRect(bx, y + 8 - h, 3, h, SSD1306_BLACK);
    else display.drawFastHLine(bx, y + 7, 3, SSD1306_BLACK);
  }
}

void drawHeader(const String &title) {
  display.fillRect(0, 0, SW, 12, SSD1306_WHITE);
  txt(title.substring(0, 17), 3, 2, false, SSD1306_BLACK);
  drawWifi(SW - 17, 2);
}

void drawFooter(const String &hint) {
  display.drawFastHLine(0, 52, SW, SSD1306_WHITE);
  txtCenter(hint.substring(0, 21), 55);
}

void drawProgress(int x, int y, int w, int h, float frac) {
  if (frac < 0) frac = 0;
  if (frac > 1) frac = 1;
  display.drawRect(x, y, w, h, SSD1306_WHITE);
  int fill = (int)((w - 4) * frac);
  if (fill > 0) display.fillRect(x + 2, y + 2, fill, h - 4, SSD1306_WHITE);
}

// Split a long string over two lines at the last space before maxLen.
void wrap2(const String &s, String &l1, String &l2, int maxLen = TEXT_CHARS) {
  if ((int)s.length() <= maxLen) { l1 = s; l2 = ""; return; }
  int cut = s.lastIndexOf(' ', maxLen);
  if (cut <= 0) cut = maxLen;
  l1 = s.substring(0, cut);
  l2 = s.substring(cut);
  l2.trim();
  l2 = l2.substring(0, maxLen);
}

// ---- Screens ----
// Icon on the left, up to three lines of text on the right.
void uiMsg(Kind k, const String &hdr, const String &a, const String &b = "", const String &c = "") {
  display.clearDisplay();
  drawHeader(hdr);
  const int cx = 22, cy = 34;
  switch (k) {
    case K_OK:     iconOk(cx, cy); break;
    case K_ERR:    iconErr(cx, cy); break;
    case K_BUSY:   iconBusy(cx, cy); break;
    case K_FINGER: iconFinger(cx, cy); break;
    default:       iconInfo(cx, cy); break;
  }
  String l2 = b, l3 = c;
  if ((int)b.length() > TEXT_CHARS && c.length() == 0) wrap2(b, l2, l3);
  txt(a.substring(0, TEXT_CHARS), TEXT_X, 19, true);
  txt(l2.substring(0, TEXT_CHARS), TEXT_X, 32);
  txt(l3.substring(0, TEXT_CHARS), TEXT_X, 44);
  display.display();
}

// Waiting for a finger: fingerprint icon + countdown bar (frac 1.0 -> 0.0).
void uiScan(const String &hdr, const String &a, const String &b, float frac) {
  display.clearDisplay();
  drawHeader(hdr);
  iconFinger(22, 34);
  txt(a.substring(0, TEXT_CHARS), TEXT_X, 19, true);
  txt(b.substring(0, TEXT_CHARS), TEXT_X, 32);
  drawProgress(TEXT_X, 44, SW - TEXT_X - 4, 8, frac);
  display.display();
}

// Numeric input box with cursor and key hints.
void uiInput(const String &hdr, const String &prompt, const String &value, uint8_t maxLen, bool mask) {
  display.clearDisplay();
  drawHeader(hdr);
  txt(prompt.substring(0, 21), 3, 16, true);
  display.drawRoundRect(2, 27, SW - 4, 22, 4, SSD1306_WHITE);

  String shown = "";
  if (mask) { for (uint8_t i = 0; i < value.length(); i++) shown += '*'; }
  else shown = value;
  if (shown.length() > 8) shown = shown.substring(shown.length() - 8);  // keep the last 8 characters visible
  if (value.length() < maxLen) shown += '_';

  display.setTextSize(2);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(8, 31);
  display.print(shown);
  drawFooter(value.length() == 0 ? "*:Cancel    #:OK" : "*:Delete    #:OK");
  display.display();
}

// Main menu.
void uiHome() {
  display.clearDisplay();
  drawHeader("SMART ATTENDANCE");
  const char *labels[2] = {"Take Attendance", "Enrol Fingerprint"};
  const char letters[2] = {'A', 'B'};
  for (int i = 0; i < 2; i++) {
    int y = 15 + i * 19;
    display.drawRoundRect(1, y, SW - 2, 17, 3, SSD1306_WHITE);
    display.fillRoundRect(3, y + 2, 13, 13, 2, SSD1306_WHITE);
    txt(String(letters[i]), 8, y + 5, true, SSD1306_BLACK);
    txt(labels[i], 23, y + 5, true);
  }
  String foot;
  if (WiFi.status() != WL_CONNECTED) foot = "No WiFi - reconnecting";
  else if (!serverOk) foot = "Server unreachable";
  else if (liveCourse.length()) foot = "Class: " + liveCourse;
  else foot = "Ready - press A or B";
  drawFooter(foot);
  display.display();
}

// Boot splash with progress.
void uiBoot(const String &status, float frac) {
  display.clearDisplay();
  iconFinger(24, 22);
  txt("SMART", 52, 10, true);
  txt("ATTENDANCE", 52, 22, true);
  txt(status.substring(0, 21), 3, 42);
  drawProgress(3, 52, SW - 6, 9, frac);
  display.display();
}

// ---------- Wi-Fi ----------
void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  uiMsg(K_BUSY, "WIFI", "Connecting", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 15000) {
    delay(250);
    uiMsg(K_BUSY, "WIFI", "Connecting", WIFI_SSID);
  }
  if (WiFi.status() == WL_CONNECTED) {
    uiMsg(K_OK, "WIFI", "Connected", WiFi.localIP().toString());
    delay(1000);
  } else {
    uiMsg(K_ERR, "WIFI", "WiFi failed", "Retrying...");
    delay(1200);
  }
}

// Send a JSON request to the backend (http:// or https://). Returns true if a JSON reply was parsed.
// The server answers 4xx with JSON too ({"ok":false,"message":"..."}), so the reply is parsed whatever the status code.
bool httpJson(const char *method, const char *path, const JsonDocument *body, JsonDocument &reply, uint16_t timeoutMs = HTTP_TIMEOUT_MS) {
  ensureWifi();
  if (WiFi.status() != WL_CONNECTED) return false;

  String url = String(SERVER_BASE) + path;
  WiFiClient plain;
  WiFiClientSecure secure;
  HTTPClient http;
  http.setTimeout(timeoutMs);
  bool begun;
  if (url.startsWith("https://")) {
#ifdef SERVER_ROOT_CA
    secure.setCACert(SERVER_ROOT_CA);   // verified TLS (see config.h)
#else
    secure.setInsecure();               // encrypted but the server certificate is NOT checked
#endif
    begun = http.begin(secure, url);
  } else {
    begun = http.begin(plain, url);
  }
  if (!begun) return false;
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", DEVICE_KEY);

  int code;
  if (strcmp(method, "GET") == 0) {
    code = http.GET();
  } else {
    String payload;
    if (body) serializeJson(*body, payload);
    code = http.POST(payload);
  }
  bool ok = false;
  if (code > 0) {
    String resp = http.getString();
    ok = (deserializeJson(reply, resp) == DeserializationError::Ok);
  } else {
    Serial.printf("HTTP error: %s\n", http.errorToString(code).c_str());
  }
  http.end();
  return ok;
}

bool postJson(const char *path, const JsonDocument &body, JsonDocument &reply) {
  return httpJson("POST", path, &body, reply);
}

// Heartbeat: keeps the reader "Online" in the web app, learns the live class, and wipes sensor slots
// that the administrator reset in the web app (so a removed fingerprint cannot linger on the sensor).
void heartbeat() {
  JsonDocument rep;
  serverOk = httpJson("GET", "/api/device/session/active", nullptr, rep, HEARTBEAT_TIMEOUT_MS);
  if (!serverOk) { liveCourse = ""; return; }
  liveCourse = String(rep["session"]["course_code"] | "");

  JsonArray slots = rep["delete_slots"].as<JsonArray>();
  if (sensorOk && !slots.isNull() && slots.size() > 0) {
    JsonDocument ack, ackReply;
    JsonArray done = ack["slots"].to<JsonArray>();
    for (JsonVariant v : slots) {
      int id = v.as<int>();
      if (id > 0 && finger.deleteModel(id) == FINGERPRINT_OK) done.add(id);
    }
    if (done.size() > 0) httpJson("POST", "/api/device/sync/ack", &ack, ackReply, HEARTBEAT_TIMEOUT_MS);
  }
}

// ---------- Keypad input ----------
// Reads digits until '#'. '*' = backspace; '*' on empty input cancels. Returns false on cancel/timeout.
bool readNumber(const String &hdr, const String &prompt, String &out, uint8_t maxLen, bool mask = false) {
  out = "";
  unsigned long last = millis();
  uiInput(hdr, prompt, out, maxLen, mask);
  while (millis() - last < INPUT_TIMEOUT_MS) {
    char k = keypad.getKey();
    if (!k) { delay(10); continue; }
    last = millis();
    if (k >= '0' && k <= '9') {
      if (out.length() < maxLen) out += k;
    } else if (k == '*') {
      if (out.length() == 0) return false;
      out.remove(out.length() - 1);
    } else if (k == '#') {
      if (out.length() > 0) return true;
    }
    uiInput(hdr, prompt, out, maxLen, mask);
  }
  return false;
}

// ---------- Fingerprint helpers ----------
// Wait for a finger and return sensor template id (1..127), or -1 on timeout / no match / error.
int scanAndMatch(int attempt, int maxAttempts) {
  unsigned long t0 = millis(), lastDraw = 0;
  uint8_t p = FINGERPRINT_NOFINGER;
  String sub = "Try " + String(attempt) + " of " + String(maxAttempts);
  while (millis() - t0 < FINGER_WAIT_MS) {
    if (millis() - lastDraw > 150) {
      uiScan("ATTENDANCE", "Scan Finger:", sub, 1.0f - (float)(millis() - t0) / FINGER_WAIT_MS);
      lastDraw = millis();
    }
    p = finger.getImage();
    if (p == FINGERPRINT_OK) break;
    delay(30);
  }
  if (p != FINGERPRINT_OK) return -1;
  uiMsg(K_BUSY, "ATTENDANCE", "Checking", "fingerprint...");
  if (finger.image2Tz() != FINGERPRINT_OK) return -1;
  if (finger.fingerFastSearch() != FINGERPRINT_OK) return -1;
  return finger.fingerID;
}

bool waitForFingerImage(uint8_t slot, unsigned long waitMs, const String &a, const String &b) {
  unsigned long t0 = millis(), lastDraw = 0;
  while (millis() - t0 < waitMs) {
    if (millis() - lastDraw > 150) {
      uiScan("ENROLMENT", a, b, 1.0f - (float)(millis() - t0) / waitMs);
      lastDraw = millis();
    }
    if (finger.getImage() == FINGERPRINT_OK) return finger.image2Tz(slot) == FINGERPRINT_OK;
    delay(30);
  }
  return false;
}

// Two-scan enrolment into sensor memory slot `id`.
bool enrollOnSensor(uint8_t id) {
  if (!waitForFingerImage(1, 15000, "Scan Finger:", "Step 1 of 2")) return false;

  uiMsg(K_OK, "ENROLMENT", "Got it!", "Remove finger");
  delay(800);
  unsigned long t0 = millis();
  while (finger.getImage() != FINGERPRINT_NOFINGER && millis() - t0 < 5000) delay(50);

  if (!waitForFingerImage(2, 15000, "Scan Again:", "Step 2 of 2")) return false;

  uiMsg(K_BUSY, "ENROLMENT", "Saving", "fingerprint...");
  if (finger.createModel() != FINGERPRINT_OK) return false;  // the two scans did not match
  if (finger.storeModel(id) != FINGERPRINT_OK) return false;
  return true;
}

// ---------- Workflows ----------
void doEnroll() {
  String idx, pin;
  if (!readNumber("ENROLMENT", "Enter Index No:", idx, 12)) return;
  if (!readNumber("ENROLMENT", "Enter PIN:", pin, 8, true)) return;   // set by the student in the web app

  uiMsg(K_BUSY, "ENROLMENT", "Checking", "student...");
  JsonDocument req, rep;
  req["index_number"] = idx;
  req["reference_number"] = pin;
  if (!postJson("/api/device/enroll/start", req, rep)) {
    uiMsg(K_ERR, "ERROR", "Try Again", "Server error");
    delay(2500);
    return;
  }
  if (!rep["ok"].as<bool>()) {
    uiMsg(K_ERR, "ERROR", "Try Again", rep["message"] | "Not allowed");
    delay(2500);
    return;
  }

  int slot = rep["fingerprint_id"];
  String name = rep["name"] | "";
  uiMsg(K_INFO, "ENROLMENT", "Welcome", name, "Scan twice");
  delay(1800);

  if (!enrollOnSensor((uint8_t)slot)) {
    uiMsg(K_ERR, "ERROR", "Try Again", "Enroll failed");
    delay(2500);
    return;
  }

  JsonDocument req2, rep2;
  req2["index_number"] = idx;
  req2["fingerprint_id"] = slot;
  if (postJson("/api/device/enroll/confirm", req2, rep2) && rep2["ok"].as<bool>()) {
    uiMsg(K_OK, "SUCCESS", "Enrolled!", name, "ID " + String(slot));
    delay(3000);
  } else {
    finger.deleteModel(slot);  // keep sensor and DB in sync
    uiMsg(K_ERR, "ERROR", "Try Again", "Save failed");
    delay(2500);
  }
}

// Sends attendance, shows result. fid>0 -> fingerprint; otherwise uses idx/ref.
void submitAttendance(const String &course, int fid, const String &idx, const String &ref) {
  uiMsg(K_BUSY, "ATTENDANCE", "Sending", "record...");
  JsonDocument req, rep;
  req["course_code"] = course;
  if (fid > 0) {
    req["fingerprint_id"] = fid;
  } else {
    req["index_number"] = idx;
    req["reference_number"] = ref;
  }
  if (!postJson("/api/device/attendance", req, rep)) {
    uiMsg(K_ERR, "ERROR", "Try Again", "Server error");
    delay(2500);
    return;
  }

  String name = rep["name"] | "";
  if (rep["ok"].as<bool>()) {
    if (rep["already"] | false) {
      uiMsg(K_INFO, "ATTENDANCE", "Already", "recorded", name);
      delay(2800);
      return;
    }
    String status = rep["status"] | "";   // early | on_time | late
    const char *hdr = status.equalsIgnoreCase("late") ? "LATE ARRIVAL" : status.equalsIgnoreCase("early") ? "EARLY" : "ON TIME";
    // Exact wording required by the spec: "Attendance Successful"
    uiMsg(K_OK, hdr, "Attendance", "Successful", name);
    delay(3000);
  } else {
    uiMsg(K_ERR, "ERROR", "Try Again", rep["message"] | "Failed");
    delay(2800);
  }
}

void doAttendance() {
  String course;
  if (!readNumber("ATTENDANCE", "Enter Course Code:", course, 8)) return;

  // Verify there is an active session before making the student scan
  {
    uiMsg(K_BUSY, "ATTENDANCE", "Checking", "course...");
    JsonDocument req, rep;
    req["course_code"] = course;
    if (!postJson("/api/device/course", req, rep)) {
      uiMsg(K_ERR, "ERROR", "Try Again", "Server error");
      delay(2500);
      return;
    }
    if (!rep["ok"].as<bool>()) {
      uiMsg(K_ERR, "ERROR", "Try Again", rep["message"] | "No active class");
      delay(2500);
      return;
    }
    uiMsg(K_OK, "ATTENDANCE", "Course found", rep["course_name"] | "");
    delay(1000);
  }

  // Fingerprint attempts
  for (int attempt = 1; attempt <= MAX_FINGER_ATTEMPTS; attempt++) {
    int fid = scanAndMatch(attempt, MAX_FINGER_ATTEMPTS);
    if (fid > 0) { beepSuccess(); submitAttendance(course, fid, "", ""); return; }
    beepFailure();
    uiMsg(K_ERR, "ATTENDANCE", "Try Again", "No match");
    delay(1200);
  }

  // Keypad fallback: Index Number + Reference Number (PIN)
  uiMsg(K_INFO, "FALLBACK", "Use keypad", "Index No + PIN");
  delay(1800);
  String idx, ref;
  if (!readNumber("FALLBACK", "Enter Index No:", idx, 12)) return;
  if (!readNumber("FALLBACK", "Enter PIN:", ref, 8, true)) return;
  submitAttendance(course, 0, idx, ref);
}

// ---------- Arduino entry points ----------
void setup() {
  Serial.begin(115200);
  pinMode(BUZZER_PIN, OUTPUT);
  noTone(BUZZER_PIN);

  SPI.begin();  // default VSPI pins: SCK=18, MISO=19 (unused), MOSI=23
  if (!display.begin(SSD1306_SWITCHCAPVCC)) {
    Serial.println("OLED init failed - check wiring / pins in config.h");
    while (true) delay(1000);
  }
  display.setTextWrap(false);
  uiBoot("Starting...", 0.1f);
  delay(600);

  uiBoot("Fingerprint sensor...", 0.35f);
  fpSerial.begin(FP_BAUD, SERIAL_8N1, FP_RX_PIN, FP_TX_PIN);
  finger.begin(FP_BAUD);
  delay(100);
  if (finger.verifyPassword()) {
    sensorOk = true;
    finger.getTemplateCount();
    Serial.printf("Sensor OK, %d templates stored\n", finger.templateCount);
    uiBoot("Sensor OK", 0.6f);
    delay(400);
  } else {
    uiMsg(K_ERR, "ERROR", "Sensor error", "Check wiring");
    delay(3000);
  }

  uiBoot("Connecting WiFi...", 0.8f);
  ensureWifi();
  uiBoot("Contacting server...", 0.95f);
  heartbeat();
  lastBeat = millis();
  uiHome();
}

void loop() {
  static unsigned long lastHome = 0;
  if (WiFi.status() != WL_CONNECTED) { ensureWifi(); uiHome(); }

  char k = keypad.getKey();
  if (!k) {
    // tell the server we are alive, pick up the live class and any sensor wipe requests
    if (millis() - lastBeat > HEARTBEAT_MS) { heartbeat(); lastBeat = millis(); uiHome(); lastHome = millis(); }
    // refresh the idle screen now and then so the Wi-Fi bars stay current
    if (millis() - lastHome > 5000) { uiHome(); lastHome = millis(); }
    delay(10);
    return;
  }

  if (!sensorOk && (k == 'A' || k == 'B')) {
    if (finger.verifyPassword()) sensorOk = true;
    else {
      uiMsg(K_ERR, "ERROR", "Sensor error", "Check wiring");
      delay(2000);
      uiHome();
      return;
    }
  }

  if (k == 'A') { doAttendance(); uiHome(); lastHome = millis(); }
  else if (k == 'B') { doEnroll(); uiHome(); lastHome = millis(); }
}
