// Clipmint transcription worker: Whisper running fully in the browser (no API key).
import { pipeline, env } from './vendor/transformers.min.js';
import './packs.js';

const base = new URL('./', self.location.href).href;
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = new URL('./models/', self.location.href).pathname; // path form so the local file check runs
env.useBrowserCache = false;
env.backends.onnx.wasm.wasmPaths = {
  mjs: base + 'ort/ort-wasm-simd-threaded.mjs',
  wasm: base + 'ort/ort-wasm-simd-threaded.wasm',
};
// multi-threaded speech model when the page is cross-origin isolated (desktop app); single thread otherwise
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
// serve packed model weights (stored as text parts) through transformers' fetch
const baseFetch = env.fetch || fetch;
env.fetch = async (url, opts) => {
  const key = await self.Packs.packedKey(String(url));
  if (key) {
    const blob = await self.Packs.loadPacked(key, (p) => self.postMessage({ type: 'load', file: key, progress: p * 100 }));
    return new Response(blob, { status: 200, headers: { 'content-length': String(blob.size), 'content-type': 'application/octet-stream' } });
  }
  return baseFetch(url, opts);
};

let asr = null, asrKey = '';
// Fast = built-in whisper-tiny. Accurate/Best download a bigger model once from Hugging Face and keep it cached.
const MODELS = { accurate: 'Xenova/whisper-base', best: 'Xenova/whisper-small' };
async function load(quality = 'fast', language = 'english') {
  const en = language === 'english';
  let id = 'Xenova/whisper-tiny', remote = false;
  if (MODELS[quality]) { id = MODELS[quality] + (en ? '.en' : ''); remote = true; }
  if (asr && asrKey === id) return { asr, id };
  const progress_callback = (p) => { if (p.status === 'progress') self.postMessage({ type: 'load', file: p.file, progress: p.progress }); };
  if (remote) {
    try {
      env.allowRemoteModels = true; env.useBrowserCache = true;
      asr = await pipeline('automatic-speech-recognition', id, { device: 'wasm', dtype: 'q8', progress_callback });
      asrKey = id;
      return { asr, id };
    } catch (e) {
      self.postMessage({ type: 'note', message: `Couldn't download the ${quality} speech model (${String(e.message || e).slice(0, 80)}). Using the built-in fast model.` });
    } finally { env.allowRemoteModels = false; env.useBrowserCache = false; }
    id = 'Xenova/whisper-tiny';
    if (asr && asrKey === id) return { asr, id };
  }
  asr = await pipeline('automatic-speech-recognition', id, { device: 'wasm', dtype: 'q8', progress_callback });
  asrKey = id;
  return { asr, id };
}

/* ---------- speech activity (20 ms frames) ---------- */
const SR = 16000, FR = 320; // 20 ms
function voicing(audio) {
  const n = Math.floor(audio.length / FR), rms = new Float32Array(n);
  for (let i = 0; i < n; i++) { let q = 0; const o = i * FR; for (let j = 0; j < FR; j += 2) q += audio[o + j] * audio[o + j]; rms[i] = Math.sqrt(q / (FR / 2)); }
  const sorted = Float32Array.from(rms).sort();
  const floor = sorted[Math.floor(n * 0.1)] || 0, p90 = sorted[Math.floor(n * 0.9)] || 0;
  const thr = Math.max(0.006, floor * 2.5, p90 * 0.1);
  const v = new Uint8Array(n);
  for (let i = 0; i < n; i++) v[i] = rms[i] > thr ? 1 : 0;
  // close tiny gaps (inside words) and drop clicks
  const fill = (val, maxLen) => { let st = -1; for (let i = 0; i <= n; i++) { const on = i < n && v[i] === val; if (on && st < 0) st = i; if (!on && st >= 0) { if (i - st <= maxLen && st > 0 && i < n) for (let k = st; k < i; k++) v[k] = 1 - val; st = -1; } } };
  fill(0, 6); fill(1, 3);
  return { v, rms, n };
}
// cut the audio into chunks that start and end in pauses (≤ 28 s), so words are never split between windows
function speechChunks(vo) {
  const { v, rms, n } = vo, regions = [];
  let st = -1;
  for (let i = 0; i <= n; i++) { const on = i < n && v[i]; if (on && st < 0) st = i; if (!on && st >= 0) { regions.push([st, i]); st = -1; } }
  const merged = [];
  for (const r of regions) { const last = merged[merged.length - 1]; if (last && r[0] - last[1] < 25) last[1] = r[1]; else merged.push([...r]); } // join if gap < 0.5 s
  const MAX = 1400, chunks = []; // 28 s in frames
  let cur = null;
  const push = (a, b) => chunks.push([Math.max(0, a - 10), Math.min(n, b + 10)]); // 0.2 s padding
  for (const [a, b] of merged) {
    if (cur && b - cur[0] <= MAX) { cur[1] = b; continue; }
    if (cur) push(cur[0], cur[1]);
    cur = [a, b];
    while (cur[1] - cur[0] > MAX) { // one long run of talking: cut at the quietest frame in its last 8 s
      let best = cur[0] + MAX, low = Infinity;
      for (let i = cur[0] + MAX - 400; i < cur[0] + MAX; i++) if (rms[i] < low) { low = rms[i]; best = i; }
      push(cur[0], best); cur = [best, cur[1]];
    }
  }
  if (cur) push(cur[0], cur[1]);
  return chunks;
}
// spread a line's words over the voiced frames inside it, so captions follow the actual speech
function toWords(text, s, e, vo) {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return [];
  const f0 = Math.max(0, Math.floor(s * 50)), f1 = Math.min(vo.n, Math.ceil(e * 50));
  const voiced = [];
  for (let i = f0; i < f1; i++) if (vo.v[i]) voiced.push(i);
  const weights = parts.map((w) => Math.max(2, w.replace(/[^\p{L}\p{N}]/gu, '').length + 1));
  const total = weights.reduce((a, b) => a + b, 0);
  if (voiced.length < parts.length * 3) { // too little detected speech: fall back to even spread
    const span = Math.max(0.2, e - s); let t = s;
    return parts.map((w, i) => { const d = (span * weights[i]) / total; const o = { w, s: +t.toFixed(3), e: +(t + d).toFixed(3) }; t += d; return o; });
  }
  let acc = 0;
  return parts.map((w, i) => {
    const a = Math.floor((acc / total) * voiced.length); acc += weights[i];
    const b = Math.max(a, Math.ceil((acc / total) * voiced.length) - 1);
    return { w, s: +(voiced[a] / 50).toFixed(3), e: +((voiced[Math.min(b, voiced.length - 1)] + 1) / 50).toFixed(3) };
  });
}
/* ---------- hallucination filters (Whisper loops on music, noise and silence) ---------- */
const norm = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').replace(/\s+/g, ' ').trim();
const JUNK = /^(thank you\.?|thanks for watching!?|thank you for watching!?|subtitles by.*|please subscribe.*|you|bye\.?|\.+|♪+|\[.*\]|\(.*\))$/i;
function collapseLoops(text) {
  // "I'm just like, I'm just like, I'm just like," -> "I'm just like,"
  const w = text.split(/\s+/);
  for (let n = 1; n <= 8; n++) {
    for (let i = 0; i + n * 3 <= w.length; i++) {
      const key = norm(w.slice(i, i + n).join(' '));
      if (!key) continue;
      let r = 1;
      while (i + (r + 1) * n <= w.length && norm(w.slice(i + r * n, i + (r + 1) * n).join(' ')) === key) r++;
      if (r >= (n === 1 ? 4 : 3)) { w.splice(i + n, (r - 1) * n); }
    }
  }
  return w.join(' ');
}
function voicedShare(s, e, vo) { const f0 = Math.floor(s * 50), f1 = Math.min(vo.n, Math.ceil(e * 50)); let v = 0; for (let i = f0; i < f1; i++) v += vo.v[i]; return f1 > f0 ? v / (f1 - f0) : 0; }
function snap(s, e, vo) { // pull a line's edges onto where the speech starts and stops
  let a = Math.max(0, Math.floor(s * 50)), b = Math.min(vo.n - 1, Math.ceil(e * 50));
  const lim = 25; // up to 0.5 s
  let i = a; while (i < b && i - a < lim && !vo.v[i]) i++; if (vo.v[i]) a = i; else { i = a; while (i > 0 && a - i < 15 && !vo.v[i - 1]) i--; }
  let j = b; while (j > a && b - j < lim && !vo.v[j]) j--; if (vo.v[j]) b = j + 1;
  return [a / 50, Math.max(a / 50 + 0.2, b / 50)];
}
function clean(segments, vo) {
  const out = [];
  for (const sg of segments) {
    let text = collapseLoops(sg.text.trim());
    const k = norm(text);
    if (!k || JUNK.test(text.trim())) continue;
    const words = k.split(' ').length, dur = sg.e - sg.s, share = voicedShare(sg.s, sg.e, vo);
    if (share < 0.12) continue; // text over silence or steady noise: a hallucination
    if (words / Math.max(0.3, dur * Math.max(share, 0.3)) > 9) continue; // impossibly fast speech
    const prev = out[out.length - 1], prev2 = out[out.length - 2];
    if (prev && norm(prev.text) === k && (dur < 2 || (prev2 && norm(prev2.text) === k))) { prev.e = Math.max(prev.e, sg.e); continue; } // repeated line
    const [s, e] = snap(sg.s, sg.e, vo);
    out.push({ s: +s.toFixed(3), e: +e.toFixed(3), text });
  }
  for (let i = 0; i < out.length; i++) { if (out[i + 1] && out[i].e > out[i + 1].s) out[i].e = Math.max(out[i].s + 0.1, out[i + 1].s); }
  return out.map((sg) => ({ ...sg, words: toWords(sg.text, sg.s, sg.e, vo) }));
}
self.onmessage = async (ev) => {
  const { type, audio, language, quality } = ev.data;
  if (type !== 'transcribe') return;
  try {
    const { asr: model, id } = await load(quality, language);
    self.postMessage({ type: 'ready', model: id });
    const vo = voicing(audio), chunks = speechChunks(vo);
    const totalFrames = chunks.reduce((a, [x, y]) => a + (y - x), 0) || 1;
    let doneFrames = 0;
    const raw = [];
    for (const [f0, f1] of chunks) {
      const slice = audio.subarray(f0 * FR, Math.min(audio.length, f1 * FR)), t0 = f0 / 50;
      const opts = { return_timestamps: true, task: 'transcribe' };
      if (language && language !== 'auto' && !/\.en$/.test(id)) opts.language = language;
      if (/\.en$/.test(id)) delete opts.task;
      const out = await model(slice, opts);
      const cks = out.chunks && out.chunks.length ? out.chunks : [{ text: out.text, timestamp: [0, slice.length / SR] }];
      const fresh = [];
      for (const c of cks) {
        const txt = (c.text || '').trim(); if (!txt) continue;
        let [s, e] = c.timestamp;
        s = (s ?? 0) + t0; e = (e ?? slice.length / SR) + t0;
        e = Math.min(e, f1 / 50); if (e <= s) e = s + 0.5;
        fresh.push({ s, e, text: txt });
      }
      raw.push(...fresh);
      doneFrames += f1 - f0;
      self.postMessage({ type: 'progress', done: doneFrames / totalFrames, segments: clean(fresh, vo) });
    }
    self.postMessage({ type: 'done', segments: clean(raw, vo) });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
