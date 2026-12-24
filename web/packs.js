// Binary model files are stored as base64 text parts (a type the host serves) and rebuilt here.
const PACK_BASE = new URL('./', (self.document ? document.baseURI : self.location.href)).href;
let manifestP = null;
const cache = new Map();
function manifest() { return manifestP ||= fetch(PACK_BASE + 'packs/manifest.json').then((r) => r.json()); }
function b64(s) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(s);
  const bin = atob(s), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
// key: path relative to the app root, e.g. "models/Xenova/whisper-tiny/onnx/encoder_model_quantized.onnx"
async function packedKey(url) {
  const m = await manifest();
  const p = new URL(url, PACK_BASE).href;
  return Object.keys(m).find((k) => p.endsWith('/' + k)) || null;
}
async function loadPacked(key, onProgress) {
  if (cache.has(key)) return cache.get(key);
  const m = await manifest(), e = m[key];
  const job = (async () => {
    const out = new Uint8Array(e.size); let off = 0, done = 0;
    for (const part of e.parts) {
      const txt = await (await fetch(PACK_BASE + part)).text();
      const u = b64(txt.trim()); out.set(u, off); off += u.length; done++;
      onProgress && onProgress(done / e.parts.length);
    }
    return new Blob([out]);
  })();
  cache.set(key, job);
  return job;
}
self.Packs = { packedKey, loadPacked, manifest };
