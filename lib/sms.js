'use strict';
// SMS with a persistent outbox: a failed send is retried with backoff instead of being lost.
const MAX_ATTEMPTS = 5;

/** Ghana numbers -> 233XXXXXXXXX. Other numbers need a leading + and country code. Returns null if invalid. */
function normalisePhone(v) {
  const s = String(v ?? '').replace(/[\s\-().]/g, '');
  if (/^0\d{9}$/.test(s)) return '233' + s.slice(1);
  if (/^[25]\d{8}$/.test(s)) return '233' + s; // Excel drops the leading zero
  if (/^\+?233\d{9}$/.test(s)) return s.replace('+', '');
  if (/^\+[1-9]\d{7,14}$/.test(s)) return s.slice(1);
  return null;
}

function createSms(db, env = process.env) {
  db.exec(`CREATE TABLE IF NOT EXISTS sms_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, phone TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
    next_try INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, created INTEGER NOT NULL)`);
  const provider = env.SMS_PROVIDER || (env.ARKESEL_API_KEY ? 'arkesel' : 'console');
  const sent = []; // console provider only; lets the tests read messages
  const busy = new Set();

  async function transport(phone, message) {
    if (provider === 'console') {
      sent.push({ phone, message });
      if (env.NODE_ENV !== 'test') console.log(`[sms:console] to ${phone}: ${message}`);
      return;
    }
    const r = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
      method: 'POST',
      headers: { 'api-key': env.ARKESEL_API_KEY || '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender: env.SMS_SENDER || 'UMaT', message, recipients: [phone] }),
      signal: AbortSignal.timeout(10000)
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.status !== 'success') throw new Error(`Arkesel ${r.status}: ${body.message || 'send failed'}`);
  }

  async function deliver(id) {
    if (busy.has(id)) return;
    busy.add(id);
    try {
      const m = db.prepare("SELECT * FROM sms_outbox WHERE id=? AND status='queued'").get(id);
      if (!m) return;
      try {
        await transport(m.phone, m.message);
        db.prepare("UPDATE sms_outbox SET status='sent', attempts=attempts+1, message='[sent]' WHERE id=?").run(id);
      } catch (e) {
        const n = m.attempts + 1;
        const dead = n >= MAX_ATTEMPTS || Date.now() > m.expires;
        db.prepare('UPDATE sms_outbox SET status=?, attempts=?, last_error=?, next_try=?, message=? WHERE id=?')
          .run(dead ? 'failed' : 'queued', n, String(e.message).slice(0, 200), Date.now() + 15000 * 2 ** n, dead ? '[not sent]' : m.message, id);
        console.warn(`[sms] attempt ${n} failed: ${e.message}`);
      }
    } finally { busy.delete(id); }
  }

  /** Queue a message to a student. Never throws; returns { queued, reason }. Max 5 per student per hour. */
  function send(student, kind, message, ttlMs = 3600000) {
    try {
      if (!student?.phone) return { queued: false, reason: 'no_phone' };
      const recent = db.prepare('SELECT COUNT(*) n FROM sms_outbox WHERE student_id=? AND created>?').get(student.id, Date.now() - 3600000).n;
      if (recent >= 5) return { queued: false, reason: 'rate_limited' };
      const r = db.prepare('INSERT INTO sms_outbox (student_id,phone,kind,message,expires,created) VALUES (?,?,?,?,?,?)')
        .run(student.id, student.phone, kind, message, Date.now() + ttlMs, Date.now());
      deliver(Number(r.lastInsertRowid)).catch(() => {});
      return { queued: true };
    } catch (e) { console.error('[sms]', e.message); return { queued: false, reason: 'error' }; }
  }

  function retry() {
    db.prepare("UPDATE sms_outbox SET status='failed', message='[expired]' WHERE status='queued' AND expires<?").run(Date.now());
    for (const r of db.prepare("SELECT id FROM sms_outbox WHERE status='queued' AND next_try<=? LIMIT 20").all(Date.now())) deliver(r.id).catch(() => {});
  }
  setInterval(retry, 15000).unref();
  return { send, retry, sent, provider };
}
module.exports = { createSms, normalisePhone };
