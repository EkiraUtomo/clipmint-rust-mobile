/* Clipmint — long video to short clips, entirely in the browser.
   Pipeline: decode audio -> Whisper (worker) -> Claude picks + scores clips -> face tracking -> canvas render -> MediaRecorder export */
{
const $ = (id) => document.getElementById(id);
const S = {
  file: null, url: '', duration: 0, vw: 1280, vh: 720,
  segments: [], words: [], clips: [], importedSegs: null,
  current: null, playing: false, exporting: false,
};

/* ---------- caption templates ---------- */
const TEMPLATES = {
  hustle:    { name: 'Hustle',      font: '900 {s}px Montserrat, sans-serif', per: 3, upper: true, stroke: 0.2, shadow: 0.06, entry: 'pop', activeColor: true, activeScale: 0.1, altKw: true, hi: '#ffd600', hi2: '#2bff88' },
  bounce:    { name: 'Bounce',      font: '400 {s}px "Luckiest Guy", sans-serif', per: 2, upper: true, stroke: 0.24, shadow: 0.09, entry: 'pop', activeColor: true, activeScale: 0.16, tilt: true, altKw: true, kwScale: 0.1, scale: 1.12, hi: '#ffe600', hi2: '#39ff6a' },
  highlight: { name: 'Highlighter', font: '400 {s}px "Archivo Black", sans-serif', per: 3, upper: true, stroke: 0.13, entry: 'pop', box: true, boxText: '#000', activeScale: 0.06, hi: '#a6ff00', hi2: '#ff6a3d' },
  neon:      { name: 'Neon',        font: '800 {s}px Poppins, sans-serif', per: 3, upper: false, glow: true, activeColor: true, entry: 'fade', shadow: 0.03, activeScale: 0.06, hi: '#00e5ff', hi2: '#ff3df0' },
  deepdive:  { name: 'Deep Dive',   font: '700 {s}px Poppins, sans-serif', per: 6, upper: false, lower: true, dim: true, activeColor: true, shadow: 0.05, entry: 'slide', scale: 0.86, lh: 1.22, hi: '#6ef3ff', hi2: '#ffd23f' },
  karaoke:   { name: 'Karaoke',     font: '800 {s}px Montserrat, sans-serif', per: 5, upper: false, wipe: true, stroke: 0.16, entry: 'fade', scale: 0.9, hi: '#19e08a', hi2: '#ffd23f' },
  cinema:    { name: 'Cinema',      font: '400 {s}px "Bebas Neue", sans-serif', per: 3, upper: true, reveal: true, spacing: 0.04, shadow: 0.08, entry: 'none', scale: 1.35, lh: 1.0, hi: '#ffcc33', hi2: '#ff5a36' },
  marker:    { name: 'Marker',      font: '400 {s}px "Permanent Marker", sans-serif', per: 3, upper: false, stroke: 0.14, underline: true, entry: 'pop', activeScale: 0.08, hi: '#ffe14d', hi2: '#ff4d6d' },
  clean:     { name: 'Clean',       font: '700 {s}px Figtree, sans-serif', per: 7, upper: false, pill: 'rgba(0,0,0,.62)', activeColor: true, entry: 'fade', scale: 0.78, lh: 1.3, hi: '#ffe14d', hi2: '#7dffb2' },
};
const tplSel = $('tpl');
tplSel.innerHTML = Object.entries(TEMPLATES).map(([k, t]) => `<option value="${k}">${t.name}</option>`).join('');

/* ---------- helpers ---------- */
const fmt = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60), x = Math.floor(s % 60); return `${m}:${String(x).padStart(2, '0')}`; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const FILLER = /^(um+|uh+|uhm+|erm+|ah+|hmm+|mm+)[.,!?]*$/i;
const scoreColor = (v) => v >= 85 ? '#12b76a' : v >= 70 ? '#7fd858' : v >= 55 ? '#f5b83d' : '#f07a4f';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- Claude availability ---------- */
let sampleFn = null, downloads = null;
// Standalone mode (GitHub Pages, desktop app, local server): no Claude artifact runtime, so AI runs on the
// viewer's own API key (free Groq/Gemini tiers work) and files save through a normal browser download.
const STANDALONE = !window.claude;
const AI_PROVIDERS = {
  off:        { name: 'Off — offline scoring' },
  groq:       { name: 'Groq (free tier)', base: 'https://api.groq.com/openai/v1', keyUrl: 'https://console.groq.com/keys', pick: /llama-3\.3-70b|llama.*70b|gpt-oss-120b|qwen|llama/i },
  gemini:     { name: 'Google Gemini (free tier)', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keyUrl: 'https://aistudio.google.com/apikey', pick: /gemini-.*flash/i },
  anthropic:  { name: 'Claude API (Anthropic)', base: 'https://api.anthropic.com/v1', keyUrl: 'https://console.anthropic.com/settings/keys', pick: /sonnet|haiku/i },
  openai:     { name: 'OpenAI', base: 'https://api.openai.com/v1', keyUrl: 'https://platform.openai.com/api-keys', pick: /gpt-.*mini|gpt-4o/i },
  openrouter: { name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', keyUrl: 'https://openrouter.ai/keys', pick: /free/i },
};
function aiCfg() { try { return JSON.parse(localStorage.getItem('clipmint-ai') || 'null') || { provider: 'off' }; } catch { return { provider: 'off' }; } }
function aiHeaders(c) {
  if (c.provider === 'anthropic') return { 'x-api-key': c.key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true', 'content-type': 'application/json' };
  return { Authorization: 'Bearer ' + c.key, 'content-type': 'application/json' };
}
async function aiModels(c) {
  const P = AI_PROVIDERS[c.provider];
  const r = await fetch(P.base + '/models', { headers: aiHeaders(c) });
  if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? 'That key was not accepted' : 'Could not reach ' + P.name + ' (' + r.status + ')');
  const j = await r.json();
  return (j.data || j.models || []).map((m) => String(m.id || m.name || '').replace(/^models\//, '')).filter(Boolean).sort();
}
function parseJSONText(t) {
  t = String(t).replace(/```(json)?/g, '').trim();
  try { return JSON.parse(t); } catch {}
  const a = Math.min(...['{', '['].map((ch) => { const i = t.indexOf(ch); return i < 0 ? 1e9 : i; })), b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (a < 1e9 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('AI answer was not JSON');
}
function makeSample(c) {
  const P = AI_PROVIDERS[c.provider];
  const call = async (prompt) => {
    let r;
    if (c.provider === 'anthropic') r = await fetch(P.base + '/messages', { method: 'POST', headers: aiHeaders(c), body: JSON.stringify({ model: c.model, max_tokens: 4096, messages: [{ role: 'user', content: prompt }] }) });
    else r = await fetch(P.base + '/chat/completions', { method: 'POST', headers: aiHeaders(c), body: JSON.stringify({ model: c.model, temperature: 0.4, messages: [{ role: 'system', content: 'Reply with valid JSON only.' }, { role: 'user', content: prompt }] }) });
    if (r.status === 429) throw { code: 'rate_limited', message: 'Rate limited' };
    if (!r.ok) throw new Error(P.name + ' error ' + r.status);
    const j = await r.json();
    return c.provider === 'anthropic' ? (j.content || []).map((x) => x.text || '').join('') : j.choices?.[0]?.message?.content || '';
  };
  const f = async (input) => ({ text: await call(typeof input === 'string' ? input : input.map((m) => m.content).join('\n\n')), truncated: false });
  f.json = async (prompt) => parseJSONText(await call(prompt));
  return f;
}
function setBadge() {
  const c = aiCfg();
  $('aiBadge').textContent = !STANDALONE ? (sampleFn ? 'Claude connected' : 'Offline scoring') : sampleFn ? `AI: ${AI_PROVIDERS[c.provider].name.split(' (')[0]}` : 'Offline scoring · add AI';
}
function applyAI() { const c = aiCfg(); sampleFn = c.provider !== 'off' && c.key && c.model ? makeSample(c) : null; setBadge(); }
(async () => {
  if (STANDALONE) {
    applyAI();
    downloads = { save: async ({ filename, data }) => {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename.replace(/\.srt\.txt$/, '.srt');
      document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
      return { status: 'saved' };
    } };
    return;
  }
  try { sampleFn = await window.claude?.use?.('sample'); } catch {}
  setBadge();
  try { downloads = await window.claude?.use?.('downloads'); } catch {}
})();
/* AI settings dialog (standalone builds) */
{
  const m = $('aiModal'), prov = $('aiProv'), key = $('aiKey'), model = $('aiModel'), note = $('aiNote'), link = $('aiLink');
  prov.innerHTML = Object.entries(AI_PROVIDERS).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join('');
  const show = () => { const p = prov.value; $('aiKeyRow').hidden = p === 'off'; link.hidden = p === 'off'; if (AI_PROVIDERS[p].keyUrl) { link.href = AI_PROVIDERS[p].keyUrl; link.textContent = 'Get a ' + AI_PROVIDERS[p].name.split(' (')[0] + ' key'; } };
  $('aiBadge').addEventListener('click', () => {
    if (!STANDALONE) { window.CM?.toast(sampleFn ? 'Using Claude through this artifact' : 'Claude is not available in this view', sampleFn ? 'ok' : 'err'); return; }
    const c = aiCfg(); prov.value = c.provider; key.value = c.key || ''; model.innerHTML = c.model ? `<option>${c.model.replace(/[<>&"]/g, '')}</option>` : ''; note.textContent = ''; show(); m.hidden = false;
  });
  prov.addEventListener('change', () => { model.innerHTML = ''; show(); });
  $('aiTest').onclick = async () => {
    const c = { provider: prov.value, key: key.value.trim() }; if (!c.key) { note.textContent = 'Paste a key first.'; return; }
    note.textContent = 'Connecting…';
    try {
      const list = await aiModels(c);
      if (!list.length) throw new Error('No models returned');
      const best = list.find((x) => AI_PROVIDERS[c.provider].pick.test(x)) || list[0];
      model.innerHTML = list.map((x) => `<option${x === best ? ' selected' : ''}>${x.replace(/[<>&"]/g, '')}</option>`).join('');
      note.textContent = `Connected · ${list.length} models. Pick one, then Save.`;
    } catch (e) { note.textContent = e.message || 'Could not connect'; }
  };
  $('aiSave').onclick = () => {
    const c = { provider: prov.value, key: key.value.trim(), model: model.value };
    if (c.provider !== 'off' && (!c.key || !c.model)) { note.textContent = 'Connect first so a model is chosen.'; return; }
    try { localStorage.setItem('clipmint-ai', JSON.stringify(c)); } catch {}
    applyAI(); m.hidden = true; window.CM?.toast(c.provider === 'off' ? 'AI off — offline scoring' : 'AI connected');
  };
  $('aiClose').onclick = () => m.hidden = true;
}

/* ---------- home: file selection ---------- */
const zone = $('zone'), drop = $('drop');
zone.onclick = () => $('file').click();
zone.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } };
$('file').onchange = (e) => e.target.files[0] && pickFile(e.target.files[0]);

/* ---------- paste a link (desktop app: downloads with yt-dlp on this computer) ---------- */
(() => {
  const D = window.clipmintDesktop, row = $('linkRow'); if (!row) return;
  const msg = $('linkMsg'), txt = $('linkTxt'), bar = $('linkBar');
  const show = (t, p, err) => { msg.hidden = false; msg.classList.toggle('err', !!err); txt.textContent = t; if (p != null) bar.style.width = Math.round(p * 100) + '%'; $('linkCancel').hidden = !!err || p === 1; };
  if (!D || !D.links) {
    row.classList.add('off');
    $('linkNote').innerHTML = '';
    $('linkNote').append('Pasting links works in the ', Object.assign(el('a', '', 'Clipmint desktop app'), { href: 'https://github.com/bennettc1213/clipmint-app#get-clipmint', target: '_blank', rel: 'noopener' }), '. Here, drop the video file instead.');
    $('linkGo').onclick = () => show('Links need the desktop app (browsers can’t download from YouTube or Twitch). Drop the video file here instead.', 0, true);
    return;
  }
  let busy = false;
  D.onLinkProgress(({ msg: m, p }) => { if (busy) show(m, p); });
  const go = async () => {
    const url = $('linkUrl').value.trim();
    if (!url) { $('linkUrl').focus(); return; }
    if (busy) return; busy = true; $('linkGo').disabled = true;
    show('Starting…', 0);
    const r = await D.fetchLink(url, $('linkQ').value);
    busy = false; $('linkGo').disabled = false;
    if (r.ok) { show(`Ready: ${r.title || 'video'} — press Get clips`, 1); $('linkUrl').value = ''; window.CM?.toast('Video downloaded', 'ok'); }
    else show(r.error, null, true);
  };
  $('linkGo').onclick = go;
  $('linkUrl').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
  $('linkCancel').onclick = () => D.cancelLink();
})();
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) pickFile(f); });
$('srtBtn').onclick = () => $('srt').click();
$('srt').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  S.importedSegs = parseSubs(await f.text());
  $('srtName').textContent = S.importedSegs.length ? `${f.name} · ${S.importedSegs.length} lines` : 'Could not read that file';
  if (!S.importedSegs.length) S.importedSegs = null;
};

function pickFile(f) {
  if (!/^(video|audio)\//.test(f.type) && !/\.(mp4|mov|webm|mkv|m4v|mp3|wav|m4a)$/i.test(f.name)) return;
  resetResults(); S.avoid = null;
  S.file = f;
  if (S.url) URL.revokeObjectURL(S.url);
  S.url = URL.createObjectURL(f);
  zone.innerHTML = '';
  const v = el('video'); v.src = S.url; v.muted = true; v.playsInline = true; v.autoplay = true; v.loop = true;
  zone.append(v, el('div', 'fname', `${f.name} · ${(f.size / 1048576).toFixed(0)} MB`));
  $('goBtn').disabled = false;
}

drop.addEventListener('submit', (e) => { e.preventDefault(); if (S.file) run(); });
$('newBtn').onclick = () => startOver();
$('regenBtn').onclick = () => regenerate();
$('resetBtn').onclick = () => startOver();

/* ---------- subtitle import ---------- */
function parseSubs(txt) {
  const out = [];
  const t2s = (t) => { const m = t.trim().replace(',', '.').split(':').map(Number); return m.length === 3 ? m[0] * 3600 + m[1] * 60 + m[2] : m[0] * 60 + m[1]; };
  for (const block of txt.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const text = lines.slice(i + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (!text) continue;
    const s = t2s(a), e = t2s(b.split(' ').filter(Boolean)[0]);
    out.push({ s, e, text, words: spread(text, s, e) });
  }
  return out;
}
function spread(text, s, e) {
  const parts = text.split(/\s+/).filter(Boolean), w = parts.map((p) => Math.max(2, p.length + 1)), tot = w.reduce((a, b) => a + b, 0);
  let t = s; return parts.map((p, i) => { const d = (e - s) * w[i] / tot; const o = { w: p, s: t, e: t + d }; t += d; return o; });
}

/* ---------- progress UI ---------- */
const STAGES = [['audio', 'Extract audio'], ['model', 'Load speech model'], ['asr', 'Transcribe'], ['ai', 'Find viral moments'], ['thumbs', 'Build previews']];
function initStages(skipAsr) {
  $('stages').innerHTML = '';
  for (const [k, n] of STAGES) {
    const d = el('div', 'stage'); d.id = 'st-' + k;
    d.append(el('span', 'dot'), el('span', '', n), el('em', '', skipAsr && (k === 'model' || k === 'asr' || k === 'audio') ? 'skipped' : ''));
    if (k === 'asr') { const b = el('div', 'bar'); b.append(el('i')); d.append(b); }
    $('stages').append(d);
  }
  $('errBox').hidden = true;
}
function stage(k, st, note) {
  const d = $('st-' + k); if (!d) return;
  d.className = 'stage ' + (st || '');
  if (note != null) d.querySelector('em').textContent = note;
}

/* ---------- main run ---------- */
// clear everything from the previous video's results (keeps the chosen file)
function resetResults() {
  S.run = (S.run || 0) + 1;
  stopWorker();
  try { stopPlay(); } catch {}
  S.clips = []; S.current = null; S.segments = []; S.words = []; S.silences = [];
  researchOn = false;
  const g = $('grid'); if (g) g.innerHTML = '';
  $('errBox').hidden = true;
  ['frPanel'].forEach((id) => { const n = $(id); if (n) n.hidden = true; });
  if ($('editor') && !$('editor').hidden) { $('editor').hidden = true; document.body.style.overflow = ''; }
}
// back to an empty start screen
const ZONE_HTML = zone.innerHTML;
function startOver() {
  resetResults();
  S.avoid = null; S.importedSegs = null; $('srtName').textContent = '';
  if (S.url) URL.revokeObjectURL(S.url);
  S.file = null; S.url = ''; S.duration = 0;
  ['vA', 'vP'].forEach((id) => { const v = $(id); v.removeAttribute('src'); v.load(); });
  zone.innerHTML = ZONE_HTML; $('file').value = ''; $('goBtn').disabled = true;
  const lm = $('linkMsg'); if (lm) lm.hidden = true;
  $('results').hidden = true; $('work').hidden = true; $('home').hidden = false; $('newBtn').hidden = true;
  try { go('create'); } catch {}
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
// same video, new set of clips (uses the saved transcript, so it's quick)
async function regenerate() {
  if (!S.file) return;
  S.avoid = S.clips.map((c) => [c.start, c.end]);
  await run();
}

async function run() {
  resetResults();
  $('home').hidden = true; $('work').hidden = false; $('results').hidden = true; $('empty').hidden = true;
  const skip = !!S.importedSegs;
  initStages(skip);
  try {
    await loadMedia();
    if (skip) {
      S.segments = S.importedSegs;
      ['audio', 'model', 'asr'].forEach((k) => stage(k, 'ok'));
    } else {
      const cached = await cacheGet(cacheKey(S.file));
      if (cached) {
        S.segments = cached.segments; S.silences = cached.silences;
        ['audio', 'model'].forEach((k) => stage(k, 'ok', 'saved'));
        stage('asr', 'ok', 'loaded from your device');
      } else {
        stage('audio', 'on');
        const audio = await decodeAudio(S.file);
        if (!isFinite(S.duration) || !S.duration) S.duration = audio.length / 16000; // recordings that don't store their length
        S.silences = findSilences(audio);
        stage('audio', 'ok', fmt(audio.length / 16000));
        S.segments = await transcribe(audio);
        cachePut(cacheKey(S.file), { segments: S.segments, silences: S.silences });
      }
    }
    S.words = [];
    S.segments.forEach((sg, si) => sg.words.forEach((w) => S.words.push({ ...w, si, id: S.words.length })));
    if (!S.words.length) throw new Error('No speech was found in this video. Clipmint needs spoken audio to pick moments.');
    stage('ai', 'on', sampleFn ? 'Claude is reading the transcript…' : 'scoring locally');
    let clips = null;
    if (sampleFn) {
      try { clips = await aiClips(); } catch (err) { console.warn(err); stage('ai', 'on', 'Claude unavailable, scoring locally'); }
    }
    if (!clips || !clips.length) clips = localClips();
    if (!clips.length) clips = localClips([Math.min(8, S.duration * 0.3), Math.max(15, Math.min(90, S.duration))]);
    S.avoid = null;
    S.clips = clips.map(finishClip);
    S.clips.forEach(scoreClip);
    stage('ai', 'ok', `${S.clips.length} clips`);
    stage('thumbs', 'on');
    showResults();
    for (const c of S.clips) await drawThumb(c);
    stage('thumbs', 'ok');
    trackAll().then(researchAll);
  } catch (err) {
    console.error(err);
    const b = $('errBox'); b.hidden = false; b.textContent = 'Something went wrong: ' + (err.message || err);
    document.querySelectorAll('.stage.on').forEach((d) => d.className = 'stage err');
    $('newBtn').hidden = false;
  }
}

function loadMedia() {
  return new Promise((res, rej) => {
    const vA = $('vA'), vP = $('vP');
    vA.src = S.url; vP.src = S.url;
    vA.onloadedmetadata = () => { S.duration = vA.duration; S.vw = vA.videoWidth || 1280; S.vh = vA.videoHeight || 720; res(); };
    vA.onerror = () => rej(new Error('This browser cannot play that video file. Try MP4 (H.264).'));
  });
}

async function decodeAudio(file) {
  const big = file.size > 350 * 1048576 || (S.duration || 0) > 1200;
  const progress = (p, left) => stage('audio', 'on', `reading audio ${Math.round(p * 100)}%` + (left != null ? ` · about ${Math.max(1, Math.round(left / 60))} min left` : ''));
  const streamed = async () => (await LongAudio.decode(file, progress, { url: S.url, duration: S.duration })).audio;
  // long or large files: never load the whole file into memory (MP4, MKV, or any format the player opens)
  if (big && window.LongAudio) return await streamed();
  let buf;
  try { buf = await file.arrayBuffer(); } catch { if (window.LongAudio) return await streamed(); throw new Error('Not enough memory to read this file.'); }
  const ac = new OfflineAudioContext(1, 1, 16000);
  try { return (await ac.decodeAudioData(buf)).getChannelData(0); }
  catch {
    buf = null;
    if (window.LongAudio) return await streamed();
    throw new Error('Could not read the audio track. Try an MP4 with AAC audio.');
  }
}

// silent stretches (for jump cuts), from 50 ms loudness frames
function findSilences(a) {
  const F = 800, n = Math.floor(a.length / F), rms = new Float32Array(n);
  for (let i = 0; i < n; i++) { let q = 0; for (let j = i * F; j < (i + 1) * F; j += 4) q += a[j] * a[j]; rms[i] = Math.sqrt(q / (F / 4)); }
  const sorted = Float32Array.from(rms).sort(), p80 = sorted[Math.floor(n * 0.8)] || 0;
  const thr = Math.max(0.004, p80 * 0.12), out = [];
  let st = -1;
  for (let i = 0; i <= n; i++) {
    const quiet = i < n && rms[i] < thr;
    if (quiet && st < 0) st = i;
    if (!quiet && st >= 0) { if (i - st >= 8) out.push([st * 0.05, i * 0.05]); st = -1; }
  }
  return out;
}
let worker = null, workerBusy = false;
function stopWorker() { if (worker && workerBusy) { worker.terminate(); worker = null; } workerBusy = false; }
function transcribe(audio) {
  return new Promise((res, rej) => {
    stage('model', 'on', { fast: 'built in', accurate: 'first run downloads ~80 MB', best: 'first run downloads ~250 MB' }[asrQuality()]);
    worker = worker || new Worker(new URL('worker.js', location.href), { type: 'module' });
    workerBusy = true;
    const run = S.run;
    const loads = {};
    const t0 = performance.now();
    worker.onmessage = (e) => {
      const d = e.data;
      if (S.run !== run) return;
      if (d.type === 'done' || d.type === 'error') workerBusy = false;
      if (d.type === 'load') { loads[d.file] = d.progress; const avg = Object.values(loads).reduce((a, b) => a + b, 0) / Math.max(1, Object.keys(loads).length); stage('model', 'on', `${avg.toFixed(0)}%`); }
      else if (d.type === 'ready') { stage('model', 'ok', (d.model || '').replace('Xenova/whisper-', 'whisper ')); stage('asr', 'on', 'starting…'); }
      else if (d.type === 'note') toast(d.message, 'warn');
      else if (d.type === 'progress') {
        const pct = d.done * 100, el2 = (performance.now() - t0) / 1000, eta = d.done > 0.02 ? el2 / d.done - el2 : 0;
        $('st-asr').querySelector('.bar i').style.width = pct + '%';
        stage('asr', 'on', `${pct.toFixed(0)}%` + (eta > 5 ? ` · ~${fmt(eta)} left` : ''));
      } else if (d.type === 'done') { stage('asr', 'ok', `${d.segments.length} lines`); res(d.segments); }
      else if (d.type === 'error') rej(new Error(d.message));
    };
    worker.onerror = (e) => rej(new Error(e.message || 'Speech model failed to start'));
    const lang = $('lang').value;
    worker.postMessage({ type: 'transcribe', audio, language: lang, quality: asrQuality() }, [audio.buffer]);
  });
}

/* ---------- clip selection: Claude ---------- */
function lengthRange() {
  const v = $('len').value;
  if (v === 'auto') return [20, 90];
  const [a, b] = v.split('-').map(Number); return [a, b];
}
function wantedCount() {
  const v = $('count').value;
  if (v !== 'auto') return +v;
  return clamp(Math.round(S.duration / 240) + 3, 3, 30);
}

async function aiClips() {
  const [lo, hi] = lengthRange(), n = wantedCount();
  const lines = S.segments.map((s) => `[${s.s.toFixed(1)}-${s.e.toFixed(1)}] ${s.text}`).join('\n');
  const focus = $('prompt').value.trim();
  const prompt = `You are the clip-selection engine of a short-form video tool (like OpusClip). From the timestamped transcript of a ${fmt(S.duration)} ${$('genre').value === 'auto' ? '' : $('genre').value + ' '}video, choose the ${n} best standalone moments to post as TikTok / Reels / Shorts.

Rules:
- Each clip must be between ${lo} and ${hi} seconds long and make sense on its own with no prior context.
- Start exactly on a strong hook (a bold claim, question, surprising fact, conflict, or emotional line) — never mid-thought. End on a payoff or punchline, not mid-sentence.
- Use only timestamps that exist in the transcript (start = a line's start time, end = a line's end time).
- Clips must not overlap. Prefer variety of topics.
${focus ? `- The user wants moments matching: "${focus}". Only pick moments relevant to that.\n` : ''}${S.avoid && S.avoid.length ? `- The user asked for a NEW set. These moments were already suggested — pick different ones (only reuse one if nothing else is nearly as strong): ${S.avoid.map(([a, b]) => `${a.toFixed(1)}-${b.toFixed(1)}`).join(', ')}\n` : ''}
Score each clip 0-99 with this rubric. Anchor every score to evidence in the transcript.
- hook (first 3 seconds): 90+ = the opening line alone would stop a stranger (bold claim, specific number, conflict, or a question they need answered). 70 = clear and relevant but ordinary. 50 = slow, generic or needs context. Under 40 = starts mid-thought or with filler.
- flow: 90+ = tight, one idea, no detours or dead air, ends on a clean payoff. 70 = mostly tight with one slow patch. 50 = rambling or the payoff is weak. Under 40 = cuts off or depends on earlier context.
- value: 90+ = a specific, surprising insight, number, story payoff or laugh the viewer would share. 70 = useful but familiar. 50 = vague or obvious. Under 40 = no takeaway.
- trend: how well this topic and format match what performs on TikTok, Reels and Shorts right now. 50 = no particular signal either way.
- virality: your overall judgment.
Calibration: in a typical video the clips should average 55-70. A clip may get 90+ only if hook, flow AND value are all 85 or higher, and at most one clip per video should reach 90 unless the material is truly exceptional. Never give round "safe" numbers to everything; spread the scores.

Return ONLY JSON:
{"clips":[{"start":12.3,"end":58.1,"title":"punchy 3-8 word title","hook_text":"on-screen hook, max 8 words","virality":72,"hook":78,"flow":70,"value":74,"trend":60,"evidence":{"hook":"quote the opening words + why they work or not","flow":"...","value":"the specific takeaway","trend":"..."},"weaknesses":["the main thing holding it back"],"why":"one sentence on why this will perform","caption":"1-2 sentence social post caption","hashtags":["#tag1","#tag2","#tag3"],"keywords":["money","never","doubled"],"emojis":[{"word":"money","emoji":"💰"}]}]}

For captions: "keywords" = 6-12 single words copied exactly from inside that clip's transcript that a pro editor would color-highlight (numbers, power words, names, the punchline word). "emojis" = 2-5 entries, each pairing one exact word from inside the clip with one fitting emoji.

Transcript:
${lines}`;
  let val;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { val = await sampleFn.json(prompt, { modelTier: 'default' }); break; }
    catch (err) {
      if (err?.code === 'rate_limited' && attempt === 0) { await wait(4000); continue; }
      throw err;
    }
  }
  const arr = Array.isArray(val) ? val : val?.clips;
  if (!Array.isArray(arr)) throw new Error('Unexpected AI response');
  const out = [];
  for (const c of arr) {
    let s = +c.start, e = +c.end;
    if (!isFinite(s) || !isFinite(e) || e <= s) continue;
    [s, e] = snap(s, e);
    if (e - s < Math.min(8, lo * 0.5)) continue;
    if (out.some((o) => s < o.end - 1 && e > o.start + 1)) continue;
    out.push({
      start: s, end: e, title: String(c.title || 'Untitled clip').slice(0, 90), hookText: String(c.hook_text || c.title || '').slice(0, 70),
      score: clamp(Math.round(+c.virality || 0), 1, 99),
      sub: { Hook: clamp(+c.hook || 0, 0, 99), Flow: clamp(+c.flow || 0, 0, 99), Value: clamp(+c.value || 0, 0, 99), Trend: clamp(+c.trend || 0, 0, 99) },
      ai: { virality: clamp(+c.virality || 0, 0, 99), hook: clamp(+c.hook || 0, 0, 99), flow: clamp(+c.flow || 0, 0, 99), value: clamp(+c.value || 0, 0, 99), trend: clamp(+c.trend || 0, 0, 99),
        evidence: c.evidence && typeof c.evidence === 'object' ? Object.fromEntries(Object.entries(c.evidence).map(([k, v]) => [k, String(v).slice(0, 240)])) : {},
        weaknesses: (Array.isArray(c.weaknesses) ? c.weaknesses : []).map(String).slice(0, 4) },
      why: String(c.why || ''), caption: String(c.caption || ''), tags: (Array.isArray(c.hashtags) ? c.hashtags : []).map(String).slice(0, 8),
      kw: (Array.isArray(c.keywords) ? c.keywords : []).map(String).slice(0, 14),
      emo: (Array.isArray(c.emojis) ? c.emojis : []).filter((e) => e && e.word && e.emoji).map((e) => ({ word: String(e.word), emoji: String(e.emoji).slice(0, 8) })).slice(0, 6),
    });
  }
  return out;
}

// snap to sentence/segment boundaries so clips never start or end mid-word
function snap(s, e) {
  const segs = S.segments;
  let a = segs.reduce((best, g) => Math.abs(g.s - s) < Math.abs(best - s) ? g.s : best, segs[0].s);
  let b = segs.reduce((best, g) => Math.abs(g.e - e) < Math.abs(best - e) ? g.e : best, segs[segs.length - 1].e);
  if (b <= a) b = Math.min(S.duration, a + (e - s));
  return [Math.max(0, a - 0.05), Math.min(S.duration || b + 0.2, b + 0.25)];
}

/* ---------- clip selection: local fallback ---------- */
const HOOK_WORDS = /\b(secret|mistake|never|always|truth|why|how|stop|biggest|worst|best|crazy|insane|million|money|nobody|everyone|wrong|actually|literally|imagine|story|problem|hack|lesson|learned|realized|important|here's|this is|you need|don't)\b/gi;
function localClips(range) {
  const [lo, hi] = range || lengthRange(), n = wantedCount(), segs = S.segments, cand = [];
  for (let i = 0; i < segs.length; i++) {
    let j = i, txt = '';
    while (j < segs.length && segs[j].e - segs[i].s < hi) { txt += ' ' + segs[j].text; if (segs[j].e - segs[i].s >= lo && /[.!?]$/.test(segs[j].text)) break; j++; }
    j = Math.min(j, segs.length - 1);
    const dur = segs[j].e - segs[i].s; if (dur < lo * 0.7) continue;
    const first = segs[i].text;
    const hook = clamp(45 + (first.match(HOOK_WORDS) || []).length * 12 + (/\?/.test(first) ? 12 : 0) + (/\d/.test(first) ? 8 : 0), 0, 99);
    const words = txt.split(/\s+/).length, wps = words / dur;
    const flow = clamp(40 + Math.min(45, wps * 16) - (txt.match(/\b(um|uh)\b/gi) || []).length * 4, 0, 99);
    const value = clamp(45 + (txt.match(HOOK_WORDS) || []).length * 5 + (txt.match(/\d+/g) || []).length * 3, 0, 99);
    const trend = clamp(50 + (/\byou\b/i.test(first) ? 12 : 0) + (dur < 45 ? 10 : 0), 0, 99);
    const score = Math.round(hook * .35 + value * .3 + flow * .2 + trend * .15);
    cand.push({ start: segs[i].s, end: segs[j].e + 0.2, score, sub: { Hook: hook, Flow: Math.round(flow), Value: value, Trend: trend }, first });
  }
  cand.sort((a, b) => b.score - a.score);
  const out = [], avoid = S.avoid || [];
  // a candidate counts as 'already shown' when more than half of it was in an earlier clip
  const same = (c, [a, b]) => Math.max(0, Math.min(c.end, b) - Math.max(c.start, a)) > 0.5 * Math.min(c.end - c.start, b - a);
  const fresh = avoid.length ? cand.filter((c) => !avoid.some((r) => same(c, r))) : cand;
  for (const c of avoid.length ? [...fresh, ...cand.filter((x) => !fresh.includes(x))] : cand) { // new moments first, then the best of the rest
    if (out.length >= n) break;
    if (out.some((o) => c.start < o.end && c.end > o.start)) continue;
    const t = c.first.split(/\s+/).slice(0, 7).join(' ').replace(/[,.;:]$/, '');
    out.push({ ...c, title: t, hookText: t, why: 'Picked locally from hook words, pacing and payoff density.', caption: c.first, tags: ['#shorts', '#podcast', '#viral'] });
  }
  return out;
}

const EMOJI = { money: '💰', cash: '💵', revenue: '💰', rich: '🤑', price: '🏷️', prices: '🏷️', pricing: '🏷️', fire: '🔥', hot: '🔥', secret: '🤫', mistake: '❌', mistakes: '❌', wrong: '❌', never: '🚫', stop: '🛑', truth: '💯', time: '⏰', year: '📅', years: '📅', grow: '📈', growth: '📈', doubled: '📈', double: '📈', win: '🏆', best: '🏆', love: '❤️', brain: '🧠', idea: '💡', think: '🤔', why: '🤔', crazy: '🤯', insane: '🤯', life: '✨', change: '🔄', work: '💼', business: '💼', company: '🏢', team: '👥', hire: '🤝', assistant: '🤝', people: '👥', start: '🚀', launch: '🚀', fast: '⚡', lesson: '📚', learn: '📚', phone: '📱', inbox: '📥', calendar: '📅', goal: '🎯', focus: '🎯', happy: '😄', funny: '😂', sad: '😢', scared: '😱', health: '💪', strong: '💪' };
const HOOK_ONE = new RegExp(HOOK_WORDS.source, 'i');
function autoStyle(c) {
  if (c.kw && c.kw.length) return;
  const ws = S.words.filter((w) => w.s >= c.start && w.e <= c.end).map((w) => w.w);
  const kws = new Set(), emo = [];
  for (const w of ws) {
    const n = w.toLowerCase().replace(/[^a-z0-9']/g, '');
    if (!n) continue;
    if (HOOK_ONE.test(n) || /^\d/.test(n) || (n.length >= 9)) kws.add(n);
    if (EMOJI[n] && emo.length < 4 && !emo.some((e) => e.word === n)) emo.push({ word: n, emoji: EMOJI[n] });
  }
  c.kw = [...kws].slice(0, 10); c.emo = emo;
}
function loadBrand() { try { return JSON.parse(localStorage.getItem('clipmint-brand') || 'null'); } catch { return null; } }
function finishClip(c, i) {
  autoStyle(c);
  const T = TEMPLATES[tplSel.value];
  const o = { tpl: tplSel.value, hi: T.hi, hi2: T.hi2, fg: '#ffffff', pos: 70, size: 100, filler: true, upper: T.upper, hook: true, prog: true,
    keywords: true, emojis: true, cutPauses: true, sfxLevel: 'subtle', zoomStyle: 'smart',
    aspect: $('aspect').value, layout: 'auto', trackMode: 'face', zoom: 100, manualX: 0.5,
    logoId: '', logoPos: 'tr', logoSize: 14, logoOp: 90, cta: 'Follow for more', ctaOn: false, enhance: true, music: false, musicVol: 22,
    look: 'none', bri: 100, con: 100, sat: 100, vig: 0, grain: 0, bars: false, trans: 'zoom' };
  const brand = loadBrand();
  if (brand && brand.tpl in TEMPLATES) Object.assign(o, brand, { aspect: $('aspect').value });
  if (!['smart', 'punch', 'off'].includes(o.zoomStyle)) o.zoomStyle = 'smart';
  if (!['subtle', 'punchy', 'off'].includes(o.sfxLevel)) o.sfxLevel = 'subtle';
  return { id: 'c' + i, ...c, track: null, faces2: 0, o, edits: {} };
}
/* ---------- results ---------- */
function showResults() {
  $('work').hidden = true; $('results').hidden = false; $('newBtn').hidden = false;
  const avg = S.clips.reduce((a, c) => a + c.score, 0) / Math.max(1, S.clips.length);
  $('rTitle').textContent = `${S.clips.length} clip${S.clips.length === 1 ? '' : 's'} from ${S.file.name.replace(/\.[^.]+$/, '')}`;
  $('rSub').textContent = `Source ${fmt(S.duration)} · average virality ${avg.toFixed(0)} · ${sampleFn ? 'picked and scored by Claude' : 'scored locally'}`;
  renderGrid();
}
$('sortBy').onchange = renderGrid;
function renderGrid() {
  const g = $('grid'); g.innerHTML = '';
  const list = [...S.clips].sort((a, b) => $('sortBy').value === 'time' ? a.start - b.start : b.score - a.score);
  list.forEach((c, idx) => {
    const card = el('article', 'clip spot'); card.dataset.id = c.id; card.style.animationDelay = (idx * 0.06) + 's';
    const th = el('div', 'thumb'); th.onclick = () => openEditor(c);
    if (!c.thumb) { c.thumb = document.createElement('canvas'); }
    th.append(c.thumb);
    const play = el('div', 'play'); const ps = el('span'); ps.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M4 2.5v11l9-5.5z" fill="#0e100f"/></svg>'; play.append(ps); th.append(play);
    const sc = el('div', 'score'); sc.title = 'Virality score';
    const R = 21, C = 2 * Math.PI * R;
    sc.innerHTML = `<svg viewBox="0 0 50 50"><circle cx="25" cy="25" r="${R}" fill="#0e100fcc" stroke="#ffffff2a" stroke-width="3"/><circle cx="25" cy="25" r="${R}" fill="none" stroke="${scoreColor(c.score)}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${C}" stroke-dashoffset="${C}" style="transition:stroke-dashoffset 1.4s cubic-bezier(.2,.8,.2,1) ${0.2 + idx * 0.06}s"/></svg>`;
    const num = el('b', '', '0'); sc.append(num);
    requestAnimationFrame(() => requestAnimationFrame(() => { sc.querySelectorAll('circle')[1].style.strokeDashoffset = C * (1 - c.score / 100); }));
    const t0 = performance.now() + idx * 60; const count = (now) => { const k = Math.min(1, Math.max(0, (now - t0) / 1100)); num.textContent = Math.round(c.score * (1 - (1 - k) ** 3)); if (k < 1) requestAnimationFrame(count); }; requestAnimationFrame(count);
    th.append(sc, el('span', 'dur', fmt(c.end - c.start)));
    const m = el('div', 'meta');
    const tk = el('span', 'trk', c.track ? trackLabel(c) : 'Analyzing speakers…'); tk.dataset.trk = c.id;
    m.append(el('h3', '', c.title), tk);
    const subs = el('div', 'subs');
    for (const [k, v] of Object.entries(c.sub)) { const d = el('div', '', k); const b = el('b', '', String(Math.round(v))); const i = el('i'); const u = el('u'); u.style.width = v + '%'; i.append(u); d.prepend(b); d.append(i); subs.append(d); }
    m.append(subs, el('p', 'why', c.why));
    const a = el('div', 'acts'); const eb = el('button', '', 'Edit'); eb.onclick = () => openEditor(c);
    const xb = el('button', 'go', 'Export'); xb.onclick = () => { openEditor(c); exportClip(); };
    a.append(eb, xb); m.append(a);
    card.append(th, m); g.append(card);
  });
}

/* ---------- seeking helper ---------- */
function seek(v, t) {
  return new Promise((r) => {
    if (Math.abs(v.currentTime - t) < 0.01 && v.readyState >= 2) return r();
    const done = () => { v.removeEventListener('seeked', done); r(); };
    v.addEventListener('seeked', done); v.currentTime = t;
    setTimeout(done, 3000);
  });
}

async function drawThumb(c) {
  const vA = $('vA');
  await seek(vA, Math.min(c.end - 0.1, c.start + 1.2));
  const [W, H] = outSize(c.o.aspect, 360);
  c.thumb.width = W; c.thumb.height = H;
  drawFrame(c.thumb.getContext('2d'), vA, c, c.start + 1.2, W, H, { noCaptions: false });
}

/* ---------- face tracking (MediaPipe, runs locally) ---------- */
let fd = null, fdReady = null;
function getFD() {
  if (fdReady) return fdReady;
  fdReady = (async () => {
    if (!window.FaceDetection) return null;
    // no WebGL (no GPU, blocked drivers): skip face tracking and use motion tracking instead of freezing the tab
    try { const t = document.createElement('canvas'); if (!(t.getContext('webgl2') || t.getContext('webgl'))) { console.warn('no WebGL — using motion tracking'); return null; } } catch { return null; }
    const urls = {};
    const keys = Object.keys(await window.Packs.manifest()).filter((k) => k.startsWith('face/'));
    for (const k of keys) urls[k.slice(5)] = URL.createObjectURL(await window.Packs.loadPacked(k));
    const f = new window.FaceDetection({ locateFile: (p) => urls[p] || new URL('face/' + p, location.href).href });
    f.setOptions({ model: 'full', minDetectionConfidence: 0.5 });
    await Promise.race([f.initialize(), new Promise((_, rej) => setTimeout(() => rej(new Error('face model took too long')), 20000))]);
    fd = f; return f;
  })().catch((e) => { console.warn('face detection unavailable', e); return null; });
  return fdReady;
}
function detect(f, canvas) {
  return new Promise((res) => {
    let done = false;
    f.onResults((r) => { if (!done) { done = true; res(r.detections || []); } });
    f.send({ image: canvas }).catch(() => { if (!done) { done = true; res([]); } });
    setTimeout(() => { if (!done) { done = true; res([]); } }, 2000);
  });
}

async function trackAll() {
  const run = S.run, f = await getFD();
  for (const c of [...S.clips]) {
    if (S.run !== run) return;
    if (!c.track) await trackClip(c, f);
    scoreClip(c); updateCard(c);
    await drawThumb(c);
    if (S.current === c) { $('eTrackNote').textContent = trackNote(c); if (!S.playing) renderAt(curT()); }
  }
}

async function trackClip(c, f) {
  const vA = $('vA'), cw = 256, ch = Math.round(256 * S.vh / S.vw);
  const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const step = 0.5, samples = [];
  let prev = null, two = 0, n = 0;
  for (let t = c.start; t <= c.end; t += step) {
    await seek(vA, t);
    cx.drawImage(vA, 0, 0, cw, ch);
    let faces = [];
    if (f) {
      const det = await detect(f, cv);
      faces = det.map((d) => ({ x: d.boundingBox.xCenter, y: d.boundingBox.yCenter, w: d.boundingBox.width })).filter((d) => d.w > 0.04).sort((a, b) => b.w - a.w);
    }
    // motion energy per column as a fallback signal
    const img = cx.getImageData(0, 0, cw, ch).data;
    let mx = null;
    if (prev) {
      const col = new Float32Array(cw);
      for (let y = 0; y < ch; y += 2) for (let x = 0; x < cw; x++) { const i = (y * cw + x) * 4; col[x] += Math.abs(img[i] - prev[i]) + Math.abs(img[i + 1] - prev[i + 1]); }
      let sum = 0, wsum = 0; for (let x = 0; x < cw; x++) { sum += col[x]; wsum += col[x] * x; }
      if (sum > cw * ch * 2) mx = wsum / sum / cw;
    }
    prev = img;
    n++;
    if (faces.length >= 2 && faces[1].w > faces[0].w * 0.55 && Math.abs(faces[0].x - faces[1].x) > 0.25) two++;
    samples.push({ t, faces: faces.slice(0, 2), mx });
  }
  const haveFace = samples.filter((s) => s.faces.length).length;
  c.trackSrc = haveFace > samples.length * 0.3 ? 'face' : 'motion';
  c.faceRatio = samples.length ? haveFace / samples.length : 0;
  c.faces2 = n ? two / n : 0;
  // primary subject path
  let last = 0.5; const raw = samples.map((s) => { const v = c.trackSrc === 'face' ? (s.faces[0]?.x ?? null) : s.mx; if (v != null) last = v; return { t: s.t, x: v ?? last, y: s.faces[0]?.y ?? 0.4 }; });
  // smooth with dead zone + snap on camera cuts
  const sm = []; let cur = raw[0]?.x ?? 0.5, cy = raw[0]?.y ?? 0.4;
  for (const r of raw) {
    const d = r.x - cur;
    if (Math.abs(d) > 0.22) cur = r.x; else if (Math.abs(d) > 0.03) cur += d * 0.45;
    cy += (r.y - cy) * 0.4;
    sm.push({ t: r.t, x: cur, y: cy });
  }
  // split-screen faces (left person top, right person bottom)
  const pairs = samples.map((s) => s.faces.length >= 2 ? [s.faces[0], s.faces[1]].sort((a, b) => a.x - b.x) : null);
  let la = 0.3, ra = 0.7;
  c.split = pairs.map((p, i) => { if (p) { la += (p[0].x - la) * 0.5; ra += (p[1].x - ra) * 0.5; } return { t: samples[i].t, a: la, b: ra }; });
  c.track = sm;
}
function trackLabel(c) { return c.trackSrc === 'face' ? (c.faces2 > 0.5 ? 'Reframed · two speakers' : 'Reframed · speaker tracked') : 'Reframed · motion tracked'; }
function trackNote(c) {
  if (!c.track) return 'Analyzing speakers…';
  return c.trackSrc === 'face' ? (c.faces2 > 0.5 ? 'AI found two speakers — Auto uses split screen.' : 'AI is following the main speaker.') : 'No faces found — following on-screen motion.';
}
function trackAt(arr, t, key) {
  if (!arr || !arr.length) return 0.5;
  let i = 0; while (i < arr.length - 1 && arr[i + 1].t <= t) i++;
  const a = arr[i], b = arr[Math.min(arr.length - 1, i + 1)];
  if (b === a || b.t === a.t) return a[key];
  const k = clamp((t - a.t) / (b.t - a.t), 0, 1); return a[key] + (b[key] - a[key]) * k;
}

/* ---------- rendering ---------- */
function outSize(aspect, base) {
  if (aspect === '9:16') return [even(base * 9 / 16), even(base)];
  if (aspect === '1:1') return [even(base), even(base)];
  return [even(base * 16 / 9), even(base)];
}
function even(v) { return Math.round(v / 2) * 2; }
const easeOutBack = (x) => { x = clamp(x, 0, 1); const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2; };
const easeOut = (x) => 1 - (1 - clamp(x, 0, 1)) ** 3;
const easeInOut = (x) => { x = clamp(x, 0, 1); return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2; };

const blurC = document.createElement('canvas');
function drawCrop(ctx, v, cxN, cyN, dx, dy, dw, dh, zoom) {
  const vw = v.videoWidth || S.vw, vh = v.videoHeight || S.vh;
  let ch = vh / zoom, cw = ch * dw / dh;
  if (cw > vw / zoom) { cw = vw / zoom; ch = cw * dh / dw; }
  const sx = clamp(cxN * vw - cw / 2, 0, vw - cw), sy = clamp(cyN * vh - ch * 0.42, 0, vh - ch);
  ctx.drawImage(v, sx, sy, cw, ch, dx, dy, dw, dh);
}

/* ---- editing timeline: pause / filler cuts, zoom beats, sound-effect cues ---- */
function editPlan(c) {
  ensureSegs(c);
  const key = JSON.stringify([c.segs, c.start, c.end, c.o.cutPauses, c.o.filler, c.o.zoomStyle, c.o.sfxLevel, c.o.hook, c.o.tpl, c.o.keywords, c.o.emojis, c.edits, c.kw, c.emo, c.fxOff]);
  if (c._plan && c._plan.key === key) return c._plan;
  const groups = groupsFor(c);
  // cuts: dead air longer than 0.45s, and filler words when both options are on
  const cuts = [];
  if (c.o.cutPauses) {
    // measured silences (needs the audio pass); fall back to gaps between words
    const sil = S.silences || [];
    if (sil.length) {
      for (const [a, b] of sil) if (b > c.start && a < c.end && b - a > 0.4) cuts.push([Math.max(c.start, a + 0.12), Math.min(c.end, b - 0.08)]);
    } else {
      let prevEnd = c.start;
      for (const w of S.words) {
        if (w.e <= c.start || w.s >= c.end) continue;
        if (w.s - prevEnd > 0.45) cuts.push([prevEnd + 0.12, w.s - 0.06]);
        prevEnd = Math.max(prevEnd, w.e);
      }
    }
    if (c.o.filler) for (const w of S.words) if (w.s >= c.start && w.e <= c.end && FILLER.test(c.edits[w.id] ?? w.w)) cuts.push([w.s, w.e]);
    cuts.sort((x, y) => x[0] - y[0]);
    for (let i = cuts.length - 1; i > 0; i--) if (cuts[i][0] <= cuts[i - 1][1]) { cuts[i - 1][1] = Math.max(cuts[i - 1][1], cuts[i][1]); cuts.splice(i, 1); }
    for (let i = cuts.length - 1; i >= 0; i--) if (cuts[i][1] - cuts[i][0] < 0.15) cuts.splice(i, 1);
  }
  // user edits: everything between timeline segments is cut
  for (let i = 1; i < c.segs.length; i++) if (c.segs[i].a > c.segs[i - 1].b + 0.01) cuts.push([c.segs[i - 1].b, c.segs[i].a]);
  cuts.sort((x, y) => x[0] - y[0]);
  for (let i = cuts.length - 1; i > 0; i--) if (cuts[i][0] <= cuts[i - 1][1]) { cuts[i - 1][1] = Math.max(cuts[i - 1][1], cuts[i][1]); cuts.splice(i, 1); }
  // kept pieces with their speed (for the output timeline)
  const pieces = [];
  for (const sg of c.segs) {
    let a = sg.a;
    for (const [x, y] of cuts) { if (y <= a || x >= sg.b) continue; if (x > a) pieces.push({ a, b: x, speed: sg.speed }); a = Math.max(a, y); }
    if (sg.b > a) pieces.push({ a, b: sg.b, speed: sg.speed });
  }
  // ----- effects, placed like a human editor: few, on purpose, each one removable -----
  const fx = [], off = new Set(c.fxOff || []);
  const keptT = (t) => t - cuts.filter(([x, y]) => y <= t).reduce((a2, [x, y]) => a2 + (y - x), 0) - c.start;
  const kept = pieces.reduce((a2, p) => a2 + (p.b - p.a) / p.speed, 0);
  const zs = c.o.zoomStyle, sl = c.o.sfxLevel;
  // 1) punch-ins on the strongest lines: about one per 8 s of finished clip, never in the hook, 4 s apart
  if (zs !== 'off') {
    const cand = [];
    for (const g of groups) for (const w of g.ws) {
      if (!w.kw || w.s - c.start < 1.6 || c.end - w.s < 1.2) continue;
      const n = norm(w.w); let sc = 1;
      if (/\d/.test(n) || /^(money|million|never|secret|truth|biggest|worst|best|double|doubled|free)$/.test(n)) sc += 2;
      if (/[!?.]$/.test(w.w)) sc += 1;
      if (g.ws.length <= 3) sc += 0.5;
      cand.push({ w, g, sc });
    }
    cand.sort((x, y) => y.sc - x.sc);
    const max = Math.max(1, Math.round(kept / 8)), picked = [];
    for (const k of cand) { if (picked.length >= max) break; if (picked.some((p2) => Math.abs(p2.w.s - k.w.s) < 4)) continue; picked.push(k); }
    for (const k of picked) fx.push({ kind: 'punch', t: k.w.s - 0.05, until: Math.min(c.end, k.g.e + 0.5), z: 1.12, label: `Punch-in on “${k.w.w.replace(/[^\p{L}\p{N}$%']/gu, '')}”`, sfx: sl === 'off' ? null : (/\d|\$|money|cash|price/i.test(k.w.w) ? 'ding' : 'impact') });
  }
  // 2) zoom cuts: every jump cut toggles the framing so the cut reads as intentional (OpusClip-style)
  if (zs === 'smart' && cuts.length) {
    let state = false, last = -9;
    for (const [, y] of cuts) {
      if (y - last < 1.8 || y >= c.end - 0.3) continue;
      state = !state; last = y;
      fx.push({ kind: 'zoomcut', t: y, z: state ? 1.07 : 1.0, label: state ? 'Zoom cut (in)' : 'Zoom cut (out)', sfx: sl === 'punchy' ? 'swish' : null });
    }
  }
  // 3) emoji pops (quiet) and one soft swish under the hook title
  for (const g of groups) for (const w of g.ws) if (w.emoji) fx.push({ kind: 'emoji', t: w.s, label: `${w.emoji} pop`, sfx: sl === 'off' ? null : 'pop' });
  if (c.o.hook && c.hookText && sl !== 'off') fx.push({ kind: 'hook', t: c.start + 0.02, label: 'Hook title swish', sfx: 'swish' });
  fx.sort((x, y) => x.t - y.t);
  fx.forEach((e) => { e.key = e.kind + '@' + e.t.toFixed(2); e.on = !off.has(e.key); e.at = keptT(e.t); });
  // sound spacing: never two effects within 2.5 s (hook and emoji pops are allowed to be closer)
  const sfx = []; let lastS = -9;
  for (const e of fx) {
    if (!e.on || !e.sfx) continue;
    if (e.t - lastS < (e.kind === 'emoji' ? 1.2 : 2.5)) continue;
    sfx.push({ t: e.sfx === 'impact' ? e.t + 0.02 : e.t - 0.04, type: e.sfx }); lastS = e.t;
  }
  c._plan = { key, groups, cuts, fx, sfx, kept, pieces };
  return c._plan;
}
function cutAt(c, t) { return editPlan(c).cuts.find(([a, b]) => t >= a && t < b) || null; }
function zoomAt(c, t) {
  const p = editPlan(c);
  let z = 1;
  for (const e of p.fx) {
    if (!e.on) continue;
    if (e.kind === 'zoomcut' && e.t <= t) z = e.z;            // stepped framing between cuts
  }
  for (const e of p.fx) {
    if (!e.on || e.kind !== 'punch' || t < e.t || t >= e.until + 0.45) continue;
    const kIn = easeOut((t - e.t) / 0.28), kOut = 1 - easeInOut((t - e.until) / 0.45);
    z *= 1 + (e.z - 1) * kIn * (t > e.until ? kOut : 1);
  }
  return z;
}

function drawFrame(ctx, v, c, t, W, H, opt = {}) {
  const o = c.o, tr = transAt(c, t), zoom = (o.zoom / 100) * zoomAt(c, t) * (tr && tr.type === 'zoom' ? 1 + 0.18 * (1 - easeOut(tr.k)) : 1);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  ctx.save(); ctx.filter = lookFilter(o) + (tr && tr.type === 'whip' ? ` blur(${Math.round(14 * (1 - tr.k))}px)` : '');
  if (tr && tr.type === 'whip') ctx.translate(W * 0.18 * (1 - easeOut(tr.k)), 0);
  let layout = o.layout;
  if (layout === 'auto') layout = o.aspect === '16:9' ? 'fit' : (c.faces2 > 0.5 && o.trackMode === 'face' ? 'split' : 'fill');
  const vw = v.videoWidth || S.vw, vh = v.videoHeight || S.vh;
  let x = 0.5, y = 0.45;
  if (o.trackMode === 'face' && c.track) { x = trackAt(c.track, t, 'x'); y = clamp(trackAt(c.track, t, 'y'), 0.3, 0.6); }
  else if (o.trackMode === 'manual') x = o.manualX;
  if (layout === 'fit' || (vw / vh) <= (W / H) * 1.02) {
    blurC.width = 64; blurC.height = Math.round(64 * H / W);
    const b = blurC.getContext('2d'); b.drawImage(v, 0, 0, blurC.width, blurC.height);
    ctx.save(); ctx.filter = 'blur(18px) brightness(0.55)'; ctx.drawImage(blurC, -W * 0.1, -H * 0.1, W * 1.2, H * 1.2); ctx.restore();
    const s = Math.min(W / vw, H / vh) * zoom, dw = vw * s, dh = vh * s;
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
    ctx.drawImage(v, (W - dw) / 2 + (0.5 - x) * (dw - W) * (zoom > 1 ? 0.5 : 0), (H - dh) / 2, dw, dh);
    ctx.restore();
  } else if (layout === 'split' && c.split) {
    const a = trackAt(c.split, t, 'a'), b2 = trackAt(c.split, t, 'b');
    drawCrop(ctx, v, a, y, 0, 0, W, H / 2, zoom);
    drawCrop(ctx, v, b2, y, 0, H / 2, W, H / 2, zoom);
    ctx.fillStyle = o.hi; ctx.fillRect(0, H / 2 - 3, W, 6);
  } else {
    drawCrop(ctx, v, x, y, 0, 0, W, H, zoom);
  }
  ctx.restore();
  drawBroll(ctx, c, t, W, H);
  drawLook(ctx, o, W, H);
  if (tr) drawTrans(ctx, tr, W, H);
  // soft vignette at caption zone for readability
  if (!opt.noCaptions) {
    const cy = H * (layout === 'split' ? 0.5 : o.pos / 100);
    const gr = ctx.createLinearGradient(0, cy - H * 0.16, 0, cy + H * 0.16);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(0.5, 'rgba(0,0,0,.22)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gr; ctx.fillRect(0, cy - H * 0.16, W, H * 0.32);
  }
  if (o.hook && c.hookText && t - c.start < 3.2) drawHook(ctx, c, t - c.start, W, H);
  if (!opt.noCaptions) drawCaptions(ctx, c, t, W, H, layout);
  drawOverlays(ctx, c, t, W, H, opt);
  drawBrand(ctx, c, t, W, H);
  if (o.prog) {
    const p = clamp(srcToOut(c, t) / Math.max(0.1, editPlan(c).kept), 0, 1), bh = Math.max(4, H * 0.007);
    ctx.fillStyle = 'rgba(255,255,255,.25)'; ctx.fillRect(0, H - bh, W, bh);
    ctx.fillStyle = o.hi; ctx.fillRect(0, H - bh, W * p, bh);
  }
}

function drawHook(ctx, c, dt, W, H) {
  const k = dt > 2.8 ? 1 - easeInOut((dt - 2.8) / 0.4) : 1;
  const sc = easeOutBack(dt / 0.35) * (0.9 + 0.1 * k);
  const size = Math.round(W * 0.062);
  ctx.save();
  ctx.globalAlpha = clamp(dt / 0.12, 0, 1) * k;
  ctx.font = `400 ${size}px "Archivo Black", Poppins, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const txt = c.hookText.toUpperCase();
  const lines = wrap(ctx, txt, W * 0.78);
  const lh = size * 1.18, boxH = lines.length * lh + size * 0.9, y0 = H * 0.13;
  let maxW = 0; lines.forEach((l) => maxW = Math.max(maxW, ctx.measureText(l).width));
  ctx.translate(W / 2, y0 + boxH / 2); ctx.rotate(-0.025); ctx.scale(sc, sc);
  ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = size * 0.5; ctx.shadowOffsetY = size * 0.15;
  ctx.fillStyle = '#ffffff'; roundRect(ctx, -maxW / 2 - size * 0.7, -boxH / 2, maxW + size * 1.4, boxH, size * 0.4); ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = c.o.hi; roundRect(ctx, -maxW / 2 - size * 0.7, boxH / 2 - size * 0.22, maxW + size * 1.4, size * 0.22, size * 0.1); ctx.fill();
  ctx.fillStyle = '#0b0b0b'; lines.forEach((l, i) => ctx.fillText(l, 0, -boxH / 2 + size * 0.45 + lh * (i + 0.5)));
  ctx.restore();
}

function wrap(ctx, text, maxW) {
  const words = text.split(/\s+/), lines = []; let cur = '';
  for (const w of words) { const tst = cur ? cur + ' ' + w : w; if (ctx.measureText(tst).width > maxW && cur) { lines.push(cur); cur = w; } else cur = tst; }
  if (cur) lines.push(cur); return lines;
}
function roundRect(ctx, x, y, w, h, r) { r = Math.min(r, h / 2, w / 2); ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

/* words for a clip (with edits, filler removal, AI keywords and emojis) grouped into caption lines */
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
function clipWords(c) {
  const out = [], kw = new Set((c.kw || []).map(norm)), emo = new Map((c.emo || []).map((e) => [norm(e.word), e.emoji]));
  const usedEmo = new Set(); let lastEmo = -9, nEmo = 0; const maxEmo = Math.max(1, Math.round((c.end - c.start) / 7));
  for (const w of S.words) {
    if (w.e <= c.start || w.s >= c.end) continue;
    let txt = c.edits[w.id] != null ? c.edits[w.id] : w.w;
    if (c.o.filler && FILLER.test(txt)) continue;
    if (!txt) continue;
    const n = norm(txt);
    const o = { id: w.id, w: txt, s: w.s, e: w.e, kw: c.o.keywords && (kw.has(n) || /^\$?\d[\d,.%]*$/.test(n)) };
    if (c.o.emojis && emo.has(n) && !usedEmo.has(n) && w.s - lastEmo > 4 && nEmo < maxEmo) { o.emoji = emo.get(n); usedEmo.add(n); lastEmo = w.s; nEmo++; }
    out.push(o);
  }
  return out;
}
function groupsFor(c) {
  const per = TEMPLATES[c.o.tpl].per, words = clipWords(c), groups = [];
  let g = [];
  words.forEach((w, i) => {
    g.push(w);
    const nx = words[i + 1];
    if (g.length >= per || (/[.!?,]$/.test(w.w) && g.length >= Math.min(2, per)) || (nx && nx.s - w.e > 0.6)) { groups.push(g); g = []; }
  });
  if (g.length) groups.push(g);
  return groups.map((ws, i) => ({ ws, s: ws[0].s, e: ws[ws.length - 1].e, i }));
}

function drawCaptions(ctx, c, t, W, H, layout) {
  const gs = editPlan(c).groups;
  const gi = gs.findIndex((g, i) => t >= g.s - 0.05 && t < (gs[i + 1]?.s ?? g.e + 0.5) && t < g.e + 0.7);
  if (gi < 0) return;
  const cy = H * (layout === 'split' ? 0.5 : c.o.pos / 100);
  renderGroup(ctx, TEMPLATES[c.o.tpl], c.o, gs[gi], t, W, H, cy);
}

/* the caption renderer: every template is a mix of these traits */
function renderGroup(ctx, T, o, g, t, W, H, cy) {
  const size = Math.round(W * 0.088 * (o.size / 100) * (T.scale || 1));
  const tilt = T.tilt ? ((g.i % 3) - 1) * 0.035 : 0;
  ctx.save();
  ctx.font = T.font.replace('{s}', size);
  if ('letterSpacing' in ctx) ctx.letterSpacing = T.spacing ? `${size * T.spacing}px` : '0px';
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round'; ctx.miterLimit = 2;
  const cs = o.upper ? (s) => s.toUpperCase() : T.lower ? (s) => s.toLowerCase() : (s) => s;
  const toks = g.ws.map((w) => ({ ...w, txt: cs(w.w) }));
  const space = Math.max(ctx.measureText(' ').width, size * 0.28) + size * (T.activeScale || 0) * 1.3, maxW = W * 0.84;
  const lines = []; let line = [], lw = 0;
  for (const tk of toks) { tk.mw = ctx.measureText(tk.txt).width; if (lw + tk.mw > maxW && line.length) { lines.push({ toks: line, w: lw - space }); line = []; lw = 0; } line.push(tk); lw += tk.mw + space; }
  if (line.length) lines.push({ toks: line, w: lw - space });
  const lh = size * (T.lh || 1.2);
  // group entrance
  const ge = (t - g.s) / 0.22;
  let gScale = 1, gAlpha = 1, gDy = 0;
  if (T.entry === 'pop') gScale = 0.75 + 0.25 * easeOutBack(ge);
  if (T.entry === 'slide') { gDy = (1 - easeOut(ge)) * size * 0.6; gAlpha = clamp(ge * 1.4, 0, 1); }
  if (T.entry === 'fade') gAlpha = clamp(ge * 1.5, 0, 1);
  ctx.translate(W / 2, cy); ctx.rotate(tilt); ctx.scale(gScale, gScale); ctx.translate(-W / 2, -cy + gDy);
  ctx.globalAlpha = gAlpha;
  let y = cy - (lines.length - 1) * lh / 2;
  if (T.pill) {
    const bw = Math.max(...lines.map((l) => l.w)) + size * 1.2, bh = lines.length * lh + size * 0.55;
    ctx.fillStyle = T.pill; roundRect(ctx, (W - bw) / 2, y - lh / 2 - size * 0.28, bw, bh, size * 0.35); ctx.fill();
  }
  // emoji above the line, popping in when its word is spoken
  const em = toks.find((tk) => tk.emoji && t >= tk.s - 0.05);
  if (em) {
    const k = easeOutBack((t - em.s + 0.05) / 0.3);
    ctx.save(); ctx.font = `${size * 1.5}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`; ctx.textAlign = 'center';
    ctx.translate(W / 2, y - lh * 0.55 - size * 0.95); ctx.scale(k, k); ctx.rotate(Math.sin((t - em.s) * 6) * 0.08);
    ctx.fillText(em.emoji, 0, 0); ctx.restore();
  }
  let kwIdx = 0;
  for (const l of lines) {
    let x = (W - l.w) / 2;
    for (const tk of l.toks) {
      const spoken = t >= tk.s - 0.02, active = spoken && t < tk.e + 0.04;
      const cx = x + tk.mw / 2;
      if (T.reveal && !spoken) { x += tk.mw + space; continue; }
      let fill = o.fg, sc = 1, alpha = 1;
      if (T.dim && !spoken) alpha = 0.45;
      if (T.activeColor && active) fill = o.hi;
      if (T.spokenColor && spoken) fill = o.hi;
      if (tk.kw) fill = T.altKw && kwIdx++ % 2 ? o.hi : o.hi2;
      if (T.activeScale && active) sc = 1 + T.activeScale * easeOutBack((t - tk.s) / 0.16);
      if (T.reveal) { const k = easeOutBack((t - tk.s + 0.02) / 0.18); sc *= 0.5 + 0.5 * k; alpha *= clamp((t - tk.s + 0.02) / 0.08, 0, 1); }
      if (tk.kw && T.kwScale) sc *= 1 + T.kwScale;
      ctx.save(); ctx.globalAlpha = gAlpha * alpha;
      ctx.translate(cx, y); ctx.scale(sc, sc);
      if (T.box && active) {
        ctx.fillStyle = tk.kw ? o.hi2 : o.hi;
        ctx.rotate(-0.03);
        roundRect(ctx, -tk.mw / 2 - size * 0.2, -size * 0.64, tk.mw + size * 0.4, size * 1.22, size * 0.18); ctx.fill();
        ctx.rotate(0.03); fill = T.boxText || '#000';
      }
      if (T.shadow) { ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = size * 0.25; ctx.shadowOffsetY = size * T.shadow; }
      if (T.stroke) { ctx.lineWidth = size * T.stroke; ctx.strokeStyle = T.strokeColor || '#000'; ctx.strokeText(tk.txt, -tk.mw / 2, 0); ctx.shadowColor = 'transparent'; }
      if (T.glow && (active || tk.kw)) { ctx.shadowColor = fill === o.fg ? o.hi : fill; ctx.shadowBlur = size * 0.6; ctx.shadowOffsetY = 0; ctx.fillStyle = fill; ctx.fillText(tk.txt, -tk.mw / 2, 0); ctx.fillText(tk.txt, -tk.mw / 2, 0); }
      ctx.fillStyle = fill; ctx.fillText(tk.txt, -tk.mw / 2, 0);
      if (T.wipe && spoken) {
        const p = clamp((t - tk.s) / Math.max(0.12, tk.e - tk.s), 0, 1);
        ctx.save(); ctx.beginPath(); ctx.rect(-tk.mw / 2 - 4, -size, (tk.mw + 8) * p, size * 2); ctx.clip();
        ctx.shadowColor = 'transparent'; ctx.fillStyle = tk.kw ? o.hi2 : o.hi; ctx.fillText(tk.txt, -tk.mw / 2, 0); ctx.restore();
      }
      if (T.underline && tk.kw && spoken) {
        const p = easeOut((t - tk.s) / 0.3);
        ctx.shadowColor = 'transparent'; ctx.strokeStyle = o.hi2; ctx.lineWidth = size * 0.11; ctx.lineCap = 'round';
        ctx.beginPath(); const x0 = -tk.mw / 2, w = tk.mw * p;
        for (let i = 0; i <= 12; i++) { const xx = x0 + w * i / 12, yy = size * 0.55 + Math.sin(i * 1.3) * size * 0.06; i ? ctx.lineTo(xx, yy) : ctx.moveTo(xx, yy); }
        ctx.stroke();
      }
      ctx.restore();
      x += tk.mw + space;
    }
    y += lh;
  }
  ctx.restore();
}

/* ---------- sound effects (synthesized, no files): short, clean, mixed under the voice ---------- */
let audioCtx = null, audioDest = null, sfxBus = null, noiseBuf = null; const A = {};
function ensureAudio() {
  if (audioCtx) return;
  try {
    audioCtx = new AudioContext();
    const src = audioCtx.createMediaElementSource(vP);
    audioDest = audioCtx.createMediaStreamDestination();
    const master = audioCtx.createGain(); master.connect(audioCtx.destination); master.connect(audioDest);
    // voice: a dry path and an enhanced path (rumble cut, presence lift, leveling), cross-faded
    A.dry = audioCtx.createGain(); A.wet = audioCtx.createGain(); A.wet.gain.value = 0;
    const hp = audioCtx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 85;
    const mud = audioCtx.createBiquadFilter(); mud.type = 'peaking'; mud.frequency.value = 320; mud.gain.value = -3; mud.Q.value = 1;
    const pres = audioCtx.createBiquadFilter(); pres.type = 'peaking'; pres.frequency.value = 3200; pres.gain.value = 3.5; pres.Q.value = 0.9;
    const air = audioCtx.createBiquadFilter(); air.type = 'highshelf'; air.frequency.value = 9000; air.gain.value = 2;
    const lev = audioCtx.createDynamicsCompressor(); lev.threshold.value = -26; lev.ratio.value = 3.5; lev.attack.value = 0.005; lev.release.value = 0.2;
    const mk = audioCtx.createGain(); mk.gain.value = 1.6;
    A.voice = audioCtx.createGain(); src.connect(A.voice);
    A.voice.connect(A.dry); A.dry.connect(master);
    A.voice.connect(hp); hp.connect(mud); mud.connect(pres); pres.connect(air); air.connect(lev); lev.connect(mk); mk.connect(A.wet); A.wet.connect(master);
    A.music = audioCtx.createGain(); A.music.gain.value = 0; A.music.connect(master);
    sfxBus = audioCtx.createGain(); sfxBus.gain.value = 0.16;
    const comp = audioCtx.createDynamicsCompressor(); comp.threshold.value = -18; comp.ratio.value = 4;
    sfxBus.connect(comp); comp.connect(audioCtx.destination); comp.connect(audioDest);
    // pink-ish noise (less hiss than white)
    noiseBuf = audioCtx.createBuffer(1, audioCtx.sampleRate * 0.6, audioCtx.sampleRate);
    const d = noiseBuf.getChannelData(0); let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < d.length; i++) { const w = Math.random() * 2 - 1; b0 = 0.997 * b0 + w * 0.03; b1 = 0.985 * b1 + w * 0.05; b2 = 0.95 * b2 + w * 0.12; d[i] = (b0 + b1 + b2 + w * 0.05) * 0.6; }
  } catch (e) { console.warn(e); }
}
function env(g, now, peak, a, dur) { g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(peak, now + a); g.gain.exponentialRampToValueAtTime(0.0001, now + dur); }
function playSfx(type, level) {
  if (!audioCtx || !sfxBus) return;
  const now = audioCtx.currentTime, out = audioCtx.createGain(); out.gain.value = level === 'punchy' ? 1.6 : 1; out.connect(sfxBus);
  if (type === 'impact') {            // deep cinematic hit: sub drop + short transient
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.type = 'sine';
    o.frequency.setValueAtTime(95, now); o.frequency.exponentialRampToValueAtTime(38, now + 0.45);
    env(g, now, 1.0, 0.008, 0.6); o.connect(g); g.connect(out); o.start(now); o.stop(now + 0.62);
    const n = audioCtx.createBufferSource(), f = audioCtx.createBiquadFilter(), gn = audioCtx.createGain(); n.buffer = noiseBuf;
    f.type = 'lowpass'; f.frequency.value = 1800; env(gn, now, 0.35, 0.003, 0.09); n.connect(f); f.connect(gn); gn.connect(out); n.start(now); n.stop(now + 0.1);
  } else if (type === 'ding') {       // bright bell for numbers and money lines
    [[1568, 0.5], [3136, 0.18], [4704, 0.07]].forEach(([fq, v]) => { const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.type = 'sine'; o.frequency.value = fq; env(g, now, v, 0.004, 0.9); o.connect(g); g.connect(out); o.start(now); o.stop(now + 0.92); });
  } else if (type === 'swish') {      // short, tight air swish (not a wind sweep)
    const n = audioCtx.createBufferSource(), hp = audioCtx.createBiquadFilter(), bp = audioCtx.createBiquadFilter(), g = audioCtx.createGain(); n.buffer = noiseBuf;
    hp.type = 'highpass'; hp.frequency.value = 900; bp.type = 'bandpass'; bp.Q.value = 0.8;
    bp.frequency.setValueAtTime(1600, now); bp.frequency.exponentialRampToValueAtTime(5200, now + 0.12); bp.frequency.exponentialRampToValueAtTime(2400, now + 0.2);
    g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(0.55, now + 0.07); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    n.connect(hp); hp.connect(bp); bp.connect(g); g.connect(out); n.start(now); n.stop(now + 0.22);
  } else {                            // pop: a quick bubbly blip
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.type = 'triangle';
    o.frequency.setValueAtTime(380, now); o.frequency.exponentialRampToValueAtTime(980, now + 0.05);
    env(g, now, 0.55, 0.005, 0.09); o.connect(g); g.connect(out); o.start(now); o.stop(now + 0.1);
  }
}
let sfxLast = -1;
function fireSfx(c, t) {
  if (c.o.sfxLevel === 'off' || !S.playing) { sfxLast = t; return; }
  if (sfxLast >= 0 && t > sfxLast && t - sfxLast < 0.5) for (const e of editPlan(c).sfx) if (e.t > sfxLast && e.t <= t) playSfx(e.type, c.o.sfxLevel);
  sfxLast = t;
}
/* effect list in the Effects tab: every placed zoom / sound is a block you can switch off */
function renderFx() {
  const c = S.current, box = $('eFxList'); if (!c || !box) return;
  box.innerHTML = '';
  const p = editPlan(c);
  if (!p.fx.length) { box.append(el('p', 'note', 'No effects placed.')); return; }
  for (const e of p.fx) {
    const row = el('label', 'chk fxrow');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = e.on;
    cb.onchange = () => { const s2 = new Set(c.fxOff || []); cb.checked ? s2.delete(e.key) : s2.add(e.key); c.fxOff = [...s2]; refresh(); };
    const tm = el('small', '', fmt(e.at)); tm.style.cursor = 'pointer';
    tm.onclick = async (ev) => { ev.preventDefault(); stopPlay(); await seek(vP, Math.max(c.start, e.t - 0.6)); renderAt(curT()); };
    row.append(cb, tm, el('span', '', e.label + (e.sfx && c.o.sfxLevel !== 'off' ? ` · ${e.sfx} sound` : '')));
    box.append(row);
  }
}
/* ---------- editor ---------- */
const pv = $('pv'), vP = $('vP');
function previewSize(c) { return outSize(c.o.aspect, 960); }
function curT() { return S.current ? clamp(vP.currentTime, S.current.start, S.current.end) : 0; }

async function openEditor(c) {
  stopPlay();
  S.current = c;
  $('editor').hidden = false; document.body.style.overflow = 'hidden';
  $('eTitle').textContent = c.title;
  $('eOut').hidden = true; $('eExp').hidden = true;
  syncControls();
  await seek(vP, c.start + 0.05);
  renderAt(c.start + 0.05);
}
$('eBack').onclick = () => { if (S.exporting) return; stopPlay(); $('editor').hidden = true; document.body.style.overflow = ''; if (S.current) drawThumb(S.current); renderGrid(); };

/* template picker with live mini previews */
const SAMPLE = [{ w: 'This', s: 0, e: 0.3 }, { w: 'changes', s: 0.3, e: 0.8 }, { w: 'everything', s: 0.8, e: 1.4, kw: true, emoji: '🔥' }];
function drawTplPreview(cv, key, o) {
  const T = TEMPLATES[key], W = cv.width = 220, H = cv.height = 150, ctx = cv.getContext('2d');
  const gr = ctx.createLinearGradient(0, 0, W, H); gr.addColorStop(0, '#24453a'); gr.addColorStop(1, '#0d1b16');
  ctx.fillStyle = gr; ctx.fillRect(0, 0, W, H);
  const per = T.per, ws = SAMPLE.slice(0, Math.max(2, Math.min(3, per)));
  renderGroup(ctx, T, { ...o, size: 115, upper: T.upper, emojis: true }, { ws, s: 0, e: 1.4, i: 1 }, 0.55, W, H, H * 0.6);
}
function syncControls() {
  const c = S.current, o = c.o;
  $('eTpls').innerHTML = '';
  for (const [k, t] of Object.entries(TEMPLATES)) {
    const b = el('button', k === o.tpl ? 'on' : '');
    const cv = document.createElement('canvas'); drawTplPreview(cv, k, o);
    b.append(cv, el('span', '', t.name));
    b.onclick = () => { o.tpl = k; o.upper = t.upper; if (t.hi) { o.hi = t.hi; o.hi2 = t.hi2; } syncControls(); refresh(); };
    $('eTpls').append(b);
  }
  $('eHi').value = o.hi; $('eHi2').value = o.hi2; $('eFg').value = o.fg; $('ePos').value = o.pos; $('eSize').value = o.size;
  $('eFill').checked = o.filler; $('eUpper').checked = o.upper; $('eHook').checked = o.hook; $('eHookTxt').value = c.hookText; $('eProg').checked = o.prog;
  $('eKw').checked = o.keywords; $('eEmo').checked = o.emojis; $('eKwList').value = (c.kw || []).join(', ');
  $('eCut').checked = o.cutPauses; $('eSfx').value = o.sfxLevel; $('eZoomStyle').value = o.zoomStyle;
  $('eAspect').value = o.aspect; $('eLayout').value = o.layout; $('eTrack').value = o.trackMode; $('eZoom').value = o.zoom;
  $('eTrackNote').textContent = trackNote(c);
  $('eStart').value = c.start.toFixed(1); $('eEnd').value = c.end.toFixed(1);
  const [W, H] = previewSize(c); pv.width = W; pv.height = H;
  renderLines(); renderPost(); renderCtx(); updateCutNote(); renderFx(); syncExtra();
}
function updateCutNote() {
  const c = S.current, p = editPlan(c), d = c.end - c.start;
  $('eCutNote').textContent = c.o.cutPauses ? `${p.cuts.length} pauses cut · ${fmt(d)} → ${fmt(p.kept)}` : `Length ${fmt(d)}`;
}
function renderLines() {
  const c = S.current, box = $('eLines'); box.innerHTML = '';
  c._plan = null;
  for (const g of groupsFor(c)) {
    const row = el('div'); row.dataset.s = g.s; row.dataset.e = g.e;
    const ts = el('small', '', fmt(g.s - c.start) + '.' + String(Math.floor(((g.s - c.start) % 1) * 10)));
    ts.title = 'Jump here';
    ts.onclick = async () => { stopPlay(); await seek(vP, g.s); renderAt(g.s); };
    const inp = el('input'); inp.value = g.ws.map((w) => w.w).join(' ');
    inp.setAttribute('aria-label', 'Caption line'); inp.spellcheck = true;
    const orig = g.ws.map((w) => S.words[w.id]?.w ?? w.w);
    const hint = el('div', 'fixall'); hint.hidden = true;
    let tmr = 0;
    const apply = () => {
      const parts = inp.value.trim().split(/\s+/).filter(Boolean);
      if (parts.length === g.ws.length) g.ws.forEach((w, i) => c.edits[w.id] = parts[i]);
      else g.ws.forEach((w, i) => c.edits[w.id] = i === 0 ? parts.join(' ') : '');
      c._plan = null; refresh();
      // offer to fix the same mistake in the whole video
      const prev = hint.textContent;
      if (parts.length !== g.ws.length) { hint.innerHTML = ''; hint.hidden = true; return; }
      for (let i = 0; i < parts.length; i++) {
        const a = coreOf(orig[i]), b = coreOf(parts[i]);
        if (!a || !b || a === b) continue;
        const count = S.words.filter((w) => coreOf(w.w) === a).length;
        if (count < 2) continue;
        const label = `Fix “${orig[i].replace(/[.,!?;:]+$/, '')}” → “${parts[i].replace(/[.,!?;:]+$/, '')}” everywhere (${count})`;
        if (prev === label && !hint.hidden) return;
        hint.innerHTML = '';
        const btn = el('button', '', label);
        btn.onmousedown = (e) => e.preventDefault(); // keep focus so the click is not lost
        btn.onclick = () => { const n = fixWordEverywhere(orig[i], parts[i]); hint.hidden = true; renderLines(); refresh(); toast(`Fixed ${n} times across the whole video`, 'ok'); };
        hint.append(btn); hint.hidden = false; return;
      }
      hint.innerHTML = ''; hint.hidden = true;
    };
    inp.oninput = () => { clearTimeout(tmr); tmr = setTimeout(apply, 250); };
    inp.onchange = () => { clearTimeout(tmr); apply(); pushHist?.(); };
    inp.onfocus = async () => { row.classList.add('on'); if (!S.playing) { await seek(vP, g.s + 0.05); renderAt(g.s + 0.05); } };
    inp.onblur = () => row.classList.remove('on');
    inp.onkeydown = (e) => { if (e.key === 'Enter' || (e.key === 'ArrowDown' && !e.shiftKey)) { e.preventDefault(); row.nextElementSibling?.querySelector('input')?.focus(); } else if (e.key === 'ArrowUp') { e.preventDefault(); row.previousElementSibling?.querySelector('input')?.focus(); } };
    row.append(ts, inp, hint); box.append(row);
  }
}
// jump to the caption line that is on screen now (double-click the video, or the Edit text button)
function editCaptionNow() {
  const c = S.current; if (!c) return;
  stopPlay(); editorTab('cap');
  const t = vP.currentTime, rows = [...$('eLines').children];
  const row = rows.find((r) => t >= +r.dataset.s - 0.05 && t <= +r.dataset.e + 0.3) || rows.reduce((a, r) => (Math.abs(+r.dataset.s - t) < Math.abs(+a.dataset.s - t) ? r : a), rows[0]);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const inp = row.querySelector('input'); setTimeout(() => { inp.focus(); inp.select(); }, 250);
}
pv.addEventListener('dblclick', editCaptionNow);
window.__clipmint = { state: () => S }; // for automated tests
$('eEditTxt').onclick = editCaptionNow;
function renderPost() {
  const c = S.current;
  $('ePost').textContent = `${c.title}\n\n${c.caption}\n\n${c.tags.join(' ')}`;
  $('eWhy').textContent = `Why this clip: ${c.why || '—'}\nScores — ${Object.entries(c.sub).map(([k, v]) => `${k} ${Math.round(v)}`).join(' · ')}`;
}
function renderCtx() {
  const c = S.current, box = $('eCtx'); box.innerHTML = '';
  for (const s of S.segments) {
    if (s.e < c.start - 20 || s.s > c.end + 20) continue;
    const p = el('div', '', `${fmt(s.s)}  ${s.text}`);
    if (s.e <= c.start || s.s >= c.end) p.style.opacity = '.5';
    p.style.cursor = 'pointer'; p.title = 'Click to set as start';
    p.onclick = () => { c.start = s.s; if (c.end - c.start < 3) c.end = Math.min(S.duration, c.start + 30); afterTrim(); };
    box.append(p);
  }
}
function refresh() { if (S.current) { S.current._plan = null; updateCutNote(); renderFx(); renderTL(); if (!S.playing) renderAt(curT()); } }

const bind = (id, fn, ev = 'input') => $(id).addEventListener(ev, () => { if (!S.current) return; fn(S.current.o, $(id)); refresh(); });
bind('eHi', (o, e) => o.hi = e.value); bind('eHi2', (o, e) => o.hi2 = e.value); bind('eFg', (o, e) => o.fg = e.value);
bind('ePos', (o, e) => o.pos = +e.value); bind('eSize', (o, e) => o.size = +e.value);
bind('eFill', (o, e) => { o.filler = e.checked; renderLines(); }, 'change');
bind('eUpper', (o, e) => o.upper = e.checked, 'change');
bind('eHook', (o, e) => o.hook = e.checked, 'change');
bind('eProg', (o, e) => o.prog = e.checked, 'change');
bind('eKw', (o, e) => o.keywords = e.checked, 'change');
bind('eEmo', (o, e) => o.emojis = e.checked, 'change');
bind('eCut', (o, e) => o.cutPauses = e.checked, 'change');
bind('eSfx', (o, e) => o.sfxLevel = e.value, 'change');
bind('eZoomStyle', (o, e) => o.zoomStyle = e.value, 'change');
$('eKwList').addEventListener('change', () => { if (!S.current) return; S.current.kw = $('eKwList').value.split(',').map((s) => s.trim()).filter(Boolean); refresh(); });
$('eHookTxt').addEventListener('input', () => { if (S.current) { S.current.hookText = $('eHookTxt').value; refresh(); } });
bind('eAspect', (o, e) => { o.aspect = e.value; const [W, H] = previewSize(S.current); pv.width = W; pv.height = H; }, 'change');
bind('eLayout', (o, e) => o.layout = e.value, 'change');
bind('eTrack', (o, e) => o.trackMode = e.value, 'change');
bind('eZoom', (o, e) => o.zoom = +e.value);

// brand style: copy this clip's look to every clip, and remember it for next time
const STYLE_KEYS = ['tpl', 'hi', 'hi2', 'fg', 'pos', 'size', 'filler', 'upper', 'hook', 'prog', 'keywords', 'emojis', 'cutPauses', 'sfxLevel', 'zoomStyle', 'aspect', 'layout', 'logoId', 'logoPos', 'logoSize', 'logoOp', 'cta', 'ctaOn', 'enhance', 'music', 'musicVol', 'look', 'bri', 'con', 'sat', 'vig', 'grain', 'bars', 'trans'];
$('eApplyAll').onclick = () => {
  const src = S.current.o, pick = Object.fromEntries(STYLE_KEYS.map((k) => [k, src[k]]));
  for (const c of S.clips) { Object.assign(c.o, pick); c._plan = null; }
  try { localStorage.setItem('clipmint-brand', JSON.stringify(pick)); } catch {}
  $('eApplyAll').textContent = `Applied to ${S.clips.length} clips · saved as your default`; window.CM?.toast(`Style applied to ${S.clips.length} clips`);
  setTimeout(() => $('eApplyAll').textContent = 'Apply this style to all clips', 2200);
  for (const c of S.clips) drawThumb(c);
};

// manual reframe: drag on the preview
let dragX = null;
pv.addEventListener('pointerdown', (e) => { if (S.current?.o.trackMode !== 'manual') return; dragX = e.clientX; pv.setPointerCapture(e.pointerId); });
pv.addEventListener('pointermove', (e) => {
  if (dragX == null) return; const o = S.current.o;
  o.manualX = clamp(o.manualX - (e.clientX - dragX) / pv.clientWidth * 0.5, 0, 1); dragX = e.clientX; refresh();
});
pv.addEventListener('pointerup', () => dragX = null);

// trim
function afterTrim() {
  const c = S.current;
  c.start = clamp(+c.start, 0, S.duration - 1); c.end = clamp(+c.end, c.start + 1, S.duration);
  if (c.segs) { c.segs[0].a = c.start; c.segs[c.segs.length - 1].b = c.end; c.segs = c.segs.filter((g) => g.b - g.a > 0.15); if (!c.segs.length) c.segs = null; ensureSegs(c); }
  c.track = null; $('eStart').value = c.start.toFixed(1); $('eEnd').value = c.end.toFixed(1);
  renderLines(); renderCtx(); refresh();
  clearTimeout(afterTrim.t); afterTrim.t = setTimeout(async () => { await trackClip(c, await getFD()); $('eTrackNote').textContent = trackNote(c); refresh(); }, 600);
}
$('eStart').onchange = () => { S.current.start = +$('eStart').value; afterTrim(); };
$('eEnd').onchange = () => { S.current.end = +$('eEnd').value; afterTrim(); };
$('eS1').onclick = () => { S.current.start -= 1; afterTrim(); }; $('eS2').onclick = () => { S.current.start += 1; afterTrim(); };
$('eE1').onclick = () => { S.current.end -= 1; afterTrim(); }; $('eE2').onclick = () => { S.current.end += 1; afterTrim(); };

// tabs
document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.pane').forEach((p) => p.hidden = p.dataset.pane !== b.dataset.tab);
});

$('eCopy').onclick = async () => { try { await navigator.clipboard.writeText($('ePost').textContent); $('eCopy').textContent = 'Copied'; window.CM?.toast('Copied to clipboard'); setTimeout(() => $('eCopy').textContent = 'Copy title, caption and hashtags', 1500); } catch {} };

/* playback (skips cut pauses live) */
function renderAt(t) {
  const c = S.current; if (!c) return;
  drawFrame(pv.getContext('2d'), vP, c, t, pv.width, pv.height, { preview: true });
  const d = editPlan(c).kept, T = srcToOut(c, t);
  $('eSeek').value = Math.round(clamp(T / d, 0, 1) * 1000);
  $('eTime').textContent = `${fmt(T)} / ${fmt(d)}`;
  tlPlayhead(T);
}
let raf = 0;
function loop() {
  const c = S.current; if (!S.playing || !c || S.exporting) return;
  let t = vP.currentTime;
  if (t >= c.end) { vP.currentTime = c.start; sfxLast = -1; }
  const cut = cutAt(c, t);
  if (cut && !vP.seeking) { vP.currentTime = cut[1]; t = cut[1]; sfxLast = t; }
  segTick(c, t); fireSfx(c, t); musicTick(c, t);
  renderAt(t);
  raf = requestAnimationFrame(loop);
}
async function startPlay() {
  const c = S.current; if (!c) return;
  ensureAudio(); try { await audioCtx?.resume(); } catch {}
  if (vP.currentTime < c.start || vP.currentTime >= c.end - 0.05) await seek(vP, c.start);
  S.playing = true; sfxLast = vP.currentTime; $('ePlay').textContent = '❚❚'; audioSetup(c); musicStart(c, vP.currentTime);
  try { await vP.play(); } catch (e) { console.warn(e); }
  loop();
}
function stopPlay() { S.playing = false; cancelAnimationFrame(raf); vP.pause(); $('ePlay').textContent = '▶'; musicStop(); brollPause(); }
$('ePlay').onclick = () => S.playing ? stopPlay() : startPlay();
$('eSeek').oninput = async () => {
  const c = S.current; if (!c) return;
  const t = outToSrc(c, ($('eSeek').value / 1000) * editPlan(c).kept);
  sfxLast = -1; await seek(vP, t); if (!S.playing) renderAt(t);
};
document.addEventListener('keydown', (e) => {
  if ($('editor').hidden || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if (e.key === ' ') { e.preventDefault(); $('ePlay').click(); }
});

/* ---------- export: records the edit, pausing the recorder across every jump cut ---------- */
let lastBlob = null, lastName = '';
const nextFrame = () => new Promise((r) => vP.requestVideoFrameCallback ? vP.requestVideoFrameCallback(() => r()) : requestAnimationFrame(() => r()));
async function exportClip(batch) {
  const c = S.current; if (!c || S.exporting) return null;
  stopPlay();
  if (!window.MediaRecorder || !pv.captureStream) { alertBox('Export needs a recent Chrome, Edge or Safari.'); return; }
  S.exporting = true;
  $('eExport').disabled = true; $('eBack').disabled = true;
  $('eExp').hidden = false; $('eOut').hidden = true;
  const rc = document.createElement('canvas');
  [rc.width, rc.height] = c.o.aspect === '9:16' ? [1080, 1920] : c.o.aspect === '1:1' ? [1080, 1080] : [1920, 1080];
  const rctx = rc.getContext('2d');
  ensureAudio(); try { await Promise.race([audioCtx?.resume(), wait(1500)]); } catch {}
  const stream = rc.captureStream(30);
  audioDest?.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
  const types = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 12_000_000, audioBitsPerSecond: 192_000 });
  const chunks = []; rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((r) => rec.onstop = r);
  const plan = editPlan(c);
  await seek(vP, c.start);
  drawFrame(rctx, vP, c, c.start, rc.width, rc.height);
  rec.start(500);
  S.playing = true; sfxLast = c.start; audioSetup(c); musicStart(c, c.start);
  try { await Promise.race([vP.play(), wait(1500)]); } catch (e) { console.warn(e); }
  let recorded = 0, lastT = c.start, moved = performance.now(), prevT = -1, stallNote = '', aborted = '';
  while (true) {
    await Promise.race([nextFrame(), wait(120)]);
    let t = vP.currentTime;
    if (t >= c.end || vP.ended) break;
    // never hang if the browser stops or blocks playback: retry, then retry muted, then give up with a clear message
    if (t !== prevT) { prevT = t; moved = performance.now(); }
    else {
      const stuck = performance.now() - moved;
      if (stuck > 1500 && vP.paused) { try { await Promise.race([vP.play(), wait(1500)]); } catch {} }
      if (stuck > 6000 && !vP.muted) { vP.muted = true; stallNote = ' (audio blocked by the browser)'; try { await Promise.race([vP.play(), wait(1500)]); } catch {} }
      if (stuck > 20000) { aborted = 'Playback stopped and would not restart. Keep this tab visible and try Export again.'; break; }
    }
    const cut = cutAt(c, t);
    if (cut) {
      vP.pause(); rec.pause();
      await seek(vP, Math.min(cut[1], c.end));
      t = vP.currentTime; sfxLast = t; lastT = t;
      if (t >= c.end) break;
      drawFrame(rctx, vP, c, t, rc.width, rc.height);
      rec.resume(); try { await Promise.race([vP.play(), wait(1500)]); } catch {}
      continue;
    }
    recorded = srcToOut(c, t); lastT = t;
    segTick(c, t); fireSfx(c, t); musicTick(c, t);
    drawFrame(rctx, vP, c, t, rc.width, rc.height);
    pv.getContext('2d').drawImage(rc, 0, 0, pv.width, pv.height);
    const p = clamp(recorded / plan.kept, 0, 1);
    $('eExpBar').style.width = (p * 100) + '%';
    $('eExpTxt').textContent = `Rendering ${rc.width}×${rc.height} · ${Math.round(p * 100)}% — plays in real time, keep this tab visible`;
  }
  vP.pause(); S.playing = false; musicStop(); brollPause(); vP.playbackRate = 1;
  rec.stop(); await stopped;
  if (aborted) {
    $('eExpTxt').textContent = aborted; S.exporting = false; $('eExport').disabled = false; $('eBack').disabled = false;
    window.CM?.toast(aborted); renderAt(c.start); return null;
  }
  const ext = mime.includes('mp4') ? 'mp4' : 'webm';
  lastBlob = new Blob(chunks, { type: mime.split(';')[0] || 'video/webm' });
  lastName = (c.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'clip') + '.' + ext;
  $('eExpBar').style.width = '100%';
  $('eExpTxt').textContent = `Done · ${fmt(plan.kept)} · ${(lastBlob.size / 1048576).toFixed(1)} MB ${ext.toUpperCase()}${stallNote}`;
  const ov = $('eOutV'); if (ov.src) URL.revokeObjectURL(ov.src); ov.src = URL.createObjectURL(lastBlob);
  $('eOut').hidden = false; $('eSaveNote').textContent = downloads ? '' : 'Saving is not available in this view — right-click the video above and choose "Save video as".';
  $('eSave').hidden = !downloads;
  S.exporting = false; $('eExport').disabled = false; $('eBack').disabled = false;
  if (!batch) window.CM?.toast(`Export ready · ${ext.toUpperCase()}`);
  if (!batch) { const r = $('eExport').getBoundingClientRect(); window.CM?.sparks(r.left + r.width / 2, r.top + r.height / 2, 16, 60); }
  renderAt(c.start);
  return { blob: lastBlob, name: lastName };
}
$('eExport').onclick = () => exportClip();
$('eSave').onclick = async () => {
  if (!lastBlob || !downloads) return;
  try { await downloads.save({ filename: lastName, data: lastBlob }); $('eSaveNote').textContent = 'Saved.'; window.CM?.toast('Saved to your device'); }
  catch (e) { $('eSaveNote').textContent = e?.code === 'declined' ? 'Save cancelled.' : 'Could not save: ' + (e?.message || e?.code || e); }
};

// captions file (SRT, saved as .txt since that is what the save dialog accepts)
$('eSrt').onclick = async () => {
  const c = S.current;
  const ts = (s) => { s = Math.max(0, s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = Math.floor(s % 60), ms = Math.floor((s % 1) * 1000); return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')},${String(ms).padStart(3, '0')}`; };
  const srt = groupsFor(c).map((g, i) => `${i + 1}\n${ts(g.s - c.start)} --> ${ts(g.e - c.start)}\n${g.ws.map((w) => w.w).join(' ')}\n`).join('\n');
  try { await navigator.clipboard.writeText(srt); } catch {}
  if (downloads) { try { await downloads.save({ filename: (lastName.replace(/\.\w+$/, '') || 'captions') + '.srt.txt', data: srt }); } catch {} }
  $('eSrt').textContent = 'SRT copied'; window.CM?.toast('Captions copied as SRT'); setTimeout(() => $('eSrt').textContent = 'Captions file', 1600);
};

function alertBox(msg) { $('eExp').hidden = false; $('eExpTxt').textContent = msg; }

addEventListener('claude:export', (e) => e.detail.setRows?.('#grid', S.clips.map((c) => ({ Title: c.title, Start: fmt(c.start), End: fmt(c.end), Virality: c.score, Why: c.why }))));

['400 40px "Luckiest Guy"', '900 40px Montserrat', '800 40px Montserrat', '400 40px Anton', '400 40px Bangers', '400 40px "Archivo Black"', '800 40px Poppins', '700 40px Poppins', '400 40px "Bebas Neue"', '400 40px "Permanent Marker"'].forEach((f) => document.fonts?.load(f).catch(() => {}));

/* =====================================================================
   Pro features: beyond OpusClip
   ===================================================================== */
const toast = (m, k) => window.CM?.toast(m, k);

/* ---------- transcript cache (IndexedDB): reopen the same video instantly ---------- */
function cacheKey(f) { return `t2|${asrQuality()}|${f.name}|${f.size}|${f.lastModified}`; }
// speech model choice; inside Claude only the built-in model can load (no outside downloads there)
if (window.claude && $('asrQ')) $('asrQ').closest('label').hidden = true; // only the built-in model works inside Claude
function asrQuality() { const v = $('asrQ')?.value || 'accurate'; return window.claude ? 'fast' : v; }
function idb() {
  return new Promise((res) => {
    try { const r = indexedDB.open('clipmint', 1); r.onupgradeneeded = () => r.result.createObjectStore('t'); r.onsuccess = () => res(r.result); r.onerror = () => res(null); }
    catch { res(null); }
  });
}
async function cacheGet(k) {
  const db = await idb(); if (!db) return null;
  return new Promise((res) => { try { const q = db.transaction('t').objectStore('t').get(k); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); } catch { res(null); } });
}
async function cachePut(k, v) { const db = await idb(); if (!db) return; try { db.transaction('t', 'readwrite').objectStore('t').put(v, k); } catch {} }

/* ---------- audio: voice enhance + background music with auto-ducking ---------- */
let musicSrc = null;
function audioSetup(c) {
  if (!audioCtx || !A.dry) return;
  const now = audioCtx.currentTime;
  A.dry.gain.setTargetAtTime(c.o.enhance ? 0 : 1, now, 0.02);
  A.wet.gain.setTargetAtTime(c.o.enhance ? 1 : 0, now, 0.02);
}
function musicStart(c, t) {
  musicStop();
  if (!audioCtx || !S.musicBuf || !c.o.music) return;
  musicSrc = audioCtx.createBufferSource(); musicSrc.buffer = S.musicBuf; musicSrc.loop = true;
  musicSrc.connect(A.music);
  musicSrc.start(0, Math.max(0, t - c.start) % S.musicBuf.duration);
  A.music.gain.setValueAtTime(0, audioCtx.currentTime);
}
function musicStop() { try { musicSrc?.stop(); } catch {} musicSrc = null; if (A.music && audioCtx) A.music.gain.setTargetAtTime(0, audioCtx.currentTime, 0.05); }
function musicTick(c, t) {
  if (!musicSrc || !A.music) return;
  const talking = S.words.some((w) => t >= w.s - 0.15 && t <= w.e + 0.2);
  const vol = c.o.musicVol / 100, target = talking ? vol * 0.32 : vol;
  const fade = Math.min(1, (t - c.start) / 0.6) * Math.min(1, Math.max(0, (c.end - t) / 0.8));
  A.music.gain.setTargetAtTime(target * fade, audioCtx.currentTime, talking ? 0.06 : 0.25);
}
$('eMusicBtn').onclick = () => $('eMusicFile').click();
$('eMusicFile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  ensureAudio();
  try {
    S.musicBuf = await audioCtx.decodeAudioData(await f.arrayBuffer());
    S.musicName = f.name;
    if (S.current) { S.current.o.music = true; syncExtra(); }
    toast(`Music added · ${f.name}`);
  } catch { toast('Could not read that audio file', 'err'); }
};

/* ---------- brand kit: logo watermark, end-card CTA, saved brand profiles ---------- */
S.logos = {};
function loadLogos() {
  try {
    const m = JSON.parse(localStorage.getItem('clipmint-logos') || '{}');
    for (const [id, url] of Object.entries(m)) { const im = new Image(); im.src = url; S.logos[id] = im; }
  } catch {}
}
loadLogos();
function saveLogos() {
  try { localStorage.setItem('clipmint-logos', JSON.stringify(Object.fromEntries(Object.entries(S.logos).map(([k, im]) => [k, im.src])))); } catch { toast('Logo too large to remember — it will work for this session', 'err'); }
}
$('eLogoBtn').onclick = () => $('eLogoFile').click();
$('eLogoFile').onchange = (e) => {
  const f = e.target.files[0]; if (!f) return;
  const im = new Image();
  im.onload = () => {
    const k = Math.min(1, 320 / Math.max(im.width, im.height)), cv = document.createElement('canvas');
    cv.width = Math.round(im.width * k); cv.height = Math.round(im.height * k);
    cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
    const id = 'L' + Date.now().toString(36), out = new Image(); out.src = cv.toDataURL('image/png');
    S.logos[id] = out; saveLogos();
    if (S.current) { S.current.o.logoId = id; syncExtra(); out.onload = () => refresh(); }
    toast('Logo added');
  };
  im.src = URL.createObjectURL(f);
};
function drawBrand(ctx, c, t, W, H) {
  const o = c.o;
  const im = o.logoId && S.logos[o.logoId];
  if (im && im.complete && im.naturalWidth) {
    const w = W * o.logoSize / 100, h = w * im.naturalHeight / im.naturalWidth, m = W * 0.045;
    const x = o.logoPos.includes('l') ? m : W - w - m, y = o.logoPos.includes('t') ? m : H - h - m - H * 0.02;
    ctx.save(); ctx.globalAlpha = o.logoOp / 100; ctx.drawImage(im, x, y, w, h); ctx.restore();
  }
  if (o.ctaOn && o.cta) {
    const left = c.end - t; if (left > 2.4) return;
    const k = easeOutBack((2.4 - left) / 0.4), size = Math.round(W * 0.05);
    ctx.save();
    ctx.font = `800 ${size}px Poppins, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const tw = ctx.measureText(o.cta).width, bw = tw + size * 1.6, bh = size * 2;
    ctx.translate(W / 2, H * 0.86 + (1 - k) * H * 0.08); ctx.globalAlpha = clamp((2.4 - left) / 0.25, 0, 1);
    ctx.fillStyle = o.hi; roundRect(ctx, -bw / 2, -bh / 2, bw, bh, bh / 2); ctx.fill();
    ctx.fillStyle = '#0b0b0b'; ctx.fillText(o.cta, 0, 2);
    ctx.restore();
  }
}
// saved brand profiles (unlimited)
function brands() { try { return JSON.parse(localStorage.getItem('clipmint-brands') || '[]'); } catch { return []; } }
function renderBrands() {
  const sel = $('eBrand'), list = brands();
  sel.innerHTML = '<option value="">Choose a saved brand…</option>' + list.map((b, i) => `<option value="${i}">${b.name.replace(/[<>&"]/g, '')}</option>`).join('');
}
$('eBrand').addEventListener('change', () => {
  const b = brands()[+$('eBrand').value]; if (!b || !S.current) return;
  Object.assign(S.current.o, b.style); syncControls(); refresh(); toast(`Brand “${b.name}” applied`);
});
$('eBrandSave').onclick = () => {
  if (!S.current) return;
  const name = $('eBrandName').value.trim() || `Brand ${brands().length + 1}`;
  const style = Object.fromEntries(STYLE_KEYS.map((k) => [k, S.current.o[k]]));
  const list = brands().filter((b) => b.name !== name); list.push({ name, style });
  try { localStorage.setItem('clipmint-brands', JSON.stringify(list)); toast(`Saved brand “${name}”`); } catch { toast('Could not save brand here', 'err'); }
  $('eBrandName').value = ''; renderBrands();
};

/* ---------- extra editor controls ---------- */
function syncExtra() {
  const c = S.current; if (!c) return; const o = c.o;
  $('eEnh').checked = o.enhance; $('eMusic').checked = o.music; $('eMusicVol').value = o.musicVol;
  $('eMusicName').textContent = S.musicBuf ? (S.musicName || 'Music loaded') : 'No track loaded';
  $('eLogoPos').value = o.logoPos; $('eLogoSize').value = o.logoSize; $('eLogoOp').value = o.logoOp;
  $('eLogoName').textContent = o.logoId && S.logos[o.logoId] ? 'Logo on' : 'No logo';
  $('eCtaOn').checked = o.ctaOn; $('eCta').value = o.cta;
  renderBrands(); renderCoach();
}
bind('eEnh', (o, e) => { o.enhance = e.checked; S.current && audioSetup(S.current); }, 'change');
bind('eMusic', (o, e) => { o.music = e.checked; if (!S.musicBuf && e.checked) { e.checked = o.music = false; $('eMusicFile').click(); } }, 'change');
bind('eMusicVol', (o, e) => o.musicVol = +e.value);
bind('eLogoPos', (o, e) => o.logoPos = e.value, 'change');
bind('eLogoSize', (o, e) => o.logoSize = +e.value);
bind('eLogoOp', (o, e) => o.logoOp = +e.value);
bind('eCtaOn', (o, e) => o.ctaOn = e.checked, 'change');
$('eCta').addEventListener('input', () => { if (S.current) { S.current.o.cta = $('eCta').value; refresh(); } });
$('eLogoOff').onclick = () => { if (S.current) { S.current.o.logoId = ''; syncExtra(); refresh(); } };

/* ---------- AI coach: improvement tips, hook A/B variants, smarter trim, platform copy ---------- */
function clipText(c) { return S.segments.filter((s) => s.e > c.start - 8 && s.s < c.end + 8).map((s) => `[${s.s.toFixed(1)}-${s.e.toFixed(1)}] ${s.text}`).join('\n'); }
function renderCoach() {
  const c = S.current, box = $('eCoachOut'); if (!c || !box) return;
  box.innerHTML = '';
  const a = c.coach; if (!a) return;
  const sec = (t) => box.append(el('p', 'sec', t));
  if (a.tips?.length) { sec('How to make it stronger'); const ul = el('ul', 'tips'); a.tips.forEach((t) => ul.append(el('li', '', t))); box.append(ul); }
  if (a.hooks?.length) {
    sec('Hook title variants — tap to use');
    const row = el('div', 'chips'); a.hooks.forEach((h) => { const b = el('button', 'chip', h); b.onclick = () => { c.hookText = h; $('eHookTxt').value = h; refresh(); toast('Hook updated'); }; row.append(b); }); box.append(row);
  }
  if (a.start != null && a.end != null && (Math.abs(a.start - c.start) > 0.3 || Math.abs(a.end - c.end) > 0.3)) {
    sec('Suggested trim');
    const b = el('button', '', `Use ${fmt(a.start)}–${fmt(a.end)} (${Math.round(a.end - a.start)}s)`);
    b.onclick = () => { c.start = a.start; c.end = a.end; afterTrim(); toast('Trim applied'); }; box.append(b);
    if (a.trimWhy) box.append(el('p', 'note', a.trimWhy));
  }
  if (a.platforms) {
    sec('Ready-to-post copy');
    for (const [k, v] of Object.entries(a.platforms)) {
      if (!v) continue;
      const card = el('div', 'pcopy'); const head = el('div', 'phead'); head.append(el('b', '', k));
      const cp = el('button', 'mini', 'Copy'); cp.onclick = async () => { try { await navigator.clipboard.writeText(v); toast(`${k} copy copied`); } catch {} };
      head.append(cp); card.append(head, el('p', '', v)); box.append(card);
    }
  }
}
$('eCoach').onclick = async () => {
  const c = S.current; if (!c) return;
  if (!sampleFn) { toast('AI coach needs Claude — not available in this view', 'err'); return; }
  const btn = $('eCoach'); btn.disabled = true; btn.classList.add('loading'); btn.querySelector('span').textContent = 'Reviewing your clip…';
  const prompt = `You are a senior short-form video editor reviewing one clip before it is posted to TikTok, Reels and Shorts.
Clip currently runs ${c.start.toFixed(1)}s to ${c.end.toFixed(1)}s. Current hook title: "${c.hookText}". Virality ${c.score}/99 (hook ${Math.round(c.sub.Hook)}, flow ${Math.round(c.sub.Flow)}, value ${Math.round(c.sub.Value)}, trend ${Math.round(c.sub.Trend)}).
Transcript around the clip (timestamps in seconds):
${clipText(c)}

Return ONLY JSON:
{"tips":["3-5 specific, actionable edits for THIS clip, each under 18 words"],
 "hooks":["3 alternative on-screen hook titles, max 8 words each, different angles: curiosity, bold claim, payoff-first"],
 "start":<best start second from the transcript — must begin on the strongest line>, "end":<best end second — on a payoff>, "trim_why":"one sentence",
 "platforms":{"TikTok":"caption + 3-5 hashtags","Instagram Reels":"caption + hashtags","YouTube Shorts":"title under 70 chars + 1 line description","LinkedIn":"2-4 professional sentences, no hashtag spam","X":"one punchy post under 260 chars"}}`;
  try {
    const v = await sampleFn.json(prompt, { modelTier: 'default' });
    const st = +v.start, en = +v.end;
    c.coach = { tips: (v.tips || []).map(String).slice(0, 6), hooks: (v.hooks || []).map(String).slice(0, 4), platforms: v.platforms || null, trimWhy: String(v.trim_why || '') };
    if (isFinite(st) && isFinite(en) && en - st > 5) { const [a, b] = snap(st, en); c.coach.start = a; c.coach.end = b; }
    renderCoach(); toast('AI review ready');
  } catch (e) { toast(e?.code === 'rate_limited' ? 'Claude is busy — try again in a moment' : 'AI review failed', 'err'); }
  btn.disabled = false; btn.classList.remove('loading'); btn.querySelector('span').textContent = 'Review this clip with AI';
};

/* ---------- caption translation (Claude) ---------- */
$('eTranslate').onclick = async () => {
  const c = S.current; if (!c) return;
  const lang = $('eLangT').value;
  if (lang === 'original') { c.edits = {}; renderLines(); refresh(); toast('Original captions restored'); return; }
  if (!sampleFn) { toast('Translation needs Claude — not available in this view', 'err'); return; }
  const groups = groupsFor(c), lines = groups.map((g) => g.ws.map((w) => w.w).join(' '));
  const b = $('eTranslate'); b.disabled = true; b.textContent = 'Translating…';
  try {
    const v = await sampleFn.json(`Translate each caption line of a short video into ${lang}. Keep it natural and short, same meaning, same number of lines, no added punctuation-only lines. Return ONLY JSON {"lines":[...]} with exactly ${lines.length} strings.\n\n${JSON.stringify(lines)}`, { modelTier: 'quick' });
    const out = v?.lines;
    if (!Array.isArray(out) || out.length !== lines.length) throw new Error('mismatch');
    groups.forEach((g, i) => { const parts = String(out[i]).trim().split(/\s+/); if (parts.length === g.ws.length) g.ws.forEach((w, j) => c.edits[w.id] = parts[j]); else g.ws.forEach((w, j) => c.edits[w.id] = j === 0 ? String(out[i]).trim() : ''); });
    c.o.keywords = false; renderLines(); refresh(); syncControls(); toast(`Captions translated to ${lang}`);
  } catch { toast('Translation failed — try again', 'err'); }
  b.disabled = false; b.textContent = 'Translate';
};

/* ---------- cover image (thumbnail) export ---------- */
$('eCover').onclick = async () => {
  const c = S.current; if (!c) return;
  stopPlay();
  const cv = document.createElement('canvas');
  [cv.width, cv.height] = c.o.aspect === '9:16' ? [1080, 1920] : c.o.aspect === '1:1' ? [1080, 1080] : [1920, 1080];
  const t = c.start + 1.4; await seek(vP, t);
  const saveHook = c.o.hook; c.o.hook = true;
  const ctx = cv.getContext('2d');
  drawFrame(ctx, vP, c, c.start + 1.0, cv.width, cv.height, { noCaptions: true });
  c.o.hook = saveHook;
  const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
  const name = (c.title.replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '-').slice(0, 50) || 'clip') + '-cover.png';
  if (downloads) { try { await downloads.save({ filename: name, data: blob }); toast('Cover saved'); } catch (e) { if (e?.code !== 'declined') toast('Could not save cover', 'err'); } }
  else { const ov = $('eOutV'); $('eOut').hidden = false; toast('Saving is not available in this view', 'err'); }
  renderAt(curT());
};

/* ---------- transcript studio: search the whole video and cut your own clips ---------- */
function openTranscript() {
  const d = $('tDrawer'); d.hidden = false; requestAnimationFrame(() => d.classList.add('show'));
  const box = $('tBody'); box.innerHTML = '';
  for (const sg of S.segments) {
    const p = el('p', 'tseg'); const ts = el('small', '', fmt(sg.s)); p.append(ts);
    for (const w of S.words.filter((x) => x.si === S.segments.indexOf(sg))) { const sp = el('span', 'tw', w.w + ' '); sp.dataset.id = w.id; p.append(sp); }
    box.append(p);
  }
  markClips(); $('tSearch').focus();
}
function markClips() {
  const ids = new Set(); for (const c of S.clips) for (const w of S.words) if (w.s >= c.start && w.e <= c.end) ids.add(w.id);
  document.querySelectorAll('#tBody .tw').forEach((s) => s.classList.toggle('inclip', ids.has(+s.dataset.id)));
}
function closeTranscript() { const d = $('tDrawer'); d.classList.remove('show'); setTimeout(() => d.hidden = true, 350); }
$('tOpen').onclick = openTranscript; $('tClose').onclick = closeTranscript;
$('tSearch').addEventListener('input', () => {
  const q = $('tSearch').value.trim().toLowerCase(); let first = null, n = 0;
  document.querySelectorAll('#tBody .tw').forEach((s) => { const hit = q.length > 1 && s.textContent.toLowerCase().includes(q); s.classList.toggle('hit', hit); if (hit) { n++; first = first || s; } });
  $('tCount').textContent = q.length > 1 ? `${n} match${n === 1 ? '' : 'es'}` : '';
  first?.scrollIntoView({ block: 'center', behavior: 'smooth' });
});
document.addEventListener('selectionchange', () => {
  const sel = getSelection(); const box = $('tBody'); if (!box || $('tDrawer').hidden) return;
  const ids = [...box.querySelectorAll('.tw')].filter((s) => sel.containsNode(s, true)).map((s) => +s.dataset.id);
  S.tSel = ids.length ? [Math.min(...ids), Math.max(...ids)] : null;
  if (S.tSel) { const a = S.words[S.tSel[0]], b = S.words[S.tSel[1]]; $('tMake').disabled = b.e - a.s < 3; $('tMake').querySelector('span').textContent = `Create clip · ${fmt(b.e - a.s)}`; }
  else { $('tMake').disabled = true; $('tMake').querySelector('span').textContent = 'Select text to create a clip'; }
});
$('tMake').onclick = async () => {
  if (!S.tSel) return;
  const a = S.words[S.tSel[0]], b = S.words[S.tSel[1]];
  const text = S.words.slice(S.tSel[0], S.tSel[1] + 1).map((w) => w.w).join(' ');
  const first = text.split(/\s+/).slice(0, 7).join(' ').replace(/[,.;:]$/, '');
  const hook = clamp(50 + (first.match(HOOK_WORDS) || []).length * 12, 0, 99);
  const base = { start: Math.max(0, a.s - 0.05), end: Math.min(S.duration, b.e + 0.25), title: first, hookText: first, score: Math.round(hook * 0.35 + 65 * 0.65),
    sub: { Hook: hook, Flow: 70, Value: 65, Trend: 60 }, why: 'Your pick from the transcript.', caption: text.slice(0, 180), tags: ['#shorts'] };
  const c = finishClip(base, S.clips.length + Date.now() % 1000); c.id = 'm' + Date.now();
  S.clips.unshift(c);
  closeTranscript(); renderGrid(); getSelection().removeAllRanges();
  await drawThumb(c); trackClip(c, await getFD()).then(() => { drawThumb(c); renderGrid(); });
  toast('Clip created from your selection'); openEditor(c);
};


/* ---------- transcript corrections: keep segments, every clip and the saved copy in sync ---------- */
function saveTranscriptFixes() {
  const by = S.segments.map(() => []);
  for (const w of S.words) if (by[w.si]) by[w.si].push(w);
  S.segments.forEach((sg, i) => {
    sg.words = by[i].filter((w) => w.w).map((w) => ({ w: w.w, s: w.s, e: w.e }));
    sg.text = sg.words.map((w) => w.w).join(' ');
  });
  S.clips.forEach((c) => { c._plan = null; try { drawThumb(c); } catch {} });
  if (S.file) cachePut(cacheKey(S.file), { segments: S.segments, silences: S.silences });
}
const coreOf = (t) => String(t || '').toLowerCase().replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '');
// replace one word everywhere it appears (keeps each spot's own punctuation and capitalisation style)
function fixWordEverywhere(from, to) {
  const f = coreOf(from); if (!f || !to.trim()) return 0;
  const toCore = to.trim().replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '');
  let n = 0;
  for (const w of S.words) {
    if (coreOf(w.w) !== f) continue;
    const m = w.w.match(/^([^\p{L}\p{N}']*)(.*?)([^\p{L}\p{N}']*)$/u);
    const cap = m && /^\p{Lu}/u.test(m[2]) ? toCore.charAt(0).toUpperCase() + toCore.slice(1) : toCore;
    w.w = (m ? m[1] : '') + cap + (m ? m[3] : '');
    n++;
  }
  // drop per-clip edits that only repeated this fix
  for (const c of S.clips) for (const id in c.edits) { if (coreOf(c.edits[id]) === coreOf(toCore) && coreOf(S.words[id]?.w) === coreOf(toCore)) delete c.edits[id]; }
  saveTranscriptFixes();
  return n;
}
/* ---------- find & replace across the whole transcript (brand vocabulary) ---------- */
$('frOpen').onclick = () => { const p = $('frPanel'); p.hidden = !p.hidden; if (!p.hidden) $('frFind').focus(); };
$('frGo').onclick = () => {
  const f = $('frFind').value.trim(), r = $('frRep').value.trim(); if (!f) return;
  const fw = f.toLowerCase().split(/\s+/), rw = r.split(/\s+/).filter(Boolean); let n = 0;
  for (let i = 0; i + fw.length <= S.words.length; i++) {
    const ok = fw.every((x, j) => norm(S.words[i + j].w) === norm(x)); if (!ok) continue;
    const trail = (S.words[i + fw.length - 1].w.match(/[.,!?;:]+$/) || [''])[0];
    fw.forEach((_, j) => S.words[i + j].w = j === 0 ? (rw.join(' ') + (fw.length === 1 ? trail : '')) : (j === fw.length - 1 ? trail : ''));
    n++;
  }
  saveTranscriptFixes();
  toast(n ? `Replaced ${n} time${n === 1 ? '' : 's'} in every clip` : 'No matches found', n ? 'ok' : 'err');
  if (n) { $('frFind').value = ''; $('frRep').value = ''; $('frPanel').hidden = true; }
};

/* ---------- export all clips ---------- */
$('batchGo').onclick = async () => {
  if (S.exporting || !S.clips.length) return;
  const list = [...S.clips].sort((a, b) => b.score - a.score), out = [];
  const m = $('batch'); m.hidden = false; $('batchList').innerHTML = ''; $('batchTitle').textContent = `Exporting ${list.length} clips`;
  const rows = list.map((c) => { const r = el('div', 'brow'); r.append(el('span', '', c.title), el('em', '', 'queued')); $('batchList').append(r); return r; });
  for (let i = 0; i < list.length; i++) {
    rows[i].querySelector('em').textContent = 'rendering…'; rows[i].classList.add('on');
    await openEditor(list[i]);
    const res = await exportClip(true);
    rows[i].classList.remove('on');
    if (!res) { rows[i].querySelector('em').textContent = 'failed'; continue; }
    out.push(res);
    const em = rows[i].querySelector('em'); em.textContent = '';
    if (downloads) { const b = el('button', 'mini', 'Save'); b.onclick = async () => { try { await downloads.save({ filename: res.name, data: res.blob }); b.textContent = 'Saved'; b.disabled = true; } catch {} }; em.append(b); }
    else em.textContent = 'ready';
  }
  $('editor').hidden = true; document.body.style.overflow = '';
  $('batchTitle').textContent = `${out.length} clips ready`; toast(`${out.length} clips rendered`);
  renderGrid();
};
$('batchClose').onclick = () => $('batch').hidden = true;

/* ---------- keyboard shortcuts ---------- */
document.addEventListener('keydown', (e) => {
  if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.metaKey || e.ctrlKey) return;
  if (e.key === '?') { $('keys').hidden = !$('keys').hidden; return; }
  if (e.key === 'Escape') { $('keys').hidden = true; if (!$('tDrawer').hidden) closeTranscript(); return; }
  if ($('editor').hidden || !S.current) return;
  const c = S.current;
  const jump = async (d) => { const t = clamp(vP.currentTime + d, c.start, c.end - 0.05); await seek(vP, t); if (!S.playing) renderAt(t); };
  if (e.key === 'j' || e.key === 'J') jump(-2);
  else if (e.key === 'l' || e.key === 'L') jump(2);
  else if (e.key === 'k' || e.key === 'K') stopPlay();
  else if (e.key === 'ArrowLeft') { e.preventDefault(); jump(-1 / 30); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); jump(1 / 30); }
  else if (e.key === 'e' || e.key === 'E') exportClip();
  else if (e.key === 'i' || e.key === 'I') { c.start = curT(); afterTrim(); toast('Start set'); }
  else if (e.key === 'o' || e.key === 'O') { c.end = Math.max(c.start + 1, curT()); afterTrim(); toast('End set'); }
});
$('keysClose').onclick = () => $('keys').hidden = true;
$('keysOpen').onclick = () => $('keys').hidden = false;


/* ---------- main navigation tabs ---------- */
const EMPTY = {
  clips: ['Your clips, ranked', 'Every clip the AI finds shows up here with a virality score, so you post the best ones first.', ['Score out of 99 with hook, flow, value and trend', 'Animated preview of each clip', 'Sort by score or by timeline', 'Edit or export any clip in one click'],
    '<svg viewBox="0 0 300 200"><g fill="#1c2421"><rect x="10" y="20" width="84" height="150" rx="10"/><rect x="108" y="20" width="84" height="150" rx="10"/><rect x="206" y="20" width="84" height="150" rx="10"/></g><g fill="none" stroke-width="4" stroke-linecap="round"><circle cx="34" cy="148" r="12" stroke="#12b76a" stroke-dasharray="66 80"/><circle cx="132" cy="148" r="12" stroke="#7fd858" stroke-dasharray="58 80"/><circle cx="230" cy="148" r="12" stroke="#f5b83d" stroke-dasharray="46 80"/></g><g fill="#2c3632"><rect x="22" y="40" width="60" height="8" rx="4"/><rect x="120" y="40" width="60" height="8" rx="4"/><rect x="218" y="40" width="60" height="8" rx="4"/></g></svg>'],
  transcript: ['Make clips from the transcript', 'Search everything that was said, highlight a passage, and turn it into a clip — no scrubbing through video.', ['Search every word instantly', 'Highlight text to create a clip', 'See which lines are already in a clip', 'Fix names and brand words everywhere at once'],
    '<svg viewBox="0 0 300 200"><g fill="#2c3632"><rect x="20" y="30" width="230" height="10" rx="5"/><rect x="20" y="54" width="180" height="10" rx="5"/><rect x="20" y="102" width="210" height="10" rx="5"/><rect x="20" y="126" width="150" height="10" rx="5"/><rect x="20" y="150" width="200" height="10" rx="5"/></g><rect x="16" y="74" width="250" height="18" rx="5" fill="#12b76a55"/><rect x="20" y="78" width="240" height="10" rx="5" fill="#12b76a"/></svg>'],
  editor: ['A full clip editor', 'Fine-tune any clip: captions, zooms, sound, framing and timing, with a live preview.', ['9 animated caption styles with AI keyword highlights and emojis', 'Smart zooms, pause removal and sound effects', 'Face-tracking reframe for 9:16, 1:1 and 16:9', 'Trim by text, keyboard shortcuts, live preview'],
    '<svg viewBox="0 0 300 200"><rect x="40" y="10" width="100" height="180" rx="12" fill="#1c2421"/><rect x="56" y="128" width="68" height="14" rx="4" fill="#ffd600"/><rect x="62" y="148" width="56" height="10" rx="4" fill="#fff"/><g fill="#2c3632"><rect x="165" y="20" width="115" height="12" rx="6"/><rect x="165" y="46" width="115" height="30" rx="8"/><rect x="165" y="86" width="115" height="30" rx="8"/><rect x="165" y="126" width="115" height="30" rx="8"/></g><circle cx="270" cy="61" r="6" fill="#12b76a"/></svg>'],
  brand: ['Brand kit', 'Make every clip look like yours — and save as many brand looks as you need.', ['Logo watermark with position, size and opacity', 'Call-to-action end card', 'Your caption style and colors, saved', 'Unlimited saved brands, applied in one click'],
    '<svg viewBox="0 0 300 200"><rect x="100" y="10" width="100" height="180" rx="12" fill="#1c2421"/><rect x="164" y="22" width="26" height="12" rx="4" fill="#12b76a"/><rect x="118" y="160" width="64" height="16" rx="8" fill="#ffd600"/><g><circle cx="40" cy="60" r="14" fill="#ffd600"/><circle cx="40" cy="100" r="14" fill="#12b76a"/><circle cx="40" cy="140" r="14" fill="#fff"/><circle cx="260" cy="60" r="14" fill="#ff6a3d"/><circle cx="260" cy="100" r="14" fill="#00e5ff"/></g></svg>'],
  coach: ['AI coach', 'Claude reviews a clip like a senior editor and tells you exactly how to make it stronger.', ['3–5 specific fixes for that clip', '3 hook title variants to test', 'A better start and end point, applied in one click', 'Ready-to-post copy for TikTok, Reels, Shorts, LinkedIn and X'],
    '<svg viewBox="0 0 300 200"><path d="M150 30l10 28 28 10-28 10-10 28-10-28-28-10 28-10z" fill="#12b76a"/><g fill="#2c3632"><rect x="40" y="120" width="220" height="12" rx="6"/><rect x="40" y="142" width="180" height="12" rx="6"/><rect x="40" y="164" width="200" height="12" rx="6"/></g></svg>'],
  export: ['Export everything at once', 'Render every clip in one go, then save the ones you want.', ['1080p MP4 with captions, zooms and sound baked in', 'Pause removal and voice enhance applied', 'Cover image and captions file for each clip', 'Nothing expires — your files stay on your device'],
    '<svg viewBox="0 0 300 200"><g fill="#1c2421"><rect x="30" y="30" width="240" height="30" rx="8"/><rect x="30" y="80" width="240" height="30" rx="8"/><rect x="30" y="130" width="240" height="30" rx="8"/></g><rect x="30" y="30" width="240" height="30" rx="8" fill="#12b76a44"/><rect x="30" y="80" width="150" height="30" rx="8" fill="#12b76a44"/><g fill="#fff"><circle cx="252" cy="45" r="7"/></g></svg>'],
};
function showEmpty(where) {
  const e = EMPTY[where]; if (!e) return;
  if (!$('tDrawer').hidden) closeTranscript();
  $('home').hidden = true; $('results').hidden = true; $('work').hidden = true; $('empty').hidden = false;
  $('emTitle').textContent = e[0]; $('emLead').textContent = e[1];
  $('emList').innerHTML = ''; e[2].forEach((x) => $('emList').append(el('li', '', x)));
  $('emArt').innerHTML = e[3]; S.emptyFor = where;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
$('emGo').onclick = () => { $('empty').hidden = true; $('home').hidden = false; navSync(); setTimeout(() => $('zone').focus(), 50); };
function currentView() {
  if (!$('empty').hidden) return S.emptyFor;
  if (!$('tDrawer').hidden) return 'transcript';
  if (!$('keys').hidden) return 'keys';
  if (!$('batch').hidden) return 'export';
  if (!$('editor').hidden) { const tab = document.querySelector('.tabs button.on')?.dataset.tab; return tab === 'brand' ? 'brand' : tab === 'post' ? 'coach' : 'editor'; }
  if (!$('results').hidden) return 'clips';
  if (!$('work').hidden) return 'create';
  return 'create';
}
function editorTab(tab) { document.querySelector(`.tabs button[data-tab="${tab}"]`)?.click(); }
async function go(where) {
  const has = S.clips.length > 0;
  if (where !== 'create' && where !== 'keys' && !has) { showEmpty(where); navSync(); return; }
  $('empty').hidden = true;
  if (where !== 'transcript' && !$('tDrawer').hidden) closeTranscript();
  $('keys').hidden = true;
  const leaveEditor = () => { if (!$('editor').hidden && !S.exporting) { stopPlay(); $('editor').hidden = true; document.body.style.overflow = ''; renderGrid(); } };
  if (where === 'create') { if (S.exporting) return; leaveEditor(); $('empty').hidden = true; if (S.clips.length && !$('work').hidden) return; $('results').hidden = true; $('home').hidden = false; }
  else if (where === 'clips') { leaveEditor(); $('home').hidden = true; $('work').hidden = true; $('results').hidden = false; }
  else if (where === 'transcript') { leaveEditor(); $('home').hidden = true; $('results').hidden = false; openTranscript(); }
  else if (where === 'editor' || where === 'brand' || where === 'coach') {
    if ($('editor').hidden) await openEditor(S.current && S.clips.includes(S.current) ? S.current : [...S.clips].sort((a, b) => b.score - a.score)[0]);
    editorTab(where === 'brand' ? 'brand' : where === 'coach' ? 'post' : 'cap');
  }
  else if (where === 'export') { leaveEditor(); $('home').hidden = true; $('results').hidden = false; $('batchGo').click(); }
  else if (where === 'keys') $('keys').hidden = false;
  navSync();
}
const navEl = $('mainNav');
navEl.querySelectorAll('button').forEach((b) => b.onclick = () => go(b.dataset.go));
let navLast = '';
function navSync() {
  const v = currentView(), has = S.clips.length > 0;
  navEl.querySelectorAll('button').forEach((b) => { b.classList.toggle('on', b.dataset.go === v); b.disabled = false; b.classList.toggle('pre', !has && !['create', 'keys'].includes(b.dataset.go)); });
  const on = navEl.querySelector('button.on'), ind = navEl.querySelector('.nind');
  if (on && ind) { ind.style.left = on.offsetLeft + 'px'; ind.style.width = on.offsetWidth + 'px'; }
  const hh = document.querySelector('header').offsetHeight; document.documentElement.style.setProperty('--hh', hh + 'px');
  navLast = v;
}
setInterval(navSync, 300); addEventListener('resize', navSync); navSync();

/* =====================================================================
   Timeline editor (CapCut-style): segments, speed, volume, overlays,
   B-roll, looks, transitions, undo/redo
   ===================================================================== */
function ensureSegs(c) {
  if (!c.segs || !c.segs.length) c.segs = [{ a: c.start, b: c.end, speed: 1, vol: 100 }];
  c.start = c.segs[0].a; c.end = c.segs[c.segs.length - 1].b;
  if (!c.ov) c.ov = [];
}
function srcToOut(c, t) {
  let acc = 0;
  for (const p of editPlan(c).pieces) { if (t < p.a) return acc; if (t <= p.b) return acc + (t - p.a) / p.speed; acc += (p.b - p.a) / p.speed; }
  return acc;
}
function outToSrc(c, T) {
  const ps = editPlan(c).pieces; let acc = 0;
  for (const p of ps) { const d = (p.b - p.a) / p.speed; if (T <= acc + d) return p.a + (T - acc) * p.speed; acc += d; }
  return ps.length ? ps[ps.length - 1].b - 0.01 : c.start;
}
function segAt(c, t) { return c.segs.find((g) => t >= g.a - 0.001 && t < g.b) || c.segs[c.segs.length - 1]; }
function segTick(c, t) {
  const g = segAt(c, t);
  if (vP.playbackRate !== g.speed) { vP.playbackRate = g.speed; vP.preservesPitch = true; }
  if (A.voice && audioCtx) A.voice.gain.setTargetAtTime((g.vol ?? 100) / 100, audioCtx.currentTime, 0.03);
}

/* ---------- looks: color presets, vignette, grain, cinematic bars ---------- */
const LOOKS = {
  none: { name: 'Original', f: '' },
  vivid: { name: 'Vivid', f: 'saturate(1.45) contrast(1.08)' },
  warm: { name: 'Warm', f: 'sepia(.22) saturate(1.25) hue-rotate(-8deg)' },
  cool: { name: 'Cool', f: 'saturate(1.1) hue-rotate(14deg) brightness(1.03)' },
  cine: { name: 'Cinematic', f: 'contrast(1.18) saturate(1.12) sepia(.12) brightness(.94)' },
  film: { name: 'Faded film', f: 'contrast(.9) brightness(1.06) saturate(.82) sepia(.2)' },
  mono: { name: 'Mono', f: 'grayscale(1) contrast(1.18)' },
  punch: { name: 'Punchy', f: 'contrast(1.28) saturate(1.3)' },
};
function lookFilter(o) {
  const parts = [LOOKS[o.look || 'none']?.f || ''];
  if ((o.bri ?? 100) !== 100) parts.push(`brightness(${o.bri / 100})`);
  if ((o.con ?? 100) !== 100) parts.push(`contrast(${o.con / 100})`);
  if ((o.sat ?? 100) !== 100) parts.push(`saturate(${o.sat / 100})`);
  return parts.filter(Boolean).join(' ') || 'none';
}
const grainC = document.createElement('canvas'); grainC.width = grainC.height = 256;
{ const g = grainC.getContext('2d'), im = g.createImageData(256, 256); for (let i = 0; i < im.data.length; i += 4) { const v = Math.random() * 255; im.data[i] = im.data[i + 1] = im.data[i + 2] = v; im.data[i + 3] = 255; } g.putImageData(im, 0, 0); }
function drawLook(ctx, o, W, H) {
  if (o.vig) {
    const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.max(W, H) * 0.75);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, `rgba(0,0,0,${o.vig / 100})`);
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  }
  if (o.grain) {
    ctx.save(); ctx.globalAlpha = o.grain / 400; ctx.globalCompositeOperation = 'overlay';
    const ox = Math.random() * 256, oy = Math.random() * 256;
    ctx.fillStyle = ctx.createPattern(grainC, 'repeat'); ctx.translate(-ox, -oy); ctx.fillRect(0, 0, W + 256, H + 256); ctx.restore();
  }
  if (o.bars) { const bh = H * 0.075; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, bh); ctx.fillRect(0, H - bh, W, bh); }
}

/* ---------- transitions at your own cuts (segment starts) ---------- */
const TRANS = { none: 'None', zoom: 'Zoom punch', flash: 'Flash', whip: 'Whip', glitch: 'Glitch', dip: 'Dip to black' };
function transAt(c, t) {
  const type = c.o.trans || 'none'; if (type === 'none' || !c.segs || c.segs.length < 2) return null;
  const T = srcToOut(c, t);
  for (let i = 1; i < c.segs.length; i++) {
    const T0 = srcToOut(c, c.segs[i].a), d = T - T0;
    if (d >= 0 && d < 0.32) return { type, k: d / 0.32 };
  }
  return null;
}
const glitchC = document.createElement('canvas');
function drawTrans(ctx, tr, W, H) {
  if (tr.type === 'flash') { ctx.fillStyle = `rgba(255,255,255,${0.85 * (1 - tr.k)})`; ctx.fillRect(0, 0, W, H); }
  if (tr.type === 'dip') { ctx.fillStyle = `rgba(0,0,0,${1 - easeOut(tr.k)})`; ctx.fillRect(0, 0, W, H); }
  if (tr.type === 'glitch' && tr.k < 0.8) {
    glitchC.width = W; glitchC.height = H; const g = glitchC.getContext('2d'); g.drawImage(ctx.canvas, 0, 0);
    const amt = W * 0.02 * (1 - tr.k);
    ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.globalAlpha = 0.55;
    ctx.filter = 'hue-rotate(90deg)'; ctx.drawImage(glitchC, amt, 0); ctx.filter = 'hue-rotate(-90deg)'; ctx.drawImage(glitchC, -amt, 0); ctx.restore();
    for (let i = 0; i < 6; i++) { const y = Math.random() * H, h = H * (0.01 + Math.random() * 0.04); ctx.drawImage(glitchC, 0, y, W, h, (Math.random() - 0.5) * amt * 4, y, W, h); }
  }
}

/* ---------- overlays: text, stickers, shapes, callouts, B-roll ---------- */
S.media = {};
const OV_DEF = {
  title:    { name: 'Title', dur: 3, p: { text: 'BIG IDEA HERE', size: 9, color: '#ffffff', bg: '#0e100f', style: 'block' } },
  text:     { name: 'Text', dur: 3, p: { text: 'Your text', size: 7, color: '#ffffff', bg: '', style: 'outline' } },
  label:    { name: 'Label pill', dur: 3, p: { text: 'Step 1', size: 5.5, color: '#0e100f', bg: '#ffd600', style: 'pill' } },
  marker:   { name: 'Highlighter', dur: 3, p: { text: 'key point', size: 7, color: '#0e100f', bg: '#a6ff00', style: 'marker' } },
  lower:    { name: 'Lower third', dur: 4, p: { text: 'Your Name', sub: 'Founder, Your Company', size: 5.5, color: '#ffffff', bg: '#12b76a', style: 'lower' } },
  sticker:  { name: 'Emoji', dur: 2, p: { text: '🔥', size: 14, anim: 'bounce' } },
  arrow:    { name: 'Arrow', dur: 2.5, p: { color: '#ffd600', size: 22, rot: 35 } },
  circle:   { name: 'Circle', dur: 2.5, p: { color: '#ff3b30', size: 26 } },
  underline:{ name: 'Underline', dur: 2.5, p: { color: '#ffd600', size: 40 } },
  box:      { name: 'Box', dur: 2.5, p: { color: '#ffffff', size: 30 } },
  comment:  { name: 'Comment reply', dur: 4, p: { user: 'viewer123', text: 'how do I get this for free??', size: 6 } },
  subscribe:{ name: 'Subscribe', dur: 3, p: { text: 'SUBSCRIBE', size: 6 } },
  follow:   { name: 'Follow pill', dur: 3, p: { text: '@BencStudio', size: 5.5 } },
  number:   { name: 'Number badge', dur: 3, p: { text: '#1', size: 12, color: '#0e100f', bg: '#ffd600' } },
  progressq:{ name: 'Part label', dur: 3, p: { text: 'PART 1', size: 5, color: '#ffffff', bg: '#ff3b30' } },
  broll:    { name: 'B-roll', dur: 3, p: { mode: 'full', size: 60, kb: true } },
};
let selOv = null;
function addOverlay(type, extra = {}) {
  const c = S.current; if (!c) return;
  ensureSegs(c);
  const D = OV_DEF[type], t0 = clamp(curT(), c.start, c.end - 0.3);
  const ov = { id: 'o' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), type, t0, t1: Math.min(c.end, t0 + D.dur * segAt(c, t0).speed),
    x: type === 'lower' ? 0.06 : type === 'follow' || type === 'subscribe' ? 0.5 : 0.5, y: type === 'title' ? 0.2 : type === 'lower' ? 0.62 : type === 'comment' ? 0.3 : type === 'broll' ? 0.5 : type === 'subscribe' || type === 'follow' ? 0.8 : 0.42,
    anim: type === 'sticker' ? 'bounce' : 'pop', rot: 0, ...structuredClone(D.p), ...extra };
  if (type === 'arrow') ov.rot = 35;
  c.ov.push(ov); selOv = ov.id;
  pushHist(); renderOvPanel(); refresh();
  window.CM?.toast(`${D.name} added`);
}
function ovAnimK(ov, t) {
  const inK = clamp((t - ov.t0) / 0.28, 0, 1), outK = clamp((ov.t1 - t) / 0.22, 0, 1);
  return { inK, outK, a: Math.min(inK * 1.4, outK * 1.4, 1) };
}
function ovFont(w, size, W, family = 'Poppins') { return `${w} ${Math.round(W * size / 100)}px ${family}, sans-serif`; }
const ovBoxes = {};
function drawBroll(ctx, c, t, W, H) {
  for (const ov of c.ov || []) {
    if (ov.type !== 'broll' || t < ov.t0 || t > ov.t1) continue;
    const m = S.media[ov.mediaId]; if (!m) continue;
    const el2 = m.el; const iw = el2.videoWidth || el2.naturalWidth, ih = el2.videoHeight || el2.naturalHeight; if (!iw) continue;
    if (m.type === 'video') syncBroll(m, ov, t);
    const { inK, outK } = ovAnimK(ov, t), k = (t - ov.t0) / Math.max(0.1, ov.t1 - ov.t0), kb = ov.kb ? 1.06 + 0.08 * k : 1;
    ctx.save();
    if (ov.mode === 'full') {
      ctx.globalAlpha = Math.min(1, inK * 2, outK * 2);
      const s = Math.max(W / iw, H / ih) * kb, dw = iw * s, dh = ih * s;
      ctx.drawImage(el2, (W - dw) / 2, (H - dh) / 2, dw, dh);
      ovBoxes[ov.id] = [0, 0, W, H];
    } else {
      const w = W * ov.size / 100, h = w * ih / iw, x = ov.x * W - w / 2, y = ov.y * H - h / 2, sc = 0.85 + 0.15 * easeOutBack(inK);
      ctx.globalAlpha = Math.min(1, outK * 2);
      ctx.translate(x + w / 2, y + h / 2); ctx.rotate((ov.rot || 0) * Math.PI / 180); ctx.scale(sc, sc);
      ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = W * 0.03; ctx.shadowOffsetY = W * 0.01;
      ctx.fillStyle = '#fff'; roundRect(ctx, -w / 2 - W * 0.01, -h / 2 - W * 0.01, w + W * 0.02, h + W * 0.02, W * 0.03); ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.save(); roundRect(ctx, -w / 2, -h / 2, w, h, W * 0.022); ctx.clip();
      const s = kb; ctx.drawImage(el2, -w / 2 * s, -h / 2 * s, w * s, h * s); ctx.restore();
      ovBoxes[ov.id] = [x, y, w, h];
    }
    ctx.restore();
  }
}
function syncBroll(m, ov, t) {
  const want = (t - ov.t0) * segAt(S.current, t).speed + (ov.inPt || 0);
  if (Math.abs(m.el.currentTime - want) > 0.35) m.el.currentTime = Math.min(want, (m.el.duration || 1) - 0.05);
  if (S.playing && m.el.paused) m.el.play().catch(() => {});
  if (!S.playing && !m.el.paused) m.el.pause();
  m.el.playbackRate = segAt(S.current, t).speed;
  m.lastOv = ov.id; m.lastT = performance.now();
}
function brollPause() { for (const m of Object.values(S.media)) if (m.type === 'video') m.el.pause(); }
setInterval(() => { for (const m of Object.values(S.media)) if (m.type === 'video' && !m.el.paused && performance.now() - (m.lastT || 0) > 300) m.el.pause(); }, 300);

function drawOverlays(ctx, c, t, W, H, opt) {
  for (const ov of c.ov || []) {
    if (ov.type === 'broll') { if (opt.preview && ov.id === selOv && t >= ov.t0 && t <= ov.t1) drawSel(ctx, ovBoxes[ov.id]); continue; }
    if (t < ov.t0 || t > ov.t1) continue;
    const { inK, outK, a } = ovAnimK(ov, t), cx = ov.x * W, cy = ov.y * H, age = t - ov.t0;
    let sc = 1, dy = 0;
    if (ov.anim === 'pop') sc = 0.6 + 0.4 * easeOutBack(inK);
    if (ov.anim === 'slide') dy = (1 - easeOut(inK)) * H * 0.05;
    if (ov.anim === 'bounce') { sc = easeOutBack(inK) * (1 + 0.06 * Math.sin(age * 9) * Math.exp(-age * 1.2)); }
    if (ov.anim === 'wiggle') sc = easeOutBack(inK);
    ctx.save(); ctx.globalAlpha = a; ctx.translate(cx, cy + dy);
    let rot = (ov.rot || 0) * Math.PI / 180; if (ov.anim === 'wiggle') rot += Math.sin(age * 10) * 0.12;
    ctx.rotate(rot); ctx.scale(sc, sc);
    const box = drawOvShape(ctx, ov, W, H, inK, age);
    ctx.restore();
    if (box) {
      const [bx, by, bw, bh] = box, r = Math.max(bw, bh) * sc;
      ovBoxes[ov.id] = [cx + bx * sc, cy + dy + by * sc, bw * sc, bh * sc];
      if (opt.preview && ov.id === selOv) drawSel(ctx, ovBoxes[ov.id]);
    }
  }
}
function drawSel(ctx, b) {
  if (!b) return; ctx.save(); ctx.setLineDash([8, 6]); ctx.lineWidth = 2; ctx.strokeStyle = '#12b76a';
  ctx.strokeRect(b[0] - 6, b[1] - 6, b[2] + 12, b[3] + 12); ctx.restore();
}
function textBlock(ctx, lines, lh) { return lines.map((l, i) => [l, (i - (lines.length - 1) / 2) * lh]); }
function drawOvShape(ctx, ov, W, H, inK, age) {
  const S1 = W * (ov.size || 6) / 100;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  switch (ov.type) {
    case 'title': case 'text': case 'label': case 'marker': case 'number': case 'progressq': {
      const fam = ov.type === 'title' || ov.type === 'number' ? '"Archivo Black"' : ov.type === 'marker' ? '"Permanent Marker"' : 'Poppins';
      ctx.font = ovFont(800, ov.size, W, fam);
      const lines = wrap(ctx, ov.text || '', W * 0.8), lh = S1 * 1.15;
      const mw = Math.max(...lines.map((l) => ctx.measureText(l).width)), bw = mw + S1 * 1.1, bh = lines.length * lh + S1 * 0.6;
      if (ov.bg && ov.style !== 'outline') {
        ctx.fillStyle = ov.bg;
        if (ov.style === 'marker') { const p = easeOut(inK); ctx.save(); ctx.rotate(-0.02); ctx.fillRect(-bw / 2, -bh / 2 + S1 * 0.15, bw * p, bh - S1 * 0.3); ctx.restore(); }
        else { ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = S1 * 0.6; ctx.shadowOffsetY = S1 * 0.12; roundRect(ctx, -bw / 2, -bh / 2, bw, bh, ov.style === 'pill' || ov.type === 'progressq' ? bh / 2 : S1 * 0.3); ctx.fill(); ctx.shadowColor = 'transparent'; }
      }
      for (const [l, y] of textBlock(ctx, lines, lh)) {
        if (ov.style === 'outline' || !ov.bg) { ctx.lineWidth = S1 * 0.22; ctx.strokeStyle = '#000'; ctx.strokeText(l, 0, y); }
        ctx.fillStyle = ov.color || '#fff'; ctx.fillText(l, 0, y);
      }
      return [-bw / 2, -bh / 2, bw, bh];
    }
    case 'lower': {
      const p = easeOut(inK);
      ctx.textAlign = 'left';
      ctx.font = ovFont(800, ov.size, W); const nw = ctx.measureText(ov.text).width;
      ctx.font = ovFont(500, ov.size * 0.62, W); const sw = ctx.measureText(ov.sub || '').width;
      const w = Math.max(nw, sw) + S1 * 1.4, h = S1 * 2.6;
      ctx.save(); ctx.beginPath(); ctx.rect(0, -h / 2, w * p, h); ctx.clip();
      ctx.fillStyle = 'rgba(14,16,15,.88)'; roundRect(ctx, 0, -h / 2, w, h, S1 * 0.25); ctx.fill();
      ctx.fillStyle = ov.bg || '#12b76a'; ctx.fillRect(0, -h / 2, S1 * 0.28, h);
      ctx.fillStyle = '#fff'; ctx.font = ovFont(800, ov.size, W); ctx.fillText(ov.text, S1 * 0.8, -h * 0.14);
      ctx.fillStyle = '#cfd6d1'; ctx.font = ovFont(500, ov.size * 0.62, W); ctx.fillText(ov.sub || '', S1 * 0.8, h * 0.24);
      ctx.restore();
      return [0, -h / 2, w, h];
    }
    case 'sticker': {
      ctx.font = `${Math.round(S1)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
      ctx.fillText(ov.text || '🔥', 0, 0);
      return [-S1 * 0.6, -S1 * 0.6, S1 * 1.2, S1 * 1.2];
    }
    case 'arrow': {
      const L = W * ov.size / 100, p = easeOut(inK);
      ctx.strokeStyle = ov.color; ctx.lineWidth = W * 0.014; ctx.lineCap = 'round';
      ctx.shadowColor = 'rgba(0,0,0,.4)'; ctx.shadowBlur = W * 0.01;
      ctx.beginPath(); ctx.moveTo(-L / 2, 0); ctx.quadraticCurveTo(0, -L * 0.18, -L / 2 + L * p, 0); ctx.stroke();
      if (p > 0.95) { const hx = L / 2; ctx.beginPath(); ctx.moveTo(hx - L * 0.16, -L * 0.12); ctx.lineTo(hx, 0); ctx.lineTo(hx - L * 0.16, L * 0.12); ctx.stroke(); }
      return [-L / 2, -L * 0.2, L, L * 0.4];
    }
    case 'circle': {
      const r = W * ov.size / 200, p = easeOut(inK);
      ctx.strokeStyle = ov.color; ctx.lineWidth = W * 0.011; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.ellipse(0, 0, r, r * 0.72, -0.08, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2.08 * p); ctx.stroke();
      return [-r, -r * 0.72, r * 2, r * 1.44];
    }
    case 'underline': {
      const L = W * ov.size / 100, p = easeOut(inK);
      ctx.strokeStyle = ov.color; ctx.lineWidth = W * 0.013; ctx.lineCap = 'round';
      ctx.beginPath(); for (let i = 0; i <= 20; i++) { const x = -L / 2 + L * p * i / 20, y = Math.sin(i * 0.9) * W * 0.006; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.stroke();
      return [-L / 2, -W * 0.02, L, W * 0.04];
    }
    case 'box': {
      const w = W * ov.size / 100, h = w * 0.6, p = easeOut(inK);
      ctx.strokeStyle = ov.color; ctx.lineWidth = W * 0.009; ctx.setLineDash([w * 4 * p, w * 4]);
      roundRect(ctx, -w / 2, -h / 2, w, h, W * 0.02); ctx.stroke();
      return [-w / 2, -h / 2, w, h];
    }
    case 'comment': {
      ctx.textAlign = 'left';
      const pad = S1 * 0.8, w = W * 0.72;
      ctx.font = ovFont(500, ov.size * 0.7, W, 'Inter'); const head = `Reply to ${ov.user}'s comment`;
      ctx.font = ovFont(700, ov.size, W, 'Inter'); const lines = wrap(ctx, ov.text || '', w - pad * 2 - S1 * 1.6);
      const h = pad * 2 + S1 * 0.9 + lines.length * S1 * 1.25;
      ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = S1; ctx.shadowOffsetY = S1 * 0.2;
      ctx.fillStyle = '#fff'; roundRect(ctx, -w / 2, -h / 2, w, h, S1 * 0.7); ctx.fill(); ctx.shadowColor = 'transparent';
      ctx.beginPath(); ctx.moveTo(-w / 2 + S1 * 1.2, h / 2 - 1); ctx.lineTo(-w / 2 + S1 * 2.2, h / 2 + S1 * 0.8); ctx.lineTo(-w / 2 + S1 * 2.6, h / 2 - 1); ctx.fill();
      ctx.fillStyle = '#d9dcda'; ctx.beginPath(); ctx.arc(-w / 2 + pad + S1 * 0.55, -h / 2 + pad + S1 * 0.55, S1 * 0.55, 0, 7); ctx.fill();
      ctx.fillStyle = '#6a706c'; ctx.font = ovFont(500, ov.size * 0.7, W, 'Inter'); ctx.fillText(head, -w / 2 + pad + S1 * 1.4, -h / 2 + pad + S1 * 0.45);
      ctx.fillStyle = '#0e100f'; ctx.font = ovFont(700, ov.size, W, 'Inter');
      lines.forEach((l, i) => ctx.fillText(l, -w / 2 + pad + S1 * 1.4, -h / 2 + pad + S1 * 1.5 + i * S1 * 1.25));
      return [-w / 2, -h / 2, w, h];
    }
    case 'subscribe': case 'follow': {
      const isSub = ov.type === 'subscribe';
      ctx.font = ovFont(800, ov.size, W, isSub ? 'Inter' : 'Poppins'); const tw = ctx.measureText(ov.text).width;
      const h = S1 * 2.1, w = tw + S1 * (isSub ? 2.2 : 3.2);
      const clicked = isSub && age > 1.0;
      ctx.fillStyle = isSub ? (clicked ? '#3a3d3b' : '#ff0033') : '#0e100f';
      roundRect(ctx, -w / 2, -h / 2, w, h, isSub ? S1 * 0.4 : h / 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.fillText(clicked ? 'SUBSCRIBED' : ov.text, isSub ? 0 : S1 * 0.55, 1);
      if (!isSub) { ctx.fillStyle = '#12b76a'; ctx.beginPath(); ctx.arc(-w / 2 + h / 2, 0, h * 0.32, 0, 7); ctx.fill(); }
      if (isSub && age > 0.6 && age < 1.25) { // cursor tap
        const k = clamp((age - 0.6) / 0.4, 0, 1); ctx.font = `${Math.round(S1 * 1.6)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
        ctx.fillText('👆', w * 0.3 - (1 - k) * S1 * 2, h * 0.7 + (1 - k) * S1 * 2);
      }
      return [-w / 2, -h / 2, w, h];
    }
  }
  return null;
}

/* pointer: select and drag overlays on the preview */
let ovDrag = null;
pv.addEventListener('pointerdown', (e) => {
  const c = S.current; if (!c || S.exporting) return;
  const r = pv.getBoundingClientRect(), px = (e.clientX - r.left) * pv.width / r.width, py = (e.clientY - r.top) * pv.height / r.height, t = curT();
  const hit = [...(c.ov || [])].reverse().find((ov) => t >= ov.t0 && t <= ov.t1 && ovBoxes[ov.id] && (ov.type !== 'broll' || ov.mode !== 'full') && px >= ovBoxes[ov.id][0] - 10 && px <= ovBoxes[ov.id][0] + ovBoxes[ov.id][2] + 10 && py >= ovBoxes[ov.id][1] - 10 && py <= ovBoxes[ov.id][1] + ovBoxes[ov.id][3] + 10);
  if (!hit) { if (selOv) { selOv = null; renderOvPanel(); renderTL(); renderAt(t); } return; }
  e.stopImmediatePropagation();
  selOv = hit.id; ovDrag = { id: hit.id, sx: e.clientX, sy: e.clientY, x: hit.x, y: hit.y };
  pv.setPointerCapture(e.pointerId); renderOvPanel(); renderTL(); renderAt(t);
}, true);
pv.addEventListener('pointermove', (e) => {
  if (!ovDrag) return; const ov = S.current.ov.find((o2) => o2.id === ovDrag.id); if (!ov) return;
  const r = pv.getBoundingClientRect();
  ov.x = clamp(ovDrag.x + (e.clientX - ovDrag.sx) / r.width, 0, 1); ov.y = clamp(ovDrag.y + (e.clientY - ovDrag.sy) / r.height, 0, 1);
  if (!S.playing) renderAt(curT());
});
pv.addEventListener('pointerup', () => { if (ovDrag) { ovDrag = null; pushHist(); } });

/* ---------- Elements panel ---------- */
function renderOvPanel() {
  const c = S.current, box = $('eOvList'), ins = $('eOvProps'); if (!c || !box) return;
  ensureSegs(c);
  box.innerHTML = '';
  if (!c.ov.length) box.append(el('p', 'note', 'Nothing added yet. Move the playhead, then add an element above.'));
  for (const ov of [...c.ov].sort((a, b) => a.t0 - b.t0)) {
    const row = el('div', 'ovrow' + (ov.id === selOv ? ' on' : ''));
    row.append(el('small', '', fmt(srcToOut(c, ov.t0))), el('span', '', OV_DEF[ov.type].name + (ov.text && ov.type !== 'broll' ? ` · ${ov.text}` : ov.type === 'broll' ? ` · ${S.media[ov.mediaId]?.name || ''}` : '')));
    const del = el('button', 'mini', '✕'); del.setAttribute('aria-label', 'Delete'); del.onclick = (e) => { e.stopPropagation(); removeOv(ov.id); };
    row.append(del);
    row.onclick = async () => { selOv = ov.id; stopPlay(); await seek(vP, Math.min(ov.t1 - 0.05, ov.t0 + 0.4)); renderOvPanel(); renderTL(); renderAt(curT()); };
    box.append(row);
  }
  ins.innerHTML = '';
  const ov = c.ov.find((o2) => o2.id === selOv); if (!ov) { ins.hidden = true; return; }
  ins.hidden = false;
  const field = (label, key, type = 'text', attrs = {}) => {
    const l = el('label', '', label); const i = el('input'); i.type = type; i.value = ov[key] ?? '';
    Object.entries(attrs).forEach(([k, v]) => i.setAttribute(k, v));
    if (type === 'checkbox') { l.className = 'chk'; i.checked = !!ov[key]; l.prepend(i); i.onchange = () => { ov[key] = i.checked; pushHist(); refresh(); }; }
    else { l.append(i); i.oninput = () => { ov[key] = type === 'range' || type === 'number' ? +i.value : i.value; if (!S.playing) renderAt(curT()); renderTL(); }; i.onchange = () => pushHist(); }
    ins.append(l); return i;
  };
  const sel = (label, key, opts) => {
    const l = el('label', '', label); const s2 = el('select'); s2.dataset.ui = 'native';
    s2.innerHTML = opts.map(([v, n]) => `<option value="${v}"${ov[key] === v ? ' selected' : ''}>${n}</option>`).join('');
    s2.onchange = () => { ov[key] = s2.value; pushHist(); refresh(); }; l.append(s2); ins.append(l);
  };
  ins.append(el('p', 'sec', OV_DEF[ov.type].name));
  if ('text' in ov && ov.type !== 'broll') field(ov.type === 'sticker' ? 'Emoji' : 'Text', 'text');
  if (ov.type === 'lower') field('Second line', 'sub');
  if (ov.type === 'comment') field('Username', 'user');
  if (ov.type === 'broll') {
    sel('Layout', 'mode', [['full', 'Full screen cutaway'], ['pip', 'Picture in picture']]);
    field('Slow zoom (Ken Burns)', 'kb', 'checkbox');
  }
  const g2 = el('div', 'g2'); ins.append(g2);
  if ('color' in ov) { const l = el('label', '', 'Color'); const i = el('input'); i.type = 'color'; i.value = ov.color || '#ffffff'; i.oninput = () => { ov.color = i.value; if (!S.playing) renderAt(curT()); }; i.onchange = pushHist; l.append(i); g2.append(l); }
  if ('bg' in ov && ov.bg !== undefined && ov.type !== 'lower') { const l = el('label', '', 'Background'); const i = el('input'); i.type = 'color'; i.value = ov.bg || '#000000'; i.oninput = () => { ov.bg = i.value; if (!S.playing) renderAt(curT()); }; i.onchange = pushHist; l.append(i); g2.append(l); }
  if (ov.type === 'lower') { const l = el('label', '', 'Accent'); const i = el('input'); i.type = 'color'; i.value = ov.bg; i.oninput = () => { ov.bg = i.value; if (!S.playing) renderAt(curT()); }; i.onchange = pushHist; l.append(i); g2.append(l); }
  if (ov.type !== 'broll' || ov.mode === 'pip') field('Size', 'size', 'range', { min: ov.type === 'sticker' ? 6 : 3, max: ov.type === 'broll' ? 100 : ov.type === 'sticker' ? 40 : ['arrow', 'underline', 'box', 'circle'].includes(ov.type) ? 80 : 16, step: 0.5 });
  if (ov.type !== 'broll' || ov.mode === 'pip') field('Rotation', 'rot', 'range', { min: -180, max: 180 });
  if (ov.type !== 'broll') sel('Animation', 'anim', [['pop', 'Pop in'], ['slide', 'Slide up'], ['bounce', 'Bounce'], ['wiggle', 'Wiggle'], ['none', 'None']]);
  const tr = el('div', 'g2'); ins.append(tr);
  const b1 = el('button', '', 'Start at playhead'), b2 = el('button', '', 'End at playhead');
  b1.onclick = () => { ov.t0 = Math.min(curT(), ov.t1 - 0.2); pushHist(); refresh(); renderOvPanel(); };
  b2.onclick = () => { ov.t1 = Math.max(curT(), ov.t0 + 0.2); pushHist(); refresh(); renderOvPanel(); };
  tr.append(b1, b2);
  ins.append(el('p', 'note', `On screen ${fmt(srcToOut(c, ov.t0))}–${fmt(srcToOut(c, ov.t1))}. Drag it on the preview to move it, or drag its block on the timeline.`));
}
function removeOv(id) { const c = S.current; c.ov = c.ov.filter((o2) => o2.id !== id); if (selOv === id) selOv = null; pushHist(); renderOvPanel(); refresh(); }
document.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => {
  const t = b.dataset.add;
  if (t === 'broll') { $('eBrollFile').click(); return; }
  const extra = b.dataset.text ? { text: b.dataset.text } : {};
  addOverlay(t, extra);
}));
$('eBrollFile').onchange = (e) => {
  const f = e.target.files[0]; if (!f) return; e.target.value = '';
  const id = 'm' + Date.now().toString(36), url = URL.createObjectURL(f), isVid = f.type.startsWith('video/');
  const node = isVid ? Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload: 'auto', src: url }) : Object.assign(new Image(), { src: url });
  S.media[id] = { el: node, type: isVid ? 'video' : 'image', name: f.name };
  const go = () => { addOverlay('broll', { mediaId: id, mode: 'full', size: 60, kb: !isVid, x: 0.5, y: 0.35 }); };
  if (isVid) node.onloadeddata = go; else node.onload = go;
};

/* ---------- Look panel ---------- */
function renderLookPanel() {
  const c = S.current, box = $('eLooks'); if (!c || !box) return; const o = c.o;
  box.innerHTML = '';
  for (const [k, L] of Object.entries(LOOKS)) {
    const b = el('button', k === (o.look || 'none') ? 'on' : '');
    const cv = document.createElement('canvas'); cv.width = 120; cv.height = 150;
    const g = cv.getContext('2d'); g.filter = L.f || 'none';
    try { const vw = vP.videoWidth || 16, vh = vP.videoHeight || 9, s = Math.max(120 / vw, 150 / vh); g.drawImage(vP, (120 - vw * s) / 2, (150 - vh * s) / 2, vw * s, vh * s); } catch {}
    b.append(cv, el('span', '', L.name));
    b.onclick = () => { o.look = k; pushHist(); renderLookPanel(); refresh(); };
    box.append(b);
  }
  $('eBri').value = o.bri; $('eCon').value = o.con; $('eSat').value = o.sat; $('eVig').value = o.vig; $('eGrain').value = o.grain;
  $('eBars').checked = !!o.bars; $('eTrans').value = o.trans || 'none';
}
bind('eBri', (o, e) => o.bri = +e.value); bind('eCon', (o, e) => o.con = +e.value); bind('eSat', (o, e) => o.sat = +e.value);
bind('eVig', (o, e) => o.vig = +e.value); bind('eGrain', (o, e) => o.grain = +e.value);
bind('eBars', (o, e) => o.bars = e.checked, 'change'); bind('eTrans', (o, e) => o.trans = e.value, 'change');
$('eLookReset').onclick = () => { Object.assign(S.current.o, { look: 'none', bri: 100, con: 100, sat: 100, vig: 0, grain: 0, bars: false }); pushHist(); renderLookPanel(); refresh(); };

/* ---------- undo / redo ---------- */
function histSnap(c) { return JSON.stringify({ segs: c.segs, ov: c.ov, edits: c.edits, o: c.o, hookText: c.hookText, kw: c.kw }); }
function pushHist() {
  const c = S.current; if (!c) return;
  c.hist = c.hist || []; c.fut = [];
  const s2 = histSnap(c); if (c.hist[c.hist.length - 1] !== s2) c.hist.push(s2);
  if (c.hist.length > 80) c.hist.shift();
  $('tlUndo').disabled = c.hist.length < 2; $('tlRedo').disabled = true;
}
function restore(c, s2) { const v = JSON.parse(s2); Object.assign(c, { segs: v.segs, ov: v.ov, edits: v.edits, hookText: v.hookText, kw: v.kw }); Object.assign(c.o, v.o); c._plan = null; }
function undo() { const c = S.current; if (!c?.hist || c.hist.length < 2) return; c.fut.push(c.hist.pop()); restore(c, c.hist[c.hist.length - 1]); afterHist(); window.CM?.toast('Undone'); }
function redo() { const c = S.current; if (!c?.fut?.length) return; const s2 = c.fut.pop(); c.hist.push(s2); restore(c, s2); afterHist(); }
function afterHist() { const c = S.current; $('tlUndo').disabled = c.hist.length < 2; $('tlRedo').disabled = !c.fut.length; syncControls(); renderOvPanel(); renderLookPanel(); refresh(); }
$('tlUndo').onclick = undo; $('tlRedo').onclick = redo;

/* ---------- timeline ---------- */
let pps = 60, selSeg = -1, thumbs = { id: null, list: [] };
const tl = $('tl'), tlIn = $('tlIn');
function tlX(T) { return 16 + T * pps; }
function renderTL() {
  const c = S.current; if (!c || $('editor').hidden) return;
  ensureSegs(c);
  const plan = editPlan(c), dur = plan.kept, W = tlX(dur) + 60;
  tlIn.style.width = W + 'px';
  // ruler
  const ru = $('tlRuler'); ru.innerHTML = '';
  const step = pps > 90 ? 1 : pps > 40 ? 2 : 5;
  for (let s2 = 0; s2 <= dur + 0.01; s2 += step) { const m = el('span', '', fmt(s2)); m.style.left = tlX(s2) + 'px'; ru.append(m); }
  // video segments
  const vt = $('tlVid'); vt.innerHTML = '';
  c.segs.forEach((g, i) => {
    const x0 = tlX(srcToOut(c, g.a)), x1 = tlX(srcToOut(c, g.b) - 0.0001);
    const b = el('div', 'tseg2' + (i === selSeg ? ' on' : '')); b.style.left = x0 + 'px'; b.style.width = Math.max(8, x1 - x0) + 'px';
    for (const th of thumbs.list) { if (th.t < g.a || th.t >= g.b) continue; const im = el('img'); im.src = th.url; im.style.left = (tlX(srcToOut(c, th.t)) - x0) + 'px'; im.alt = ''; b.append(im); }
    if (g.speed !== 1) b.append(el('em', 'spd', g.speed + 'x'));
    if ((g.vol ?? 100) !== 100) b.append(el('em', 'vol', (g.vol === 0 ? 'muted' : g.vol + '%')));
    const hl = el('i', 'h l'), hr = el('i', 'h r'); b.append(hl, hr);
    b.onpointerdown = (e) => {
      if (e.target === hl || e.target === hr) { startEdge(e, i, e.target === hl ? 'a' : 'b'); return; }
      selSeg = i; selOv = null; renderTL(); renderOvPanel(); syncSegBar(); tlSeekFromEvent(e);
    };
    vt.append(b);
  });
  // caption chips
  const ct = $('tlCap'); ct.innerHTML = '';
  for (const gr of plan.groups) {
    const x0 = tlX(srcToOut(c, gr.s)), x1 = tlX(srcToOut(c, gr.e));
    if (x1 - x0 < 2) continue;
    const b = el('div', 'tcap', gr.ws.map((w) => w.w).join(' ')); b.style.left = x0 + 'px'; b.style.width = Math.max(6, x1 - x0 - 2) + 'px';
    b.onpointerdown = async (e) => { e.stopPropagation(); stopPlay(); await seek(vP, gr.s + 0.02); renderAt(curT()); };
    ct.append(b);
  }
  // overlay lanes
  const ot = $('tlOv'); ot.innerHTML = '';
  const lanes = [];
  for (const ov of [...c.ov].sort((a, b) => a.t0 - b.t0)) {
    const x0 = tlX(srcToOut(c, ov.t0)), x1 = tlX(srcToOut(c, ov.t1));
    let ln = lanes.findIndex((end) => end <= x0 - 2); if (ln < 0) { ln = lanes.length; lanes.push(0); } lanes[ln] = x1;
    const b = el('div', 'tov t-' + ov.type + (ov.id === selOv ? ' on' : ''), OV_DEF[ov.type].name + (ov.text && ov.type !== 'broll' ? ' · ' + ov.text : ''));
    b.style.left = x0 + 'px'; b.style.width = Math.max(14, x1 - x0) + 'px'; b.style.top = (ln * 24) + 'px';
    const hl = el('i', 'h l'), hr = el('i', 'h r'); b.append(hl, hr);
    b.onpointerdown = (e) => { e.stopPropagation(); selOv = ov.id; selSeg = -1; renderOvPanel(); syncSegBar(); startOvDrag(e, ov, e.target === hl ? 'a' : e.target === hr ? 'b' : 'move'); renderTL(); };
    ot.append(b);
  }
  ot.style.height = Math.max(24, lanes.length * 24) + 'px';
  // effect markers
  const ft = $('tlFx'); ft.innerHTML = '';
  for (const e of plan.fx) { if (!e.on) continue; const d = el('i', 'fxdot ' + e.kind); d.title = e.label; d.style.left = tlX(srcToOut(c, e.t)) + 'px'; ft.append(d); }
  tlPlayhead(srcToOut(c, curT()));
  syncSegBar();
}
function tlPlayhead(T) {
  const ph = $('tlPh'); if (!ph) return; const x = tlX(T); ph.style.left = x + 'px';
  if (S.playing) { const v = tl.scrollLeft, w = tl.clientWidth; if (x > v + w - 60 || x < v) tl.scrollLeft = x - 80; }
}
async function tlSeekFromEvent(e) {
  const c = S.current; const r = tlIn.getBoundingClientRect(); const T = clamp((e.clientX - r.left - 16) / pps, 0, editPlan(c).kept - 0.02);
  const t = outToSrc(c, T); sfxLast = -1; await seek(vP, t); if (!S.playing) renderAt(t);
}
$('tlRuler').addEventListener('pointerdown', (e) => {
  tlSeekFromEvent(e);
  const mv = (ev) => tlSeekFromEvent(ev), up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
});
$('tlCap').addEventListener('pointerdown', (e) => { if (e.target.id === 'tlCap') tlSeekFromEvent(e); });
$('tlOv').addEventListener('pointerdown', (e) => { if (e.target.id === 'tlOv') { selOv = null; renderOvPanel(); tlSeekFromEvent(e); renderTL(); } });
function startEdge(e, i, side) {
  e.stopPropagation(); const c = S.current, g = c.segs[i], sx = e.clientX, orig = g[side];
  selSeg = i; stopPlay();
  const mv = (ev) => {
    const d = (ev.clientX - sx) / pps * g.speed;
    if (side === 'a') g.a = clamp(orig + d, i ? c.segs[i - 1].b : 0, g.b - 0.2);
    else g.b = clamp(orig + d, g.a + 0.2, i < c.segs.length - 1 ? c.segs[i + 1].a : S.duration);
    c.start = c.segs[0].a; c.end = c.segs[c.segs.length - 1].b; c._plan = null; renderTL();
    seek(vP, side === 'a' ? g.a + 0.01 : g.b - 0.05).then(() => renderAt(curT()));
  };
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); pushHist(); refresh(); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
}
function startOvDrag(e, ov, mode) {
  const c = S.current, sx = e.clientX, T0 = srcToOut(c, ov.t0), T1 = srcToOut(c, ov.t1), dur = editPlan(c).kept;
  let moved = false;
  const mv = (ev) => {
    const d = (ev.clientX - sx) / pps; if (Math.abs(ev.clientX - sx) > 2) moved = true;
    if (mode === 'move') { const len = T1 - T0, a = clamp(T0 + d, 0, dur - len); ov.t0 = outToSrc(c, a); ov.t1 = outToSrc(c, a + len); }
    if (mode === 'a') ov.t0 = outToSrc(c, clamp(T0 + d, 0, T1 - 0.2));
    if (mode === 'b') ov.t1 = outToSrc(c, clamp(T1 + d, T0 + 0.2, dur));
    renderTL(); if (!S.playing) renderAt(curT());
  };
  const up = async () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); if (moved) { pushHist(); renderOvPanel(); } else { await seek(vP, Math.min(ov.t1 - 0.05, ov.t0 + 0.3)); renderAt(curT()); } };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
}
/* segment tools */
function splitAtPlayhead() {
  const c = S.current; if (!c) return; ensureSegs(c);
  const t = curT(), i = c.segs.findIndex((g) => t > g.a + 0.15 && t < g.b - 0.15);
  if (i < 0) { window.CM?.toast('Move the playhead inside a clip piece to split', 'err'); return; }
  const g = c.segs[i]; c.segs.splice(i, 1, { ...g, b: t }, { ...g, a: t });
  selSeg = i + 1; pushHist(); refresh(); window.CM?.toast('Split');
}
function deleteSelected() {
  const c = S.current; if (!c) return;
  if (selOv) { removeOv(selOv); return; }
  if (selSeg < 0 || !c.segs[selSeg]) { window.CM?.toast('Select a piece on the timeline first', 'err'); return; }
  if (c.segs.length === 1) { window.CM?.toast("Can't delete the only piece — trim it instead", 'err'); return; }
  c.segs.splice(selSeg, 1); selSeg = -1;
  c.start = c.segs[0].a; c.end = c.segs[c.segs.length - 1].b; pushHist(); refresh(); window.CM?.toast('Piece deleted');
  seek(vP, clamp(curT(), c.start, c.end - 0.05)).then(() => renderAt(curT()));
}
function syncSegBar() {
  const c = S.current, g = c && c.segs && c.segs[selSeg];
  $('tlSegTools').classList.toggle('off', !g);
  document.querySelectorAll('#tlSpeed button').forEach((b) => b.classList.toggle('on', !!g && +b.dataset.sp === g.speed));
  if (g) $('tlVol').value = g.vol ?? 100;
}
$('tlSplit').onclick = splitAtPlayhead; $('tlDel').onclick = deleteSelected;
document.querySelectorAll('#tlSpeed button').forEach((b) => b.onclick = () => {
  const c = S.current, g = c.segs[selSeg]; if (!g) return; g.speed = +b.dataset.sp; pushHist(); refresh();
  window.CM?.toast(`Speed ${g.speed}x`);
});
$('tlVol').addEventListener('input', () => { const g = S.current?.segs[selSeg]; if (!g) return; g.vol = +$('tlVol').value; renderTL(); });
$('tlVol').addEventListener('change', pushHist);
$('tlZoom').addEventListener('input', () => { pps = +$('tlZoom').value; renderTL(); });
document.addEventListener('keydown', (e) => {
  if ($('editor').hidden || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (e.ctrlKey || e.metaKey) return;
  if (e.key === 's' || e.key === 'S') { e.preventDefault(); splitAtPlayhead(); }
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); }
});
/* filmstrip thumbnails for the video track */
async function buildThumbs(c) {
  if (thumbs.id === c.id + c.start + c.end) return; thumbs = { id: c.id + c.start + c.end, list: [] };
  const v = document.createElement('video'); v.muted = true; v.src = S.url; v.preload = 'auto';
  await new Promise((r) => { v.onloadeddata = r; setTimeout(r, 4000); });
  const cv = document.createElement('canvas'); cv.height = 54; cv.width = Math.round(54 * (S.vw / S.vh));
  const g = cv.getContext('2d'), step = Math.max(1, (c.end - c.start) / 40), key = thumbs.id;
  for (let t = c.start; t < c.end; t += step) {
    await seek(v, t); if (thumbs.id !== key) return;
    g.drawImage(v, 0, 0, cv.width, cv.height); thumbs.list.push({ t, url: cv.toDataURL('image/jpeg', 0.6) });
    if (thumbs.list.length % 6 === 0) renderTL();
  }
  v.removeAttribute('src'); renderTL();
}
// hook timeline into opening the editor
const _openEditor = openEditor;
openEditor = async function (c) {
  ensureSegs(c); selSeg = -1; selOv = null;
  await _openEditor(c);
  if (!c.hist) { c.hist = []; pushHist(); } else { $('tlUndo').disabled = c.hist.length < 2; $('tlRedo').disabled = !c.fut?.length; }
  renderOvPanel(); renderTL(); buildThumbs(c).then(() => renderLookPanel());
  setTimeout(renderLookPanel, 400);
};


/* =====================================================================
   Virality scoring: measured signals + AI rubric + live research,
   blended with caps so a high score has to be earned
   ===================================================================== */
const SC = {
  power: /^(secret|mistake|mistakes|never|always|truth|stop|biggest|worst|best|crazy|insane|million|billion|money|nobody|everyone|wrong|actually|hack|lesson|realized|important|free|fired|quit|broke|rich|dangerous|illegal|proof|exposed|why|how)$/i,
  dangling: /^(and|so|but|because|which|that|it|he|she|they|this|those|these|also|then|or|anyway|like|um|uh|yeah|right|okay|ok)$/i,
  backref: /\b(as i said|like i said|as i mentioned|like i mentioned|earlier|before that|going back to|the other thing)\b/i,
  action: /^(do|try|start|stop|use|build|hire|pick|write|ask|charge|raise|cut|focus|post|test|learn|save|invest|quit|make)$/i,
  intense: /^(really|insane|crazy|love|hate|never|always|best|worst|literally|absolutely|completely|massive|huge|terrible|amazing|shocking)$/i,
  contrast: /^(but|actually|however|instead|except|although|yet)$/i,
  payoff: /\b(that's why|the point is|the lesson|the secret|here's the thing|remember|so if you|the truth is|that's how|which means)\b/i,
};
const FACTORS = [
  ['hook', 'Hook (first 3s)', 0.25], ['value', 'Value density', 0.18], ['payoff', 'Payoff / ending', 0.14], ['pacing', 'Pacing', 0.12],
  ['context', 'Stands alone', 0.12], ['emotion', 'Energy & emotion', 0.08], ['length', 'Length fit', 0.06], ['visual', 'On-camera presence', 0.05],
];
function clipWordsRaw(c) { return S.words.filter((w) => w.s >= c.start - 0.05 && w.e <= c.end + 0.05).map((w) => ({ ...w, w: c.edits?.[w.id] ?? w.w })); }
function measure(c) {
  const ws = clipWordsRaw(c), n = ws.length, dur = Math.max(1, c.end - c.start);
  const text = ws.map((w) => w.w).join(' '), norm2 = (x) => x.toLowerCase().replace(/[^a-z0-9'$%]/g, '');
  const F = {}; const note = (k, d, msg) => { F[k].v += d; F[k].notes.push((d >= 0 ? '+' : '−') + ' ' + msg); };
  for (const [k] of FACTORS) F[k] = { v: 0, notes: [] };
  // hook
  F.hook.v = 42;
  const first = ws.filter((w) => w.s < c.start + 3), firstTxt = first.map((w) => w.w).join(' ');
  const lead = n ? ws[0].s - c.start : dur;
  if (/\?/.test(firstTxt) || /^(why|how|what|who|when|did|do|is|are|can|would)$/i.test(norm2(ws[0]?.w || ''))) note('hook', 12, 'opens with a question');
  if (first.some((w) => /\d/.test(w.w))) note('hook', 10, 'a specific number in the first 3s');
  const pw = first.filter((w) => SC.power.test(norm2(w.w))).length; if (pw) note('hook', Math.min(2, pw) * 8, `power word${pw > 1 ? 's' : ''}: “${first.filter((w) => SC.power.test(norm2(w.w))).slice(0, 2).map((w) => norm2(w.w)).join('”, “')}”`);
  if (first.some((w) => /^(you|your|you're)$/i.test(norm2(w.w)))) note('hook', 6, 'speaks to the viewer (“you”)');
  if (first.length >= 7) note('hook', 6, `fast start: ${first.length} words in 3s`); else if (first.length < 4) note('hook', -10, `slow start: only ${first.length} words in 3s`);
  if (lead > 0.6) note('hook', -Math.round(Math.min(25, lead * 12)), `${lead.toFixed(1)}s before the first word`);
  if (n && SC.dangling.test(norm2(ws[0].w))) note('hook', -14, `starts on “${ws[0].w}”`);
  // pacing
  const sil = (S.silences || []).reduce((a, [x, y]) => a + Math.max(0, Math.min(y, c.end) - Math.max(x, c.start)), 0), silR = sil / dur;
  const wps = n / Math.max(1, dur - sil);
  F.pacing.v = Math.round(92 - 26 * Math.abs(wps - 3.0)); F.pacing.notes.push(`· ${wps.toFixed(1)} words/sec while talking (sweet spot 2.6–3.6)`);
  if (silR > 0.12) note('pacing', -Math.round((silR - 0.12) * 120), `${Math.round(silR * 100)}% silence (pause removal will help)`);
  const fill = ws.filter((w) => FILLER.test(w.w)).length; if (fill) note('pacing', -Math.min(15, fill * 4), `${fill} filler word${fill > 1 ? 's' : ''}`);
  // payoff
  F.payoff.v = 50;
  const last = ws.slice(-14).map((w) => w.w).join(' ');
  if (n && /[.!?]["']?$/.test(ws[n - 1].w)) note('payoff', 18, 'ends on a complete sentence'); else note('payoff', -22, 'ends mid-sentence');
  if (SC.payoff.test(last)) note('payoff', 14, 'closes with a takeaway line');
  if (/!/.test(last)) note('payoff', 6, 'ends with energy');
  if (/\d/.test(last)) note('payoff', 6, 'concrete result in the ending');
  // context
  F.context.v = 86;
  if (n && SC.dangling.test(norm2(ws[0].w))) note('context', -24, `first word “${ws[0].w}” depends on what came before`);
  if (SC.backref.test(text)) note('context', -20, 'refers back to earlier in the video');
  const firstFive = ws.slice(0, 5).map((w) => norm2(w.w)); if (firstFive.filter((x) => /^(it|they|he|she|this|that|them)$/.test(x)).length >= 2) note('context', -10, 'opening relies on pronouns with no subject');
  // value
  F.value.v = 40;
  const nums = ws.filter((w) => /\d/.test(w.w)).length; if (nums) note('value', Math.min(24, nums * 6), `${nums} specific number${nums > 1 ? 's' : ''}`);
  const props = ws.slice(1).filter((w, i) => /^[A-Z][a-z]/.test(w.w) && !/[.!?]$/.test(ws[i].w)).length; if (props) note('value', Math.min(15, props * 3), `${props} named thing${props > 1 ? 's' : ''} (names, brands, places)`);
  const acts = ws.filter((w) => SC.action.test(norm2(w.w))).length; if (acts) note('value', Math.min(15, acts * 3), `${acts} action verb${acts > 1 ? 's' : ''} — tells people what to do`);
  if (/\b(how to|here's how|the reason|because)\b/i.test(text)) note('value', 6, 'explains a how or why');
  if (n < 25) note('value', -10, 'very little said');
  // emotion
  F.emotion.v = 45;
  const ex = (text.match(/!/g) || []).length; if (ex) note('emotion', Math.min(18, ex * 6), `${ex} exclamation${ex > 1 ? 's' : ''}`);
  const it = ws.filter((w) => SC.intense.test(norm2(w.w))).length; if (it) note('emotion', Math.min(24, it * 4), `${it} intense word${it > 1 ? 's' : ''}`);
  const ct = ws.filter((w) => SC.contrast.test(norm2(w.w))).length; if (ct) note('emotion', Math.min(16, ct * 4), `${ct} contrast turn${ct > 1 ? 's' : ''} (“but”, “actually”)`);
  if (/\b(i was|when i|my first|i remember|i lost|i made)\b/i.test(text)) note('emotion', 8, 'personal story');
  // length
  const kept = editPlan(c).kept;
  F.length.v = kept >= 20 && kept <= 45 ? 95 : kept < 15 ? 60 : kept < 20 || kept <= 60 ? 80 : kept <= 90 ? 62 : 45;
  F.length.notes.push(`· ${Math.round(kept)}s after edits (best range 20–45s)`);
  // visual
  if (c.faceRatio == null) { F.visual.v = 60; F.visual.notes.push('· still analyzing the frame'); }
  else { F.visual.v = c.faceRatio >= 0.7 ? 88 : c.faceRatio >= 0.3 ? 66 : 48; F.visual.notes.push(`· a face is on screen ${Math.round(c.faceRatio * 100)}% of the time`); }
  for (const k in F) F[k].v = clamp(Math.round(F[k].v), 0, 99);
  const total = Math.round(FACTORS.reduce((a, [k, , w]) => a + F[k].v * w, 0));
  return { F, total };
}
function scoreClip(c) {
  ensureSegs(c);
  const m = measure(c), ai = c.ai && c.ai.virality ? c.ai : null, rs = c.research && c.research.ok ? c.research : null;
  const parts = [['Signals', m.total, 0.45]];
  if (ai) parts.push(['AI review', ai.virality, 0.35]);
  if (rs) parts.push(['Research', rs.trend_score, rs.live ? 0.2 : 0.1]);
  const wsum = parts.reduce((a, p) => a + p[2], 0);
  let raw = parts.reduce((a, p) => a + p[1] * p[2], 0) / wsum;
  const caps = [], F = m.F;
  if (ai && Math.abs(ai.virality - m.total) > 25) { raw -= Math.abs(ai.virality - m.total) * 0.1; caps.push(`AI review (${ai.virality}) and measured signals (${m.total}) disagree, so the score is pulled down`); }
  let cap = 99;
  const limit = (v, why) => { if (v < cap) cap = v; caps.push(why); };
  if (F.hook.v < 45) limit(74, `capped at 74: the hook scores ${F.hook.v} (needs 45+)`);
  if (F.context.v < 55) limit(70, `capped at 70: it doesn't stand alone (${F.context.v})`);
  if (F.payoff.v < 45) limit(78, `capped at 78: weak ending (${F.payoff.v})`);
  const elite = F.hook.v >= 80 && F.value.v >= 70 && F.payoff.v >= 70 && (!ai || ai.virality >= 85) && (!rs || rs.trend_score >= 70);
  if (!elite) limit(89, '90+ needs hook 80+, value 70+, payoff 70+' + (ai ? ', AI review 85+' : '') + (rs ? ', research trend 70+' : ''));
  if (!(rs && rs.live && (rs.comparables || []).length >= 2)) limit(94, '95+ needs live research with 2+ comparable clips');
  const score = clamp(Math.round(Math.min(raw, cap)), 1, 99);
  const avg = (a, b) => b == null ? a : Math.round((a + b) / 2);
  c.score = score;
  c.sub = {
    Hook: avg(F.hook.v, ai?.hook),
    Flow: avg(Math.round((F.pacing.v + F.context.v + F.payoff.v) / 3), ai?.flow),
    Value: avg(Math.round(F.value.v * 0.7 + F.emotion.v * 0.3), ai?.value),
    Trend: rs ? rs.trend_score : ai ? ai.trend : 50,
  };
  c.scoring = { m, parts, raw: Math.round(raw), cap: cap < 99 ? cap : null, caps: caps.filter((x, i, a) => a.indexOf(x) === i), score };
  return c;
}
function scoreBand(v) { return v >= 85 ? 'Exceptional' : v >= 75 ? 'Strong' : v >= 60 ? 'Decent' : v >= 45 ? 'Weak' : 'Poor'; }

/* ---------- live research per clip ---------- */
let researchOn = false;
async function researchClip(c, force) {
  if (!sampleFn || (c.research && c.research.ok && !force)) return;
  let live = false;
  try { live = !STANDALONE && !!(await sampleFn.limits?.())?.webSearch; } catch {}
  c.research = { pending: true }; updateCard(c);
  const words = clipWordsRaw(c).map((w) => w.w).join(' ').slice(0, 2500);
  const prompt = `You research short-form video performance for a creator. They want to post this clip on TikTok, Instagram Reels and YouTube Shorts.
Clip title: "${c.title}"
Clip transcript: """${words}"""

${live ? 'Use web search.' : 'You cannot browse; answer from what you know and say so in trend_evidence.'} Find:
1. How this topic and this format (talking head, the hook style it uses) are performing on short-form platforms recently.
2. Two to four comparable short clips, creators or posts on the same topic or with the same hook pattern that performed well. Only include ones you actually found${live ? ', with their real URLs' : ''}. Never invent view counts or links.
3. What those do that this clip could do better.

Return ONLY JSON:
{"topic":"2-5 words","format":"short description","trend":"rising|steady|falling|unknown","trend_score":0-100 (50 means no clear evidence either way; above 70 only with evidence the topic is performing now),"trend_evidence":"1-2 sentences on what you found","comparables":[{"title":"...","creator":"...","url":"https://...","why":"what made it work, one sentence"}],"do_better":["up to 3 specific changes"],"sources":[{"title":"...","url":"https://..."}]}`;
  try {
    let v;
    for (let i = 0; i < 2; i++) {
      try { v = await sampleFn.json(prompt, live ? { modelTier: 'default', webSearch: true } : { modelTier: 'default' }); break; }
      catch (e) { if (e?.code === 'rate_limited' && i === 0) { await wait(8000); continue; } throw e; }
    }
    const safe = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : '');
    c.research = {
      ok: true, live, at: Date.now(), topic: String(v.topic || '').slice(0, 60), format: String(v.format || '').slice(0, 120),
      trend: ['rising', 'steady', 'falling', 'unknown'].includes(v.trend) ? v.trend : 'unknown',
      trend_score: clamp(Math.round(+v.trend_score || 50), 0, 99), trend_evidence: String(v.trend_evidence || '').slice(0, 400),
      comparables: (Array.isArray(v.comparables) ? v.comparables : []).slice(0, 4).map((x) => ({ title: String(x.title || '').slice(0, 120), creator: String(x.creator || '').slice(0, 60), url: safe(x.url), why: String(x.why || '').slice(0, 220) })),
      do_better: (Array.isArray(v.do_better) ? v.do_better : []).slice(0, 3).map((x) => String(x).slice(0, 200)),
      sources: (Array.isArray(v.sources) ? v.sources : []).slice(0, 6).map((x) => ({ title: String(x.title || x.url || '').slice(0, 100), url: safe(x.url) })).filter((x) => x.url),
    };
  } catch (e) {
    c.research = { ok: false, error: e?.code === 'rate_limited' ? 'Claude is busy — try again in a minute' : 'Research failed' };
  }
  scoreClip(c); updateCard(c);
  if (S.current === c) renderScore(c);
}
async function researchAll() {
  if (!sampleFn || researchOn) return; researchOn = true;
  const run = S.run;
  for (const c of [...S.clips].sort((a, b) => b.score - a.score)) {
    if (S.run !== run) break;
    if (c.research?.ok) continue;
    await researchClip(c);
    if (c.research && c.research.error && /busy/.test(c.research.error)) break;
  }
  researchOn = false;
}
function updateCard(c) {
  const card = document.querySelector(`.clip[data-id="${c.id}"]`); if (!card) return;
  const sc = card.querySelector('.score'); if (sc) { const R = 21, C = 2 * Math.PI * R, rings = sc.querySelectorAll('circle'); rings[1].style.stroke = scoreColor(c.score); rings[1].style.strokeDashoffset = C * (1 - c.score / 100); sc.querySelector('b').textContent = c.score; }
  card.querySelectorAll('.subs > div').forEach((d) => { const k = d.childNodes[1]?.textContent?.trim(); const v = c.sub[k]; if (v == null) return; d.querySelector('b').textContent = Math.round(v); d.querySelector('u').style.width = v + '%'; });
  const tk = card.querySelector('.trk'); if (tk) tk.textContent = (c.trackSrc ? trackLabel(c) + ' · ' : '') + (c.research?.pending ? 'researching similar clips…' : c.research?.ok ? `researched · ${c.research.comparables.length} comparable${c.research.comparables.length === 1 ? '' : 's'}` : scoreBand(c.score).toLowerCase());
}

/* ---------- "Why this score" panel (AI tab) ---------- */
function renderScore(c) {
  const box = $('eScore'); if (!box || !c) return; box.innerHTML = '';
  if (!c.scoring) scoreClip(c);
  const S2 = c.scoring;
  const head = el('div', 'sc-head');
  const big = el('div', 'sc-big', String(c.score)); big.style.color = scoreColor(c.score);
  const hd = el('div'); hd.append(el('b', '', scoreBand(c.score)), el('small', '', S2.parts.map(([n, v, w]) => `${n} ${v} × ${Math.round(w / S2.parts.reduce((a, p) => a + p[2], 0) * 100)}%`).join(' + ') + ` = ${S2.raw}` + (S2.cap && S2.cap < S2.raw ? ` → capped at ${S2.cap}` : '')));
  head.append(big, hd); box.append(head);
  if (S2.caps.length) { const ul = el('ul', 'sc-caps'); S2.caps.forEach((x) => ul.append(el('li', '', x))); box.append(ul); }
  box.append(el('p', 'sec', 'Measured from the clip'));
  for (const [k, name, w] of FACTORS) {
    const f = S2.m.F[k], row = el('details', 'sc-f');
    const sm = el('summary'); const bar = el('i'); const u = el('u'); u.style.width = f.v + '%'; u.style.background = scoreColor(f.v); bar.append(u);
    sm.append(el('span', '', name), bar, el('b', '', String(f.v)), el('small', '', Math.round(w * 100) + '%'));
    row.append(sm); const ul = el('ul'); f.notes.forEach((x) => ul.append(el('li', x[0] === '−' ? 'neg' : x[0] === '+' ? 'pos' : '', x))); if (!f.notes.length) ul.append(el('li', '', 'No strong signals either way.')); row.append(ul);
    box.append(row);
  }
  if (c.ai) {
    box.append(el('p', 'sec', `AI review · ${c.ai.virality}`));
    const ul = el('ul', 'sc-ev');
    for (const [k, v] of Object.entries(c.ai.evidence || {})) if (v) { const li = el('li'); li.append(el('b', '', k[0].toUpperCase() + k.slice(1) + ' ' + (c.ai[k] ?? '') + ': '), document.createTextNode(v)); ul.append(li); }
    (c.ai.weaknesses || []).forEach((x) => ul.append(el('li', 'neg', '− ' + x)));
    if (ul.children.length) box.append(ul); else box.append(el('p', 'note', 'Picked by Claude without written evidence (older result).'));
  }
  box.append(el('p', 'sec', 'Research: similar clips'));
  const r = c.research;
  if (!sampleFn) box.append(el('p', 'note', 'Research needs AI. Connect a provider (badge at the top) to compare this clip with similar ones.'));
  else if (!r) box.append(el('p', 'note', 'Queued — clips are researched one by one, best first.'));
  else if (r.pending) box.append(el('p', 'note shim2', 'Searching for comparable clips and how this topic is performing…'));
  else if (!r.ok) box.append(el('p', 'note', r.error || 'Research failed.'));
  else {
    const tr = el('div', 'sc-trend'); tr.append(el('span', 'tag ' + r.trend, r.trend), el('b', '', `Trend ${r.trend_score}`), el('small', '', r.topic + (r.live ? ' · live web search' : ' · model knowledge, no live search')));
    box.append(tr); if (r.trend_evidence) box.append(el('p', 'note', r.trend_evidence));
    for (const x of r.comparables) {
      const card = el('div', 'sc-cmp'); const t = x.url ? Object.assign(el('a', '', x.title || x.url), { href: x.url, target: '_blank', rel: 'noopener' }) : el('b', '', x.title);
      card.append(t); if (x.creator) card.append(el('small', '', x.creator)); if (x.why) card.append(el('p', '', x.why)); box.append(card);
    }
    if (!r.comparables.length) box.append(el('p', 'note', 'No comparable clips were found.'));
    if (r.do_better.length) { box.append(el('p', 'sec', 'What the comparables do better')); const ul = el('ul', 'tips'); r.do_better.forEach((x) => ul.append(el('li', '', x))); box.append(ul); }
    if (r.sources.length) { const s2 = el('p', 'note'); s2.append('Sources: '); r.sources.forEach((x, i) => { if (i) s2.append(' · '); s2.append(Object.assign(el('a', '', x.title), { href: x.url, target: '_blank', rel: 'noopener' })); }); box.append(s2); }
  }
  if (sampleFn) { const b = el('button', '', r?.ok ? 'Research again' : 'Research now'); b.onclick = () => researchClip(c, true).then(() => renderScore(c)); box.append(b); }
}
// keep the score honest as the clip is edited
const _refresh = refresh;
refresh = function () { _refresh(); const c = S.current; if (c && !S.playing) { clearTimeout(refresh.t); refresh.t = setTimeout(() => { scoreClip(c); renderScore(c); }, 400); } };
const _open2 = openEditor;
openEditor = async function (c) { await _open2(c); scoreClip(c); renderScore(c); };

}
