'use strict';
/**
 * Smart Attendance System - REST API
 * Node.js + Express + SQLite (built-in node:sqlite)
 *
 * Two kinds of clients:
 *   - Web app users (lecturers/admins)  -> "Authorization: Bearer <jwt>"
 *   - ESP32 devices                     -> "x-device-key: <device key>"
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { DatabaseSync } = require('node:sqlite'); // built into Node 22.5+, no native build needed
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createSms, normalisePhone } = require('./lib/sms');
const mountCheckin = require('./lib/checkin');

// ---------- config ----------
// Load ./.env if present (Node 22+). Variables already set in the environment win over the file.
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* no .env file: use the environment */ }
const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'attendance.db');
const OPEN_BEFORE_MIN = Number(process.env.OPEN_BEFORE_MIN) || 30; // scans accepted this long before start
const MAX_FINGERPRINT_SLOTS = Number(process.env.MAX_FINGERPRINT_SLOTS) || 127; // R307/AS608 sensors hold 127 templates (some 162)
const PIN_MAX_FAILS = Number(process.env.PIN_MAX_FAILS) || 5;   // wrong keypad PINs before a student's PIN is locked
const PIN_LOCK_MIN = Number(process.env.PIN_LOCK_MIN) || 15;    // minutes a PIN stays locked
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.JWT_SECRET) console.warn('[warn] JWT_SECRET not set - logins will reset on restart.');

// ---------- database ----------
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

/** Run fn inside a transaction (rolls back on error). */
function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
// Lecturer first-login setup fields (safe additive migration).
const lecturerCols = db.prepare('PRAGMA table_info(lecturers)').all().map((c) => c.name);
if (!lecturerCols.includes('onboarding_complete')) db.exec('ALTER TABLE lecturers ADD COLUMN onboarding_complete INTEGER NOT NULL DEFAULT 0');
if (!lecturerCols.includes('department')) db.exec('ALTER TABLE lecturers ADD COLUMN department TEXT');
if (!lecturerCols.includes('office')) db.exec('ALTER TABLE lecturers ADD COLUMN office TEXT');
// migrate older databases: student class + password for student sign-in
const colsOf = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
if (!colsOf('students').includes('class_name')) db.exec('ALTER TABLE students ADD COLUMN class_name TEXT');
if (!colsOf('students').includes('password_hash')) db.exec('ALTER TABLE students ADD COLUMN password_hash TEXT');
if (!colsOf('students').includes('onboarding_complete')) db.exec('ALTER TABLE students ADD COLUMN onboarding_complete INTEGER NOT NULL DEFAULT 0');
if (!colsOf('students').includes('year_of_study')) db.exec('ALTER TABLE students ADD COLUMN year_of_study TEXT');
if (!colsOf('students').includes('notification_preference')) db.exec("ALTER TABLE students ADD COLUMN notification_preference TEXT NOT NULL DEFAULT 'in_app'");
// Additive management and joint-class migrations for existing installations.
for (const [table, col, ddl] of [
  ['lecturers','active','INTEGER NOT NULL DEFAULT 1'], ['students','active','INTEGER NOT NULL DEFAULT 1'],
  ['courses','active','INTEGER NOT NULL DEFAULT 1'], ['devices','active','INTEGER NOT NULL DEFAULT 1'],
  ['sessions','is_joint','INTEGER NOT NULL DEFAULT 0'],
  ['students','class_group',"TEXT NOT NULL DEFAULT 'A'"],
  ['sessions','class_group',"TEXT NOT NULL DEFAULT 'A'"],
  // Firmware integration: numeric course code typed on the keypad, student keypad PIN + lockout
  ['courses','keypad_code','TEXT'], ['students','pin_hash','TEXT'],
  ['students','pin_failed_count','INTEGER NOT NULL DEFAULT 0'], ['students','pin_locked_until','TEXT']
]) if (!colsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
db.exec(`CREATE TABLE IF NOT EXISTS session_courses (session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, course_id INTEGER NOT NULL REFERENCES courses(id), PRIMARY KEY(session_id,course_id));
CREATE TABLE IF NOT EXISTS session_class_groups (session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, class_group TEXT NOT NULL CHECK(class_group IN ('A','B','C','D')), PRIMARY KEY(session_id,class_group));
CREATE TABLE IF NOT EXISTS attendance_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sessions(id), student_id INTEGER NOT NULL REFERENCES students(id), status TEXT NOT NULL CHECK(status IN ('excused','absent')), reason TEXT NOT NULL, supporting_document TEXT, changed_by INTEGER NOT NULL REFERENCES lecturers(id), changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE(session_id,student_id));
CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id INTEGER REFERENCES lecturers(id), action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id INTEGER, details TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE IF NOT EXISTS fingerprint_deletions (id INTEGER PRIMARY KEY AUTOINCREMENT, slot_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), done_at TEXT);
INSERT OR IGNORE INTO session_courses(session_id,course_id) SELECT id,course_id FROM sessions;
INSERT OR IGNORE INTO session_class_groups(session_id,class_group) SELECT id, class_group FROM sessions WHERE is_joint=0;
INSERT OR IGNORE INTO session_class_groups(session_id,class_group) SELECT id,'A' FROM sessions WHERE is_joint=1;
INSERT OR IGNORE INTO session_class_groups(session_id,class_group) SELECT id,'B' FROM sessions WHERE is_joint=1;
INSERT OR IGNORE INTO session_class_groups(session_id,class_group) SELECT id,'C' FROM sessions WHERE is_joint=1;
INSERT OR IGNORE INTO session_class_groups(session_id,class_group) SELECT id,'D' FROM sessions WHERE is_joint=1;`);
// Phone check-in migrations.
for (const [table, col, ddl] of [['students','phone','TEXT'], ['students','device_hash','TEXT'], ['lecturers','pending','INTEGER NOT NULL DEFAULT 0']])
  if (!colsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
// Older databases do not allow method 'face': rebuild the attendance table once, keeping every row.
if (!db.prepare("SELECT sql FROM sqlite_master WHERE name='attendance'").get().sql.includes("'face'")) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='attendance'").get().sql
    .replace("'manual')", "'manual','face')").replace(/CREATE TABLE\s+"?attendance"?/i, 'CREATE TABLE attendance_new');
  tx(() => db.exec(`${sql}; INSERT INTO attendance_new SELECT * FROM attendance; DROP TABLE attendance;
    ALTER TABLE attendance_new RENAME TO attendance; CREATE INDEX IF NOT EXISTS idx_attendance_session ON attendance(session_id);`));
}
const sms = createSms(db);
const audit = (actor, action, type, id, details={}) => db.prepare('INSERT INTO audit_log(actor_id,action,entity_type,entity_id,details) VALUES(?,?,?,?,?)').run(actor?.id||null,action,type,id,JSON.stringify(details));

// Seed a first admin so you can log in.
if (!db.prepare('SELECT 1 FROM lecturers LIMIT 1').get()) {
  const email = process.env.ADMIN_EMAIL || 'admin@umat.local';
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url'); // never a well-known default
  db.prepare('INSERT INTO lecturers (name,email,password_hash,role) VALUES (?,?,?,?)')
    .run('Administrator', email, bcrypt.hashSync(password, 10), 'admin');
  console.warn(`[seed] Admin created: ${email} / ${password}  (change this!)`);
}

// ---------- helpers ----------
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const nowIso = () => new Date().toISOString();
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });
const need = (cond, msg) => { if (!cond) throw httpError(400, msg); };
const parseTime = (v, name) => {
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw httpError(400, `${name} must be an ISO-8601 date-time`);
  return t;
};

/** Decide early / on_time / late, or reject. */
function computeStatus(session, tMs) {
  const start = Date.parse(session.start_time);
  const end = Date.parse(session.end_time);
  if (tMs < start - OPEN_BEFORE_MIN * 60000) return { ok: false, reason: 'before_window' };
  if (tMs > end) return { ok: false, reason: 'session_ended' };
  if (tMs <= start + session.early_minutes * 60000) return { ok: true, status: 'early' };
  if (tMs <= start + session.late_after_minutes * 60000) return { ok: true, status: 'on_time' };
  return { ok: true, status: 'late' };
}

/** Insert an attendance row (idempotent per student+session). */
function recordAttendance(session, student, tMs, method, deviceId) {
  const verdict = computeStatus(session, tMs);
  if (!verdict.ok) return { result: 'rejected', reason: verdict.reason };

  const existing = db.prepare('SELECT status, scanned_at FROM attendance WHERE session_id=? AND student_id=?')
    .get(session.id, student.id);
  if (existing) {
    return { result: 'duplicate', status: existing.status, scanned_at: existing.scanned_at };
  }
  const scannedAt = new Date(tMs).toISOString();
  db.prepare(`INSERT INTO attendance (session_id,student_id,scanned_at,status,method,device_id)
              VALUES (?,?,?,?,?,?)`)
    .run(session.id, student.id, scannedAt, verdict.status, method, deviceId ?? null);
  return { result: 'recorded', status: verdict.status, scanned_at: scannedAt };
}

const findStudentByIndex = (idx) =>
  db.prepare('SELECT id, index_number, full_name, class_group, phone FROM students WHERE index_number=? AND active=1').get(String(idx).trim());

// Deactivated students must not be able to scan, so the fingerprint lookup checks active=1.
const findStudentBySlot = (slot) =>
  db.prepare(`SELECT s.id, s.index_number, s.full_name FROM fingerprints f
              JOIN students s ON s.id=f.student_id WHERE f.slot_id=? AND s.active=1`).get(slot);

// ---------- ESP32 firmware helpers ----------
const digitsOf = (s) => String(s ?? '').replace(/\D/g, '');
/** The numeric code a student types on the keypad for a course: custom keypad_code, else the digits of the course code ("CE 252" -> "252"). */
const keypadCodeOf = (c) => (c.keypad_code && String(c.keypad_code).trim()) || digitsOf(c.code);

// Short messages for the 128x64 OLED (about 14 characters per line, two lines available).
const DEVICE_MSG = {
  bad_code: 'Enter a course code', no_session: 'No active class', code_mismatch: 'No class with that code',
  unknown_student: 'Not recognised', not_registered: 'Not registered', not_enrolled: 'Not in this course',
  session_ended: 'Class has ended', before_window: 'Class not open yet',
  no_pin: 'Set PIN in web app', wrong_pin: 'Wrong index or PIN', pin_locked: 'PIN locked. Wait',
  already_enrolled: 'Already enrolled', sensor_full: 'Sensor memory full', enrol_expired: 'Start enrol again'
};
const deviceFail = (reason, extra = {}) => ({ ok: false, reason, message: DEVICE_MSG[reason] || reason, ...extra });

/** PIN rules: 4-8 digits, not one repeated digit, not a plain run like 1234 / 4321. */
function validatePin(pin) {
  const p = String(pin ?? '');
  need(/^\d{4,8}$/.test(p), 'PIN must be 4 to 8 digits');
  need(!/^(\d)\1+$/.test(p), 'PIN cannot be one repeated digit');
  need(!('0123456789'.includes(p) || '9876543210'.includes(p)), 'PIN cannot be a simple run such as 1234');
  return p;
}

/** Verify a keypad PIN with lockout after PIN_MAX_FAILS wrong attempts. `student` must be a full students row. */
function checkPin(student, pin) {
  if (!student.pin_hash) return { ok: false, reason: 'no_pin' };
  if (student.pin_locked_until && Date.parse(student.pin_locked_until) > Date.now()) return { ok: false, reason: 'pin_locked' };
  if (bcrypt.compareSync(String(pin ?? ''), student.pin_hash)) {
    if (student.pin_failed_count || student.pin_locked_until) db.prepare('UPDATE students SET pin_failed_count=0, pin_locked_until=NULL WHERE id=?').run(student.id);
    return { ok: true };
  }
  const fails = (student.pin_failed_count || 0) + 1;
  if (fails >= PIN_MAX_FAILS) {
    db.prepare('UPDATE students SET pin_failed_count=0, pin_locked_until=? WHERE id=?').run(new Date(Date.now() + PIN_LOCK_MIN * 60000).toISOString(), student.id);
    audit(null, 'pin_locked', 'student', student.id, { minutes: PIN_LOCK_MIN });
    sms.send(student, 'pin_locked', `UMaT Attendance: your keypad PIN is locked for ${PIN_LOCK_MIN} minutes after wrong attempts. If this was not you, tell your lecturer.`);
    return { ok: false, reason: 'pin_locked' };
  }
  db.prepare('UPDATE students SET pin_failed_count=? WHERE id=?').run(fails, student.id);
  return { ok: false, reason: 'wrong_pin' };
}

const findStudentFull = (idx) => db.prepare('SELECT * FROM students WHERE index_number=? AND active=1').get(String(idx ?? '').trim());

/** The open session this device is serving right now whose course matches the code typed on the keypad. */
function deviceSessionForCode(device, code, tMs = Date.now()) {
  const typed = digitsOf(code);
  if (!typed) return { error: 'bad_code' };
  const rows = db.prepare(`SELECT * FROM sessions WHERE device_id=? AND status='open' AND start_time <= ? AND end_time >= ? ORDER BY start_time`)
    .all(device.id, new Date(tMs + OPEN_BEFORE_MIN * 60000).toISOString(), new Date(tMs).toISOString());
  if (!rows.length) return { error: 'no_session' };
  for (const session of rows) {
    const courses = db.prepare('SELECT c.* FROM session_courses sc JOIN courses c ON c.id=sc.course_id WHERE sc.session_id=?').all(session.id);
    const course = courses.find((c) => c.active && keypadCodeOf(c) === typed);
    if (course) return { session, course, courses };
  }
  return { error: 'code_mismatch' };
}

const studentInSession = (sessionId, studentId) =>
  !!db.prepare(`SELECT 1 FROM sessions se JOIN students st ON st.id=?
    JOIN session_courses sc ON sc.session_id=se.id
    JOIN course_students cs ON cs.course_id=sc.course_id AND cs.student_id=st.id
    JOIN session_class_groups sg ON sg.session_id=se.id AND sg.class_group=st.class_group
    WHERE se.id=? LIMIT 1`).get(studentId, sessionId);
const sessionGroups = (sessionId) => db.prepare('SELECT class_group FROM session_class_groups WHERE session_id=? ORDER BY class_group').all(sessionId).map(x=>x.class_group);

// Sensor slots promised to a student between enroll/start and enroll/confirm (in memory, expires after 5 minutes).
const pendingEnrol = new Map(); // student_id -> { slot, deviceId, expires }
function livePending() {
  for (const [k, v] of pendingEnrol) if (v.expires < Date.now()) pendingEnrol.delete(k);
  return pendingEnrol;
}
function allocateSlot(studentId) {
  const used = new Set(db.prepare('SELECT slot_id FROM fingerprints').all().map((r) => r.slot_id));
  for (const [sid, v] of livePending()) if (sid !== studentId) used.add(v.slot);
  for (let slot = 1; slot <= MAX_FINGERPRINT_SLOTS; slot++) if (!used.has(slot)) return slot;
  return null;
}

// ---------- auth middleware ----------
function userAuth(req, _res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw httpError(401, 'Missing bearer token');
  try {
    req.user = jwt.verify(h.slice(7), JWT_SECRET);
  } catch {
    throw httpError(401, 'Invalid or expired token');
  }
  if (req.user.role === 'student') throw httpError(403, 'Staff only');
  const active = db.prepare('SELECT active,role FROM lecturers WHERE id=?').get(req.user.id);
  if (!active || !active.active) throw httpError(401, 'This staff account is inactive');
  if (active.role !== req.user.role) throw httpError(401, 'Your account permissions changed. Sign in again.');
  next();
}
function studentAuth(req, _res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw httpError(401, 'Missing bearer token');
  try { req.user = jwt.verify(h.slice(7), JWT_SECRET); } catch { throw httpError(401, 'Invalid or expired token'); }
  if (req.user.role !== 'student') throw httpError(403, 'Students only');
  const active = db.prepare('SELECT active FROM students WHERE id=?').get(req.user.id);
  if (!active || !active.active) throw httpError(401, 'This student account is inactive');
  next();
}
const adminOnly = (req, _res, next) => {
  if (req.user.role !== 'admin') throw httpError(403, 'Admin only');
  next();
};
function deviceAuth(req, _res, next) {
  const key = req.headers['x-device-key'];
  if (!key) throw httpError(401, 'Missing x-device-key');
  const device = db.prepare('SELECT id, name, venue FROM devices WHERE api_key_hash=? AND active=1').get(sha256(String(key)));
  if (!device) throw httpError(401, 'Unknown device key');
  db.prepare('UPDATE devices SET last_seen_at=? WHERE id=?').run(nowIso(), device.id);
  req.device = device;
  next();
}

// ---------- app ----------
const app = express();
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY)); // set 1 behind Render/Fly/nginx
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(self), geolocation=(self)' });
  next();
});
if (process.env.CORS_ORIGIN) app.use(cors({ origin: process.env.CORS_ORIGIN.split(',') })); // same-origin only by default
app.use(express.json({ limit: '1mb' }));
// Slow down password guessing: 10 failures per account per address in 15 minutes.
const loginFails = new Map();
app.use(['/api/auth/login', '/api/auth/student/login'], (req, res, next) => {
  const b = req.body || {}, k = `${req.ip}|${String(b.identifier || b.name || b.email || b.index_number || '').trim().toLowerCase()}`;
  const hit = loginFails.get(k);
  if (hit && hit.until > Date.now() && hit.n >= 10) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
  res.on('finish', () => {
    if (res.statusCode === 401) { const c = hit && hit.until > Date.now() ? hit : { n: 0, until: Date.now() + 900000 }; c.n++; loginFails.set(k, c); if (loginFails.size > 5000) loginFails.clear(); }
    else if (res.statusCode === 200) loginFails.delete(k);
  });
  next();
});
app.use(express.static(path.join(__dirname, 'public'))); // web app

app.get('/api/health', (_req, res) => res.json({ ok: true, server_time: nowIso() }));

app.get('/api/admin/overview', userAuth, adminOnly, (_req, res) => {
  const students = db.prepare('SELECT COUNT(*) AS n FROM students WHERE active=1').get().n;
  const lecturers = db.prepare("SELECT COUNT(*) AS n FROM lecturers WHERE role='lecturer' AND active=1").get().n;
  const courses = db.prepare('SELECT COUNT(*) AS n FROM courses WHERE active=1').get().n;
  const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
  const sessionsToday = db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE date(start_time)=date('now')").get().n;
  const devicesOnline = db.prepare("SELECT COUNT(*) AS n FROM devices WHERE active=1 AND last_seen_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes')").get().n;
  const attended = db.prepare('SELECT COUNT(*) AS n FROM attendance').get().n;
  const expected = db.prepare('SELECT COALESCE(SUM((SELECT COUNT(*) FROM course_students cs WHERE cs.course_id=se.course_id)),0) AS n FROM sessions se').get().n;
  res.json({ students, lecturers, courses, sessions, sessions_today: sessionsToday, devices_online: devicesOnline, attendance_rate: expected ? Math.round(attended / expected * 100) : 0, attendance_records: attended });
});

// ===== Auth =====
app.post('/api/auth/login', (req, res) => {
  // staff sign in with their name (or email) and the password the admin gave them
  const { email, name, identifier, password } = req.body || {};
  const id = String(identifier || name || email || '').toLowerCase().trim();
  need(id && password, 'name and password required');
  const u = db.prepare('SELECT * FROM lecturers WHERE (active=1 OR pending=1) AND (lower(name)=? OR lower(email)=?)').all(id, id)
    .find((x) => bcrypt.compareSync(password, x.password_hash));
  if (!u) throw httpError(401, 'Wrong name or password');
  if (u.pending) throw httpError(403, 'Your account is waiting for administrator approval.');
  const token = jwt.sign({ id: u.id, role: u.role, name: u.name }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, user: { id: u.id, name: u.name, email: u.email, role: u.role, onboarding_complete: !!u.onboarding_complete } });
});

// Lecturers may request an account, but it has no access until an administrator approves it.
app.post('/api/auth/lecturer/register', (req,res) => {
  const { name, email, password } = req.body || {};
  need(name && email && password, 'name, email and password required');
  need(String(password).length >= 8, 'password must be at least 8 characters');
  db.prepare("INSERT INTO lecturers (name,email,password_hash,role,active,pending) VALUES (?,?,?,'lecturer',0,1)")
    .run(String(name).trim(),String(email).trim().toLowerCase(),bcrypt.hashSync(password,10));
  res.status(202).json({ pending: true, message: 'Request sent. An administrator must approve your account before you can sign in.' });
});
app.post('/api/lecturers/:id/approve', userAuth, adminOnly, (req, res) => {
  const r = db.prepare('UPDATE lecturers SET active=1, pending=0 WHERE id=? AND pending=1').run(req.params.id);
  if (!r.changes) throw httpError(404, 'No pending request');
  audit(req.user, 'approve', 'lecturer', Number(req.params.id));
  res.json({ approved: true });
});

// ===== Lecturers (admin) =====
app.post('/api/lecturers', userAuth, adminOnly, (req, res) => {
  const { name, password, role = 'lecturer' } = req.body || {};
  need(name && password, 'name and password required');
  const email = req.body.email || String(name).toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '') + '@umat.local';
  need(!db.prepare('SELECT 1 FROM lecturers WHERE lower(name)=lower(?)').get(name), 'A staff member with that name already exists');
  need(['lecturer', 'admin'].includes(role), 'role must be lecturer or admin');
  need(String(password).length >= 8, 'password must be at least 8 characters');
  const r = db.prepare('INSERT INTO lecturers (name,email,password_hash,role) VALUES (?,?,?,?)')
    .run(name, String(email).toLowerCase().trim(), bcrypt.hashSync(password, 10), role);
  res.status(201).json({ id: r.lastInsertRowid, name, email, role });
});
app.get('/api/lecturers', userAuth, adminOnly, (_req, res) => {
  res.json(db.prepare('SELECT id,name,email,role,department,office,active,pending FROM lecturers WHERE active=1 OR pending=1 ORDER BY pending DESC, name').all());
});

// ===== Lecturer first-login onboarding =====
app.get('/api/lecturer/onboarding', userAuth, (req, res) => {
  if (req.user.role !== 'lecturer') throw httpError(403, 'Lecturers only');
  const row = db.prepare('SELECT onboarding_complete, department, office FROM lecturers WHERE id=?').get(req.user.id);
  if (!row) throw httpError(404, 'Lecturer not found');
  res.json({ complete: !!row.onboarding_complete, department: row.department || '', office: row.office || '' });
});
app.post('/api/lecturer/onboarding', userAuth, (req, res) => {
  if (req.user.role !== 'lecturer') throw httpError(403, 'Lecturers only');
  const department = String(req.body?.department || '').trim();
  const office = String(req.body?.office || '').trim();
  need(department, 'Please select or enter your department');
  db.prepare('UPDATE lecturers SET department=?, office=?, onboarding_complete=1 WHERE id=?').run(department, office || null, req.user.id);
  res.json({ complete: true, department, office });
});

// Shared first-login setup for staff accounts (lecturers and administrators).
app.get('/api/staff/onboarding', userAuth, (req, res) => {
  const row = db.prepare('SELECT onboarding_complete, department, office FROM lecturers WHERE id=?').get(req.user.id);
  if (!row) throw httpError(404, 'Staff account not found');
  res.json({ complete: !!row.onboarding_complete, department: row.department || '', office: row.office || '', role: req.user.role });
});
app.post('/api/staff/onboarding', userAuth, (req, res) => {
  const department = String(req.body?.department || '').trim();
  const office = String(req.body?.office || '').trim();
  need(department, 'Please select your department or administrative unit');
  db.prepare('UPDATE lecturers SET department=?, office=?, onboarding_complete=1 WHERE id=?').run(department, office || null, req.user.id);
  res.json({ complete: true, department, office, role: req.user.role });
});

// Student first-login setup.
app.get('/api/student/onboarding', studentAuth, (req, res) => {
  const row = db.prepare('SELECT onboarding_complete, programme, year_of_study, notification_preference FROM students WHERE id=?').get(req.user.id);
  if (!row) throw httpError(404, 'Student not found');
  res.json({ complete: !!row.onboarding_complete, programme: row.programme || '', year_of_study: row.year_of_study || '', notification_preference: row.notification_preference || 'in_app' });
});
app.post('/api/student/onboarding', studentAuth, (req, res) => {
  const programme = String(req.body?.programme || '').trim();
  const year = String(req.body?.year_of_study || '').trim();
  const notifications = String(req.body?.notification_preference || 'in_app');
  need(programme, 'Please select your programme');
  need(['100','200','300','400','500','600','postgraduate','other'].includes(year), 'Please select your year of study');
  need(['in_app','email','none'].includes(notifications), 'Invalid notification preference');
  const className = `${programme} · ${year === 'postgraduate' ? 'Postgraduate' : year === 'other' ? 'Other' : 'Level ' + year}`;
  db.prepare('UPDATE students SET programme=?, year_of_study=?, class_name=?, notification_preference=?, onboarding_complete=1 WHERE id=?').run(programme, year, className, notifications, req.user.id);
  res.json({ complete: true, programme, year_of_study: year, notification_preference: notifications, class_name: className });
});

// ===== Student accounts =====
const studentUser = (s) => ({ id: s.id, name: s.full_name, index_number: s.index_number, class_name: s.class_name, class_group: s.class_group, programme: s.programme, onboarding_complete: !!s.onboarding_complete, role: 'student' });
const studentToken = (s) => jwt.sign({ id: s.id, role: 'student', name: s.full_name }, JWT_SECRET, { expiresIn: '12h' });
// Students register with name, class, index number and a password.
// If staff already added the index number, the student claims that record (names must match).
const regCodes = new Map(); // index -> { code, expires, tries }
app.post('/api/auth/student/register', (req, res) => {
  const { full_name, class_name, class_group, programme, year_of_study, index_number, password } = req.body || {};
  const group = String(class_group || '').toUpperCase();
  need(['A','B','C','D'].includes(group), 'Choose class group A, B, C or D');
  const chosenProgramme = String(programme || '').trim();
  const chosenYear = String(year_of_study || '').trim();
  const resolvedClass = class_name || (chosenProgramme && chosenYear ? `${chosenProgramme} · ${chosenYear==='postgraduate'?'Postgraduate':chosenYear==='other'?'Other':'Level '+chosenYear}` : '');
  need(full_name && resolvedClass && index_number && password, 'full name, programme, year of study, index number and password required');
  need(String(password).length >= 6, 'password must be at least 6 characters');
  const ix = String(index_number).trim(), nm = String(full_name).trim().replace(/\s+/g, ' '), hash = bcrypt.hashSync(password, 10);
  const ex = db.prepare('SELECT * FROM students WHERE index_number=?').get(ix);
  const phone = req.body.phone ? normalisePhone(req.body.phone) : null;
  need(!req.body.phone || phone, 'Enter a valid phone number, e.g. 024 123 4567');
  let id;
  if (ex) {
    if (ex.password_hash) throw httpError(409, 'This index number is already registered. Sign in instead.');
    if (ex.full_name.trim().toLowerCase() !== nm.toLowerCase()) throw httpError(400, 'Name does not match the one on record for this index number');
    // If staff already stored a phone number, prove you hold that phone before claiming the record.
    if (ex.phone) {
      const c = regCodes.get(ix);
      if (req.body.code && c && c.expires > Date.now() && c.tries < 5 && c.code === String(req.body.code).trim()) regCodes.delete(ix);
      else {
        if (req.body.code) { if (c) c.tries++; throw httpError(400, 'Wrong or expired SMS code'); }
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        regCodes.set(ix, { code, expires: Date.now() + 10 * 60000, tries: 0 });
        const sent = sms.send(ex, 'register', `UMaT Attendance: your registration code is ${code}. Valid 10 minutes.`, 10 * 60000);
        need(sent.queued, 'Could not send a code right now. Ask your lecturer for help.');
        return res.status(202).json({ needs_code: true, message: `Enter the code sent to the number ending ${ex.phone.slice(-4)}.` });
      }
    }
    db.prepare('UPDATE students SET password_hash=?, class_name=?, class_group=?, programme=COALESCE(?,programme), year_of_study=COALESCE(?,year_of_study) WHERE id=?').run(hash, resolvedClass, group, chosenProgramme || null, chosenYear || null, ex.id); id = ex.id;
  } else {
    id = db.prepare('INSERT INTO students (index_number,full_name,class_name,class_group,password_hash,programme,year_of_study) VALUES (?,?,?,?,?,?,?)').run(ix, nm, resolvedClass, group, hash, chosenProgramme || null, chosenYear || null).lastInsertRowid;
  }
  if (phone && !ex?.phone) db.prepare('UPDATE students SET phone=? WHERE id=?').run(phone, id);
  const s = db.prepare('SELECT id,index_number,full_name,class_name,class_group,programme,year_of_study,onboarding_complete FROM students WHERE id=?').get(id);
  res.status(201).json({ token: studentToken(s), user: studentUser(s) });
});
app.post('/api/auth/student/login', (req, res) => {
  const { index_number, password } = req.body || {};
  need(index_number && password, 'index number and password required');
  const s = db.prepare('SELECT * FROM students WHERE index_number=?').get(String(index_number).trim());
  if (!s || !s.active || !s.password_hash || !bcrypt.compareSync(password, s.password_hash)) throw httpError(401, 'Wrong index number or password');
  res.json({ token: studentToken(s), user: studentUser(s) });
});
app.post('/api/students/:id/password', userAuth, adminOnly, (req, res) => {
  const { password } = req.body || {};
  need(password && String(password).length >= 6, 'password must be at least 6 characters');
  const r = db.prepare('UPDATE students SET password_hash=? WHERE id=?').run(bcrypt.hashSync(password, 10), req.params.id);
  if (!r.changes) throw httpError(404, 'Student not found');
  res.json({ updated: true });
});
// A student's own attendance across the courses they are enrolled in.
app.get('/api/student/me', studentAuth, (req, res) => {
  const st = db.prepare('SELECT id,index_number,full_name,class_name,programme,year_of_study FROM students WHERE id=?').get(req.user.id);
  if (!st) throw httpError(404, 'Student not found');
  const now = Date.now();
  const rows = db.prepare(`SELECT se.id AS session_id, c.id AS course_id, c.code AS course_code, c.title AS course_title, c.keypad_code AS course_keypad_code, se.topic,
        se.start_time, se.end_time, se.status AS sstatus, COALESCE(o.status,a.status) AS status, a.scanned_at, a.method, o.reason AS adjustment_reason
      FROM sessions se JOIN courses c ON c.id=se.course_id JOIN students st2 ON st2.id=?
      LEFT JOIN attendance a ON a.session_id=se.id AND a.student_id=st2.id
      LEFT JOIN attendance_overrides o ON o.session_id=se.id AND o.student_id=st2.id
      WHERE EXISTS (SELECT 1 FROM session_courses sc JOIN course_students cs ON cs.course_id=sc.course_id WHERE sc.session_id=se.id AND cs.student_id=st2.id)
      ORDER BY se.start_time DESC LIMIT 300`).all(st.id).map((r) => {
    const ended = r.sstatus === 'closed' || Date.parse(r.end_time) < now;
    return { ...r, keypad_code: keypadCodeOf({ code: r.course_code, keypad_code: r.course_keypad_code }) || null, state: r.status || (ended ? 'absent' : Date.parse(r.start_time) > now ? 'upcoming' : 'pending') };
  });
  const fp = db.prepare('SELECT slot_id FROM fingerprints WHERE student_id=?').get(st.id);
  const pinRow = db.prepare('SELECT pin_hash, pin_locked_until FROM students WHERE id=?').get(st.id);
  // Every active course the student is enrolled in, with the code they type on the reader (works even before a first session has finished).
  const enrolledCourses = db.prepare(`SELECT c.code, c.title, c.keypad_code FROM course_students cs JOIN courses c ON c.id=cs.course_id
      WHERE cs.student_id=? AND c.active=1 ORDER BY c.code`).all(st.id).map((c) => ({ code: c.code, title: c.title, keypad_code: keypadCodeOf(c) || null }));
  const done = rows.filter((r) => ['early', 'on_time', 'late', 'absent', 'excused'].includes(r.state));
  const n = (k) => done.filter((r) => r.state === k).length;
  const counted = done.filter(r => r.state !== 'excused');
  const present = counted.length - n('absent');
  const courses = {};
  counted.forEach((r) => { const c = courses[r.course_id] ||= { code: r.course_code, title: r.course_title, keypad_code: keypadCodeOf({ code: r.course_code, keypad_code: r.course_keypad_code }) || null, total: 0, present: 0 }; c.total++; if (r.state !== 'absent') c.present++; });
  res.json({ student: st, enrolled_courses: enrolledCourses,
    device: { fingerprint_enrolled: !!fp, fingerprint_slot: fp ? fp.slot_id : null, has_pin: !!pinRow.pin_hash, pin_locked: !!(pinRow.pin_locked_until && Date.parse(pinRow.pin_locked_until) > Date.now()) },
    summary: { total: counted.length, present, early: n('early'), on_time: n('on_time'), late: n('late'), absent: n('absent'), excused: n('excused'), pct: counted.length ? Math.round(present / counted.length * 100) : null },
    courses: Object.values(courses), live: rows.filter((r) => r.state === 'pending'),
    upcoming: rows.filter((r) => r.state === 'upcoming').reverse().slice(0, 5), history: done.slice(0, 100) });
});
// A student sets or changes their own keypad PIN. The account password is required so a borrowed phone cannot change it.
app.post('/api/student/pin', studentAuth, (req, res) => {
  const { pin, current_password } = req.body || {};
  const me = db.prepare('SELECT id,password_hash FROM students WHERE id=?').get(req.user.id);
  if (!me || !me.password_hash || !bcrypt.compareSync(String(current_password || ''), me.password_hash)) throw httpError(403, 'Your account password is incorrect');
  const p = validatePin(pin);
  db.prepare('UPDATE students SET pin_hash=?, pin_failed_count=0, pin_locked_until=NULL WHERE id=?').run(bcrypt.hashSync(p, 10), me.id);
  audit(null, 'set_pin', 'student', me.id, { by: 'student' });
  res.json({ updated: true });
});
app.post('/api/lecturers/:id/password', userAuth, adminOnly, (req, res) => {
  const { password } = req.body || {};
  need(password && String(password).length >= 8, 'password must be at least 8 characters');
  const r = db.prepare('UPDATE lecturers SET password_hash=? WHERE id=?').run(bcrypt.hashSync(password, 10), req.params.id);
  if (!r.changes) throw httpError(404, 'Staff member not found');
  res.json({ updated: true });
});
app.delete('/api/lecturers/:id', userAuth, adminOnly, (req, res) => {
  need(Number(req.params.id) !== req.user.id, 'You cannot remove your own account');
  const r=db.prepare("UPDATE lecturers SET active=0, pending=0 WHERE id=? AND (active=1 OR pending=1)").run(req.params.id); if(!r.changes) throw httpError(404,'Active staff member not found');
  audit(req.user,'deactivate','lecturer',Number(req.params.id)); res.json({ deactivated: true });
});

// ===== Administrative record management (soft-deactivation preserves history) =====
app.patch('/api/students/:id', userAuth, adminOnly, (req,res) => {
  const b=req.body||{}, old=db.prepare('SELECT * FROM students WHERE id=?').get(req.params.id); if(!old) throw httpError(404,'Student not found');
  const index=String(b.index_number??old.index_number).trim(), name=String(b.full_name??old.full_name).trim(); need(index&&name,'Index number and full name are required');
  if (b.phone) { const p = normalisePhone(b.phone); need(p, 'Invalid phone number'); db.prepare('UPDATE students SET phone=? WHERE id=?').run(p, old.id); }
  db.prepare('UPDATE students SET index_number=?,full_name=?,programme=?,class_name=?,year_of_study=? WHERE id=?').run(index,name,b.programme??old.programme,b.class_name??old.class_name,b.year_of_study??old.year_of_study,old.id);
  audit(req.user,'update','student',old.id,{index_number:index,full_name:name}); res.json({updated:true});
});
app.patch('/api/lecturers/:id', userAuth, adminOnly, (req,res) => {
  const b=req.body||{}, old=db.prepare('SELECT * FROM lecturers WHERE id=?').get(req.params.id); if(!old) throw httpError(404,'Staff member not found');
  const name=String(b.name??old.name).trim(), email=String(b.email??old.email).trim().toLowerCase(), role=b.role??old.role;
  need(name&&email,'Name and email are required'); need(['admin','lecturer'].includes(role),'Invalid staff role');
  db.prepare('UPDATE lecturers SET name=?,email=?,role=?,department=?,office=? WHERE id=?').run(name,email,role,b.department??old.department,b.office??old.office,old.id);
  audit(req.user,'update','lecturer',old.id,{name,email,role}); res.json({updated:true});
});
app.patch('/api/devices/:id', userAuth, adminOnly, (req,res) => {
  const b=req.body||{}, old=db.prepare('SELECT * FROM devices WHERE id=?').get(req.params.id); if(!old) throw httpError(404,'Device not found');
  const name=String(b.name??old.name).trim(); need(name,'Device name is required');
  db.prepare('UPDATE devices SET name=?,venue=? WHERE id=?').run(name,b.venue??old.venue,old.id);
  audit(req.user,'update','device',old.id,{name,venue:b.venue??old.venue}); res.json({updated:true});
});
app.delete('/api/devices/:id', userAuth, adminOnly, (req,res) => {
  const r=db.prepare('UPDATE devices SET active=0 WHERE id=? AND active=1').run(req.params.id); if(!r.changes) throw httpError(404,'Active device not found');
  audit(req.user,'deactivate','device',Number(req.params.id)); res.json({deactivated:true});
});
app.patch('/api/courses/:id', userAuth, adminOnly, (req,res) => {
  const b=req.body||{}, old=db.prepare('SELECT * FROM courses WHERE id=?').get(req.params.id); if(!old) throw httpError(404,'Course not found');
  const code=String(b.code??old.code).trim(), title=String(b.title??old.title).trim(), lecturer=b.lecturer_id===undefined?old.lecturer_id:(b.lecturer_id?Number(b.lecturer_id):null);
  const keypad=b.keypad_code===undefined?old.keypad_code:cleanKeypadCode(b.keypad_code);
  need(code&&title,'Course code and title are required'); if(lecturer!==null) need(db.prepare("SELECT 1 FROM lecturers WHERE id=? AND role='lecturer' AND active=1").get(lecturer),'Assigned lecturer is invalid');
  db.prepare('UPDATE courses SET code=?,title=?,lecturer_id=?,keypad_code=? WHERE id=?').run(code,title,lecturer,keypad,old.id);
  audit(req.user,'update','course',old.id,{code,title,lecturer_id:lecturer,keypad_code:keypad}); res.json({updated:true});
});
app.delete('/api/courses/:id', userAuth, adminOnly, (req,res) => {
  const r=db.prepare('UPDATE courses SET active=0 WHERE id=? AND active=1').run(req.params.id); if(!r.changes) throw httpError(404,'Active course not found');
  audit(req.user,'deactivate','course',Number(req.params.id)); res.json({deactivated:true});
});
app.get('/api/admin/audit', userAuth, adminOnly, (_req,res) => res.json(db.prepare(`SELECT a.*,l.name AS actor_name FROM audit_log a LEFT JOIN lecturers l ON l.id=a.actor_id ORDER BY a.id DESC LIMIT 250`).all()));

// Record an excused absence without converting it to a present scan. Requires a reason.
app.post('/api/sessions/:id/attendance/excuse', userAuth, (req,res) => {
  const s=loadSessionFor(req), b=req.body||{}, student=findStudentByIndex(b.index_number||'');
  if(!student) throw httpError(404,'Unknown index number');
  const enrolled=db.prepare(`SELECT 1 FROM session_courses sc JOIN course_students cs ON cs.course_id=sc.course_id WHERE sc.session_id=? AND cs.student_id=?`).get(s.id,student.id);
  if(!enrolled) throw httpError(403,'Student is not enrolled in any course included in this session');
  if(!sessionGroups(s.id).includes(student.class_group)) throw httpError(403,`Class ${student.class_group} is not included in this session`);
  const alreadyPresent=db.prepare('SELECT 1 FROM attendance WHERE session_id=? AND student_id=?').get(s.id,student.id);
  need(!alreadyPresent,'This student already has a recorded attendance scan; do not replace it with an excused absence');
  const reason=String(b.reason||'').trim(); need(reason.length>=8,'Provide a clear reason of at least 8 characters');
  db.prepare(`INSERT INTO attendance_overrides(session_id,student_id,status,reason,supporting_document,changed_by) VALUES(?,?,'excused',?,?,?)
    ON CONFLICT(session_id,student_id) DO UPDATE SET status='excused',reason=excluded.reason,supporting_document=excluded.supporting_document,changed_by=excluded.changed_by,changed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
    .run(s.id,student.id,reason,b.supporting_document||null,req.user.id);
  audit(req.user,'excuse_absence','attendance',student.id,{session_id:s.id,reason}); res.json({updated:true,status:'excused',student:student.full_name});
});

// ===== Devices (admin) =====
app.post('/api/devices', userAuth, adminOnly, (req, res) => {
  const { name, venue } = req.body || {};
  need(name, 'name required');
  const key = 'dev_' + crypto.randomBytes(24).toString('hex');
  const r = db.prepare('INSERT INTO devices (name,venue,api_key_hash) VALUES (?,?,?)')
    .run(name, venue || null, sha256(key));
  // The plain key is shown ONCE. Flash it into the ESP32 firmware config.
  res.status(201).json({ id: r.lastInsertRowid, name, venue, api_key: key });
});
app.get('/api/devices', userAuth, (_req, res) => {
  const now = Date.now();
  res.json(db.prepare(`SELECT d.id,d.name,d.venue,d.last_seen_at,d.active,
      (SELECT c.code FROM sessions se JOIN courses c ON c.id=se.course_id
        WHERE se.device_id=d.id AND se.status='open' AND se.start_time <= ? AND se.end_time >= ? ORDER BY se.start_time LIMIT 1) AS serving_course
    FROM devices d WHERE d.active=1 ORDER BY d.name`).all(new Date(now + OPEN_BEFORE_MIN * 60000).toISOString(), new Date(now).toISOString()));
});
// Lost the key? Issue a new one. The old key stops working immediately; the new key is shown once.
app.post('/api/devices/:id/rotate-key', userAuth, adminOnly, (req, res) => {
  const d = db.prepare('SELECT id,name,venue FROM devices WHERE id=? AND active=1').get(req.params.id);
  if (!d) throw httpError(404, 'Active device not found');
  const key = 'dev_' + crypto.randomBytes(24).toString('hex');
  db.prepare('UPDATE devices SET api_key_hash=? WHERE id=?').run(sha256(key), d.id);
  audit(req.user, 'rotate_key', 'device', d.id);
  res.json({ ...d, api_key: key });
});
// Build a ready-to-flash config.h from firmware/esp32_firmware/config.h with the device key, server address and Wi-Fi filled in.
// Nothing is stored: the key is only echoed back into the file text.
app.post('/api/admin/firmware-config', userAuth, adminOnly, (req, res) => {
  const b = req.body || {};
  need(/^dev_[0-9a-f]{48}$/.test(String(b.api_key || '')), 'A valid device key is required');
  const base = String(b.server_url || '').trim().replace(/\/+$/, '');
  need(/^https?:\/\/[^\s"\\]+$/.test(base), 'Server address must start with http:// or https://');
  const cstr = (v) => String(v ?? '').replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const file = path.join(__dirname, 'firmware', 'esp32_firmware', 'config.h');
  if (!fs.existsSync(file)) throw httpError(404, 'Firmware template not found on this server');
  let text = fs.readFileSync(file, 'utf8');
  const set = (name, value) => { text = text.replace(new RegExp(`^(#define\\s+${name}\\s+).*$`, 'm'), (_m, a) => `${a}"${cstr(value)}"`); };
  set('SERVER_BASE', base); set('DEVICE_KEY', b.api_key);
  if (b.wifi_ssid) set('WIFI_SSID', b.wifi_ssid);
  if (b.wifi_password) set('WIFI_PASSWORD', b.wifi_password);
  res.set('Content-Type', 'text/plain; charset=utf-8').set('Content-Disposition', 'attachment; filename="config.h"').send(text);
});

// ===== Students =====
app.post('/api/students', userAuth, (req, res) => {
  const { index_number, full_name, programme, class_name, class_group, year_of_study } = req.body || {};
  const group = String(class_group || '').toUpperCase(); need(['A','B','C','D'].includes(group), 'Choose class group A, B, C or D');
  need(index_number && full_name, 'index_number and full_name required');
  const r = db.prepare('INSERT INTO students (index_number,full_name,programme,class_name,class_group,year_of_study) VALUES (?,?,?,?,?,?)')
    .run(String(index_number).trim(), full_name, programme || null, class_name || null, group, year_of_study || null);
  if (req.body.phone) { const p = normalisePhone(req.body.phone); if (p) db.prepare('UPDATE students SET phone=? WHERE id=?').run(p, r.lastInsertRowid); }
  res.status(201).json({ id: r.lastInsertRowid, index_number: String(index_number).trim(), full_name, programme });
});
// Bulk import: accepts rows parsed from Excel by the lecturer/admin web interface.
app.post('/api/students/bulk', userAuth, (req, res) => {
  const list = req.body && req.body.students;
  need(Array.isArray(list) && list.length, 'students array required');
  need(list.length <= 2000, 'Import is limited to 2,000 students per file');
  // Only admins may overwrite existing records; lecturers can add new students.
  const isAdminUser = req.user.role === 'admin';
  const ins = db.prepare('INSERT INTO students (index_number,full_name,programme,class_name,class_group,year_of_study,phone) VALUES (?,?,?,?,?,?,?)');
  const upd = db.prepare(`UPDATE students SET full_name=?, programme=COALESCE(?,programme), class_name=COALESCE(?,class_name),
    class_group=COALESCE(?,class_group), year_of_study=COALESCE(?,year_of_study), phone=COALESCE(?,phone) WHERE id=?`);
  let imported = 0, skipped = 0;
  tx(() => list.forEach((s) => {
    need(s.index_number && s.full_name, 'each student needs index_number and full_name');
    const group = String(s.class_group || '').trim().toUpperCase();
    need(!group || ['A','B','C','D'].includes(group), `invalid class_group for ${s.index_number}; use A, B, C or D`);
    const ix = String(s.index_number).trim(), name = String(s.full_name).trim(), phone = s.phone ? normalisePhone(s.phone) : null;
    need(!s.phone || phone, `invalid phone number for ${ix}`);
    const old = db.prepare('SELECT id FROM students WHERE index_number=?').get(ix);
    if (!old) { ins.run(ix, name, s.programme || null, s.class_name || null, group || 'A', s.year_of_study || null, phone); imported++; }
    else if (isAdminUser) { upd.run(name, s.programme || null, s.class_name || null, group || null, s.year_of_study || null, phone, old.id); imported++; }
    else skipped++;
  }));
  res.status(201).json({ imported, skipped });
});
app.get('/api/students', userAuth, (req, res) => {
  const q = `%${(req.query.q || '').trim()}%`;
  res.json(db.prepare(`
    SELECT s.id, s.index_number, s.full_name, s.programme, s.class_name, s.class_group,
           f.slot_id AS fingerprint_slot, (f.id IS NOT NULL) AS enrolled, (s.pin_hash IS NOT NULL) AS has_pin,
           (s.phone IS NOT NULL) AS has_phone, (s.device_hash IS NOT NULL) AS phone_bound
    FROM students s LEFT JOIN fingerprints f ON f.student_id=s.id
    WHERE s.active=1 AND (s.index_number LIKE ? OR s.full_name LIKE ?)
    ORDER BY s.index_number LIMIT 500`).all(q, q));
});
// Keypad PIN: used on the classroom device to enrol a fingerprint and as the fingerprint fallback.
app.post('/api/students/:id/pin', userAuth, adminOnly, (req, res) => {
  const pin = validatePin((req.body || {}).pin);
  const r = db.prepare('UPDATE students SET pin_hash=?, pin_failed_count=0, pin_locked_until=NULL WHERE id=? AND active=1').run(bcrypt.hashSync(pin, 10), req.params.id);
  if (!r.changes) throw httpError(404, 'Student not found');
  audit(req.user, 'set_pin', 'student', Number(req.params.id));
  res.json({ updated: true });
});
// Remove a student's fingerprint (lost finger, wrong person enrolled). The sensor slot is queued for deletion
// and the device wipes it on its next heartbeat; the student can then enrol again at the device.
app.delete('/api/students/:id/fingerprint', userAuth, adminOnly, (req, res) => {
  const f = db.prepare('SELECT slot_id FROM fingerprints WHERE student_id=?').get(req.params.id);
  if (!f) throw httpError(404, 'This student has no fingerprint enrolled');
  tx(() => {
    db.prepare('DELETE FROM fingerprints WHERE student_id=?').run(req.params.id);
    db.prepare('INSERT INTO fingerprint_deletions (slot_id) VALUES (?)').run(f.slot_id);
  });
  audit(req.user, 'reset_fingerprint', 'student', Number(req.params.id), { slot_id: f.slot_id });
  res.json({ reset: true, slot_id: f.slot_id });
});
app.delete('/api/students/:id', userAuth, adminOnly, (req, res) => {
  const r = db.prepare('UPDATE students SET active=0 WHERE id=? AND active=1').run(req.params.id);
  if (!r.changes) throw httpError(404, 'Student not found');
  audit(req.user,'deactivate','student',Number(req.params.id)); res.json({ deactivated: true });
});

// ===== Courses & enrolment =====
const cleanKeypadCode = (v) => {
  const k = String(v ?? '').trim();
  if (!k) return null;
  need(/^\d{1,8}$/.test(k), 'Keypad code must be 1 to 8 digits');
  return k;
};
const withKeypad = (c) => ({ ...c, custom_keypad_code: c.keypad_code, keypad_code: keypadCodeOf(c) || null });
app.post('/api/courses', userAuth, (req, res) => {
  const { code, title, lecturer_id } = req.body || {};
  need(code && title, 'code and title required');
  const keypadCode = cleanKeypadCode(req.body.keypad_code);
  const owner = req.user.role === 'admin' ? (lecturer_id ? Number(lecturer_id) : null) : req.user.id;
  if(owner!==null) need(db.prepare("SELECT 1 FROM lecturers WHERE id=? AND role='lecturer' AND active=1").get(owner),'Assigned lecturer is invalid');
  const r = db.prepare('INSERT INTO courses (code,title,lecturer_id,keypad_code) VALUES (?,?,?,?)').run(code, title, owner, keypadCode);
  audit(req.user,'create','course',Number(r.lastInsertRowid),{code,title,lecturer_id:owner,keypad_code:keypadCode});
  res.status(201).json(withKeypad({ id: r.lastInsertRowid, code, title, lecturer_id: owner, keypad_code: keypadCode }));
});
app.get('/api/courses', userAuth, (req, res) => {
  const rows = req.user.role === 'admin'
    ? db.prepare('SELECT * FROM courses WHERE active=1 ORDER BY code').all()
    : db.prepare('SELECT * FROM courses WHERE lecturer_id=? AND active=1 ORDER BY code').all(req.user.id);
  res.json(rows.map(withKeypad));
});
// Enrol students by index number: { index_numbers: ["8123421", ...] }
app.post('/api/courses/:id/students', userAuth, (req, res) => {
  const course = db.prepare('SELECT * FROM courses WHERE id=?').get(req.params.id);
  if (!course) throw httpError(404, 'Course not found');
  if (req.user.role !== 'admin' && course.lecturer_id !== req.user.id) throw httpError(403, 'Not your course');
  const list = req.body && req.body.index_numbers;
  need(Array.isArray(list) && list.length, 'index_numbers array required');
  const missing = [];
  const ins = db.prepare('INSERT OR IGNORE INTO course_students (course_id,student_id) VALUES (?,?)');
  tx(() => list.forEach((idx) => {
    const s = db.prepare('SELECT id FROM students WHERE index_number=? AND active=1').get(String(idx).trim());
    if (!s) missing.push(idx); else ins.run(course.id, s.id);
  }));
  res.json({ enrolled: list.length - missing.length, unknown_index_numbers: missing });
});
app.get('/api/courses/:id/students', userAuth, (req, res) => {
  const course = db.prepare('SELECT lecturer_id FROM courses WHERE id=?').get(req.params.id);
  if (!course) throw httpError(404, 'Course not found');
  if (req.user.role !== 'admin' && course.lecturer_id !== req.user.id) throw httpError(403, 'Not your course');
  res.json(db.prepare(`SELECT s.id,s.index_number,s.full_name FROM course_students cs
                       JOIN students s ON s.id=cs.student_id WHERE cs.course_id=? AND s.active=1 ORDER BY s.index_number`)
    .all(req.params.id));
});

// ===== Sessions (lecturer) =====
function loadSessionFor(req) {
  const s = db.prepare(`SELECT se.*, c.code AS course_code, c.title AS course_title, c.lecturer_id AS course_lecturer, c.keypad_code AS course_keypad_code,
                               d.name AS device_name, d.venue AS device_venue
                        FROM sessions se JOIN courses c ON c.id=se.course_id LEFT JOIN devices d ON d.id=se.device_id WHERE se.id=?`).get(req.params.id);
  if (!s) throw httpError(404, 'Session not found');
  if (req.user.role !== 'admin' && s.lecturer_id !== req.user.id) throw httpError(403, 'Not your session');
  s.keypad_code = keypadCodeOf({ code: s.course_code, keypad_code: s.course_keypad_code }) || null;
  s.class_groups = sessionGroups(s.id);
  return s;
}

app.post('/api/sessions', userAuth, (req, res) => {
  const b = req.body || {};
  need(b.course_id && b.start_time && b.end_time, 'course_id, start_time, end_time required');
  const course = db.prepare('SELECT * FROM courses WHERE id=? AND active=1').get(b.course_id);
  if (!course) throw httpError(404, 'Course not found');
  if (req.user.role !== 'admin' && course.lecturer_id !== req.user.id) throw httpError(403, 'Not your course');

  const groups = [...new Set((Array.isArray(b.class_groups) ? b.class_groups : [b.class_group]).map(g=>String(g||'').toUpperCase()))];
  need(groups.length>0 && groups.every(g=>['A','B','C','D'].includes(g)), 'Choose one or more valid class groups (A, B, C or D)');
  const classGroup = groups[0];
  const start = parseTime(b.start_time, 'start_time');
  const end = parseTime(b.end_time, 'end_time');
  need(end > start, 'end_time must be after start_time');
  const early = b.early_minutes ?? 0;
  const lateAfter = b.late_after_minutes ?? 15;
  need(Number.isInteger(early) && Number.isInteger(lateAfter), 'early_minutes and late_after_minutes must be integers');
  need(early <= lateAfter, 'early_minutes must be <= late_after_minutes');

  if (b.device_id) {
    need(db.prepare('SELECT 1 FROM devices WHERE id=?').get(b.device_id), 'Unknown device_id');
    const clash = db.prepare(`SELECT id FROM sessions WHERE device_id=? AND status='open'
                              AND start_time < ? AND end_time > ?`)
      .get(b.device_id, new Date(end).toISOString(), new Date(start).toISOString());
    if (clash) throw httpError(409, `Device already has an overlapping open session (#${clash.id})`);
  }
  const jointIds = [...new Set([course.id, ...(Array.isArray(b.joint_course_ids) ? b.joint_course_ids.map(Number) : [])])];
  const allowed = jointIds.map(id => db.prepare('SELECT * FROM courses WHERE id=? AND active=1').get(id));
  need(allowed.every(Boolean), 'One or more joint courses are invalid or inactive');
  if (req.user.role !== 'admin') need(allowed.every(c => c.lecturer_id === req.user.id), 'You can only combine courses assigned to you');
  const r = db.prepare(`INSERT INTO sessions
      (course_id,device_id,lecturer_id,topic,start_time,end_time,early_minutes,late_after_minutes,is_joint,class_group)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(course.id, b.device_id || null, req.user.id, b.topic || null,
      new Date(start).toISOString(), new Date(end).toISOString(), early, lateAfter, groups.length>1 ? 1 : 0, classGroup);
  const addSessionCourse = db.prepare('INSERT INTO session_courses(session_id,course_id) VALUES(?,?)');
  tx(() => { jointIds.forEach(cid => addSessionCourse.run(r.lastInsertRowid,cid)); groups.forEach(g=>db.prepare('INSERT INTO session_class_groups(session_id,class_group) VALUES(?,?)').run(r.lastInsertRowid,g)); });
  audit(req.user,'create','session',Number(r.lastInsertRowid),{course_ids:jointIds,class_groups:groups,is_joint:groups.length>1});
  res.status(201).json(db.prepare('SELECT * FROM sessions WHERE id=?').get(r.lastInsertRowid));
});

app.get('/api/sessions', userAuth, (req, res) => {
  const sql = `SELECT se.*, c.code AS course_code,
                 (SELECT COUNT(*) FROM attendance a WHERE a.session_id=se.id) AS present_count
               FROM sessions se JOIN courses c ON c.id=se.course_id
               ${req.user.role === 'admin' ? '' : 'WHERE se.lecturer_id=?'}
               ORDER BY se.start_time DESC LIMIT 200`;
  res.json(req.user.role === 'admin' ? db.prepare(sql).all() : db.prepare(sql).all(req.user.id));
});

app.get('/api/sessions/:id', userAuth, (req, res) => res.json(loadSessionFor(req)));

app.post('/api/sessions/:id/close', userAuth, (req, res) => {
  const s = loadSessionFor(req);
  if (s.status === 'closed') return res.json(s);
  // Pull end_time forward so late arrivals after closing are rejected,
  // while offline scans made before closing still sync correctly.
  const end = Math.min(Date.parse(s.end_time), Date.now());
  db.prepare("UPDATE sessions SET status='closed', end_time=? WHERE id=?").run(new Date(end).toISOString(), s.id);
  checkin.closeCheckin(s.id);
  res.json(db.prepare('SELECT * FROM sessions WHERE id=?').get(s.id));
});

// Live list of who has signed in so far.
app.get('/api/sessions/:id/attendance', userAuth, (req, res) => {
  const s = loadSessionFor(req);
  res.json(db.prepare(`SELECT a.id, st.index_number, st.full_name, a.scanned_at, COALESCE(o.status,a.status) AS status, a.method, o.reason AS adjustment_reason
                       FROM attendance a JOIN students st ON st.id=a.student_id LEFT JOIN attendance_overrides o ON o.session_id=a.session_id AND o.student_id=a.student_id
                       WHERE a.session_id=? ORDER BY a.scanned_at`).all(s.id));
});

// Lecturer manually marks a student (e.g. sensor failure). { index_number }
app.post('/api/sessions/:id/attendance', userAuth, (req, res) => {
  const s = loadSessionFor(req);
  const student = findStudentByIndex((req.body || {}).index_number || '');
  if (!student) throw httpError(404, 'Unknown index number');
  const enrolled = db.prepare(`SELECT 1 FROM session_courses sc JOIN course_students cs ON cs.course_id=sc.course_id WHERE sc.session_id=? AND cs.student_id=?`).get(s.id,student.id);
  if (!enrolled) throw httpError(403,'Student is not enrolled in any course included in this session');
  if(!sessionGroups(s.id).includes(student.class_group)) throw httpError(403,`Class ${student.class_group} is not included in this session`);
  const tMs = req.body.scanned_at ? parseTime(req.body.scanned_at, 'scanned_at') : Date.now();
  const out = recordAttendance(s, student, tMs, 'manual', null);
  if(out.result==='recorded') { db.prepare('DELETE FROM attendance_overrides WHERE session_id=? AND student_id=?').run(s.id,student.id); audit(req.user,'manual_attendance','attendance',student.id,{session_id:s.id}); }
  const { phone: _p, ...safe } = student;
  res.status(out.result === 'recorded' ? 201 : 200).json({ student: safe, ...out });
});

// Full roster report including absentees. ?format=csv to download.
app.get('/api/sessions/:id/report', userAuth, (req, res) => {
  const s = loadSessionFor(req);
  const rows = db.prepare(`
    SELECT DISTINCT st.index_number, st.full_name,
           COALESCE(o.status,a.status,'absent') AS status, a.scanned_at, a.method, o.reason AS adjustment_reason
    FROM session_courses sc JOIN course_students cs ON cs.course_id=sc.course_id
    JOIN students st ON st.id=cs.student_id
    LEFT JOIN attendance a ON a.student_id=st.id AND a.session_id=?
    LEFT JOIN attendance_overrides o ON o.student_id=st.id AND o.session_id=?
    JOIN session_class_groups sg ON sg.session_id=sc.session_id AND sg.class_group=st.class_group
    WHERE sc.session_id=? ORDER BY st.index_number`).all(s.id,s.id,s.id);
  const summary = rows.reduce((m, r) => (m[r.status] = (m[r.status] || 0) + 1, m), {});
  if (req.query.format === 'csv') {
    const esc = (v) => `"${String(v ?? '').replace(/^([=+\-@\t\r])/, "'$1").replace(/"/g, '""')}"`;
    const csv = ['index_number,full_name,status,scanned_at,method,adjustment_reason',
      ...rows.map((r) => [r.index_number, r.full_name, r.status, r.scanned_at, r.method, r.adjustment_reason].map(esc).join(','))].join('\n');
    res.set('Content-Type', 'text/csv');
    res.set('Content-Disposition', `attachment; filename="${s.course_code}-session-${s.id}.csv"`);
    return res.send(csv);
  }
  res.json({ session: s, summary, rows });
});

// ===== Device (ESP32) endpoints =====

// Heartbeat + clock sync + the session this device should currently serve.
app.get('/api/device/session/active', deviceAuth, (req, res) => {
  const now = Date.now();
  const s = db.prepare(`SELECT se.id, se.course_id, c.code AS course_code, c.title AS course_title,
                               se.topic, se.start_time, se.end_time, se.early_minutes, se.late_after_minutes
                        FROM sessions se JOIN courses c ON c.id=se.course_id
                        WHERE se.device_id=? AND se.status='open' AND se.end_time > ?
                        ORDER BY se.start_time LIMIT 1`).get(req.device.id, new Date(now).toISOString());
  const active = s && now >= Date.parse(s.start_time) - OPEN_BEFORE_MIN * 60000 ? s : null;
  // Sensor slots the web app has asked this device to wipe (never a slot that has since been given to someone else).
  const delete_slots = db.prepare(`SELECT DISTINCT d.slot_id FROM fingerprint_deletions d
      WHERE d.done_at IS NULL AND NOT EXISTS (SELECT 1 FROM fingerprints f WHERE f.slot_id=d.slot_id) ORDER BY d.slot_id LIMIT 20`).all().map((r) => r.slot_id);
  const kc = active ? db.prepare('SELECT keypad_code FROM courses WHERE id=?').get(active.course_id) : null;
  res.json({ server_time: new Date(now).toISOString(), server_epoch: Math.floor(now / 1000),
    session: active ? { ...active, keypad_code: keypadCodeOf({ code: active.course_code, keypad_code: kc && kc.keypad_code }) || null } : null,
    delete_slots });
});
// The device confirms it wiped these slots on the sensor. { slots: [3, 7] }
app.post('/api/device/sync/ack', deviceAuth, (req, res) => {
  const slots = ((req.body || {}).slots || []).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
  const mark = db.prepare("UPDATE fingerprint_deletions SET done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE slot_id=? AND done_at IS NULL");
  tx(() => slots.forEach((n) => mark.run(n)));
  res.json({ ok: true, acknowledged: slots.length });
});

// ---- Firmware flow: keypad course code, fingerprint_id, Index + PIN ----

// Step 1 of attendance: the student typed a course code. Is a class running on THIS device with that code?
app.post('/api/device/course', deviceAuth, (req, res) => {
  const r = deviceSessionForCode(req.device, (req.body || {}).course_code);
  if (r.error) return res.status(404).json(deviceFail(r.error));
  res.json({ ok: true, course_code: r.course.code, course_name: r.course.title, session_id: r.session.id, topic: r.session.topic || '' });
});

// Step 1 of enrolment: identify the student with Index + PIN, then reserve a sensor slot.
app.post('/api/device/enroll/start', deviceAuth, (req, res) => {
  const b = req.body || {};
  const st = findStudentFull(b.index_number);
  if (!st) return res.status(404).json(deviceFail('not_registered'));
  const pin = checkPin(st, b.reference_number);
  if (!pin.ok) return res.status(pin.reason === 'pin_locked' ? 423 : 403).json(deviceFail(pin.reason));
  if (db.prepare('SELECT 1 FROM fingerprints WHERE student_id=?').get(st.id)) return res.status(409).json(deviceFail('already_enrolled'));
  const slot = allocateSlot(st.id);
  if (!slot) return res.status(507).json(deviceFail('sensor_full'));
  pendingEnrol.set(st.id, { slot, deviceId: req.device.id, expires: Date.now() + 5 * 60000 });
  res.json({ ok: true, fingerprint_id: slot, name: st.full_name, index_number: st.index_number });
});

// Step 2 of enrolment: the sensor stored the template in that slot; record it.
app.post('/api/device/enroll/confirm', deviceAuth, (req, res) => {
  const b = req.body || {};
  const st = findStudentFull(b.index_number);
  if (!st) return res.status(404).json(deviceFail('not_registered'));
  const slot = Number(b.fingerprint_id);
  const hold = livePending().get(st.id);
  if (!hold || hold.slot !== slot || hold.deviceId !== req.device.id) return res.status(409).json(deviceFail('enrol_expired'));
  const taken = db.prepare('SELECT student_id FROM fingerprints WHERE slot_id=?').get(slot);
  if ((taken && taken.student_id !== st.id) || db.prepare('SELECT 1 FROM fingerprints WHERE student_id=?').get(st.id)) return res.status(409).json(deviceFail('already_enrolled'));
  tx(() => {
    db.prepare('INSERT INTO fingerprints (student_id,slot_id) VALUES (?,?)').run(st.id, slot);
    db.prepare("UPDATE fingerprint_deletions SET done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE slot_id=? AND done_at IS NULL").run(slot);
  });
  pendingEnrol.delete(st.id);
  audit(null, 'enrol_fingerprint', 'student', st.id, { slot_id: slot, device_id: req.device.id });
  res.status(201).json({ ok: true, fingerprint_id: slot, name: st.full_name });
});

// Step 2 of attendance. Fingerprint: { course_code, fingerprint_id }. Fallback: { course_code, index_number, reference_number }.
function firmwareAttendance(device, b) {
  const found = deviceSessionForCode(device, b.course_code);
  if (found.error) return { http: 404, body: deviceFail(found.error) };
  let student, method;
  if (Number.isInteger(b.fingerprint_id) && b.fingerprint_id > 0) {
    method = 'fingerprint';
    student = findStudentBySlot(b.fingerprint_id);
    if (!student) return { http: 422, body: deviceFail('unknown_student') };
  } else {
    method = 'keypad';
    const full = findStudentFull(b.index_number);
    if (!full) return { http: 403, body: deviceFail('wrong_pin') }; // same answer as a wrong PIN: do not reveal which index numbers exist
    const pin = checkPin(full, b.reference_number);
    if (!pin.ok) return { http: pin.reason === 'pin_locked' ? 423 : 403, body: deviceFail(pin.reason) };
    student = full;
  }
  if (!studentInSession(found.session.id, student.id)) return { http: 422, body: deviceFail('not_enrolled', { name: student.full_name }) };
  const out = recordAttendance(found.session, student, Date.now(), method, device.id);
  if (out.result === 'rejected') return { http: 422, body: deviceFail(out.reason, { name: student.full_name }) };
  const label = { early: 'Early', on_time: 'On time', late: 'Late' }[out.status];
  return { http: out.result === 'recorded' ? 201 : 200, body: { ok: true, already: out.result === 'duplicate', status: out.status, status_label: label,
    name: student.full_name, index_number: student.index_number, method, session_id: found.session.id, course_code: found.course.code, message: 'Attendance Successful' } };
}

// Next free sensor slot (used when enrolling).
app.get('/api/device/next-slot', deviceAuth, (_req, res) => {
  const used = new Set(db.prepare('SELECT slot_id FROM fingerprints').all().map((r) => r.slot_id));
  let slot = 1; while (used.has(slot)) slot++;
  res.json({ slot_id: slot });
});

// Register a fingerprint after the sensor enrolled it. { index_number, slot_id, template_b64? }
app.post('/api/device/enroll', deviceAuth, (req, res) => {
  const { index_number, slot_id, template_b64 } = req.body || {};
  need(index_number && Number.isInteger(slot_id) && slot_id > 0, 'index_number and integer slot_id required');
  const student = db.prepare('SELECT id,index_number,full_name FROM students WHERE index_number=? AND active=1').get(String(index_number||'').trim());
  if (!student) throw httpError(404, 'Unknown or inactive student - register the student first');
  const taken = db.prepare('SELECT student_id FROM fingerprints WHERE slot_id=?').get(slot_id);
  if (taken && taken.student_id !== student.id) throw httpError(409, 'Slot already used by another student');
  db.prepare(`INSERT INTO fingerprints (student_id,slot_id,template_b64) VALUES (?,?,?)
              ON CONFLICT(slot_id) DO UPDATE SET template_b64=excluded.template_b64`)
    .run(student.id, slot_id, template_b64 || null);
  db.prepare("UPDATE fingerprint_deletions SET done_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE slot_id=? AND done_at IS NULL").run(slot_id);
  res.status(201).json({ student, slot_id });
});

// Download the slot->student map (and optionally templates) to restore/sync a sensor.
app.get('/api/device/fingerprints', deviceAuth, (req, res) => {
  const withT = req.query.include_templates === '1';
  res.json(db.prepare(`SELECT f.slot_id, s.index_number ${withT ? ', f.template_b64' : ''}
                       FROM fingerprints f JOIN students s ON s.id=f.student_id ORDER BY f.slot_id`).all());
});

/**
 * Resolve the session for a device record.
 *  - session_id given   -> use it (must belong to this device or have no device)
 *  - else               -> the device's session whose window contains scanned_at
 */
function resolveDeviceSession(device, sessionId, tMs) {
  if (sessionId) {
    const s = db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId);
    if (s && (s.device_id === null || s.device_id === device.id)) return s;
    return null;
  }
  const iso = new Date(tMs).toISOString();
  const lo = new Date(tMs + OPEN_BEFORE_MIN * 60000).toISOString();
  return db.prepare(`SELECT * FROM sessions WHERE device_id=? AND start_time <= ? AND end_time >= ?
                     ORDER BY start_time DESC LIMIT 1`).get(device.id, lo, iso) || null;
}

function processDeviceRecord(device, rec) {
  const method = rec.method === 'keypad' ? 'keypad' : 'fingerprint';
  const tMs = rec.scanned_at ? parseTime(rec.scanned_at, 'scanned_at') : Date.now();
  const student = method === 'fingerprint'
    ? (Number.isInteger(rec.slot_id) ? findStudentBySlot(rec.slot_id) : null)
    : (rec.index_number ? findStudentByIndex(rec.index_number) : null);
  if (!student) return { result: 'rejected', reason: 'unknown_student', method };

  const session = resolveDeviceSession(device, rec.session_id, tMs);
  if (!session) return { result: 'rejected', reason: 'no_session', method };

  if (!studentInSession(session.id, student.id)) return { result: 'rejected', reason: 'not_enrolled', student: student.full_name, method };

  const out = recordAttendance(session, student, tMs, method, device.id);
  return { ...out, student: student.full_name, index_number: student.index_number, method, session_id: session.id };
}

// Live scan from the device. Two body formats are accepted:
//   firmware : { course_code, fingerprint_id }  or  { course_code, index_number, reference_number }   (the ESP32 firmware in /firmware)
//   generic  : { method:'fingerprint', slot_id } or { method:'keypad', index_number }  + optional scanned_at, session_id
app.post('/api/device/attendance', deviceAuth, (req, res) => {
  const b = req.body || {};
  if (b.course_code !== undefined) { const r = firmwareAttendance(req.device, b); return res.status(r.http).json(r.body); }
  const out = processDeviceRecord(req.device, b);
  const code = out.result === 'recorded' ? 201 : out.result === 'duplicate' ? 200 : 422;
  res.status(code).json(out);
});

// Offline sync. Body: { records: [ {method, slot_id|index_number, scanned_at, session_id?}, ... ] }
// Always 200; check each result so the device knows which queued items to delete.
app.post('/api/device/attendance/batch', deviceAuth, (req, res) => {
  const records = req.body && req.body.records;
  need(Array.isArray(records) && records.length <= 500, 'records array (max 500) required');
  const results = records.map((rec, i) => {
    try {
      need(rec.scanned_at, 'scanned_at required for queued records');
      return { i, ...processDeviceRecord(req.device, rec) };
    } catch (e) {
      return { i, result: 'rejected', reason: e.message };
    }
  });
  res.json({ results });
});

// ---------- phone check-in (QR + location + face) ----------
const checkin = mountCheckin(app, { db, sms, audit, need, httpError, userAuth, studentAuth, loadSessionFor, studentInSession,
  computeStatus, recordAttendance, findStudentByIndex, bcrypt, secret: JWT_SECRET });

// ---------- errors ----------
app.use('/api', (_req, _res, next) => next(httpError(404, 'Not found')));
app.use((err, req, res, _next) => {
  const fromDevice = String(req.originalUrl || '').startsWith('/api/device');
  if (err && /constraint failed/i.test(String(err.message))) {
    const msg = 'Already exists or violates a constraint';
    return res.status(409).json({ error: msg, detail: err.message, ...(fromDevice && { ok: false, message: msg }) });
  }
  const status = err.status || 500;
  if (status === 500) console.error(err);
  const message = status === 500 ? 'Internal server error' : err.message;
  res.status(status).json({ error: message, ...(fromDevice && { ok: false, message }), ...(err.extra || {}) });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`Attendance API listening on :${PORT} (SMS: ${sms.provider})`));
  require('./lib/face').warmUp().catch((e) => console.error('[face] models failed to load:', e.message));
}
app.locals.sms = sms;
module.exports = app;
