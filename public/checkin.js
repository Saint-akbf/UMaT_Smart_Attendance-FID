/* Phone check-in screens: face setup, QR check-in, lecturer QR board, face approvals. */
'use strict';
let camStream = null, camRun = 0;
function stopCam() { camRun++; camStream?.getTracks().forEach(t => t.stop()); camStream = null; }
addEventListener('hashchange', stopCam);

async function startCam(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw Error('Camera needs a secure (https) address and a supported browser.');
  stopCam();
  const run = camRun;
  const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false })
    .catch(() => { throw Error('Camera access was blocked. Allow it in your browser settings.'); });
  if (run !== camRun) { s.getTracks().forEach(t => t.stop()); throw Error('Cancelled'); }
  camStream = s; video.srcObject = s; await video.play();
}
function snap(video) {
  const c = document.createElement('canvas'), k = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
  c.width = video.videoWidth * k; c.height = video.videoHeight * k;
  c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85);
}
const getPos = () => new Promise(res => {
  if (!navigator.geolocation) return res({});
  navigator.geolocation.getCurrentPosition(p => res({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
    () => res({}), { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 });
});
// ---- Phone lock (passkey): Face ID / fingerprint / screen lock on the phone itself ----
const u8 = b => Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b.length / 4) * 4, '=')), c => c.charCodeAt(0));
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function passkeyCreate(o) {
  if (!window.PublicKeyCredential) throw Error('This browser cannot use Face ID or fingerprint. Update it, or use Chrome or Safari.');
  const c = await navigator.credentials.create({ publicKey: { ...o, challenge: u8(o.challenge), user: { ...o.user, id: u8(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map(x => ({ ...x, id: u8(x.id) })) } }).catch(e => { throw Error(e.name === 'NotAllowedError' ? 'The phone lock was cancelled.' : e.message); });
  return { id: c.id, rawId: b64u(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment, clientExtensionResults: c.getClientExtensionResults(),
    response: { clientDataJSON: b64u(c.response.clientDataJSON), attestationObject: b64u(c.response.attestationObject), transports: c.response.getTransports?.() || [] } };
}
async function passkeyGet(o) {
  const c = await navigator.credentials.get({ publicKey: { ...o, challenge: u8(o.challenge), allowCredentials: (o.allowCredentials || []).map(x => ({ ...x, id: u8(x.id) })) } })
    .catch(e => { throw Error(e.name === 'NotAllowedError' ? 'Face ID or fingerprint was cancelled.' : e.message); });
  return { id: c.id, rawId: b64u(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment, clientExtensionResults: c.getClientExtensionResults(),
    response: { clientDataJSON: b64u(c.response.clientDataJSON), authenticatorData: b64u(c.response.authenticatorData), signature: b64u(c.response.signature),
      userHandle: c.response.userHandle ? b64u(c.response.userHandle) : undefined } };
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const CAM = '<video class="cam" playsinline muted></video>';
const SAY = { front: 'Look straight at the camera', left: 'Turn your head to YOUR left', right: 'Turn your head to YOUR right', open: 'Face the camera and open your mouth wide' };

async function faceView(m) {
  const s = await api('/student/checkin/status');
  m.innerHTML = `<div class="head"><div><h1>Phone check-in</h1><div class="sub">Set up once. In class, scan the QR code on the screen with your phone camera.</div></div></div>
  <div class="card"><h2>Phone number</h2><p class="sub">${s.phone ? 'Current number: ' + esc(s.phone) : 'Add a number so you can receive backup codes.'}</p><button class="btn" id="ph">${s.phone ? 'Change' : 'Add'} number</button></div>
  <div class="card"><h2>Face ID ${badge(s.face === 'approved' ? 'on_time' : s.face === 'pending' ? 'late' : 'absent').replace(/>[^<]*</, '>' + (s.face === 'none' ? 'not set up' : s.face) + '<')}</h2>
  ${s.face === 'approved' ? '<p class="sub">You are ready. To use a different phone or redo your face, ask your lecturer to reset it.</p>' : `
  ${s.face === 'pending' ? '<p class="sub">Waiting for a lecturer to confirm it is you. You can retake it below.</p>' : ''}
  <p class="sub">We store an encrypted numeric template of your face and one photo, used only to confirm class attendance. Staff see the photo to approve it. You can delete it at any time and use the fingerprint reader or your lecturer instead.</p>
  <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="ok" style="width:auto"> I agree to this use of my face data</label>
  <label>Account password<input type="password" id="pw" autocomplete="current-password"></label>
  <p><b>Step 1.</b> ${s.passkey ? '✓ This phone is locked to your account.' : 'Lock this phone to your account. Your phone will ask for Face ID, fingerprint or screen lock.'}</p>
  ${s.passkey ? '' : '<button class="btn" id="lock">Lock this phone</button>'}
  <p><b>Step 2.</b> Take three photos of your face.</p>
  ${CAM}<p class="cam-msg" aria-live="polite"></p><button class="btn p" id="go">Take photos</button>`}
  ${s.face !== 'none' ? '<button class="btn d" id="del">Delete my face data</button>' : ''}</div>`;
  $('#ph').onclick = () => modal('Phone number', field('phone', 'Phone number', 'type="tel" required placeholder="024 123 4567"') + field('current_password', 'Account password', 'type="password" required'),
    async f => { await api('/student/phone', { m: 'POST', b: f }); toast('Saved'); faceView(m); });
  if ($('#del')) $('#del').onclick = guard(async () => { if (confirm('Delete your face data?')) { await api('/student/face', { m: 'DELETE' }); faceView(m); } });
  if ($('#lock')) $('#lock').onclick = guard(async () => {
    if (!$('#pw').value) throw Error('Enter your password first.');
    const o = await api('/student/passkey/options', { m: 'POST', b: { current_password: $('#pw').value } });
    await api('/student/passkey/verify', { m: 'POST', b: { response: await passkeyCreate(o) } });
    toast('Phone locked'); faceView(m);
  });
  if ($('#go')) $('#go').onclick = guard(async () => {
    if (!$('#ok').checked) throw Error('Tick the consent box first.');
    if (!$('#pw').value) throw Error('Enter your password.');
    const v = $('.cam'), msg = $('.cam-msg'), btn = $('#go'); btn.disabled = true;
    try {
      await startCam(v);
      const images = [];
      for (let i = 0; i < 3; i++) { msg.textContent = `Look straight ahead. Photo ${i + 1} of 3…`; await wait(1500); images.push(snap(v)); }
      msg.textContent = 'Checking…';
      await api('/student/face/enroll', { m: 'POST', b: { images, consent: true, current_password: $('#pw').value } });
      toast('Sent for approval'); stopCam(); if (location.hash === '#/face') faceView(m);
    } catch (e) { msg.textContent = e.message; throw e; } finally { btn.disabled = false; stopCam(); }
  });
}

async function checkinView(m, qr) {
  if (user.role !== 'student') { m.innerHTML = '<div class="empty">This QR code is for students to scan.</div>'; return; }
  m.innerHTML = `<div class="head"><div><h1>Class check-in</h1><div class="sub">Stay in the classroom until you see the confirmation.</div></div></div>
  <div class="card" style="text-align:center">${CAM}<h2 class="cam-msg" aria-live="polite">Getting your location…</h2><p class="sub" id="hint"></p>
  <div class="acts" style="justify-content:center"><button class="btn" id="fb" hidden>Send me a backup SMS code</button><a class="btn" href="#/home" style="text-decoration:none">My attendance</a></div></div>`;
  const msg = $('.cam-msg'), hint = $('#hint'), fb = $('#fb'), v = $('.cam');
  const showFallback = () => { fb.hidden = false; };
  fb.onclick = guard(async () => { const r = await api('/student/checkin/fallback', { m: 'POST', b: { qr } }); msg.textContent = 'Code sent to ' + r.phone; hint.textContent = 'Show it to your lecturer in class. You are not marked until they confirm it.'; stopCam(); });
  try {
    const pos = await getPos();
    const start = await api('/student/checkin/start', { m: 'POST', b: { qr, ...pos } });
    if (start.done) { msg.textContent = start.message; v.remove(); return; }
    showFallback();
    if (start.passkey) {
      msg.textContent = 'Confirm with Face ID or fingerprint on your phone';
      await api('/student/checkin/passkey', { m: 'POST', b: { attempt: start.attempt, response: await passkeyGet(start.passkey) } });
    }
    await startCam(v);
    const run = camRun;
    let step = start.step, index = 0;
    while (run === camRun) {
      msg.textContent = `${index + 1}/${start.total}: ${SAY[step]}`;
      await wait(1100);
      if (run !== camRun) return;
      const r = await api('/student/checkin/frame', { m: 'POST', b: { attempt: start.attempt, image: snap(v) } });
      if (r.done) { stopCam(); v.remove(); fb.hidden = true; msg.textContent = '✓ ' + r.message; hint.textContent = ''; return; }
      step = r.step; index = r.index; hint.textContent = r.retry || '';
    }
  } catch (e) {
    stopCam(); msg.textContent = e.message; showFallback();
    hint.textContent = 'You can scan the screen again, or request a backup code.';
  }
}

async function boardView(m, id) {
  const draw = async () => {
    const b = await api(`/sessions/${id}/checkin/board`);
    if (location.hash !== `#/board/${id}`) return;
    m.innerHTML = `<div class="head"><div><div class="sub"><a href="#/session/${id}">Back to session</a></div><h1>${esc(b.course_code)} phone check-in</h1><div class="sub">${b.present} recorded${b.open ? ` · fence ${b.radius_m} m · QR changes every 20 seconds` : ''}</div></div>
    <div class="acts">${b.open ? '<button class="btn" id="full">Full screen QR</button><button class="btn d" id="off">Stop check-in</button>' : ''}</div></div>
    <div class="card" style="text-align:center">${b.open ? `<div id="qr" class="qr">${b.qr}</div><p>Scan with your phone camera</p>` : `
      <p class="sub">Stand in the classroom, then start. Your current location becomes the centre of the allowed area.</p>
      <label style="max-width:240px;margin:12px auto">Radius in metres<input id="rad" type="number" min="20" max="300" value="60"></label><button class="btn p" id="on">Start check-in here</button>`}</div>
    <div class="card"><h2>Needs your attention</h2>${table(['Index', 'Name', 'Problem', ''], b.problems.map(p => `<tr><td class="mono">${esc(p.index_number)}</td><td>${esc(p.full_name)}</td><td>${esc((p.reason || p.outcome).replace(/_/g, ' '))}${p.distance_m ? ` (${Math.round(p.distance_m)} m away)` : ''}</td><td><button class="btn s" data-code="${esc(p.index_number)}">Enter SMS code</button></td></tr>`), 'No problems so far.')}</div>
    ${b.flags.length ? `<div class="card"><h2>Check these in person</h2><p class="sub">Possible faked location.</p>${table(['Index', 'Name', 'Why'], b.flags.map(f => `<tr><td class="mono">${esc(f.index_number)}</td><td>${esc(f.full_name)}</td><td>${esc(f.reason)}</td></tr>`), '')}</div>` : ''}`;
    if ($('#on')) $('#on').onclick = guard(async () => {
      $('#on').disabled = true;
      try { const p = await getPos(); if (p.lat === undefined) throw Error('Could not read your location.'); await api(`/sessions/${id}/checkin/open`, { m: 'POST', b: { ...p, radius_m: Number($('#rad').value) } }); await draw(); }
      finally { if ($('#on')) $('#on').disabled = false; }
    });
    if ($('#off')) $('#off').onclick = guard(async () => { await api(`/sessions/${id}/checkin/close`, { m: 'POST' }); draw(); });
    if ($('#full')) $('#full').onclick = () => { $('#qr').classList.add('big'); $('#qr').onclick = () => $('#qr').classList.remove('big'); };
    document.querySelectorAll('[data-code]').forEach(x => x.onclick = () => modal('Verify backup code', '<p class="sub">Confirm the student is in front of you and matches their ID card.</p>' + field('code', '6-digit code', 'required inputmode="numeric" maxlength="6"'),
      async f => { const r = await api(`/sessions/${id}/checkin/verify-code`, { m: 'POST', b: { index_number: x.dataset.code, code: f.code } }); toast(`${r.student} recorded`); draw(); }, 'Confirm'));
  };
  await draw();
  poll = setInterval(() => {
    if (document.querySelector('dialog') || document.activeElement?.id === 'rad' || !$('#off')) return;
    const big = $('#qr')?.classList.contains('big');
    draw().then(() => { if (big) $('#full')?.click(); }).catch(() => {});
  }, 5000);
}

async function approvalsView(m) {
  const rows = await api('/face/profiles');
  m.innerHTML = `<div class="head"><div><h1>Face approvals</h1><div class="sub">Approve only after comparing the photo with the student or their ID card.</div></div></div>
  <div class="card">${table(['Photo', 'Student', 'Status', ''], rows.map(r => `<tr><td>${r.photo ? `<img src="${r.photo}" alt="Enrolment photo" width="96" style="border-radius:8px">` : '–'}</td>
    <td><b>${esc(r.full_name)}</b><br><span class="mono">${esc(r.index_number)}</span>${r.duplicate_of ? `<br><span class="b absent">Looks like ${esc(r.dup_index)}</span>` : ''}</td><td>${esc(r.status)}<br><span class="sub">Phone lock: ${r.has_passkey ? '✓' : 'not set'}</span></td>
    <td>${r.status === 'pending' ? `<button class="btn s p" data-ok="${r.student_id}">Approve</button> ` : ''}<button class="btn s" data-ph="${r.student_id}">New phone</button> <button class="btn s d" data-rm="${r.student_id}">Reset</button></td></tr>`), 'No face IDs yet.')}</div>`;
  const act = (sel, path, method, ask) => document.querySelectorAll(`[data-${sel}]`).forEach(b => b.onclick = guard(async () => {
    if (ask && !confirm(ask)) return;
    await api(path(b.dataset[sel]), { m: method }); approvalsView(m);
  }));
  act('ok', i => `/students/${i}/face/approve`, 'POST');
  act('ph', i => `/students/${i}/reset-phone`, 'POST', 'Unlink the registered phone? The next successful face check links the new one.');
  act('rm', i => `/students/${i}/face`, 'DELETE', 'Delete this face ID and unlink the phone?');
}

document.head.insertAdjacentHTML('beforeend', `<style>.cam{display:block;width:100%;max-width:360px;margin:12px auto;border-radius:12px;background:#000;transform:scaleX(-1);aspect-ratio:3/4;object-fit:cover}
.qr{background:#fff;border-radius:12px;padding:12px;max-width:420px;margin:auto}.qr svg{display:block;width:100%;height:auto}
.qr.big{position:fixed;inset:0;max-width:none;z-index:20;border-radius:0;display:grid;place-content:center}.qr.big svg{width:min(92vw,92vh)}</style>`);
// The main script already routed once before these views existed.
route();
