// Clipmint: read the audio of long videos (2+ hour VODs, multi-GB) without loading the whole file into memory.
// MP4/MOV: read the index + audio samples only.  MKV/WebM (OBS default): stream the clusters.
// Anything else the player can open (fragmented MP4, FLV, odd codecs): play it silently at 4x and record the audio.
// Everything ends up as one 16 kHz mono Float32Array for the speech model.
(() => {
  const SR = 16000;
  const txt = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
  const tick = () => new Promise((r) => setTimeout(r, 0));

  /* ---------- shared: WebCodecs decoder -> 16 kHz mono buffer ---------- */
  // growable 16 kHz buffer: sized from the known duration, or grown as needed when the file doesn't say
  function grower(durS) {
    let out = new Float32Array(Math.ceil((isFinite(durS) && durS > 0 ? durS : 1800) * SR) + SR * 2);
    return {
      get buf() { return out; },
      ensure(n) { if (n <= out.length) return; const bigger = new Float32Array(Math.ceil(Math.max(n, out.length * 1.5))); bigger.set(out); out = bigger; },
    };
  }
  function makeSink(durS) {
    const g = grower(durS);
    let out = g.buf;
    const tmp = [];
    let maxIdx = 0, err = null;
    const write = (ad) => {
      try {
        const n = ad.numberOfFrames, ch = ad.numberOfChannels, sr = ad.sampleRate;
        for (let c = 0; c < ch; c++) {
          if (!tmp[c] || tmp[c].length < n) tmp[c] = new Float32Array(n);
          ad.copyTo(tmp[c], { planeIndex: c, format: 'f32-planar' });
        }
        const t0 = ad.timestamp / 1e6, start = Math.round(t0 * SR), m = Math.max(1, Math.round((t0 + n / sr) * SR) - start), ratio = n / m;
        if (start + m > out.length && start < 6 * 3600 * SR) { g.ensure(start + m + SR * 60); out = g.buf; }
        for (let k = 0; k < m; k++) {
          const a = Math.min(n - 1, Math.floor(k * ratio)), b = Math.min(n, Math.max(a + 1, Math.floor((k + 1) * ratio)));
          let s = 0;
          for (let c = 0; c < ch; c++) { const p = tmp[c]; for (let i = a; i < b; i++) s += p[i]; }
          const idx = start + k;
          if (idx >= 0 && idx < out.length) out[idx] = s / ((b - a) * ch);
        }
        maxIdx = Math.max(maxIdx, start + m);
      } catch (e) { err = e; }
      ad.close();
    };
    return {
      decoder(cfg) {
        const d = new AudioDecoder({ output: write, error: (e) => { err = e; } });
        d.configure(cfg);
        return d;
      },
      get error() { return err; },
      result() { return out.subarray(0, Math.min(out.length, Math.max(maxIdx, 1))); },
    };
  }
  async function supported(cfg) {
    if (!window.AudioDecoder) return false;
    try { return (await AudioDecoder.isConfigSupported(cfg)).supported; } catch { return false; }
  }
  async function drain(dec) { while (dec.decodeQueueSize > 200) await new Promise((r) => setTimeout(r, 0)); }

  /* ---------- container sniffing ---------- */
  async function kind(file) {
    const h = new Uint8Array(await file.slice(0, 400).arrayBuffer());
    if (h.length >= 8 && ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(txt(h, 4, 4))) return 'mp4';
    if (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return 'mkv';
    if (txt(h, 0, 3) === 'FLV') return 'flv';
    if (h[0] === 0x47 && h[188] === 0x47) return 'ts';
    if (txt(h, 0, 4) === 'RIFF') return 'avi';
    return 'other';
  }

  /* ---------- MP4 / MOV ---------- */
  async function topBoxes(file) {
    const boxes = [];
    let off = 0;
    while (off + 8 <= file.size && boxes.length < 200000) {
      const h = new Uint8Array(await file.slice(off, off + 16).arrayBuffer());
      const dv = new DataView(h.buffer);
      let size = dv.getUint32(0); const type = txt(h, 4, 4);
      if (size === 1) size = Number(dv.getBigUint64(8));
      else if (size === 0) size = file.size - off;
      if (size < 8 || !/^[\x20-\x7e]{4}$/.test(type)) break;
      boxes.push({ type, off, size });
      off += size;
    }
    return boxes;
  }
  async function decodeMp4(file, onProgress) {
    if (!window.MP4Box) throw new Error('fallback');
    const boxes = await topBoxes(file);
    const moov = boxes.find((b) => b.type === 'moov');
    if (!moov) throw new Error('fallback');
    const mp4 = MP4Box.createFile();
    let info = null;
    mp4.onReady = (i) => { info = i; };
    const ftyp = boxes.find((b) => b.type === 'ftyp');
    if (ftyp) { const ab = await file.slice(ftyp.off, ftyp.off + ftyp.size).arrayBuffer(); ab.fileStart = ftyp.off; mp4.appendBuffer(ab); }
    const mb = await file.slice(moov.off, moov.off + moov.size).arrayBuffer(); mb.fileStart = moov.off; mp4.appendBuffer(mb);
    mp4.flush();
    if (!info) throw new Error('fallback');
    const track = info.audioTracks && info.audioTracks[0];
    if (!track) throw new Error('This video has no audio track.');
    const trak = mp4.getTrackById(track.id);
    const entry = trak.mdia.minf.stbl.stsd.entries[0];
    const samples = trak.samples || [];
    if (!samples.length) throw new Error('fallback'); // fragmented MP4: no sample table
    const cfg = { codec: track.codec, sampleRate: track.audio.sample_rate, numberOfChannels: track.audio.channel_count };
    try { const d = entry.esds && entry.esds.esd.descs[0].descs[0].data; if (d) cfg.description = d; } catch {}
    if (track.codec.startsWith('mp4a.40') && !cfg.description) cfg.codec = 'mp4a.40.2';
    if (!(await supported(cfg))) throw new Error('fallback');
    const ts = trak.mdia.mdhd.timescale;
    const durS = samples.reduce((a, s) => Math.max(a, (s.cts + s.duration) / ts), 0);
    const sink = makeSink(durS), dec = sink.decoder(cfg);
    const MAXRUN = 4 << 20;
    let i = 0, lastUi = 0;
    while (i < samples.length) {
      if (sink.error) throw sink.error;
      let j = i, end = samples[i].offset + samples[i].size;
      while (j + 1 < samples.length && samples[j + 1].offset >= end && samples[j + 1].offset - end < (1 << 20) && samples[j + 1].offset + samples[j + 1].size - samples[i].offset < MAXRUN) { j++; end = samples[j].offset + samples[j].size; }
      const base = samples[i].offset;
      const buf = new Uint8Array(await file.slice(base, end).arrayBuffer());
      for (let k = i; k <= j; k++) {
        const s = samples[k];
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round((s.cts / ts) * 1e6), duration: Math.round((s.duration / ts) * 1e6), data: buf.subarray(s.offset - base, s.offset - base + s.size) }));
      }
      i = j + 1;
      await drain(dec);
      const now = performance.now();
      if (now - lastUi > 250) { lastUi = now; onProgress(i / samples.length); await tick(); }
    }
    await dec.flush(); dec.close();
    if (sink.error) throw sink.error;
    return sink.result();
  }

  /* ---------- MKV / WebM (EBML) ---------- */
  const ID = { Segment: 0x18538067, Info: 0x1549a966, TimecodeScale: 0x2ad7b1, Duration: 0x4489, Tracks: 0x1654ae6b, TrackNumber: 0xd7, TrackType: 0x83, CodecID: 0x86, CodecPrivate: 0x63a2, Audio: 0xe1, SamplingFrequency: 0xb5, Channels: 0x9f, Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1 };
  const TOP = new Set([0x1f43b675, 0x1c53bb6b, 0x1254c367, 0x1941a469, 0x1043a770, 0x114d9b74, 0x1654ae6b, 0x1549a966]);
  function vint(b, o, keepMarker) {
    const x = b[o]; if (x === undefined) return null;
    let len = 1, mask = 0x80;
    while (len <= 8 && !(x & mask)) { len++; mask >>= 1; }
    if (len > 8 || o + len > b.length) return null;
    let v = keepMarker ? x : x & (mask - 1), allOnes = (x & (mask - 1)) === mask - 1;
    for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 0xff) allOnes = false; }
    return { v, len, unknown: !keepMarker && allOnes };
  }
  function elem(b, o) {
    const id = vint(b, o, true); if (!id) return null;
    const sz = vint(b, o + id.len); if (!sz) return null;
    return { id: id.v, hdr: id.len + sz.len, size: sz.unknown ? -1 : sz.v };
  }
  const uint = (b, o, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[o + i]; return v; };
  const flt = (b, o, n) => { const dv = new DataView(b.buffer, b.byteOffset + o, n); return n === 4 ? dv.getFloat32(0) : dv.getFloat64(0); };
  function aacConfig(sr, ch) {
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    const fi = Math.max(0, rates.indexOf(sr));
    return new Uint8Array([(2 << 3) | (fi >> 1), ((fi & 1) << 7) | (ch << 3)]);
  }
  async function decodeMkv(file, onProgress, durHint) {
    const head = new Uint8Array(await file.slice(0, Math.min(file.size, 1 << 16)).arrayBuffer());
    const ebml = elem(head, 0); if (!ebml) throw new Error('fallback');
    const o = ebml.hdr + ebml.size;
    const seg = elem(head, o); if (!seg || seg.id !== ID.Segment) throw new Error('fallback');
    let pos = o + seg.hdr, scale = 1e6, dur = 0, track = null;
    while (pos < file.size) {
      const hb = new Uint8Array(await file.slice(pos, pos + 16).arrayBuffer());
      const e = elem(hb, 0); if (!e) break;
      if (e.id === ID.Cluster) break;
      if ((e.id === ID.Info || e.id === ID.Tracks) && e.size > 0 && e.size < (64 << 20)) {
        const b = new Uint8Array(await file.slice(pos + e.hdr, pos + e.hdr + e.size).arrayBuffer());
        if (e.id === ID.Info) {
          for (let p = 0; p < b.length;) { const c = elem(b, p); if (!c || c.size < 0) break; const d = p + c.hdr;
            if (c.id === ID.TimecodeScale) scale = uint(b, d, c.size);
            if (c.id === ID.Duration) dur = flt(b, d, c.size);
            p = d + c.size; }
        } else {
          for (let p = 0; p < b.length;) {
            const te = elem(b, p); if (!te || te.size < 0) break;
            const tb = b.subarray(p + te.hdr, p + te.hdr + te.size), t = {};
            for (let q = 0; q < tb.length;) { const c = elem(tb, q); if (!c || c.size < 0) break; const d = q + c.hdr;
              if (c.id === ID.TrackNumber) t.num = uint(tb, d, c.size);
              else if (c.id === ID.TrackType) t.type = uint(tb, d, c.size);
              else if (c.id === ID.CodecID) t.codec = txt(tb, d, c.size).replace(/\0+$/, '');
              else if (c.id === ID.CodecPrivate) t.priv = tb.slice(d, d + c.size);
              else if (c.id === ID.Audio) { for (let r = d; r < d + c.size;) { const a = elem(tb, r); if (!a || a.size < 0) break; const ad = r + a.hdr;
                  if (a.id === ID.SamplingFrequency) t.sr = Math.round(flt(tb, ad, a.size)); if (a.id === ID.Channels) t.ch = uint(tb, ad, a.size); r = ad + a.size; } }
              q = d + c.size; }
            if (t.type === 2 && !track) track = t;
            p += te.hdr + te.size;
          }
        }
      }
      if (e.size < 0) break;
      pos += e.hdr + e.size;
    }
    if (!track) throw new Error('This video has no audio track.');
    const durS = (dur ? (dur * scale) / 1e9 : 0) || (isFinite(durHint) ? durHint : 0);
    const sr = track.sr || 48000, ch = track.ch || 2;
    let cfg, frameS = 1024 / sr;
    if (/^A_AAC/.test(track.codec)) cfg = { codec: 'mp4a.40.2', sampleRate: sr, numberOfChannels: ch, description: track.priv && track.priv.length >= 2 ? track.priv : aacConfig(sr, ch) };
    else if (track.codec === 'A_OPUS') { cfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: ch, description: track.priv }; frameS = 0.02; }
    else if (track.codec === 'A_MPEG/L3') { cfg = { codec: 'mp3', sampleRate: sr, numberOfChannels: ch }; frameS = 1152 / sr; }
    else if (track.codec === 'A_FLAC') { cfg = { codec: 'flac', sampleRate: sr, numberOfChannels: ch, description: track.priv }; frameS = 4096 / sr; }
    if (!cfg || !(await supported(cfg))) throw new Error('fallback');
    const sink = makeSink(durS), dec = sink.decoder(cfg);
    let lastUi = 0;
    const block = (b, d, len, clusterTc) => {
      const tn = vint(b, d); if (!tn || tn.v !== track.num) return;
      const p = d + tn.len, rel = ((b[p] << 8) | b[p + 1]) << 16 >> 16, lacing = (b[p + 2] >> 1) & 3;
      let q = p + 3; const end = d + len;
      const t = ((clusterTc + rel) * scale) / 1e9;
      const put = (s, e, i) => dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round((t + i * frameS) * 1e6), data: b.subarray(s, e) }));
      if (!lacing) return put(q, end, 0);
      const count = b[q++] + 1, sizes = [];
      if (lacing === 1) { for (let i = 0; i < count - 1; i++) { let s = 0, x; do { x = b[q++]; s += x; } while (x === 255); sizes.push(s); } }
      else if (lacing === 3) { const v = vint(b, q); q += v.len; sizes.push(v.v); for (let i = 1; i < count - 1; i++) { const r = vint(b, q); q += r.len; sizes.push(sizes[i - 1] + r.v - (2 ** (7 * r.len - 1) - 1)); } }
      else { const each = Math.floor((end - q) / count); for (let i = 0; i < count - 1; i++) sizes.push(each); }
      sizes.push(end - q - sizes.reduce((a, x) => a + x, 0));
      for (let i = 0; i < count; i++) { put(q, q + sizes[i], i); q += sizes[i]; }
    };
    while (pos < file.size) {
      if (sink.error) throw sink.error;
      const hb = new Uint8Array(await file.slice(pos, pos + 16).arrayBuffer());
      const e = elem(hb, 0); if (!e) break;
      if (e.id !== ID.Cluster) { if (e.size < 0) break; pos += e.hdr + e.size; continue; }
      let size = e.size, b;
      if (size >= 0) b = new Uint8Array(await file.slice(pos + e.hdr, pos + e.hdr + size).arrayBuffer());
      else { // unknown-size cluster (live recordings): read ahead and stop at the next top-level element
        b = new Uint8Array(await file.slice(pos + e.hdr, Math.min(file.size, pos + e.hdr + (32 << 20))).arrayBuffer());
        let p = 0; while (p < b.length) { const c = elem(b, p); if (!c || TOP.has(c.id) || c.size < 0 || p + c.hdr + c.size > b.length) break; p += c.hdr + c.size; }
        b = b.subarray(0, p); size = p;
        if (!p) break;
      }
      let tc = 0;
      for (let p = 0; p < b.length;) {
        const c = elem(b, p); if (!c || c.size < 0) break; const d = p + c.hdr;
        if (c.id === ID.Timecode) tc = uint(b, d, c.size);
        else if (c.id === ID.SimpleBlock) block(b, d, c.size, tc);
        else if (c.id === ID.BlockGroup) { for (let r = d; r < d + c.size;) { const g = elem(b, r); if (!g || g.size < 0) break; if (g.id === ID.Block) block(b, r + g.hdr, g.size, tc); r += g.hdr + g.size; } }
        p = d + c.size;
      }
      pos += e.hdr + size;
      await drain(dec);
      const now = performance.now();
      if (now - lastUi > 250) { lastUi = now; onProgress(pos / file.size); await tick(); }
    }
    await dec.flush(); dec.close();
    if (sink.error) throw sink.error;
    return sink.result();
  }

  /* ---------- universal fallback: play it silently at 4x and record ---------- */
  async function capture(url, durHint, onProgress) {
    const RATE = 4, CTX_SR = 48000;
    const v = document.createElement('video');
    v.src = url; v.preload = 'auto'; v.playsInline = true;
    v.preservesPitch = false; v.mozPreservesPitch = false; v.webkitPreservesPitch = false;
    await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('The player cannot open this file.')); });
    const known = isFinite(v.duration) && v.duration > 0 ? v.duration : (isFinite(durHint) && durHint > 0 ? durHint : 0);
    const dur = known || Infinity;
    const ctx = new AudioContext({ sampleRate: CTX_SR });
    const src = ctx.createMediaElementSource(v);
    const proc = ctx.createScriptProcessor(4096, 2, 1), mute = ctx.createGain(); mute.gain.value = 0;
    const g = grower(known); let out = g.buf;
    const step = RATE / CTX_SR; // video seconds per captured sample
    let anchorT = null, anchorF = 0, frames = 0, written = 0;
    proc.onaudioprocess = (ev) => {
      const a = ev.inputBuffer.getChannelData(0), b = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : a;
      if (v.paused || v.seeking) return;
      // anchor to the player's clock, re-anchoring every ~2 s so a stall never shifts the timeline
      if (anchorT === null || frames - anchorF > CTX_SR * 2) { anchorT = Math.max(0, v.currentTime - a.length * step); anchorF = frames; }
      const t0 = anchorT + (frames - anchorF) * step;
      const need = Math.floor((t0 + a.length * step) * SR) + 1;
      if (need > out.length) { g.ensure(need + SR * 60); out = g.buf; }
      for (let i = 0; i < a.length; i++) {
        const s = (a[i] + b[i]) / 2, i0 = Math.floor((t0 + i * step) * SR), i1 = Math.floor((t0 + (i + 1) * step) * SR);
        for (let k = i0; k < i1 && k < out.length; k++) if (k >= 0) out[k] = s;
      }
      frames += a.length;
      written = Math.max(written, Math.floor((t0 + a.length * step) * SR));
    };
    src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
    try { await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1500))]); } catch {}
    v.playbackRate = RATE;
    try { await Promise.race([v.play(), new Promise((r) => setTimeout(r, 3000))]); } catch { throw new Error('The browser blocked audio playback. Press Start again.'); }
    await new Promise((res, rej) => {
      let last = -1, still = 0;
      const iv = setInterval(() => {
        onProgress(known ? Math.min(1, v.currentTime / known) : 0, known ? Math.max(0, (known - v.currentTime) / RATE) : null);
        if (v.ended || (known && v.currentTime >= known - 0.1)) { clearInterval(iv); res(); return; }
        if (v.currentTime === last) { if (++still % 5 === 0) v.play().catch(() => {}); if (still > 60) { clearInterval(iv); rej(new Error('Reading the audio stalled. Keep this window open and try again.')); } }
        else { still = 0; last = v.currentTime; }
      }, 1000);
    });
    v.pause(); try { proc.disconnect(); src.disconnect(); } catch {} ctx.close().catch(() => {}); v.removeAttribute('src'); v.load();
    for (let i = 1; i < out.length - 1; i++) out[i] = (out[i - 1] + out[i] * 2 + out[i + 1]) / 4; // smooth the stretch
    return out.subarray(0, Math.max(1, Math.min(out.length, written)));
  }

  // returns { audio, how }; throws Error('fallback') only when no route works and no url was given
  async function decode(file, onProgress = () => {}, opts = {}) {
    const k = await kind(file);
    if (window.AudioDecoder) {
      try {
        if (k === 'mp4') return { audio: await decodeMp4(file, onProgress), how: 'mp4' };
        if (k === 'mkv') return { audio: await decodeMkv(file, onProgress, opts.duration), how: 'mkv' };
      } catch (e) {
        if (/no audio track/.test(e.message)) throw e;
        console.warn('[clipmint] fast audio reader not usable for this file:', e.message || e);
      }
    }
    if (!opts.url) throw new Error('fallback');
    return { audio: await capture(opts.url, opts.duration || 0, onProgress), how: 'playback' };
  }
  async function isMp4(file) { return (await kind(file)) === 'mp4'; }
  window.LongAudio = { decode, isMp4, kind, _capture: capture };
})();
