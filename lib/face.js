'use strict';
// Server-side face recognition. The phone only sends camera frames; it never decides whether they match.
const path = require('path');
const crypto = require('crypto');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const MODEL_FILE = process.env.FACE_MODEL_FILE || path.join(__dirname, '..', 'models', 'w600k_mbf.onnx'); // ArcFace, 512-d
const MODELS = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');
let loading, tf, faceapi, jpeg, ort, arc, spoof;

async function load() {
  loading ||= (async () => {
    tf = require('@tensorflow/tfjs');
    require('@tensorflow/tfjs-backend-wasm');
    faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
    jpeg = require('jpeg-js');
    await tf.setBackend('wasm'); await tf.ready();
    await faceapi.nets.tinyFaceDetector.loadFromDisk(MODELS);
    await faceapi.nets.faceLandmark68Net.loadFromDisk(MODELS);
    ort = require('onnxruntime-node');
    arc = await ort.InferenceSession.create(MODEL_FILE, { intraOpNumThreads: 1 });
    const dir = path.join(__dirname, '..', 'models');
    spoof = await Promise.all([['MiniFASNetV2.onnx', 2.7], ['MiniFASNetV1SE.onnx', 4.0]].map(async ([f, scale]) =>
      ({ scale, net: await ort.InferenceSession.create(path.join(dir, f), { intraOpNumThreads: 1 }) })));
  })().catch((e) => { loading = null; throw e; });
  return loading;
}

/** Cosine similarity of two unit vectors (1 = identical). */
const sim = (a, b) => a.reduce((t, v, i) => t + v * b[i], 0);
const unit = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };

// ArcFace expects a 112x112 face aligned to these five points: eyes, nose tip, mouth corners.
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
const mean2 = (pts, ids) => ({ x: ids.reduce((t, i) => t + pts[i].x, 0) / ids.length, y: ids.reduce((t, i) => t + pts[i].y, 0) / ids.length });

/** Least-squares similarity transform (scale + rotation + shift) from detected points to the template. */
function similarity(src) {
  const n = src.length, mx = src.reduce((t, p) => t + p[0], 0) / n, my = src.reduce((t, p) => t + p[1], 0) / n;
  const dx = TEMPLATE.reduce((t, p) => t + p[0], 0) / n, dy = TEMPLATE.reduce((t, p) => t + p[1], 0) / n;
  let a = 0, b = 0, v = 0;
  src.forEach((p, i) => {
    const x = p[0] - mx, y = p[1] - my, u = TEMPLATE[i][0] - dx, w = TEMPLATE[i][1] - dy;
    a += x * u + y * w; b += x * w - y * u; v += x * x + y * y;
  });
  const c = a / v, d = b / v; // x' = c*x - d*y + tx ; y' = d*x + c*y + ty
  return { c, d, tx: dx - (c * mx - d * my), ty: dy - (d * mx + c * my) };
}

/** Probability (0..1) that the camera is looking at a live face rather than a screen or a printout. */
async function realness(img, box) {
  let total = 0;
  for (const { scale, net } of spoof) {
    const W = img.width, H = img.height, sc = Math.min((H - 1) / box.height, (W - 1) / box.width, scale);
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2, w = box.width * sc, h = box.height * sc;
    const x1 = Math.max(0, Math.floor(cx - w / 2)), y1 = Math.max(0, Math.floor(cy - h / 2));
    const x2 = Math.min(W - 1, Math.floor(cx + w / 2)), y2 = Math.min(H - 1, Math.floor(cy + h / 2));
    const cw = x2 - x1 + 1, ch = y2 - y1 + 1, out = new Float32Array(3 * 80 * 80);
    for (let y = 0; y < 80; y++) for (let x = 0; x < 80; x++) {
      const sx = Math.min(W - 1, x1 + Math.floor((x + 0.5) * cw / 80)), sy = Math.min(H - 1, y1 + Math.floor((y + 0.5) * ch / 80)), i = (sy * W + sx) * 3;
      out[y * 80 + x] = img.data[i + 2]; out[6400 + y * 80 + x] = img.data[i + 1]; out[12800 + y * 80 + x] = img.data[i]; // BGR
    }
    const r = await net.run({ input: new ort.Tensor('float32', out, [1, 3, 80, 80]) });
    const l = Array.from(r.output.data), m = Math.max(...l), e = l.map((v) => Math.exp(v - m));
    total += e[1] / e.reduce((a, b) => a + b, 0);
  }
  return total / spoof.length;
}

/** Align the face to 112x112 and return its 512-number ArcFace embedding (unit length). */
async function embed(img, pts) {
  const five = [mean2(pts, [36, 37, 38, 39, 40, 41]), mean2(pts, [42, 43, 44, 45, 46, 47]), pts[30], pts[48], pts[54]].map((p) => [p.x, p.y]);
  const { c, d, tx, ty } = similarity(five), k = c * c + d * d;
  const out = new Float32Array(3 * 112 * 112), W = img.width, H = img.height, px = img.data;
  for (let y = 0; y < 112; y++) for (let x = 0; x < 112; x++) {
    const u = x - tx, w = y - ty, sx = (c * u + d * w) / k, sy = (-d * u + c * w) / k; // inverse transform
    const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
    for (let ch = 0; ch < 3; ch++) {
      const g = (xx, yy) => px[(Math.min(H - 1, Math.max(0, yy)) * W + Math.min(W - 1, Math.max(0, xx))) * 3 + ch];
      const v = g(x0, y0) * (1 - fx) * (1 - fy) + g(x0 + 1, y0) * fx * (1 - fy) + g(x0, y0 + 1) * (1 - fx) * fy + g(x0 + 1, y0 + 1) * fx * fy;
      out[ch * 12544 + y * 112 + x] = (v - 127.5) / 127.5;
    }
  }
  const res = await arc.run({ [arc.inputNames[0]]: new ort.Tensor('float32', out, [1, 3, 112, 112]) });
  return unit(Array.from(res[arc.outputNames[0]].data));
}
const gap = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);

/** Head pose from the 68 landmarks. yaw > 0 means the person turned to THEIR left (unmirrored camera image). */
function pose(pts) {
  const eyeL = pts[36], eyeR = pts[45], nose = pts[30];
  const mid = (eyeL.x + eyeR.x) / 2;
  const yaw = (nose.x - mid) / (gap(eyeL, eyeR) || 1);
  const mouth = gap(pts[62], pts[66]) / (gap(pts[60], pts[64]) || 1);
  return { yaw, mouth };
}
const STEPS = {
  front: (p) => Math.abs(p.yaw) < 0.15 && p.mouth < 0.25,
  left: (p) => p.yaw > 0.22,
  right: (p) => p.yaw < -0.22,
  open: (p) => Math.abs(p.yaw) < 0.2 && p.mouth > 0.4
};

/** data: base64 or data-URL JPEG. Returns { error } or { descriptor, pose, thumb, hash }. */
async function analyseHere(data) {
  await load();
  const b64 = String(data || '').replace(/^data:image\/jpe?g;base64,/, '');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 2000 || buf.length > 600000 || buf[0] !== 0xff || buf[1] !== 0xd8) return { error: 'bad_image' };
  let img;
  try { img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 2.5, maxMemoryUsageInMB: 64 }); }
  catch { return { error: 'bad_image' }; }
  const t = tf.tensor3d(img.data, [img.height, img.width, 3], 'int32');
  try {
    const found = await faceapi.detectAllFaces(t, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.5 }))
      .withFaceLandmarks();
    if (!found.length) return { error: 'no_face' };
    if (found.length > 1) return { error: 'many_faces' };
    const f = found[0];
    if (f.detection.box.width < Math.min(img.width, img.height) * 0.22) return { error: 'too_far' };
    return { descriptor: await embed(img, f.landmarks.positions), real: await realness(img, f.detection.box), pose: pose(f.landmarks.positions), thumb: buf.toString('base64'),
      hash: crypto.createHash('sha256').update(buf).digest('hex') };
  } finally { t.dispose(); }
}

// Recognition is CPU heavy, so it runs in worker threads; the web app and fingerprint readers stay responsive.
const SIZE = Math.max(1, Number(process.env.FACE_WORKERS) || 1);
const pool = [];
let jobId = 0;
function spawn() {
  const w = { jobs: new Map(), thread: new Worker(__filename, { workerData: 'face' }) };
  w.thread.unref();
  w.thread.on('message', ({ id, out, error }) => {
    const j = w.jobs.get(id); if (!j) return;
    w.jobs.delete(id); clearTimeout(j.timer); if (!w.jobs.size) w.thread.unref();
    error ? j.reject(new Error(error)) : j.resolve(out);
  });
  const die = (e) => {
    const i = pool.indexOf(w); if (i >= 0) pool.splice(i, 1);
    for (const j of w.jobs.values()) { clearTimeout(j.timer); j.reject(e instanceof Error ? e : new Error('Face worker stopped')); }
    w.jobs.clear();
  };
  w.thread.on('error', die); w.thread.on('exit', die);
  pool.push(w);
  return w;
}
function run(data) {
  while (pool.length < SIZE) spawn();
  const w = pool.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a));
  return new Promise((resolve, reject) => {
    const id = ++jobId;
    const timer = setTimeout(() => { w.jobs.delete(id); reject(new Error('Face check timed out')); }, 45000);
    w.jobs.set(id, { resolve, reject, timer });
    w.thread.ref();
    w.thread.postMessage({ id, data });
  });
}
const analyse = (data) => run(String(data || ''));
const warmUp = () => run('').then(() => {});

if (!isMainThread && workerData === 'face') {
  parentPort.on('message', async ({ id, data }) => {
    try { await load(); parentPort.postMessage({ id, out: await analyseHere(data) }); }
    catch (e) { parentPort.postMessage({ id, error: e.message }); }
  });
}

/** AES-256-GCM so a stolen database file alone does not expose biometric data. */
function cipher(secret) {
  const key = crypto.scryptSync(secret, 'umat-face-v1', 32);
  return {
    seal(text) {
      const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
    },
    open(blob) {
      const b = Buffer.from(blob, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    }
  };
}
module.exports = { load, analyseHere, warmUp, analyse, cipher, sim, unit, pose, STEPS };
