PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS lecturers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'lecturer' CHECK (role IN ('lecturer','admin')),
  onboarding_complete INTEGER NOT NULL DEFAULT 0,
  department    TEXT,
  office        TEXT,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS students (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  index_number TEXT NOT NULL UNIQUE,
  full_name    TEXT NOT NULL,
  programme    TEXT,
  class_name   TEXT,
  class_group  TEXT NOT NULL DEFAULT 'A' CHECK (class_group IN ('A','B','C','D')),
  password_hash TEXT,           -- set when the student registers
  onboarding_complete INTEGER NOT NULL DEFAULT 0,
  year_of_study TEXT,
  notification_preference TEXT NOT NULL DEFAULT 'in_app',
  pin_hash     TEXT,                       -- keypad PIN (bcrypt): enrolment on the device + fingerprint fallback
  pin_failed_count INTEGER NOT NULL DEFAULT 0,
  pin_locked_until TEXT,                   -- UTC ISO-8601; PIN refused until then
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS courses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  lecturer_id INTEGER REFERENCES lecturers(id),
  keypad_code TEXT,                        -- numeric code typed on the device; NULL = use the digits of `code` ("CE 252" -> 252)
  active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS course_students (
  course_id  INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  PRIMARY KEY (course_id, student_id)
);

CREATE TABLE IF NOT EXISTS devices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  venue        TEXT,
  api_key_hash TEXT NOT NULL UNIQUE,   -- sha256 of the device key
  last_seen_at TEXT,
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Maps a student to a fingerprint slot on the sensor. The template is stored
-- as a base64 backup so a sensor can be re-flashed or replaced.
CREATE TABLE IF NOT EXISTS fingerprints (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id  INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  slot_id     INTEGER NOT NULL UNIQUE,   -- sensor slot (1..N)
  template_b64 TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- A class meeting. Times are UTC ISO-8601.
--   scan <= start + early_minutes          -> early   (default 0 = before class starts)
--   scan <= start + late_after_minutes     -> on_time
--   scan <= end                            -> late
--   scan  > end or session closed          -> rejected
CREATE TABLE IF NOT EXISTS sessions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id          INTEGER NOT NULL REFERENCES courses(id),
  device_id          INTEGER REFERENCES devices(id),
  lecturer_id        INTEGER NOT NULL REFERENCES lecturers(id),
  topic              TEXT,
  start_time         TEXT NOT NULL,
  end_time           TEXT NOT NULL,
  early_minutes      INTEGER NOT NULL DEFAULT 0,
  late_after_minutes INTEGER NOT NULL DEFAULT 15,
  status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  is_joint           INTEGER NOT NULL DEFAULT 0,
  class_group        TEXT NOT NULL DEFAULT 'A' CHECK (class_group IN ('A','B','C','D','JOINT')),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS attendance (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  student_id  INTEGER NOT NULL REFERENCES students(id),
  scanned_at  TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('early','on_time','late')),
  method      TEXT NOT NULL CHECK (method IN ('fingerprint','keypad','manual','face')),
  device_id   INTEGER REFERENCES devices(id),
  UNIQUE (session_id, student_id)        -- one record per student per session
);

CREATE INDEX IF NOT EXISTS idx_attendance_session ON attendance(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_device    ON sessions(device_id, status);


-- Explicit course membership for each session. A normal session contains its
-- primary course only; joint sessions contain only the courses selected by staff.
CREATE TABLE IF NOT EXISTS session_courses (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  PRIMARY KEY (session_id, course_id)
);

-- Exact class groups permitted to attend each session (one or several).
CREATE TABLE IF NOT EXISTS session_class_groups (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  class_group TEXT NOT NULL CHECK (class_group IN ('A','B','C','D')),
  PRIMARY KEY (session_id, class_group)
);

-- Excused absences and corrections are overlays; original scan records remain intact.
CREATE TABLE IF NOT EXISTS attendance_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  student_id INTEGER NOT NULL REFERENCES students(id),
  status TEXT NOT NULL CHECK(status IN ('excused','absent')),
  reason TEXT NOT NULL,
  supporting_document TEXT,
  changed_by INTEGER NOT NULL REFERENCES lecturers(id),
  changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(session_id, student_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER REFERENCES lecturers(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Sensor slots the web app wants wiped. The device collects them on its next heartbeat,
-- deletes them from the fingerprint sensor, then acknowledges (/api/device/sync/ack).
CREATE TABLE IF NOT EXISTS fingerprint_deletions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  slot_id    INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  done_at    TEXT
);
