'use strict';
// End-to-end smoke test. Run: npm test
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DB_PATH = path.join(os.tmpdir(), `att-test-${Date.now()}.db`);
process.env.JWT_SECRET = 'test-secret';
process.env.ADMIN_EMAIL = 'admin@test.local';
process.env.ADMIN_PASSWORD = 'password123';

const app = require('./server');
const assert = require('assert');

(async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, url, { body, token, key } = {}) => {
    const r = await fetch(base + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(key && { 'x-device-key': key }),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json };
  };
  const ok = (name) => console.log('  ok  -', name);

  // login + setup
  let r = await call('POST', '/auth/login', { body: { email: 'admin@test.local', password: 'password123' } });
  assert.equal(r.status, 200); const token = r.json.token; ok('admin login');

  // Administrator first-login onboarding is saved per admin account.
  r = await call('GET', '/staff/onboarding', { token });
  assert.equal(r.status, 200); assert.equal(r.json.complete, false);
  r = await call('POST', '/staff/onboarding', { token, body: { department: 'Registry / Administration', office: 'Main Administration Block' } });
  assert.equal(r.status, 200); assert.equal(r.json.complete, true);
  ok('administrator onboarding saved and remembered');

  // Student registration + first-login onboarding.
  r = await call('POST', '/auth/student/register', { body: { full_name: 'Student Test', index_number: 'STU-1001', class_group: 'A', programme: 'BSc Computer Science and Engineering', year_of_study: '300', password: 'student123' } });
  assert.equal(r.status, 201); const studentToken = r.json.token;
  r = await call('GET', '/student/onboarding', { token: studentToken });
  assert.equal(r.status, 200); assert.equal(r.json.complete, false);
  r = await call('POST', '/student/onboarding', { token: studentToken, body: { programme: 'BSc Computer Science and Engineering', year_of_study: '300', notification_preference: 'in_app' } });
  assert.equal(r.status, 200); assert.equal(r.json.complete, true);
  r = await call('GET', '/student/onboarding', { token: studentToken });
  assert.equal(r.json.complete, true); ok('student onboarding saved and remembered');

  r = await call('POST', '/auth/login', { body: { email: 'admin@test.local', password: 'wrong' } });
  assert.equal(r.status, 401); ok('bad password rejected');

  // lecturer first-login onboarding is persisted per account
  r = await call('POST', '/lecturers', { token, body: { name: 'Lecturer Test', email: 'lecturer@test.local', password: 'lecturer123' } });
  assert.equal(r.status, 201);
  r = await call('POST', '/auth/login', { body: { email: 'lecturer@test.local', password: 'lecturer123' } });
  assert.equal(r.status, 200); const lecturerToken = r.json.token;
  r = await call('GET', '/lecturer/onboarding', { token: lecturerToken });
  assert.equal(r.status, 200); assert.equal(r.json.complete, false);
  r = await call('POST', '/lecturer/onboarding', { token: lecturerToken, body: { department: 'Computer Science and Engineering', office: 'Block B' } });
  assert.equal(r.status, 200); assert.equal(r.json.complete, true);
  r = await call('GET', '/lecturer/onboarding', { token: lecturerToken });
  assert.equal(r.json.complete, true); ok('lecturer onboarding saved and remembered');

  r = await call('GET', '/admin/overview', { token });
  assert.equal(r.status, 200); assert.equal(r.json.students, 1); ok('admin overview endpoint');

  r = await call('POST', '/devices', { token, body: { name: 'LH-1 reader', venue: 'Lecture Hall 1' } });
  assert.equal(r.status, 201); const key = r.json.api_key; const deviceId = r.json.id; ok('device created');

  r = await call('POST', '/students/bulk', { token, body: { students: [
    { index_number: '1001', full_name: 'Ama Mensah' },
    { index_number: '1002', full_name: 'Kofi Boateng' },
    { index_number: '1003', full_name: 'Esi Owusu' },
    { index_number: '1004', full_name: 'Yaw Darko' },
  ] } });
  assert.equal(r.status, 201); ok('students imported');

  r = await call('POST', '/courses', { token, body: { code: 'CE 252', title: 'Digital Systems' } });
  const courseId = r.json.id;
  r = await call('POST', `/courses/${courseId}/students`, { token, body: { index_numbers: ['1001', '1002', '1003', '1004', '9999'] } });
  assert.equal(r.json.enrolled, 4); assert.deepEqual(r.json.unknown_index_numbers, ['9999']); ok('enrolment');

  // device enrolment of fingerprints
  r = await call('GET', '/device/next-slot', { key }); assert.equal(r.json.slot_id, 1);
  for (const [i, idx] of ['1001', '1002', '1003'].entries()) {
    r = await call('POST', '/device/enroll', { key, body: { index_number: idx, slot_id: i + 1, template_b64: 'AAAA' } });
    assert.equal(r.status, 201);
  }
  r = await call('POST', '/device/enroll', { key, body: { index_number: '1004', slot_id: 1 } });
  assert.equal(r.status, 409); ok('fingerprint enrolment + slot clash blocked');

  // session starting 10 min from now: early_minutes=0, late after 15
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const start = now + 10 * 60000;
  r = await call('POST', '/sessions', { token, body: { class_groups: ['A'],
    course_id: courseId, device_id: deviceId, topic: 'Flip-flops',
    start_time: iso(start), end_time: iso(start + 120 * 60000), early_minutes: 0, late_after_minutes: 15,
  } });
  assert.equal(r.status, 201); const sid = r.json.id; ok('session created');

  r = await call('POST', '/sessions', { token, body: { class_groups: ['A'],
    course_id: courseId, device_id: deviceId, start_time: iso(start), end_time: iso(start + 60000),
  } });
  assert.equal(r.status, 409); ok('overlapping device session blocked');

  r = await call('GET', '/device/session/active', { key });
  assert.equal(r.json.session.id, sid); ok('device sees active session + server time');

  // live scan (now = before start -> early)
  r = await call('POST', '/device/attendance', { key, body: { method: 'fingerprint', slot_id: 1 } });
  assert.equal(r.status, 201); assert.equal(r.json.status, 'early'); ok('fingerprint scan -> early');

  r = await call('POST', '/device/attendance', { key, body: { method: 'fingerprint', slot_id: 1 } });
  assert.equal(r.status, 200); assert.equal(r.json.result, 'duplicate'); ok('duplicate scan ignored');

  // keypad fallback, on-time (5 min after start)
  r = await call('POST', '/device/attendance', { key, body: {
    method: 'keypad', index_number: '1002', scanned_at: iso(start + 5 * 60000) } });
  assert.equal(r.status, 201); assert.equal(r.json.status, 'on_time'); ok('keypad scan -> on_time');

  // offline batch: one late, one unknown slot, one outside window
  r = await call('POST', '/device/attendance/batch', { key, body: { records: [
    { method: 'fingerprint', slot_id: 3, scanned_at: iso(start + 40 * 60000) },
    { method: 'fingerprint', slot_id: 77, scanned_at: iso(start + 41 * 60000) },
    { method: 'keypad', index_number: '1004', scanned_at: iso(start + 300 * 60000) },
  ] } });
  assert.equal(r.json.results[0].status, 'late');
  assert.equal(r.json.results[1].reason, 'unknown_student');
  assert.equal(r.json.results[2].reason, 'no_session'); ok('offline batch sync');

  // bad device key
  r = await call('GET', '/device/session/active', { key: 'nope' });
  assert.equal(r.status, 401); ok('bad device key rejected');

  // report with absentee
  r = await call('GET', `/sessions/${sid}/report`, { token });
  assert.deepEqual(r.json.summary, { early: 1, on_time: 1, late: 1, absent: 1 }); ok('report summary');
  r = await call('GET', `/sessions/${sid}/report?format=csv`, { token });
  assert.ok(r.json.includes('1004') && r.json.includes('absent')); ok('csv export');

  // close, then scan rejected
  r = await call('POST', `/sessions/${sid}/close`, { token });
  assert.equal(r.json.status, 'closed');
  r = await call('POST', '/device/attendance', { key, body: { method: 'keypad', index_number: '1004', session_id: sid } });
  assert.equal(r.status, 422); ok('scan after close rejected');

  // New administrative management endpoints preserve records while allowing edits.
  const studentRows = await call('GET', '/students?q=1001', { token });
  const targetStudent = studentRows.json[0];
  r = await call('PATCH', `/students/${targetStudent.id}`, { token, body: { full_name: 'Ama Mensah Updated' } });
  assert.equal(r.status, 200); ok('admin edits student details');
  r = await call('PATCH', `/devices/${deviceId}`, { token, body: { name: 'LH-1 reader updated', venue: 'Lecture Hall 1' } });
  assert.equal(r.status, 200); ok('admin edits device details');
  r = await call('PATCH', `/courses/${courseId}`, { token, body: { title: 'Digital Systems Updated' } });
  assert.equal(r.status, 200); ok('admin edits course details');

  // A student enrolled in course B cannot scan a normal course-A-only session.
  r = await call('POST', '/courses', { token, body: { code: 'CE 253', title: 'Signals and Systems' } });
  const courseB = r.json.id;
  r = await call('POST', `/courses/${courseB}/students`, { token, body: { index_numbers: ['1004'] } });
  assert.equal(r.json.enrolled, 1);
  const start2 = Date.now() + 10 * 60000;
  r = await call('POST', '/sessions', { token, body: { class_groups: ['A'], course_id: courseB, device_id: deviceId,
    start_time: iso(start2), end_time: iso(start2 + 60 * 60000) } });
  const courseBSession = r.json.id;
  r = await call('POST', '/device/attendance', { key, body: { method: 'keypad', index_number: '1001', session_id: courseBSession } });
  assert.equal(r.status, 422); assert.equal(r.json.reason, 'not_enrolled'); ok('cross-course scan blocked server-side');
  await call('POST', `/sessions/${courseBSession}/close`, { token });

  // Explicit joint sessions allow enrolled students from the listed courses only.
  const start3 = Date.now() + 10 * 60000;
  r = await call('POST', '/sessions', { token, body: { class_groups: ['A'], course_id: courseId, joint_course_ids: [courseB], is_joint: true,
    device_id: deviceId, start_time: iso(start3), end_time: iso(start3 + 60 * 60000) } });
  const jointId = r.json.id;
  r = await call('POST', '/device/attendance', { key, body: { method: 'keypad', index_number: '1004', session_id: jointId } });
  assert.equal(r.status, 201); ok('explicit joint-course enrolment accepted');
  r = await call('POST', `/sessions/${jointId}/attendance/excuse`, { token, body: { index_number: '1003', reason: 'Approved medical absence' } });
  assert.equal(r.status, 200); assert.equal(r.json.status, 'excused'); ok('excused absence requires reason and is recorded separately');
  r = await call('GET', `/sessions/${jointId}/report`, { token });
  assert.equal(r.json.summary.excused, 1); ok('excused status appears in the roster report');

  // =====================================================================
  // ESP32 firmware integration: PINs, keypad course codes, enrolment, fingerprint + fallback attendance
  // =====================================================================
  console.log('\n  -- firmware integration --');
  const idOf = async (ix) => (await call('GET', `/students?q=${ix}`, { token })).json.find((s) => s.index_number === ix).id;

  // PIN rules
  const id1001 = await idOf('1001'), id1002 = await idOf('1002'), id1003 = await idOf('1003'), id1004 = await idOf('1004');
  for (const bad of ['1234', '1111', '12', 'abcd', '987654321']) {
    r = await call('POST', `/students/${id1001}/pin`, { token, body: { pin: bad } });
    assert.equal(r.status, 400, `PIN ${bad} should be refused`);
  }
  ok('weak or malformed PINs refused');
  r = await call('POST', `/students/${id1001}/pin`, { token: lecturerToken, body: { pin: '4829' } });
  assert.equal(r.status, 403); ok('lecturers cannot set a student PIN');
  for (const [id, pin] of [[id1001, '4829'], [id1002, '5827'], [id1004, '7391']]) {
    r = await call('POST', `/students/${id}/pin`, { token, body: { pin } }); assert.equal(r.status, 200);
  }
  ok('admin sets keypad PINs');

  // student self-service PIN
  r = await call('GET', '/student/me', { token: studentToken });
  assert.equal(r.json.device.has_pin, false); assert.equal(r.json.device.fingerprint_enrolled, false);
  r = await call('POST', '/student/pin', { token: studentToken, body: { pin: '6150', current_password: 'wrong-password' } });
  assert.equal(r.status, 403);
  r = await call('POST', '/student/pin', { token: studentToken, body: { pin: '6150', current_password: 'student123' } });
  assert.equal(r.status, 200);
  r = await call('GET', '/student/me', { token: studentToken });
  assert.equal(r.json.device.has_pin, true); ok('student sets own PIN (needs account password)');

  // keypad course codes
  r = await call('POST', '/courses', { token, body: { code: 'CE 311', title: 'Microprocessors' } });
  const ce311 = r.json; assert.equal(ce311.keypad_code, '311');
  r = await call('POST', '/courses', { token, body: { code: 'MATH', title: 'Maths', keypad_code: '88' } });
  assert.equal(r.json.keypad_code, '88');
  r = await call('POST', '/courses', { token, body: { code: 'BAD', title: 'Bad', keypad_code: 'ab' } });
  assert.equal(r.status, 400);
  r = await call('GET', '/courses', { token });
  assert.equal(r.json.find((c) => c.code === 'CE 252').keypad_code, '252'); ok('keypad course code = custom code or digits of the course code');
  await call('POST', `/courses/${ce311.id}/students`, { token, body: { index_numbers: ['1001', '1002', '1004'] } });

  // a second device, serving CE 311 right now
  r = await call('POST', '/devices', { token, body: { name: 'LH-2 reader', venue: 'Lecture Hall 2' } });
  const key2 = r.json.api_key, device2 = r.json.id;
  r = await call('POST', '/devices', { token, body: { name: 'Idle reader' } });
  const keyIdle = r.json.api_key;
  const t0 = Date.now();
  r = await call('POST', '/sessions', { token, body: { class_groups: ['A'], course_id: ce311.id, device_id: device2, topic: 'Interrupts',
    start_time: iso(t0 - 5 * 60000), end_time: iso(t0 + 60 * 60000), early_minutes: 0, late_after_minutes: 15 } });
  assert.equal(r.status, 201); const live311 = r.json.id;

  r = await call('POST', '/device/course', { key: key2, body: { course_code: '311' } });
  assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.course_name, 'Microprocessors');
  r = await call('POST', '/device/course', { key: key2, body: { course_code: '999' } });
  assert.equal(r.status, 404); assert.equal(r.json.reason, 'code_mismatch'); assert.equal(r.json.ok, false);
  r = await call('POST', '/device/course', { key: keyIdle, body: { course_code: '311' } });
  assert.equal(r.json.reason, 'no_session');
  r = await call('POST', '/device/course', { key: 'nope', body: { course_code: '311' } });
  assert.equal(r.status, 401); assert.equal(r.json.ok, false); assert.ok(r.json.message);
  ok('device course lookup by keypad code (wrong code, idle device, bad key)');

  // enrolment on the device: Index + PIN, slot reserved, confirmed once
  r = await call('POST', '/device/enroll/start', { key: key2, body: { index_number: '0000', reference_number: '4829' } });
  assert.equal(r.status, 404); assert.equal(r.json.reason, 'not_registered');
  r = await call('POST', '/device/enroll/start', { key: key2, body: { index_number: '1003', reference_number: '4829' } });
  assert.equal(r.json.reason, 'no_pin');
  r = await call('POST', '/device/enroll/start', { key: key2, body: { index_number: '1004', reference_number: '0000' } });
  assert.equal(r.status, 403); assert.equal(r.json.reason, 'wrong_pin');
  r = await call('POST', '/device/enroll/start', { key: key2, body: { index_number: '1001', reference_number: '4829' } });
  assert.equal(r.status, 409); assert.equal(r.json.reason, 'already_enrolled');   // 1001 has slot 1 from the earlier test
  r = await call('POST', '/device/enroll/confirm', { key: key2, body: { index_number: '1004', fingerprint_id: 4 } });
  assert.equal(r.status, 409); assert.equal(r.json.reason, 'enrol_expired');       // cannot confirm without start
  r = await call('POST', '/device/enroll/start', { key: key2, body: { index_number: '1004', reference_number: '7391' } });
  assert.equal(r.status, 200); assert.equal(r.json.fingerprint_id, 4); assert.equal(r.json.name, 'Yaw Darko');
  r = await call('POST', '/device/enroll/confirm', { key: key2, body: { index_number: '1004', fingerprint_id: 5 } });
  assert.equal(r.status, 409);                                                       // wrong slot
  r = await call('POST', '/device/enroll/confirm', { key: key2, body: { index_number: '1004', fingerprint_id: 4 } });
  assert.equal(r.status, 201);
  r = await call('POST', '/device/enroll/confirm', { key: key2, body: { index_number: '1004', fingerprint_id: 4 } });
  assert.equal(r.status, 409); ok('enrolment needs Index + PIN, reserves a slot, confirms once');

  // attendance, firmware format
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', fingerprint_id: 1 } });
  assert.equal(r.status, 201); assert.equal(r.json.status, 'on_time'); assert.equal(r.json.status_label, 'On time');
  assert.equal(r.json.message, 'Attendance Successful'); assert.equal(r.json.name, 'Ama Mensah Updated');
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', fingerprint_id: 1 } });
  assert.equal(r.status, 200); assert.equal(r.json.already, true);
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', fingerprint_id: 3 } });
  assert.equal(r.status, 422); assert.equal(r.json.reason, 'not_enrolled');
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', fingerprint_id: 99 } });
  assert.equal(r.status, 422); assert.equal(r.json.reason, 'unknown_student');
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '999', fingerprint_id: 4 } });
  assert.equal(r.status, 404);
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', fingerprint_id: 4 } });
  assert.equal(r.status, 201); ok('fingerprint attendance via course code (recorded, duplicate, not enrolled, unknown slot, wrong code)');

  // keypad fallback with PIN + lockout
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', index_number: '1002', reference_number: '5827' } });
  assert.equal(r.status, 201); assert.equal(r.json.method, 'keypad');
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', index_number: '5555555', reference_number: '5827' } });
  assert.equal(r.status, 403); assert.equal(r.json.message, 'Wrong index or PIN');
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', index_number: '1003', reference_number: '1357' } });
  assert.equal(r.json.reason, 'no_pin');
  ok('keypad fallback: Index + PIN accepted; unknown index looks like a wrong PIN');

  for (let i = 0; i < 4; i++) {
    r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', index_number: '1001', reference_number: '0000' } });
    assert.equal(r.json.reason, 'wrong_pin');
  }
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', index_number: '1001', reference_number: '0000' } });
  assert.equal(r.status, 423); assert.equal(r.json.reason, 'pin_locked');
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', index_number: '1001', reference_number: '4829' } });
  assert.equal(r.status, 423); ok('PIN locks after repeated wrong attempts (even the right PIN is refused while locked)');
  r = await call('POST', `/students/${id1001}/pin`, { token, body: { pin: '4829' } });
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', index_number: '1001', reference_number: '4829' } });
  assert.equal(r.status, 200); assert.equal(r.json.already, true); ok('admin PIN reset clears the lock');

  // fingerprint reset: sensor wipe is queued, handed to the device on heartbeat, acknowledged
  r = await call('GET', '/device/session/active', { key: key2 });
  assert.deepEqual(r.json.delete_slots, []); assert.equal(r.json.session.keypad_code, '311');
  r = await call('DELETE', `/students/${id1004}/fingerprint`, { token: lecturerToken });
  assert.equal(r.status, 403);
  r = await call('DELETE', `/students/${id1004}/fingerprint`, { token });
  assert.equal(r.status, 200); assert.equal(r.json.slot_id, 4);
  r = await call('DELETE', `/students/${id1004}/fingerprint`, { token });
  assert.equal(r.status, 404);
  r = await call('GET', '/device/session/active', { key: key2 });
  assert.deepEqual(r.json.delete_slots, [4]);
  r = await call('POST', '/device/attendance', { key: key2, body: { course_code: '311', fingerprint_id: 4 } });
  assert.equal(r.json.reason, 'unknown_student');                                   // already scanned this session, but the slot is no longer mapped
  r = await call('POST', '/device/sync/ack', { key: key2, body: { slots: [4] } });
  assert.equal(r.json.acknowledged, 1);
  r = await call('GET', '/device/session/active', { key: key2 });
  assert.deepEqual(r.json.delete_slots, []); ok('fingerprint reset queues a sensor wipe, device collects and acknowledges it');

  // re-enrol into a slot that is queued for wiping: the wipe is cancelled so the new template is never deleted
  await call('DELETE', `/students/${id1002}/fingerprint`, { token });
  r = await call('GET', '/device/session/active', { key: key2 });
  assert.deepEqual(r.json.delete_slots, [2]);
  r = await call('POST', '/device/enroll/start', { key: key2, body: { index_number: '1002', reference_number: '5827' } });
  assert.equal(r.json.fingerprint_id, 2);
  await call('POST', '/device/enroll/confirm', { key: key2, body: { index_number: '1002', fingerprint_id: 2 } });
  r = await call('GET', '/device/session/active', { key: key2 });
  assert.deepEqual(r.json.delete_slots, []); ok('re-enrolling into a slot queued for wiping cancels the wipe');

  // deactivated students cannot scan
  r = await call('DELETE', `/students/${id1003}`, { token }); assert.equal(r.status, 200);
  r = await call('POST', '/device/attendance', { key: key2, body: { method: 'fingerprint', slot_id: 3, session_id: live311 } });
  assert.equal(r.json.reason, 'unknown_student'); ok('deactivated student fingerprint is rejected');

  // generic (non-firmware) format still works on the same endpoint
  r = await call('POST', '/device/attendance', { key: key2, body: { method: 'keypad', index_number: '1004' } });
  assert.equal(r.status, 200); assert.equal(r.json.result, 'duplicate'); ok('generic device attendance format still works');

  // sensor capacity: slots are capped
  r = await call('GET', '/device/next-slot', { key: key2 });
  assert.ok(r.json.slot_id >= 1);

  // device key rotation and ready-to-flash config.h
  r = await call('POST', `/devices/${device2}/rotate-key`, { token: lecturerToken });
  assert.equal(r.status, 403);
  r = await call('POST', `/devices/${device2}/rotate-key`, { token });
  assert.equal(r.status, 200); const newKey = r.json.api_key; assert.notEqual(newKey, key2);
  r = await call('GET', '/device/session/active', { key: key2 }); assert.equal(r.status, 401);
  r = await call('GET', '/device/session/active', { key: newKey }); assert.equal(r.status, 200);
  ok('rotated device key replaces the old one');
  r = await call('POST', '/admin/firmware-config', { token, body: { api_key: newKey, server_url: 'http://192.168.1.50:3000/', wifi_ssid: 'My "Home" WiFi', wifi_password: 'p@ss\\word' } });
  assert.equal(r.status, 200); assert.ok(r.json.includes(`#define DEVICE_KEY    "${newKey}"`), 'key written');
  assert.ok(r.json.includes('#define SERVER_BASE   "http://192.168.1.50:3000"'), 'trailing slash removed');
  assert.ok(r.json.includes('My \\"Home\\" WiFi') && r.json.includes('p@ss\\\\word'), 'strings escaped for C');
  assert.ok(r.json.includes('#define FP_RX_PIN 16'), 'pins untouched');
  r = await call('POST', '/admin/firmware-config', { token, body: { api_key: 'short', server_url: 'http://x' } });
  assert.equal(r.status, 400);
  r = await call('POST', '/admin/firmware-config', { token: lecturerToken, body: { api_key: newKey, server_url: 'http://x.local' } });
  assert.equal(r.status, 403); ok('firmware config.h is generated from the real firmware template (admin only, escaped)');

  // device list shows what each reader is serving
  r = await call('GET', '/devices', { token });
  assert.equal(r.json.find((d) => d.id === device2).serving_course, 'CE 311'); ok('device list shows the class each reader is serving');

  console.log('\nAll tests passed.');
  server.close();
  fs.rmSync(process.env.DB_PATH, { force: true });
})().catch((e) => { console.error('\nTEST FAILED:', e); process.exit(1); });
