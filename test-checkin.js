'use strict';
// Phone check-in flow test. The camera/face model is replaced by a stub so liveness steps can be driven; run: npm test
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
process.env.DB_PATH = path.join(os.tmpdir(), `att-checkin-${Date.now()}.db`);
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'test-secret', ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'password123', SMS_PROVIDER: 'console', REQUIRE_PASSKEY: '0' });

const face = require('./lib/face');
const vec = (x) => Array.from({ length: 512 }, (_, i) => (i === x ? 1 : 0)); // person k = unit vector k; different people are unrelated
const POSE = { front: { yaw: 0, mouth: 0 }, left: { yaw: 0.4, mouth: 0 }, right: { yaw: -0.4, mouth: 0 }, open: { yaw: 0, mouth: 0.7 } };
let n = 0;
face.analyse = async (img) => { // "person:pose"
  if (img === 'crash') throw new Error('model crashed');
  const [who, p] = img.split(':');
  return { descriptor: vec(Number(who)), pose: POSE[p], real: 1, thumb: 'QUJD', hash: String(n++) };
};
const app = require('./server');

(async () => {
  const server = app.listen(0), base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, url, { body, token, cookie } = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...(cookie && { Cookie: cookie }) }, body: body && JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  const ok = (s) => console.log('  ok  -', s);
  const sms = app.locals.sms;
  const admin = (await call('POST', '/auth/login', { body: { email: 'admin@test.local', password: 'password123' } })).json.token;

  let r = await call('POST', '/auth/lecturer/register', { body: { name: 'Fake Lecturer', email: 'f@x.y', password: 'password123' } });
  assert.equal(r.status, 202); assert.ok(!r.json.token);
  r = await call('POST', '/auth/login', { body: { email: 'f@x.y', password: 'password123' } }); assert.equal(r.status, 403); ok('self-registered lecturer has no access until approved');

  const student = async (ix) => (await call('POST', '/auth/student/register', { body: { full_name: 'S ' + ix, index_number: ix, class_group: 'A', programme: 'CE', year_of_study: '200', password: 'student123', phone: '024000000' + ix } })).json.token;
  const s1 = await student('1'), s2 = await student('2');
  const course = (await call('POST', '/courses', { token: admin, body: { code: 'CE 252', title: 'Digital' } })).json.id;
  await call('POST', `/courses/${course}/students`, { token: admin, body: { index_numbers: ['1', '2'] } });
  const newSession = async () => (await call('POST', '/sessions', { token: admin, body: { course_id: course, class_groups: ['A'], start_time: new Date(Date.now() - 60000).toISOString(), end_time: new Date(Date.now() + 3600000).toISOString() } })).json.id;
  const sid = await newSession();
  const here = { lat: 5.2965, lng: -1.9961, accuracy: 10 };
  const qrFor = async (id) => {
    const b = (await call('GET', `/sessions/${id}/checkin/board`, { token: admin })).json;
    assert.ok(b.open && b.qr.includes('<svg'));
    // rebuild the token the same way the server does (the board only exposes it as an image)
    const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(process.env.DB_PATH);
    const c = d.prepare('SELECT nonce FROM session_checkin WHERE session_id=?').get(id); d.close();
    const w = Math.floor(Date.now() / 20000);
    return `${id}.${w}.${require('crypto').createHmac('sha256', 'test-secret').update(`${id}.${w}.${c.nonce}`).digest('hex').slice(0, 24)}`;
  };
  r = await call('POST', `/sessions/${sid}/checkin/open`, { token: admin, body: { ...here, radius_m: 60 } }); assert.equal(r.status, 200); ok('lecturer opens check-in at their location');

  const enrol = (token, who) => call('POST', '/student/face/enroll', { token, body: { consent: true, current_password: 'student123', images: [1, 2, 3].map(() => who + ':front') } });
  const e1 = await enrol(s1, 0); assert.equal(e1.status, 201); const phone1 = e1.cookie;
  let qr = await qrFor(sid);
  r = await call('POST', '/student/checkin/start', { token: s1, cookie: phone1, body: { qr, ...here } }); assert.equal(r.json.reason, 'no_face_id'); ok('unapproved face cannot check in');
  const profiles = (await call('GET', '/face/profiles', { token: admin })).json;
  assert.equal((await call('POST', `/students/${profiles[0].student_id}/face/approve`, { token: admin })).status, 200);
  r = await call('POST', '/student/face/enroll', { token: s2, cookie: phone1, body: { consent: true, current_password: 'student123', images: ['5:front', '5:front', '5:front'] } });
  assert.equal(r.status, 400); assert.match(r.json.error, /another student/); ok("one phone cannot be registered to two students");

  const start = (cookie, extra = {}, token = s1) => call('POST', '/student/checkin/start', { token, cookie, body: { qr, ...here, ...extra } });
  r = await start(phone1, { qr: qr.slice(0, -1) + (qr.endsWith('0') ? '1' : '0') }); assert.equal(r.status, 400);
  const [a, w, m] = qr.split('.'); r = await start(phone1, { qr: `${a}.${w - 10}.${m}` }); assert.equal(r.status, 400); ok('forged and expired QR codes rejected');
  r = await start(phone1, { lat: 5.31 }); assert.equal(r.json.reason, 'too_far'); ok('outside the fence rejected');
  r = await start(phone1, { accuracy: 500 }); assert.equal(r.json.reason, 'weak_location');
  r = await start(undefined); assert.equal(r.json.reason, 'wrong_phone'); ok('unregistered phone rejected');

  const frame = (attempt, image) => call('POST', '/student/checkin/frame', { token: s1, cookie: phone1, body: { attempt, image } });
  // wrong person twice -> SMS backup code
  for (let k = 0; k < 2; k++) {
    const at = (await start(phone1)).json.attempt;
    for (let i = 0; i < 3; i++) r = await frame(at, '9:front');
    assert.equal(r.status, 403); assert.equal(r.json.reason, 'face_mismatch');
  }
  await new Promise((res) => setTimeout(res, 50));
  const code = sms.sent.filter((x) => x.phone === '233240000001').pop().message.match(/code (\d{6})/)[1];
  ok('wrong face rejected; backup code sent by SMS after the second failure');
  r = await call('POST', `/sessions/${sid}/checkin/verify-code`, { token: s1, body: { index_number: '1', code } }); assert.equal(r.status, 403);
  r = await call('POST', `/sessions/${sid}/checkin/verify-code`, { token: admin, body: { index_number: '1', code: code === '000000' ? '111111' : '000000' } }); assert.equal(r.status, 400);
  r = await call('POST', `/sessions/${sid}/checkin/verify-code`, { token: admin, body: { index_number: '1', code } }); assert.equal(r.json.result, 'recorded'); ok('only staff can redeem the backup code');
  assert.equal((await start(phone1)).json.done, true);

  const sid2 = await newSession();
  await call('POST', `/sessions/${sid2}/checkin/open`, { token: admin, body: { ...here, radius_m: 60 } });
  qr = await qrFor(sid2);
  let at = (await start(phone1)).json, step = at.step;
  r = await frame(at.attempt, '0:left'); assert.equal(r.json.retry, 'Follow the instruction'); ok('a still face does not satisfy a different pose');
  for (let i = 0; i < 3; i++) { r = await frame(at.attempt, `0:${step}`); step = r.json.step; }
  assert.equal(r.json.done, true); assert.equal((await frame(at.attempt, '0:front')).status, 410); ok('random-pose check records attendance once; attempt cannot be replayed');

  const sid3 = await newSession();
  await call('POST', `/sessions/${sid3}/checkin/open`, { token: admin, body: { ...here, radius_m: 60 } });
  qr = await qrFor(sid3); at = (await start(phone1)).json;
  const before = sms.sent.length; r = await frame(at.attempt, 'crash'); assert.equal(r.status, 503); await new Promise((res) => setTimeout(res, 50));
  assert.ok(sms.sent.length > before); ok('system failure sends an SMS');
  await call('POST', `/sessions/${sid3}/close`, { token: admin }); await new Promise((res) => setTimeout(res, 50));
  assert.match(sms.sent.at(-1).message, /NOT recorded/); ok('closing the class texts students who failed and are unrecorded');

  console.log('\nCheck-in tests passed.');
  server.close(); fs.rmSync(process.env.DB_PATH, { force: true }); process.exit(0);
})().catch((e) => { console.error('\nTEST FAILED:', e); process.exit(1); });
