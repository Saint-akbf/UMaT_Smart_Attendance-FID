'use strict';
// Phone check-in: rotating QR in the room + location fence + registered phone + live face match.
const crypto = require('crypto');
const QRCode = require('qrcode');
const webauthn = require('@simplewebauthn/server');
const defaultFace = require('./face');
const { normalisePhone } = require('./sms');

const QR_STEP_MS = 20000;
const ATTEMPT_MS = 75000;
const COOKIE = 'att_device';

module.exports = function mountCheckin(app, ctx) {
  const { db, sms, audit, need, httpError, userAuth, studentAuth, loadSessionFor, studentInSession,
    computeStatus, recordAttendance, findStudentByIndex, bcrypt, secret, env = process.env } = ctx;
  const face = ctx.face || defaultFace;
  const MIN_SIM = Number(env.FACE_MIN_SIM) || 0.4;      // ArcFace cosine similarity needed to accept a face
  const TURN_ALLOW = 0.05;                              // turned heads match slightly less closely
  const RIVAL_GAP = 0.05;                               // the claimed student must beat every other enrolled face by this much
  const SPOOF_MIN = env.SPOOF_MIN === undefined ? 0.5 : Number(env.SPOOF_MIN); // 0 turns the screen/print detector off
  const NEED_PASSKEY = env.REQUIRE_PASSKEY !== '0';
  const MAX_ACCURACY = Number(env.MAX_GPS_ACCURACY_M) || 100;
  const NETWORKS = String(env.CAMPUS_IP_PREFIXES || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!env.FACE_KEY && !env.JWT_SECRET) console.warn('[warn] Set FACE_KEY, or saved face IDs become unreadable after a restart.');
  const box = face.cipher(env.FACE_KEY || secret);
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const hmac = (s) => crypto.createHmac('sha256', secret).update(s).digest('hex').slice(0, 24);

  db.exec(`
  CREATE TABLE IF NOT EXISTS face_profiles (student_id INTEGER PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
    descriptor_enc TEXT NOT NULL, photo_enc TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved')),
    consent_at TEXT NOT NULL, approved_by INTEGER, duplicate_of INTEGER);
  CREATE TABLE IF NOT EXISTS session_checkin (session_id INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    lat REAL NOT NULL, lng REAL NOT NULL, radius_m INTEGER NOT NULL, nonce TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS checkin_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, student_id INTEGER NOT NULL,
    outcome TEXT NOT NULL, reason TEXT, distance_m REAL, accuracy_m REAL, lat REAL, lng REAL, ip TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS fallback_codes (session_id INTEGER NOT NULL, student_id INTEGER NOT NULL, code_hash TEXT NOT NULL,
    expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session_id, student_id));
  CREATE TABLE IF NOT EXISTS passkeys (credential_id TEXT PRIMARY KEY, student_id INTEGER NOT NULL UNIQUE REFERENCES students(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL, counter INTEGER NOT NULL DEFAULT 0, transports TEXT, created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_checkin_events ON checkin_events(session_id, student_id);`);

  // Face templates from the old, weaker model (128 numbers) cannot be compared with the new ones (512). Those students must re-enrol.
  for (const f of db.prepare('SELECT student_id, descriptor_enc FROM face_profiles').all()) {
    let ok = false;
    try { ok = JSON.parse(box.open(f.descriptor_enc)).length === 512; } catch { /* unreadable */ }
    if (!ok) { db.prepare('DELETE FROM face_profiles WHERE student_id=?').run(f.student_id); console.warn(`[face] student ${f.student_id} must enrol their face again (upgraded model)`); }
  }
  const attempts = new Map();
  const pending = new Map(); // student id -> { challenge, expires } for passkey creation // id -> live attempt (memory only: a restart just means "scan again")
  const fullStudent = (id) => db.prepare('SELECT * FROM students WHERE id=?').get(id);
  const log = (sid, stid, outcome, reason, x = {}) => db.prepare(`INSERT INTO checkin_events
    (session_id,student_id,outcome,reason,distance_m,accuracy_m,lat,lng,ip,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(sid, stid, outcome, reason ?? null, x.distance ?? null, x.accuracy ?? null, x.lat ?? null, x.lng ?? null, x.ip ?? null, new Date().toISOString());

  const readCookie = (req) => (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find((c) => c[0] === COOKIE)?.[1];
  function issueDevice(req, res) {
    let v = readCookie(req);
    if (!/^[0-9a-f]{64}$/.test(v || '')) v = crypto.randomBytes(32).toString('hex');
    res.append('Set-Cookie', `${COOKIE}=${v}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=34560000${req.secure ? '; Secure' : ''}`);
    return sha(v);
  }
  const phoneOwner = (hash) => db.prepare('SELECT id FROM students WHERE device_hash=? AND active=1').get(hash);

  function sendFallback(sessionId, student, why) {
    const s = db.prepare('SELECT c.code FROM sessions se JOIN courses c ON c.id=se.course_id WHERE se.id=?').get(sessionId);
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    db.prepare(`INSERT INTO fallback_codes(session_id,student_id,code_hash,expires) VALUES(?,?,?,?)
      ON CONFLICT(session_id,student_id) DO UPDATE SET code_hash=excluded.code_hash, expires=excluded.expires, tries=0`)
      .run(sessionId, student.id, hmac(`${sessionId}:${student.id}:${code}`), Date.now() + 10 * 60000);
    const r = sms.send(student, 'fallback', `UMaT Attendance: ${why} for ${s.code}. Show code ${code} to your lecturer in class. Valid 10 min. Do not share it.`, 10 * 60000);
    log(sessionId, student.id, 'fallback_sent', r.queued ? why : r.reason);
    return r;
  }

  // ---------- QR ----------
  const qrToken = (cfg, w) => `${cfg.session_id}.${w}.${hmac(`${cfg.session_id}.${w}.${cfg.nonce}`)}`;
  function readQr(token) {
    const [sid, w, mac] = String(token || '').split('.');
    const cfg = db.prepare('SELECT * FROM session_checkin WHERE session_id=? AND enabled=1').get(Number(sid) || 0);
    if (!cfg || !mac) throw httpError(400, 'This QR code is not active. Scan the one on the classroom screen.');
    const now = Math.floor(Date.now() / QR_STEP_MS), win = Number(w);
    const good = Buffer.from(hmac(`${cfg.session_id}.${w}.${cfg.nonce}`)), got = Buffer.from(mac);
    if (got.length !== good.length || !crypto.timingSafeEqual(good, got) || win > now || win < now - 2)
      throw httpError(400, 'That QR code has expired. Scan the screen again.');
    return cfg;
  }
  function sessionFor(cfg, studentId) {
    const se = db.prepare('SELECT * FROM sessions WHERE id=?').get(cfg.session_id);
    if (!se || se.status !== 'open' || !computeStatus(se, Date.now()).ok) throw httpError(409, 'Check-in is not open for this class.');
    if (!studentInSession(se.id, studentId)) throw httpError(403, 'You are not registered for this class.');
    return se;
  }

  // ---------- lecturer ----------
  app.post('/api/sessions/:id/checkin/open', userAuth, (req, res) => {
    const s = loadSessionFor(req);
    need(s.status === 'open', 'Session is closed');
    const { lat, lng, accuracy } = req.body || {};
    const radius = Math.round(Number(req.body?.radius_m) || 60);
    need(Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180, 'Your location is required');
    need(Number.isFinite(accuracy) && accuracy <= MAX_ACCURACY, `Your location is too imprecise (needs ${MAX_ACCURACY} m or better). Move near a window and retry.`);
    need(radius >= 20 && radius <= 300, 'Radius must be 20 to 300 metres');
    db.prepare(`INSERT INTO session_checkin(session_id,lat,lng,radius_m,nonce) VALUES(?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET lat=excluded.lat,lng=excluded.lng,radius_m=excluded.radius_m,nonce=excluded.nonce,enabled=1`)
      .run(s.id, lat, lng, radius, crypto.randomBytes(16).toString('hex'));
    audit(req.user, 'open_checkin', 'session', s.id, { radius });
    res.json({ open: true, radius_m: radius });
  });
  function closeCheckin(sessionId) {
    const r = db.prepare('UPDATE session_checkin SET enabled=0 WHERE session_id=? AND enabled=1').run(sessionId);
    if (!r.changes) return;
    // Tell students whose phone check-in failed and who still have no record.
    const rows = db.prepare(`SELECT DISTINCT e.student_id FROM checkin_events e WHERE e.session_id=? AND e.outcome IN ('failed','rejected','fallback_sent')
      AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=e.session_id AND a.student_id=e.student_id)`).all(sessionId);
    const c = db.prepare('SELECT c.code FROM sessions se JOIN courses c ON c.id=se.course_id WHERE se.id=?').get(sessionId);
    for (const x of rows) sms.send(fullStudent(x.student_id), 'not_recorded', `UMaT Attendance: your ${c.code} attendance was NOT recorded. See your lecturer today.`, 86400000);
  }
  app.post('/api/sessions/:id/checkin/close', userAuth, (req, res) => { closeCheckin(loadSessionFor(req).id); res.json({ open: false }); });
  setInterval(() => {
    try {
      for (const r of db.prepare(`SELECT k.session_id id FROM session_checkin k JOIN sessions se ON se.id=k.session_id
        WHERE k.enabled=1 AND (se.status='closed' OR se.end_time<?)`).all(new Date().toISOString())) closeCheckin(r.id);
      for (const [k, a] of attempts) if (a.expires < Date.now()) attempts.delete(k);
    } catch (e) { console.error(e); }
  }, 60000).unref();

  app.get('/api/sessions/:id/checkin/board', userAuth, async (req, res) => {
    const s = loadSessionFor(req);
    const cfg = db.prepare('SELECT * FROM session_checkin WHERE session_id=?').get(s.id);
    const open = !!(cfg && cfg.enabled && s.status === 'open' && Date.parse(s.end_time) > Date.now());
    let qr = null;
    if (open) {
      const base = (env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
      const url = `${base}/#/checkin/${qrToken(cfg, Math.floor(Date.now() / QR_STEP_MS))}`;
      qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    }
    const present = db.prepare('SELECT COUNT(*) n FROM attendance WHERE session_id=?').get(s.id).n;
    // Students with trouble and no record yet.
    const problems = db.prepare(`SELECT st.id student_id, st.index_number, st.full_name, e.outcome, e.reason, e.distance_m, e.created_at
      FROM checkin_events e JOIN students st ON st.id=e.student_id
      WHERE e.id IN (SELECT MAX(id) FROM checkin_events WHERE session_id=? AND outcome IN ('failed','rejected','fallback_sent') GROUP BY student_id)
      AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.session_id=e.session_id AND a.student_id=e.student_id) ORDER BY e.id DESC`).all(s.id);
    // Signs of location spoofing: identical coordinates from different students, or impossibly perfect accuracy.
    const flags = db.prepare(`SELECT st.index_number, st.full_name,
        CASE WHEN e.accuracy_m < 1 THEN 'Unrealistic GPS accuracy' ELSE 'Same GPS point as another student' END reason
      FROM checkin_events e JOIN students st ON st.id=e.student_id WHERE e.session_id=? AND e.outcome='success' AND (e.accuracy_m < 1 OR EXISTS
        (SELECT 1 FROM checkin_events o WHERE o.session_id=e.session_id AND o.student_id<>e.student_id AND o.outcome='success' AND o.lat=e.lat AND o.lng=e.lng))`).all(s.id);
    res.json({ open, qr, present, problems, flags, radius_m: cfg?.radius_m ?? null, course_code: s.course_code });
  });

  app.post('/api/sessions/:id/checkin/verify-code', userAuth, (req, res) => {
    const s = loadSessionFor(req);
    const st = findStudentByIndex(req.body?.index_number || '');
    if (!st) throw httpError(404, 'Unknown index number');
    if (!studentInSession(s.id, st.id)) throw httpError(403, 'Student is not registered for this class');
    const row = db.prepare('SELECT * FROM fallback_codes WHERE session_id=? AND student_id=?').get(s.id, st.id);
    need(row && row.expires > Date.now() && row.tries < 5, 'No valid code. Ask the student to request a new one, or mark them manually.');
    if (row.code_hash !== hmac(`${s.id}:${st.id}:${String(req.body?.code || '').trim()}`)) {
      db.prepare('UPDATE fallback_codes SET tries=tries+1 WHERE session_id=? AND student_id=?').run(s.id, st.id);
      throw httpError(400, 'Wrong code');
    }
    // Time the record from the lecturer's confirmation.
    const out = recordAttendance(s, st, Date.now(), 'manual', null);
    need(out.result !== 'rejected', 'The attendance window has ended. Use manual marking.');
    db.prepare('DELETE FROM fallback_codes WHERE session_id=? AND student_id=?').run(s.id, st.id);
    audit(req.user, 'sms_fallback_verified', 'attendance', st.id, { session_id: s.id });
    res.json({ ...out, student: st.full_name });
  });

  // ---------- face profiles (staff) ----------
  const canManage = (req, studentId) => req.user.role === 'admin' || !!db.prepare(`SELECT 1 FROM course_students cs JOIN courses c ON c.id=cs.course_id
    WHERE cs.student_id=? AND c.lecturer_id=?`).get(studentId, req.user.id);
  app.get('/api/face/profiles', userAuth, (req, res) => {
    const rows = db.prepare(`SELECT f.student_id, f.status, f.photo_enc, f.duplicate_of, st.index_number, st.full_name,
      (SELECT COUNT(*) FROM passkeys k WHERE k.student_id=f.student_id) has_passkey, d.index_number dup_index FROM face_profiles f JOIN students st ON st.id=f.student_id LEFT JOIN students d ON d.id=f.duplicate_of
      WHERE st.active=1 ORDER BY f.status DESC, st.index_number`).all().filter((r) => canManage(req, r.student_id));
    res.json(rows.map(({ photo_enc, ...r }) => {
      let photo = null;
      try { if (r.status === 'pending') photo = 'data:image/jpeg;base64,' + box.open(photo_enc); } catch { /* key changed */ }
      return { ...r, photo };
    }));
  });
  app.post('/api/students/:id/face/approve', userAuth, (req, res) => {
    const id = Number(req.params.id);
    if (!canManage(req, id)) throw httpError(403, 'Not your student');
    need(!NEED_PASSKEY || db.prepare('SELECT 1 FROM passkeys WHERE student_id=?').get(id), 'This student has not locked their phone with Face ID or fingerprint yet.');
    const r = db.prepare("UPDATE face_profiles SET status='approved', approved_by=? WHERE student_id=? AND status='pending'").run(req.user.id, id);
    need(r.changes, 'Nothing waiting for approval');
    audit(req.user, 'approve_face', 'student', id);
    sms.send(fullStudent(id), 'face_approved', 'UMaT Attendance: your face ID is approved. You can now check in by scanning the class QR code.');
    res.json({ approved: true });
  });
  app.delete('/api/students/:id/face', userAuth, (req, res) => {
    const id = Number(req.params.id);
    if (!canManage(req, id)) throw httpError(403, 'Not your student');
    db.prepare('DELETE FROM face_profiles WHERE student_id=?').run(id);
    db.prepare('DELETE FROM passkeys WHERE student_id=?').run(id);
    db.prepare('UPDATE students SET device_hash=NULL WHERE id=?').run(id);
    audit(req.user, 'reset_face', 'student', id);
    res.json({ reset: true });
  });
  app.post('/api/students/:id/reset-phone', userAuth, (req, res) => {
    const id = Number(req.params.id);
    if (!canManage(req, id)) throw httpError(403, 'Not your student');
    db.prepare('UPDATE students SET device_hash=NULL WHERE id=?').run(id);
    db.prepare('DELETE FROM passkeys WHERE student_id=?').run(id);
    audit(req.user, 'reset_phone', 'student', id);
    res.json({ reset: true });
  });

  // ---------- student ----------
  const rp = (req) => {
    const u = new URL((env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, ''));
    return { rpID: u.hostname, origin: u.origin };
  };
  const b64 = (buf) => Buffer.from(buf).toString('base64url');
  const hasPasskey = (id) => !!db.prepare('SELECT 1 FROM passkeys WHERE student_id=?').get(id);

  app.get('/api/student/checkin/status', studentAuth, (req, res) => {
    const st = fullStudent(req.user.id);
    const f = db.prepare('SELECT status FROM face_profiles WHERE student_id=?').get(st.id);
    res.json({ face: f?.status || 'none', phone: st.phone ? '•••• ' + st.phone.slice(-4) : null, phone_bound: !!st.device_hash,
      passkey: hasPasskey(st.id), passkey_required: NEED_PASSKEY });
  });
  app.post('/api/student/phone', studentAuth, (req, res) => {
    const st = fullStudent(req.user.id);
    if (!bcrypt.compareSync(String(req.body?.current_password || ''), st.password_hash || '')) throw httpError(403, 'Your account password is incorrect');
    const phone = normalisePhone(req.body?.phone);
    need(phone, 'Enter a valid phone number, e.g. 024 123 4567');
    if (st.phone && st.phone !== phone) sms.send(st, 'phone_changed', 'UMaT Attendance: the phone number on your account was changed. If this was not you, contact your lecturer.');
    db.prepare('UPDATE students SET phone=? WHERE id=?').run(phone, st.id);
    audit(null, 'set_phone', 'student', st.id);
    res.json({ updated: true });
  });
  app.delete('/api/student/face', studentAuth, (req, res) => { // withdraw consent
    db.prepare('DELETE FROM face_profiles WHERE student_id=?').run(req.user.id);
    db.prepare('DELETE FROM passkeys WHERE student_id=?').run(req.user.id);
    audit(null, 'withdraw_face', 'student', req.user.id);
    res.json({ deleted: true });
  });

  // Phone lock: a passkey stored in the phone's secure chip, released only by Face ID, fingerprint or the phone's screen lock.
  app.post('/api/student/passkey/options', studentAuth, async (req, res) => {
    const st = fullStudent(req.user.id);
    if (!bcrypt.compareSync(String(req.body?.current_password || ''), st.password_hash || '')) throw httpError(403, 'Your account password is incorrect');
    need(!db.prepare("SELECT 1 FROM face_profiles WHERE student_id=? AND status='approved'").get(st.id), 'Your face ID is already approved. Ask a lecturer to reset it.');
    const { rpID } = rp(req);
    const options = await webauthn.generateRegistrationOptions({
      rpName: 'UMaT Attendance', rpID, userName: st.index_number, userDisplayName: st.full_name, userID: Buffer.from(`student-${st.id}`),
      attestationType: 'none', timeout: 120000,
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' }
    });
    pending.set(st.id, { challenge: options.challenge, expires: Date.now() + 5 * 60000 });
    res.json(options);
  });
  app.post('/api/student/passkey/verify', studentAuth, async (req, res) => {
    const p = pending.get(req.user.id); pending.delete(req.user.id);
    need(p && p.expires > Date.now(), 'That took too long. Start again.');
    const { rpID, origin } = rp(req);
    let v;
    try { v = await webauthn.verifyRegistrationResponse({ response: req.body?.response, expectedChallenge: p.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }); }
    catch (e) { throw httpError(400, 'The phone lock could not be verified: ' + e.message); }
    need(v.verified, 'The phone lock could not be verified.');
    const c = v.registrationInfo.credential;
    const other = db.prepare('SELECT student_id FROM passkeys WHERE credential_id=?').get(c.id);
    need(!other || other.student_id === req.user.id, 'This phone lock belongs to another student.');
    db.prepare(`INSERT INTO passkeys(credential_id,student_id,public_key,counter,transports,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(student_id) DO UPDATE SET credential_id=excluded.credential_id, public_key=excluded.public_key, counter=excluded.counter,
      transports=excluded.transports, created_at=excluded.created_at`)
      .run(c.id, req.user.id, b64(c.publicKey), c.counter, JSON.stringify(c.transports || []), new Date().toISOString());
    audit(null, 'register_passkey', 'student', req.user.id);
    res.status(201).json({ locked: true });
  });

  const realMean = (a) => (a.length ? a.reduce((t, x) => t + x, 0) / a.length : 1);
  app.post('/api/student/face/enroll', studentAuth, async (req, res) => {
    const { images, consent, current_password } = req.body || {};
    const st = fullStudent(req.user.id);
    if (!bcrypt.compareSync(String(current_password || ''), st.password_hash || '')) throw httpError(403, 'Your account password is incorrect');
    need(consent === true, 'You must agree to the face data notice');
    need(Array.isArray(images) && images.length === 3, 'Three photos are required');
    need(!db.prepare("SELECT 1 FROM face_profiles WHERE student_id=? AND status='approved'").get(st.id), 'Your face ID is already approved. Ask a lecturer to reset it.');
    need(!NEED_PASSKEY || hasPasskey(st.id), 'Lock this phone with Face ID or fingerprint first (step 1).');
    let hash = null;
    if (!hasPasskey(st.id)) { // no passkey: fall back to the browser-cookie link
      hash = issueDevice(req, res);
      const owner = phoneOwner(hash);
      need(!owner || owner.id === st.id, 'This phone is registered to another student.');
    }
    const shots = [];
    for (const img of images) {
      const a = await face.analyse(img);
      need(!a.error, `A photo was not usable (${String(a.error).replace('_', ' ')}). Face the camera in good light, alone.`);
      need(face.STEPS.front(a.pose), 'Look straight at the camera with your mouth closed.');
      shots.push(a);
    }
    need(SPOOF_MIN === 0 || realMean(shots.map((x) => x.real)) >= SPOOF_MIN, 'The camera does not look like a live face. Use your own phone camera, not a photo or screen.');
    need(shots.every((x) => face.sim(x.descriptor, shots[0].descriptor) >= 0.5), 'The photos do not look like the same person.');
    const mean = face.unit(shots[0].descriptor.map((_, i) => shots.reduce((t, x) => t + x.descriptor[i], 0) / shots.length));
    let dup = null;
    for (const o of db.prepare('SELECT student_id,descriptor_enc FROM face_profiles WHERE student_id<>?').all(st.id)) {
      try { if (face.sim(mean, JSON.parse(box.open(o.descriptor_enc))) >= 0.5) dup = o.student_id; } catch { /* key changed */ }
    }
    db.prepare(`INSERT INTO face_profiles(student_id,descriptor_enc,photo_enc,consent_at,duplicate_of) VALUES(?,?,?,?,?)
      ON CONFLICT(student_id) DO UPDATE SET descriptor_enc=excluded.descriptor_enc,photo_enc=excluded.photo_enc,consent_at=excluded.consent_at,duplicate_of=excluded.duplicate_of,status='pending'`)
      .run(st.id, box.seal(JSON.stringify(mean)), box.seal(shots[0].thumb), new Date().toISOString(), dup);
    if (hash) db.prepare('UPDATE students SET device_hash=? WHERE id=?').run(hash, st.id);
    audit(null, 'enrol_face', 'student', st.id);
    res.status(201).json({ status: 'pending' });
  });

  app.post('/api/student/checkin/start', studentAuth, async (req, res) => {
    const st = fullStudent(req.user.id);
    const cfg = readQr(req.body?.qr);
    const se = sessionFor(cfg, st.id);
    if (db.prepare('SELECT 1 FROM attendance WHERE session_id=? AND student_id=?').get(se.id, st.id)) return res.json({ done: true, message: 'You are already recorded for this class.' });
    log(se.id, st.id, 'qr_ok', null, { ip: req.ip });
    const reject = (reason, message, extra = {}) => { log(se.id, st.id, 'rejected', reason, { ...extra, ip: req.ip }); throw httpError(403, message, { reason, can_fallback: true }); };

    const profile = db.prepare('SELECT status FROM face_profiles WHERE student_id=?').get(st.id);
    if (profile?.status !== 'approved') reject('no_face_id', profile ? 'Your face ID is still waiting for approval.' : 'Set up your face ID first.');
    const key = db.prepare('SELECT * FROM passkeys WHERE student_id=?').get(st.id);
    if (NEED_PASSKEY && !key) reject('no_passkey', 'Lock this phone with Face ID or fingerprint first.');
    let hash = null;
    if (!key) { // cookie link, used only when passkeys are switched off
      hash = issueDevice(req, res);
      const owner = phoneOwner(hash);
      if ((st.device_hash && st.device_hash !== hash) || (owner && owner.id !== st.id)) reject('wrong_phone', 'This is not the phone registered to your account.');
    }
    if (NETWORKS.length && !NETWORKS.some((p) => String(req.ip).replace('::ffff:', '').startsWith(p))) reject('off_network', 'Connect to the campus Wi-Fi and scan again.');

    const { lat, lng, accuracy } = req.body || {};
    if (![lat, lng, accuracy].every(Number.isFinite)) reject('no_location', 'Turn on location and allow this site to use it.');
    if (accuracy > MAX_ACCURACY) reject('weak_location', 'Your location is too imprecise. Move near a window and scan again.', { accuracy, lat, lng });
    const distance = metres(cfg.lat, cfg.lng, lat, lng);
    if (distance > cfg.radius_m + Math.min(accuracy, 25)) reject('too_far', 'You appear to be outside the classroom area.', { distance, accuracy, lat, lng });

    const fails = db.prepare("SELECT COUNT(*) n FROM checkin_events WHERE session_id=? AND student_id=? AND outcome='failed'").get(se.id, st.id).n;
    if (fails >= 3) throw httpError(429, 'Too many failed face checks. Use the SMS code or see your lecturer.', { reason: 'locked', can_fallback: true });

    for (const [k, a] of attempts) if (a.student === st.id) attempts.delete(k);
    const extra = ['left', 'right', 'open'];
    for (let i = extra.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [extra[i], extra[j]] = [extra[j], extra[i]]; }
    const id = crypto.randomBytes(18).toString('hex');
    const a = { student: st.id, session: se.id, device: hash, steps: ['front', extra[0], extra[1]], at: 0, misses: 0, strikes: 0, real: [],
      seen: new Set(), expires: Date.now() + ATTEMPT_MS, busy: false, where: { distance, accuracy, lat, lng, ip: req.ip }, key, challenge: null, unlocked: !key };
    attempts.set(id, a);
    const out = { attempt: id, step: 'front', total: 3 };
    if (key) {
      const o = await webauthn.generateAuthenticationOptions({ rpID: rp(req).rpID, userVerification: 'required', timeout: 60000,
        allowCredentials: [{ id: key.credential_id, transports: JSON.parse(key.transports || '[]') }] });
      a.challenge = o.challenge; out.passkey = o;
    }
    res.json(out);
  });

  // The phone proves it holds this student's key, unlocked by Face ID / fingerprint / screen lock on the phone itself.
  app.post('/api/student/checkin/passkey', studentAuth, async (req, res) => {
    const a = attempts.get(String(req.body?.attempt || ''));
    if (!a || a.student !== req.user.id || a.expires < Date.now() || !a.challenge) throw httpError(410, 'This check-in timed out. Scan the QR code again.');
    const { rpID, origin } = rp(req);
    try {
      const v = await webauthn.verifyAuthenticationResponse({ response: req.body.response, expectedChallenge: a.challenge, expectedOrigin: origin, expectedRPID: rpID,
        credential: { id: a.key.credential_id, publicKey: Buffer.from(a.key.public_key, 'base64url'), counter: a.key.counter, transports: JSON.parse(a.key.transports || '[]') },
        requireUserVerification: true });
      need(v.verified, 'not verified');
      db.prepare('UPDATE passkeys SET counter=? WHERE student_id=?').run(v.authenticationInfo.newCounter, a.student);
    } catch (e) {
      attempts.delete(req.body.attempt);
      log(a.session, a.student, 'failed', 'phone_lock_failed', a.where);
      throw httpError(403, 'Face ID or fingerprint on the phone did not confirm it is you.', { reason: 'phone_lock_failed', can_fallback: true });
    }
    a.challenge = null; a.unlocked = true;
    res.json({ unlocked: true });
  });

  const rivalsFor = (studentId) => db.prepare("SELECT student_id, descriptor_enc FROM face_profiles WHERE status='approved' AND student_id<>?").all(studentId)
    .flatMap((r) => { try { return [JSON.parse(box.open(r.descriptor_enc))]; } catch { return []; } });

  app.post('/api/student/checkin/frame', studentAuth, async (req, res) => {
    const a = attempts.get(String(req.body?.attempt || ''));
    if (!a || a.student !== req.user.id || a.expires < Date.now() || (a.device && sha(readCookie(req) || '') !== a.device)) throw httpError(410, 'This check-in timed out. Scan the QR code again.');
    if (!a.unlocked) throw httpError(403, 'Confirm with Face ID or fingerprint on your phone first.', { reason: 'phone_lock_needed' });
    if (a.busy) throw httpError(429, 'Still checking the last photo.');
    a.busy = true;
    const st = fullStudent(a.student);
    const fail = (reason, message) => {
      attempts.delete(req.body.attempt);
      log(a.session, st.id, 'failed', reason, a.where);
      const n = db.prepare("SELECT COUNT(*) n FROM checkin_events WHERE session_id=? AND student_id=? AND outcome='failed'").get(a.session, st.id).n;
      const texted = n >= 2 ? sendFallback(a.session, st, 'face check failed').queued : false;
      throw httpError(403, message + (texted ? ' A backup code has been sent to your phone.' : ''), { reason, can_fallback: true });
    };
    try {
      let shot, ref;
      try {
        shot = await face.analyse(req.body.image);
        ref = JSON.parse(box.open(db.prepare("SELECT descriptor_enc FROM face_profiles WHERE student_id=? AND status='approved'").get(st.id).descriptor_enc));
      } catch (e) {
        console.error('[checkin]', e);
        attempts.delete(req.body.attempt);
        const r = sendFallback(a.session, st, 'the face system had an error');
        throw httpError(503, r.queued ? 'The face system failed. A backup code has been sent to your phone.' : 'The face system failed. See your lecturer to be marked.', { can_fallback: true });
      }
      const step = a.steps[a.at];
      const again = (message) => {
        if (++a.misses >= 12) fail('no_usable_photo', 'We could not complete the face check.');
        return res.json({ step, index: a.at, total: a.steps.length, retry: message });
      };
      if (shot.error) return again({ no_face: 'No face found', many_faces: 'Only you should be in view', too_far: 'Move closer', bad_image: 'Photo error' }[shot.error] || 'Try again');
      if (a.seen.has(shot.hash)) fail('repeated_frame', 'The camera sent the same picture twice.');
      a.seen.add(shot.hash);
      const own = face.sim(shot.descriptor, ref);
      const need_ = step === 'left' || step === 'right' ? MIN_SIM - TURN_ALLOW : MIN_SIM;
      if (own < need_) {
        if (++a.strikes >= 3) fail('face_mismatch', 'Face does not match.');
        return again('Face not matched. Improve the light and try again');
      }
      if (!face.STEPS[step](shot.pose)) return again('Follow the instruction');
      a.real.push(shot.real);
      if (step === 'front') { // a lookalike check: nobody else enrolled may match this face nearly as well
        const best = Math.max(-1, ...rivalsFor(st.id).map((r) => face.sim(shot.descriptor, r)));
        if (best >= own - RIVAL_GAP) fail('ambiguous_face', 'Your face is too similar to another student. See your lecturer.');
      }
      a.at++;
      if (a.at < a.steps.length) return res.json({ step: a.steps[a.at], index: a.at, total: a.steps.length });
      if (SPOOF_MIN > 0 && realMean(a.real) < SPOOF_MIN) fail('spoof_suspected', 'The camera does not look like a live face.');

      attempts.delete(req.body.attempt);
      const se = db.prepare('SELECT * FROM sessions WHERE id=?').get(a.session);
      const open = db.prepare('SELECT 1 FROM session_checkin WHERE session_id=? AND enabled=1').get(a.session);
      const owner = a.device ? phoneOwner(a.device) : null;
      if (!open || se.status !== 'open' || (owner && owner.id !== st.id)) throw httpError(409, 'Check-in closed before you finished.');
      const out = recordAttendance(se, st, Date.now(), 'face', null);
      if (out.result === 'rejected') throw httpError(409, 'The attendance window has ended.');
      if (a.device) db.prepare('UPDATE students SET device_hash=? WHERE id=?').run(a.device, st.id);
      log(a.session, st.id, 'success', null, a.where);
      if (env.SMS_CONFIRM === '1') sms.send(st, 'confirm', `UMaT Attendance: recorded (${out.status.replace('_', ' ')}).`);
      res.json({ done: true, status: out.status, message: `Attendance recorded: ${out.status.replace('_', ' ')}.` });
    } finally { a.busy = false; }
  });

  // Student asks for a backup code (camera/GPS/phone trouble). Requires having scanned the room's QR code.
  app.post('/api/student/checkin/fallback', studentAuth, (req, res) => {
    const st = fullStudent(req.user.id);
    let sessionId;
    try { sessionId = readQr(req.body?.qr).session_id; } catch (e) {
      // The QR may have rotated while they were struggling: accept a recent genuine scan of this session.
      sessionId = Number(String(req.body?.qr || '').split('.')[0]);
      const ok = db.prepare("SELECT 1 FROM checkin_events WHERE session_id=? AND student_id=? AND outcome='qr_ok' AND created_at>?")
        .get(sessionId, st.id, new Date(Date.now() - 10 * 60000).toISOString());
      if (!ok) throw e;
    }
    sessionFor({ session_id: sessionId }, st.id);
    log(sessionId, st.id, 'qr_ok', null, { ip: req.ip });
    need(st.phone, 'No phone number on your account. See your lecturer to be marked.');
    const r = sendFallback(sessionId, st, 'you requested a backup');
    need(r.queued, 'The SMS could not be queued. See your lecturer to be marked.');
    res.json({ sent: true, phone: '•••• ' + st.phone.slice(-4) });
  });

  return { closeCheckin };
};

function metres(a1, o1, a2, o2) {
  const r = Math.PI / 180, x = Math.sin((a2 - a1) * r / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin((o2 - o1) * r / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(x));
}
