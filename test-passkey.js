'use strict';
// Phone lock (passkey), lookalike and screen-spoof tests. A software "phone" signs like a real platform authenticator.
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert'), crypto = require('crypto');
process.env.DB_PATH = path.join(os.tmpdir(), `att-passkey-${Date.now()}.db`);
const PORT = 4567;
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'test-secret', ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'password123', SMS_PROVIDER: 'console', PUBLIC_URL: `http://localhost:${PORT}` });

const face = require('./lib/face');
const unit = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };
const basis = (k) => Array.from({ length: 512 }, (_, i) => (i === k ? 1 : 0));
const POSE = { front: { yaw: 0, mouth: 0 }, left: { yaw: 0.4, mouth: 0 }, right: { yaw: -0.4, mouth: 0 }, open: { yaw: 0, mouth: 0.7 } };
let n = 0;
face.analyse = async (img) => { // "who:pose[:real]"   who = 0..9, or "t0" = a lookalike of person 0
  const [who, p, real] = img.split(':');
  const d = who.startsWith('t') ? unit(basis(Number(who.slice(1))).map((x, i) => x + (i === 100 ? 0.15 : 0))) : basis(Number(who));
  return { descriptor: d, pose: POSE[p], real: real === undefined ? 1 : Number(real), thumb: 'QUJD', hash: String(n++) };
};
const app = require('./server');

// ----- a tiny software authenticator -----
const cbor = (v) => {
  const head = (m, x) => (x < 24 ? Buffer.from([(m << 5) | x]) : x < 256 ? Buffer.from([(m << 5) | 24, x]) : Buffer.from([(m << 5) | 25, x >> 8, x & 255]));
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  const e = v instanceof Map ? [...v] : Object.entries(v);
  return Buffer.concat([head(5, e.length), ...e.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
};
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');
const phone = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }), credId = crypto.randomBytes(32), rpHash = sha('localhost'), origin = `http://localhost:${PORT}`;
  let counter = 0;
  return {
    credId,
    create(o) {
      const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      const authData = Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, credId, cose]);
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: o.challenge, origin, crossOrigin: false }));
      return { id: b64u(credId), rawId: b64u(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(cbor({ fmt: 'none', attStmt: {}, authData })), transports: ['internal'] } };
    },
    get(o, { uv = true, key = privateKey } = {}) {
      const c = Buffer.alloc(4); c.writeUInt32BE(++counter);
      const authData = Buffer.concat([rpHash, Buffer.from([uv ? 0x05 : 0x01]), c]);
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: o.challenge, origin, crossOrigin: false }));
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha(clientDataJSON)]), key);
      return { id: b64u(credId), rawId: b64u(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature) } };
    },
    stranger: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  };
};

(async () => {
  const server = app.listen(PORT), base = `http://127.0.0.1:${PORT}/api`;
  const call = async (method, url, { body, token } = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const ok = (s) => console.log('  ok  -', s);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const admin = (await call('POST', '/auth/login', { body: { email: 'admin@test.local', password: 'password123' } })).json.token;
  const reg = async (ix) => (await call('POST', '/auth/student/register', { body: { full_name: 'S ' + ix, index_number: ix, class_group: 'A', programme: 'CE', year_of_study: '200', password: 'student123', phone: '024000000' + ix } })).json.token;
  const [s1, s2, s3] = [await reg('1'), await reg('2'), await reg('3')];
  const course = (await call('POST', '/courses', { token: admin, body: { code: 'CE 252', title: 'Digital' } })).json.id;
  await call('POST', `/courses/${course}/students`, { token: admin, body: { index_numbers: ['1', '2', '3'] } });
  const session = async () => {
    const id = (await call('POST', '/sessions', { token: admin, body: { course_id: course, class_groups: ['A'], start_time: new Date(Date.now() - 60000).toISOString(), end_time: new Date(Date.now() + 3600000).toISOString() } })).json.id;
    const here = { lat: 5.2965, lng: -1.9961, accuracy: 10 };
    await call('POST', `/sessions/${id}/checkin/open`, { token: admin, body: { ...here, radius_m: 60 } });
    const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(process.env.DB_PATH);
    const nonce = d.prepare('SELECT nonce FROM session_checkin WHERE session_id=?').get(id).nonce; d.close();
    const w = Math.floor(Date.now() / 20000);
    return { id, qr: `${id}.${w}.${crypto.createHmac('sha256', 'test-secret').update(`${id}.${w}.${nonce}`).digest('hex').slice(0, 24)}`, here };
  };
  const lock = async (token, ph) => {
    const o = (await call('POST', '/student/passkey/options', { token, body: { current_password: 'student123' } })).json;
    return call('POST', '/student/passkey/verify', { token, body: { response: ph.create(o) } });
  };
  const enrol = (token, who) => call('POST', '/student/face/enroll', { token, body: { consent: true, current_password: 'student123', images: [1, 2, 3].map(() => `${who}:front`) } });
  const approveAll = async () => { for (const p of (await call('GET', '/face/profiles', { token: admin })).json) if (p.status === 'pending') await call('POST', `/students/${p.student_id}/face/approve`, { token: admin }); };

  const p1 = phone(), p2 = phone(), p3 = phone();
  let r = await enrol(s1, 0); assert.equal(r.status, 400); assert.match(r.json.error, /Lock this phone/); ok('face enrolment needs the phone lock first');
  assert.equal((await lock(s1, p1)).status, 201);
  r = await call('POST', '/student/passkey/options', { token: s2, body: { current_password: 'student123' } });
  r = await call('POST', '/student/passkey/verify', { token: s2, body: { response: p1.create(r.json) } }); assert.equal(r.status, 400); assert.match(r.json.error, /another student/); ok("one phone lock cannot belong to two students");
  r = await call('POST', '/student/passkey/options', { token: s2, body: { current_password: 'wrong' } }); assert.equal(r.status, 403);
  assert.equal((await enrol(s1, 0)).status, 201);
  r = await call('POST', '/student/passkey/options', { token: s2, body: { current_password: 'student123' } });
  const bad = p2.create(r.json); bad.response.clientDataJSON = b64u(Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: 'AAAA', origin: `http://localhost:${PORT}` })));
  r = await call('POST', '/student/passkey/verify', { token: s2, body: { response: bad } }); assert.equal(r.status, 400); ok('wrong challenge rejected at registration');
  await lock(s2, p2); await lock(s3, p3);
  assert.equal((await enrol(s2, 't0')).status, 201); assert.equal((await enrol(s3, 3)).status, 201);
  const pend = (await call('GET', '/face/profiles', { token: admin })).json;
  assert.ok(pend.find((p) => p.index_number === '2').duplicate_of); ok('lookalike face flagged for the approver');
  await approveAll(); await call('POST', '/students/1/face/approve', { token: admin });

  let { id, qr, here } = await session();
  const start = (token) => call('POST', '/student/checkin/start', { token, body: { qr, ...here } });
  const frame = (token, attempt, image) => call('POST', '/student/checkin/frame', { token, body: { attempt, image } });
  const unlock = (token, attempt, resp) => call('POST', '/student/checkin/passkey', { token, body: { attempt, response: resp } });

  let a = (await start(s1)).json; assert.ok(a.passkey && a.passkey.challenge);
  r = await frame(s1, a.attempt, '0:front'); assert.equal(r.status, 403); assert.equal(r.json.reason, 'phone_lock_needed'); ok('no face check before the phone lock is confirmed');
  r = await unlock(s1, a.attempt, p1.get(a.passkey, { uv: false })); assert.equal(r.status, 403); ok('phone lock without Face ID/fingerprint is refused');
  a = (await start(s1)).json;
  r = await unlock(s1, a.attempt, p1.get(a.passkey, { key: p1.stranger })); assert.equal(r.status, 403); ok('forged signature refused');
  a = (await start(s1)).json;
  assert.equal((await unlock(s1, a.attempt, p2.get(a.passkey))).status, 403); ok("another student's phone cannot unlock this account");
  ({ id, qr, here } = await session()); // three failures lock a student out of this class, so use a fresh one
  a = (await start(s1)).json;
  assert.equal((await unlock(s1, a.attempt, p1.get(a.passkey))).status, 200);
  assert.equal((await unlock(s1, a.attempt, p1.get(a.passkey))).status, 410); ok('a signed response cannot be replayed');

  ({ id, qr, here } = await session());
  a = (await start(s3)).json; await unlock(s3, a.attempt, p3.get(a.passkey));
  let step = a.step;
  for (let i = 0; i < 3; i++) { r = await frame(s3, a.attempt, `3:${step}`); step = r.json.step; }
  assert.equal(r.json.done, true); ok('phone lock + QR + location + face records attendance');

  ({ id, qr, here } = await session());
  a = (await start(s3)).json; await unlock(s3, a.attempt, p3.get(a.passkey));
  r = await frame(s3, a.attempt, '3:front:0.1'); step = r.json.step;
  r = await frame(s3, a.attempt, `3:${step}:0.1`); step = r.json.step;
  r = await frame(s3, a.attempt, `3:${step}:0.1`); assert.equal(r.status, 403); assert.equal(r.json.reason, 'spoof_suspected'); ok('a screen or printout (low live score) is rejected');

  ({ id, qr, here } = await session());
  a = (await start(s2)).json; await unlock(s2, a.attempt, p2.get(a.passkey));
  r = await frame(s2, a.attempt, 't0:front'); assert.equal(r.status, 403); assert.equal(r.json.reason, 'ambiguous_face'); ok('a face almost identical to another enrolled student is sent to the lecturer');

  ({ id, qr, here } = await session());
  a = (await start(s3)).json; await unlock(s3, a.attempt, p3.get(a.passkey));
  r = await frame(s3, a.attempt, '0:front'); assert.match(r.json.retry, /not matched/); ok("someone else's face on a student's own phone does not pass");

  console.log('\nPhone-lock tests passed.');
  server.close(); fs.rmSync(process.env.DB_PATH, { force: true }); process.exit(0);
})().catch((e) => { console.error('\nTEST FAILED:', e); process.exit(1); });
