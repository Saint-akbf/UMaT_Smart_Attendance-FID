# UMaT Smart Attendance

A complete attendance system for the University of Mines and Technology: a **web app** for students,
lecturers and administrators, a **REST API with an SQLite database**, and **ESP32 firmware** for a classroom
reader (fingerprint sensor + 4x4 keypad + OLED screen).

```
 Student ──► fingerprint / keypad ──► ESP32 reader ──Wi-Fi──►  Node.js server  ◄── browser ◄── Student, Lecturer, Admin
                                      (firmware/)              (server.js + SQLite + public/)
```

Everything lives in this one folder: the server and web app (`server.js`, `public/`), the database schema
(`schema.sql`), the firmware (`firmware/esp32_firmware/`), automated tests (`test.js`) and deployment files.

---

## Contents

1. [What it does](#1-what-it-does)
2. [Quick start (about 10 minutes)](#2-quick-start-about-10-minutes)
3. [Hardware and wiring](#3-hardware-and-wiring)
4. [Flashing the firmware](#4-flashing-the-firmware)
5. [First-time setup walkthrough](#5-first-time-setup-walkthrough)
6. [Using the reader](#6-using-the-reader)
7. [How attendance is decided](#7-how-attendance-is-decided)
8. [Roles and web app pages](#8-roles-and-web-app-pages)
9. [Security and integrity](#9-security-and-integrity)
10. [API reference](#10-api-reference)
11. [Database](#11-database)
12. [Configuration (environment variables)](#12-configuration-environment-variables)
13. [Putting it online](#13-putting-it-online)
14. [Testing](#14-testing)
15. [Troubleshooting](#15-troubleshooting)
16. [Known limitations](#16-known-limitations)
17. [Project layout](#17-project-layout)

---

## 1. What it does

| Who | What they can do |
|---|---|
| **Student** | Registers an account, sees attendance per course, history with filters and CSV export, live "attendance is open" notices. Sets a keypad PIN and sees whether their fingerprint is enrolled. |
| **Lecturer** | Manages their courses and rosters, creates sessions (single or joint classes), watches check-ins live, marks a student present manually, records excused absences with a reason, downloads reports. |
| **Administrator** | Everything above for all courses, plus staff and student management, device registration and key rotation, setting student PINs, resetting fingerprints, and an audit log. |
| **ESP32 reader** | Students pick a class with the keypad and scan a finger. After three failed scans it falls back to index number + PIN. Enrolment of a new fingerprint is done on the reader. |

Highlights:

* Early / on time / late / absent / excused statuses with rules set per session.
* One record per student per session. Scans are checked against the **course roster on the server**.
* Joint (combined) classes are opt-in and list exactly which courses may attend.
* Excused absences are kept separate from presence and need a written reason.
* Deactivating a student, lecturer, course or device keeps the history. Edits and corrections are audit logged.
* The reader reports in every 30 seconds, so the Devices page shows **Online/Offline** and the class it is serving.
* Student PINs are hashed, rate limited and locked after repeated wrong tries.
* Responsive UMaT-themed interface (works on phones), light and dark mode.

---

## 2. Quick start (about 10 minutes)

**You need:** Node.js **22.13 or newer** (<https://nodejs.org>), a code editor, and for the hardware part the Arduino IDE.

### Run the server and web app

Windows (PowerShell):

```powershell
Copy-Item .env.example .env        # then open .env and set JWT_SECRET to a long random string
npm install
npm test                           # optional: runs the full end-to-end test suite
npm start
```

macOS / Linux:

```bash
cp .env.example .env               # set JWT_SECRET, then:
npm install && npm test && npm start
```

Open <http://localhost:3000>. The first start creates one administrator from `ADMIN_EMAIL` / `ADMIN_PASSWORD`
(defaults `admin@umat.local` / `changeme123`, **change these**). On the login page use the **Admin** tab.

> The server reads `.env` automatically on start. Variables already set in your terminal or on a host take
> priority over the file. If you skip `.env`, the server still starts with a temporary secret (everyone is signed
> out on restart) and the default admin.

### Make the reader talk to your computer

The ESP32 cannot use `localhost`. Find your computer's LAN address (`ipconfig` on Windows, look for IPv4, for
example `192.168.1.50`) and use `http://192.168.1.50:3000` in the reader's `config.h`. The computer and the ESP32
must be on the **same Wi-Fi**. If Windows asks, allow Node.js through the firewall on private networks.

---

## 3. Hardware and wiring

Parts: ESP32 Dev Module (30 pin or 38 pin), R307 / AS608 / FPM10A fingerprint sensor, 4x4 matrix keypad,
0.96" SSD1306 128x64 **SPI** OLED (7 pins), jumper wires, 5 V USB power.

All pins are defined in `firmware/esp32_firmware/config.h`. Defaults:

| Part | Part pin | ESP32 pin |
|---|---|---|
| Fingerprint sensor | VCC | 3V3 |
| | GND | GND |
| | TX (green/yellow) | GPIO 16 (RX2) |
| | RX (white) | GPIO 17 (TX2) |
| OLED (SPI) | GND / VCC | GND / 3V3 |
| | D0 (SCK) | GPIO 18 |
| | D1 (MOSI) | GPIO 23 |
| | RES | GPIO 4 |
| | DC | GPIO 19 |
| | CS | GPIO 5 |
| Keypad rows 1-4 | R1 R2 R3 R4 | GPIO 13, 12, 14, 27 |
| Keypad columns 1-4 | C1 C2 C3 C4 | GPIO 26, 25, 33, 32 |

Notes: the sensor's TX goes to the ESP32's RX and vice versa. Wire colours differ between sensor brands, check
yours. GPIO 12 is a boot "strapping" pin, see [Troubleshooting](#15-troubleshooting) if the board will not start
with the keypad attached.

---

## 4. Flashing the firmware

1. Install the **Arduino IDE** (2.x). In *Boards Manager* install **esp32 by Espressif Systems**.
2. In *Library Manager* install:
   * Adafruit Fingerprint Sensor Library
   * Keypad (by Mark Stanley, Alexander Brevig)
   * Adafruit SSD1306 (accept the dependencies: Adafruit GFX and BusIO)
   * **ArduinoJson, version 7.x** (version 6 will not compile, the sketch uses `JsonDocument`)
3. Register the reader in the web app (next section) and download the generated **`config.h`**. Replace the
   `config.h` in `firmware/esp32_firmware/` with it. (Or edit `config.h` by hand: Wi-Fi name and password,
   `SERVER_BASE`, `DEVICE_KEY`.)
4. Open `firmware/esp32_firmware/esp32_firmware.ino`, choose **Tools > Board > ESP32 Dev Module**, pick the COM
   port and click **Upload**. If it hangs on "Connecting...", hold the board's **BOOT** button until upload starts.
5. Open the Serial Monitor at **115200** baud. You should see `Sensor OK`. The OLED shows the boot screen, joins
   Wi-Fi and lands on the home screen with `A Take Attendance` and `B Enrol Fingerprint`.

What the firmware does besides the screens: it sends a heartbeat every 30 s
(`HEARTBEAT_MS`), shows the live class in the footer, shows `Server unreachable` if the server cannot be
reached, wipes fingerprint slots the administrator reset, and supports `https://` servers.

> **Note on testing:** the firmware was syntax- and type-checked against ArduinoJson 7, but I could not flash real
> hardware from here. Do a first run with the checklist in [Troubleshooting](#15-troubleshooting).

---

## 5. First-time setup walkthrough

Do these once, in order, signed in as the administrator.

1. **Devices > Register device.** Give it a name and venue. A dialog shows the **device key (once only)** and a
   **Download config.h** button: enter the server address the reader will use (your LAN address with `:3000`),
   optionally the Wi-Fi name and password, and download. Flash it as in section 4.
   Lost the key? **Devices > New key** replaces it (the old key stops working immediately).
2. **Lecturers > Add lecturer.** Name, temporary password (8+ characters). Lecturers sign in on the Lecturer tab
   with their name.
3. **Courses > Add course.** Code (for example `CE 252`), title, lecturer. The **keypad code** is what students
   type on the reader: by default the digits of the course code (`CE 252` becomes `252`). Set a custom one if the
   code has no digits (`MATH` can use `88`).
4. **Students.** Students can register themselves, or you add or import a class list (`index number, full name,
   class`). A student who registers with an index number you already added claims that record (the name must match).
5. **Enrol students in each course** (Courses > the course > Enrol students). Fingerprint enrolment does **not**
   enrol anyone in a course.
6. **Each student sets a keypad PIN** (their dashboard, or in onboarding). Administrators can also set one
   (Students > Set PIN) for students who do not use the web app.
7. **Each student enrols a fingerprint** on the reader (key **B**, section 6).
8. **Sessions > New session.** Pick the course, **choose the reader**, start time and duration. The session page
   then shows the course code to type on the reader.

---

## 6. Using the reader

Keypad keys: `0`-`9` digits, `*` delete (cancel if the box is empty), `#` confirm, `A` take attendance, `B` enrol.

**Take attendance (A)**

1. Type the course code (digits only, for example `252`) and press `#`. The reader checks that a class with that
   code is running on this reader and shows the course name.
2. Scan your finger when the fingerprint icon and countdown bar appear. You get 3 tries.
3. Success shows **Attendance Successful** with your name and `ON TIME`, `EARLY` or `LATE ARRIVAL`.
4. After 3 failed scans: type your **index number**, then your **PIN**.

**Enrol a fingerprint (B)**

1. Type your index number and press `#`, then your PIN and `#`.
2. Scan the same finger twice when asked (lift it in between). The screen confirms **Enrolled!**

Common messages: `No active class` (no session on this reader right now), `No class with that code`,
`Not in this course` (you are not on the roster), `Wrong index or PIN`, `PIN locked. Wait`,
`Set PIN in web app`, `Already enrolled` (ask an administrator to reset it), `Class not open yet`, `Class has ended`.

---

## 7. How attendance is decided

The server decides from its own clock when the scan arrives (the reader needs no clock).

| Scan time | Status |
|---|---|
| earlier than `OPEN_BEFORE_MIN` (default 30) minutes before start | rejected: class not open yet |
| up to `early_minutes` after start (default 0, so before class starts) | **early** |
| up to `late_after_minutes` after start (default 15) | **on time** |
| up to the session end | **late** |
| after the end, or session closed | rejected |

Students on the roster who never scanned show as **absent**. A lecturer can mark an absent student present
(method `manual`) or record an **excused** absence (reason of at least 8 characters, optional document
reference). Excused sessions are not counted against a student's percentage and the original record is kept.

---

## 8. Roles and web app pages

* **Student:** *My attendance*: progress ring, classroom reader card (fingerprint and PIN status, what to do
  next, keypad course codes), course progress, next class, history with filters, CSV export, guide.
* **Lecturer:** *Dashboard, Sessions, Courses, Students, Devices.* The session page shows live statuses, the reader
  and course code to type, manual marking, excused absence, close session and CSV download.
* **Administrator:** the above plus *Lecturers* (add, edit, reset password, deactivate) and *Audit log*, and on
  Students: edit, **Set PIN**, **Reset fingerprint**, reset password, deactivate; on Devices: edit, **New key**,
  remove, **Download config.h**.

First sign-in shows a short one-time onboarding for each role. Programme and department lists are editable
starter values (see `PROGRAMMES` and `DEPARTMENTS` in `public/index.html`): check them against the official list.

---

## 9. Security and integrity

* **Passwords and PINs** are hashed with bcrypt. Staff sessions use signed JWTs that expire after 12 hours.
* **Device keys** are random, stored only as a SHA-256 hash, and shown once. Rotate them from the Devices page.
* **Enrolment needs identity.** The reader asks for index number **and PIN** before enrolling a finger, so nobody
  can enrol their finger under someone else's index number.
* **PIN lockout.** After 5 wrong PINs (`PIN_MAX_FAILS`) that student's PIN is locked for 15 minutes
  (`PIN_LOCK_MIN`). The trade-off: someone could lock another student's PIN on purpose. Fingerprint scans are
  unaffected and an administrator can unlock by setting a new PIN.
* **PIN rules:** 4 to 8 digits, not one repeated digit, not a run such as 1234. An unknown index number gets the
  same "Wrong index or PIN" reply as a wrong PIN.
* **Roster is enforced on the server** for reader scans and manual marks. A student cannot scan a class they are
  not enrolled in.
* **Deactivated students cannot scan**, even if their fingerprint is still on the sensor.
* **Resetting a fingerprint** removes the mapping at once and queues a wipe: the reader deletes the slot from the
  sensor at its next heartbeat. If the slot is given to someone new first, the wipe is cancelled.
* **Audit log** records administrative edits, deactivations, PIN and fingerprint resets, key rotation, manual
  attendance, excused absences and device enrolments.
* **Use HTTPS in production.** Device keys and PINs travel over the network. `https://` works from the firmware:
  by default the connection is encrypted but the certificate is **not verified**. To verify it, define
  `SERVER_ROOT_CA` in `config.h` (see the comment there).
* Keep `.env` and `*.db` out of Git (`.gitignore` already does). Back up `attendance.db` before upgrading.

---

## 10. API reference

Base path `/api`. Web app calls use `Authorization: Bearer <jwt>`, device calls use `x-device-key: <key>`.
Errors are JSON `{ "error": "..." }`. Device endpoints also include `"ok": false, "message": "..."` so the OLED can
show the text.

### Authentication

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/auth/login` | `{identifier or email or name, password}` | staff, returns `{token, user}` |
| POST | `/auth/student/register` | `{full_name, programme, year_of_study, index_number, password}` | claims a record staff already added if the name matches |
| POST | `/auth/student/login` | `{index_number, password}` | |
| GET/POST | `/staff/onboarding`, `/student/onboarding` | | one-time first-login setup |

### Students and PINs

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/student/me` | student | summary, courses, history, `enrolled_courses`, `device` status |
| POST | `/student/pin` | student | `{pin, current_password}` |
| POST | `/students/:id/pin` | admin | `{pin}`, also clears a lock |
| DELETE | `/students/:id/fingerprint` | admin | removes mapping, queues sensor wipe |
| GET/POST | `/students`, `/students/bulk` | staff | list shows `fingerprint_slot`, `has_pin` |
| PATCH/DELETE | `/students/:id` | admin | edit / deactivate |
| POST | `/students/:id/password` | admin | reset account password |

### Staff, courses, devices, sessions

| Method | Path | Notes |
|---|---|---|
| GET/POST | `/lecturers` | admin; PATCH/DELETE `/lecturers/:id`, POST `/lecturers/:id/password` |
| GET/POST | `/courses` | `keypad_code` optional (1 to 8 digits); list returns the effective `keypad_code` |
| PATCH/DELETE | `/courses/:id` | admin |
| GET/POST | `/courses/:id/students` | enrol by `{index_numbers:[...]}` |
| GET/POST | `/devices` | POST admin, returns `api_key` once; list adds `serving_course` |
| PATCH/DELETE | `/devices/:id` | admin |
| POST | `/devices/:id/rotate-key` | admin, returns the new key once |
| POST | `/admin/firmware-config` | admin; `{api_key, server_url, wifi_ssid?, wifi_password?}` returns a ready `config.h` |
| POST | `/sessions` | `{course_id, device_id, start_time, end_time, early_minutes, late_after_minutes, topic, is_joint, joint_course_ids}` (UTC ISO-8601) |
| GET | `/sessions`, `/sessions/:id` | session includes `device_name`, `keypad_code` |
| POST | `/sessions/:id/close` | later scans are rejected |
| GET | `/sessions/:id/attendance`, `/sessions/:id/report[?format=csv]` | report includes absentees |
| POST | `/sessions/:id/attendance` | manual mark `{index_number}` |
| POST | `/sessions/:id/attendance/excuse` | `{index_number, reason, supporting_document?}` |
| GET | `/admin/overview`, `/admin/audit` | admin |

### Reader (ESP32) endpoints

| Method | Path | Body | Reply |
|---|---|---|---|
| GET | `/device/session/active` | | heartbeat: `{server_time, server_epoch, session, delete_slots:[...]}` |
| POST | `/device/sync/ack` | `{slots:[3,7]}` | confirms sensor slots were wiped |
| POST | `/device/course` | `{course_code}` | `{ok, course_name, session_id}` or `{ok:false, reason, message}` |
| POST | `/device/enroll/start` | `{index_number, reference_number}` (PIN) | `{ok, fingerprint_id, name}` reserves a slot |
| POST | `/device/enroll/confirm` | `{index_number, fingerprint_id}` | `{ok}`; only valid after `start` (5 minute window) |
| POST | `/device/attendance` | `{course_code, fingerprint_id}` or `{course_code, index_number, reference_number}` | `{ok, already, status, status_label, name, message}` |

The same `/device/attendance` endpoint also accepts the generic format
`{method:"fingerprint", slot_id}` / `{method:"keypad", index_number}` with optional `scanned_at`, `session_id`.
Other generic endpoints: `GET /device/next-slot`, `POST /device/enroll`, `GET /device/fingerprints`,
`POST /device/attendance/batch` (offline queue flush, up to 500 records).

Status codes: `201` recorded, `200` duplicate, `404` no matching class, `403` wrong PIN, `422` rejected,
`423` PIN locked, `409` enrolment conflict, `507` sensor full. Reasons: `no_session`, `code_mismatch`,
`unknown_student`, `not_enrolled`, `before_window`, `session_ended`, `wrong_pin`, `no_pin`, `pin_locked`,
`already_enrolled`, `sensor_full`, `enrol_expired`, `not_registered`.

---

## 11. Database

SQLite file `attendance.db` (set `DB_PATH` to move it). `schema.sql` creates the tables and `server.js` applies
additive upgrades on start, so an existing database keeps its data.

| Table | Purpose |
|---|---|
| `lecturers` | staff accounts (`role` lecturer or admin), department, office, `active` |
| `students` | index number, name, programme, class, password hash, **`pin_hash`, `pin_failed_count`, `pin_locked_until`** |
| `courses` | code, title, lecturer, **`keypad_code`** |
| `course_students` | roster |
| `devices` | readers, key hash, `last_seen_at` |
| `fingerprints` | student to sensor slot (one per student, slot unique) |
| `fingerprint_deletions` | slots queued to be wiped from the sensor |
| `sessions`, `session_courses` | class meetings and the courses each includes |
| `attendance` | one scan per student per session (method fingerprint, keypad or manual) |
| `attendance_overrides` | excused absences with reason and who recorded them |
| `audit_log` | administrative history |

---

## 12. Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | server port |
| `JWT_SECRET` | random each start | **set this**, otherwise everyone is signed out on restart |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | `admin@umat.local`, `changeme123` | first admin, only used when the database is empty |
| `DB_PATH` | `./attendance.db` | database file |
| `OPEN_BEFORE_MIN` | 30 | minutes before start that scans are accepted |
| `MAX_FINGERPRINT_SLOTS` | 127 | sensor capacity |
| `PIN_MAX_FAILS`, `PIN_LOCK_MIN` | 5, 15 | PIN lockout |

Firmware settings are in `firmware/esp32_firmware/config.h`: Wi-Fi, `SERVER_BASE`, `DEVICE_KEY`, pins,
`MAX_FINGER_ATTEMPTS` (3), `FINGER_WAIT_MS`, `INPUT_TIMEOUT_MS`, `HTTP_TIMEOUT_MS`, `HEARTBEAT_MS` (30 s).

---

## 13. Putting it online

GitHub Pages cannot run the server. Push the code to GitHub and run it on a Node host. The one link then serves
the web app and the API. `render.yaml` (Render Blueprint) and `Dockerfile` (Fly.io, Railway and similar) are
included, and **`GITHUB-DEPLOY.md`** has the step-by-step instructions, including a free demo option and
GitHub Codespaces for temporary demos. Persistent storage matters because the database is a file: mount a disk or
volume and point `DB_PATH` at it.

After deploying, generate a new `config.h` from the hosted web app (it fills in the hosted address) and re-flash
the reader. Hosted servers use `https://`, see section 9 for certificate checking.

---

## 14. Testing

```bash
npm test
```

Runs an end-to-end suite against a temporary database (about 45 checks): login and onboarding for all roles,
rosters, sessions and joint classes, status rules, reports, excused absences, administrative edits, and the
reader flows: keypad course codes, PIN rules and lockout, enrolment with slot reservation, fingerprint and
fallback attendance, sensor-wipe queue, key rotation and `config.h` generation.

---

## 15. Troubleshooting

**First hardware run checklist**

1. Serial Monitor shows `Sensor OK`? If not, check TX/RX are crossed and the sensor has 3.3 V.
2. OLED blank? Check the 7 wires, especially DC (GPIO 19), CS (GPIO 5), RES (GPIO 4).
3. Home footer says `No WiFi - reconnecting`? Wrong SSID or password in `config.h`, or a 5 GHz-only network (ESP32 needs 2.4 GHz).
4. Footer says `Server unreachable`? Wrong `SERVER_BASE`, different Wi-Fi from the computer, server not running, or the firewall is blocking port 3000. Test `http://<LAN IP>:3000/api/health` from a phone on the same Wi-Fi.
5. Devices page shows **Offline**? The reader checks in every 30 s, wait a minute. A wrong key shows `Unknown device key` on the screen.
6. Keypad types wrong characters? Rows and columns swapped in `config.h`.

**Other problems**

| Problem | Fix |
|---|---|
| Board will not boot or upload with the keypad connected | GPIO 12 is a strapping pin and must be low at boot. Disconnect keypad row 2 while uploading, or move it to another free pin in `KP_ROW_PINS`. |
| Sketch fails with `JsonDocument` errors | You have ArduinoJson 6. Install version 7. |
| "No active class" though a class is running | The session must use **this reader**, still be open, and the code typed must match the course's keypad code shown on the session page. |
| "Not in this course" | The student is not on that course's roster (Courses > Enrol students). |
| "Set PIN in web app" | The student has not set a PIN yet (dashboard, or administrator uses Students > Set PIN). |
| "Already enrolled" | Administrator: Students > Reset fingerprint, the reader wipes the slot within about 30 s, then enrol again. |
| "Sensor memory full" | The sensor holds 127 prints. Reset unused fingerprints or raise `MAX_FINGERPRINT_SLOTS` for a bigger sensor. |
| Everyone is signed out after restarting the server | Set `JWT_SECRET`. |
| `node:sqlite` error on start | Node is older than 22.13. Upgrade Node. |

---

## 16. Known limitations

* **No offline queue on the reader.** If Wi-Fi or the server is down, the reader cannot record attendance (the
  keypad fallback also needs the server). The server already has `/device/attendance/batch` for a future
  offline queue stored in flash, but the firmware does not use it yet.
* **One sensor.** Fingerprint slots are numbered globally, so the design assumes one fingerprint reader per
  enrolment population. Several readers would each need their own slot map.
* **Templates are not backed up.** Enrolled prints live only on the sensor. If the sensor is replaced, students
  must enrol again (the `template_b64` column exists but the firmware does not upload templates).
* **Email notifications** are only a saved preference. No email service is configured.
* Programme and department dropdowns are starter lists, not the official catalogue.
* Time on screen and in reports is the browser's local time, stored as UTC.

---

## 17. Project layout

```
UMaT_Smart_Attendance/
├── server.js                  Express API + SQLite + serves public/
├── schema.sql                 database tables
├── test.js                    end-to-end tests (npm test)
├── package.json
├── .env.example               configuration template
├── public/
│   ├── index.html             the whole web app (single page)
│   ├── umat-logo.jpg, campus.svg
├── firmware/
│   └── esp32_firmware/
│       ├── esp32_firmware.ino screens, keypad, fingerprint, networking
│       └── config.h           Wi-Fi, server, key, pins (generated for you by the Devices page)
├── design-previews/           screenshots and HTML mock-ups of the interface
├── render.yaml, Dockerfile    deployment
├── GITHUB-DEPLOY.md           GitHub + hosting guide
├── START-HERE.txt             short Windows quick start
└── INTERACTIVE-UPDATE.md      history of earlier interface updates
```

Campus background photo: "UMaT Campus 01.jpg" by Enock4seth, Wikimedia Commons, CC BY-SA 4.0
(<https://commons.wikimedia.org/wiki/File:UMaT_Campus_01.jpg>). The bundled `campus.svg` is an illustration used offline.

## Phone check-in
QR + location + face check-in with SMS backup: see [PHONE-CHECKIN.md](PHONE-CHECKIN.md).
