/* Clipmint interface motion: follow cursor, magnetic buttons, spotlight borders, sliding tab indicator. */
{
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fine = matchMedia('(pointer: fine)').matches;

// staggered hero words
document.querySelectorAll('#heroH .w').forEach((w, i) => w.style.animationDelay = (0.06 * i + 0.05) + 's');

// cursor: a dot plus a lagging ring that swells over anything clickable
if (fine && !reduce) {
  const dot = document.createElement('div'), ring = document.createElement('div');
  dot.className = 'cur-dot'; ring.className = 'cur-ring';
  document.body.append(dot, ring);
  let mx = -100, my = -100, rx = -100, ry = -100;
  addEventListener('pointermove', (e) => { mx = e.clientX; my = e.clientY; dot.style.transform = `translate(${mx}px,${my}px) translate(-50%,-50%)`; }, { passive: true });
  const tick = () => { rx += (mx - rx) * 0.18; ry += (my - ry) * 0.18; ring.style.transform = `translate(${rx}px,${ry}px) translate(-50%,-50%)`; requestAnimationFrame(tick); };
  tick();
  const hot = 'button,a,select,[role=button],.thumb,.tpls button,input[type=range],input[type=checkbox],input[type=color],.lines small,.fxrow small';
  addEventListener('pointerover', (e) => ring.classList.toggle('on', !!e.target.closest?.(hot)));
  addEventListener('pointerdown', () => ring.classList.add('press'));
  addEventListener('pointerup', () => ring.classList.remove('press'));
  document.addEventListener('pointerleave', () => { mx = my = -100; });
}

// magnetic primary buttons
if (fine && !reduce) {
  addEventListener('pointermove', (e) => {
    for (const b of document.querySelectorAll('.mag')) {
      const r = b.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const dx = e.clientX - cx, dy = e.clientY - cy, near = Math.abs(dx) < r.width / 2 + 40 && Math.abs(dy) < r.height / 2 + 30;
      b.style.transform = near && !b.disabled ? `translate(${dx * 0.12}px,${dy * 0.25}px)` : '';
    }
  }, { passive: true });
}

// spotlight: feed pointer position into cards and the drop zone
addEventListener('pointermove', (e) => {
  const t = e.target.closest?.('.spot,.zone');
  if (!t) return;
  const r = t.getBoundingClientRect();
  t.style.setProperty('--mx', (e.clientX - r.left) + 'px');
  t.style.setProperty('--my', (e.clientY - r.top) + 'px');
}, { passive: true });

// sliding underline under editor tabs
const tabs = document.querySelector('.tabs'), ind = tabs?.querySelector('.ind');
function placeInd() {
  const on = tabs?.querySelector('button.on'); if (!on || !ind) return;
  ind.style.left = on.offsetLeft + 'px'; ind.style.width = on.offsetWidth + 'px';
}
tabs?.addEventListener('click', () => requestAnimationFrame(placeInd));
new ResizeObserver(placeInd).observe(document.body);
new MutationObserver(placeInd).observe(document.getElementById('editor'), { attributes: true, attributeFilter: ['hidden'] });
}

/* ================= component set v2 ================= */
{
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fine = matchMedia('(pointer: fine)').matches;
const mk = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };

/* ---- animated dropdowns (enhance native <select>, which stays the source of truth) ---- */
const enhanced = [];
let openDD = null;
function closeDD() { if (!openDD) return; openDD.wrap.classList.remove('open'); openDD.btn.setAttribute('aria-expanded', 'false'); openDD = null; }
function enhanceSelect(sel) {
  if (sel.dataset.ui === 'native' || sel.closest('.dd')) return;
  const seg = sel.dataset.ui === 'seg';
  const wrap = mk('div', seg ? 'seg' : 'dd');
  sel.parentNode.insertBefore(wrap, sel); wrap.append(sel); sel.classList.add('dd-native'); sel.tabIndex = -1; sel.setAttribute('aria-hidden', 'true');
  const rec = { sel, wrap, seg, last: null };
  if (seg) {
    const pill = mk('span', 'seg-pill'); wrap.append(pill);
    rec.btns = [...sel.options].map((o) => {
      const b = mk('button', '', o.textContent.split(' ')[0]); b.type = 'button'; b.title = o.textContent;
      b.onclick = () => { sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); sel.dispatchEvent(new Event('input', { bubbles: true })); sync(rec); };
      wrap.append(b); return b;
    });
    rec.pill = pill;
  } else {
    const btn = mk('button', 'dd-btn'); btn.type = 'button'; btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false');
    const lab = sel.closest('label'); if (lab) btn.setAttribute('aria-label', (lab.firstChild?.textContent || '').trim());
    const txt = mk('span', 'dd-txt'); const chev = mk('i', 'dd-chev');
    btn.append(txt, chev);
    const menu = mk('div', 'dd-menu'); menu.setAttribute('role', 'listbox');
    wrap.append(btn, menu);
    Object.assign(rec, { btn, txt, menu });
    const build = () => {
      menu.innerHTML = '';
      [...sel.options].forEach((o, i) => {
        const it = mk('button', 'dd-item'); it.type = 'button'; it.setAttribute('role', 'option'); it.style.setProperty('--i', i);
        const [main, ...rest] = o.textContent.split(' — ');
        it.append(mk('span', 'dd-main', main)); if (rest.length) it.append(mk('small', '', rest.join(' — ')));
        it.append(mk('i', 'dd-check'));
        it.onclick = (e) => { e.preventDefault(); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); sel.dispatchEvent(new Event('input', { bubbles: true })); sync(rec); closeDD(); btn.focus(); };
        menu.append(it);
      });
    };
    build(); rec.build = build;
    btn.onclick = (e) => {
      e.preventDefault();
      if (openDD === rec) return closeDD();
      closeDD(); if (sel.options.length !== menu.children.length) build(); sync(rec);
      const r = btn.getBoundingClientRect(); wrap.classList.toggle('up', innerHeight - r.bottom < 280 && r.top > 280);
      wrap.classList.add('open'); btn.setAttribute('aria-expanded', 'true'); openDD = rec;
      menu.querySelector('.on')?.focus({ preventScroll: true });
    };
    menu.addEventListener('keydown', (e) => {
      const items = [...menu.children], i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); items[Math.min(items.length - 1, i + 1)]?.focus(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); items[Math.max(0, i - 1)]?.focus(); }
      if (e.key === 'Escape') { closeDD(); btn.focus(); }
    });
    btn.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); btn.click(); } });
  }
  enhanced.push(rec); sync(rec);
}
function sync(rec) {
  const v = rec.sel.value; if (rec.last === v && !rec.force) return; rec.last = v;
  const idx = rec.sel.selectedIndex;
  if (rec.seg) {
    rec.btns.forEach((b, i) => b.classList.toggle('on', i === idx));
    const b = rec.btns[idx]; if (b) requestAnimationFrame(() => { rec.pill.style.left = b.offsetLeft + 'px'; rec.pill.style.width = b.offsetWidth + 'px'; });
  } else {
    const o = rec.sel.options[idx];
    rec.txt.textContent = o ? o.textContent.split(' — ')[0] : '';
    if (rec.txt.animate && !reduce) rec.txt.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' });
    [...rec.menu.children].forEach((it, i) => it.classList.toggle('on', i === idx));
  }
}
document.addEventListener('pointerdown', (e) => { if (openDD && !openDD.wrap.contains(e.target)) closeDD(); });
// mark segmented selects, then enhance everything
['aspect', 'eAspect'].forEach((id) => { const s = document.getElementById(id); if (s) s.dataset.ui = 'seg'; });
document.querySelectorAll('select').forEach(enhanceSelect);
// keep in step when app code sets .value directly
setInterval(() => { for (const r of enhanced) { if (r.sel.options.length && r.build && r.menu.children.length !== r.sel.options.length) r.build(); sync(r); } }, 250);
addEventListener('resize', () => enhanced.forEach((r) => { if (r.seg) { r.last = null; sync(r); } }));
new MutationObserver(() => enhanced.forEach((r) => { if (r.seg) { r.last = null; sync(r); } })).observe(document.getElementById('editor'), { attributes: true, attributeFilter: ['hidden'] });
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setTimeout(() => enhanced.forEach((r) => { if (r.seg) { r.last = null; sync(r); } }), 30)));

/* ---- ripple on every button, spark burst on primary buttons ---- */
document.addEventListener('pointerdown', (e) => {
  const b = e.target.closest?.('button'); if (!b || b.disabled || reduce) return;
  const r = b.getBoundingClientRect(), d = Math.max(r.width, r.height) * 2.2;
  const rp = mk('span', 'ripple'); rp.style.cssText = `width:${d}px;height:${d}px;left:${e.clientX - r.left - d / 2}px;top:${e.clientY - r.top - d / 2}px`;
  if (getComputedStyle(b).position === 'static') b.style.position = 'relative';
  b.style.overflow = 'hidden'; b.append(rp); setTimeout(() => rp.remove(), 650);
  if (b.classList.contains('go')) sparks(e.clientX, e.clientY, 10);
});
function sparks(x, y, n = 12, spread = 46) {
  if (reduce) return;
  for (let i = 0; i < n; i++) {
    const s = mk('i', 'spark'); const a = (i / n) * Math.PI * 2 + Math.random() * 0.4, dist = spread * (0.6 + Math.random() * 0.6);
    s.style.left = x + 'px'; s.style.top = y + 'px'; s.style.setProperty('--r', (a * 180 / Math.PI + 90) + 'deg');
    document.body.append(s);
    s.animate([{ transform: `translate(-50%,-50%) rotate(${a * 180 / Math.PI + 90}deg) translateY(0) scaleY(1)`, opacity: 1 },
               { transform: `translate(-50%,-50%) rotate(${a * 180 / Math.PI + 90}deg) translateY(${-dist}px) scaleY(.2)`, opacity: 0 }],
               { duration: 520, easing: 'cubic-bezier(.2,.8,.2,1)' }).onfinish = () => s.remove();
  }
}
window.CM = window.CM || {}; window.CM.sparks = sparks;

/* ---- toasts ---- */
const tray = mk('div', 'toasts'); tray.setAttribute('aria-live', 'polite'); document.body.append(tray);
window.CM.toast = (msg, kind = 'ok') => {
  const t = mk('div', 'toast ' + kind); const ic = mk('i'); t.append(ic, mk('span', '', msg));
  tray.append(t); setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, 2600);
};

/* ---- flip words in the hero ---- */
const flip = document.getElementById('flipWord');
if (flip && !reduce) {
  const words = ['hold attention', 'stop the scroll', 'get shared', 'go viral'];
  let i = 0;
  setInterval(() => {
    i = (i + 1) % words.length;
    flip.animate([{ opacity: 1, transform: 'none', filter: 'none' }, { opacity: 0, transform: 'translateY(-.35em)', filter: 'blur(6px)' }], { duration: 280, easing: 'ease-in' }).onfinish = () => {
      flip.textContent = words[i];
      flip.animate([{ opacity: 0, transform: 'translateY(.35em)', filter: 'blur(6px)' }, { opacity: 1, transform: 'none', filter: 'none' }], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' });
    };
  }, 2600);
}

/* ---- 3D tilt + glare on clip thumbnails ---- */
if (fine && !reduce) {
  document.addEventListener('pointermove', (e) => {
    const th = e.target.closest?.('.thumb'); if (!th) return;
    const r = th.getBoundingClientRect(), px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height;
    th.style.transform = `perspective(700px) rotateX(${(0.5 - py) * 7}deg) rotateY(${(px - 0.5) * 9}deg)`;
    th.style.setProperty('--gx', px * 100 + '%'); th.style.setProperty('--gy', py * 100 + '%');
  }, { passive: true });
  document.addEventListener('pointerout', (e) => { const th = e.target.closest?.('.thumb'); if (th && !th.contains(e.relatedTarget)) th.style.transform = ''; });
}

/* ---- value bubbles on sliders ---- */
function bubble(inp) {
  if (inp.closest('.ctrl') || inp.dataset.bub) return; inp.dataset.bub = 1;
  const w = mk('span', 'rng'); inp.parentNode.insertBefore(w, inp); w.append(inp);
  const b = mk('b', 'rng-b'); w.append(b);
  const upd = () => { const p = (inp.value - inp.min) / (inp.max - inp.min); b.textContent = inp.value + (inp.id === 'ePos' || inp.id === 'eSize' || inp.id === 'eZoom' ? '%' : ''); b.style.left = `calc(${p * 100}% + ${(0.5 - p) * 16}px)`; w.style.setProperty('--p', p * 100 + '%'); };
  inp.addEventListener('input', upd); setInterval(upd, 400); upd();
}
document.querySelectorAll('input[type=range]').forEach(bubble);

/* ---- hero aurora follows the cursor slowly ---- */
const hero = document.getElementById('home');
if (hero && fine && !reduce) {
  const au = mk('div', 'aurora'); hero.prepend(au);
  let tx = 60, ty = 40, cx = 60, cy = 40;
  hero.addEventListener('pointermove', (e) => { const r = hero.getBoundingClientRect(); tx = (e.clientX - r.left) / r.width * 100; ty = (e.clientY - r.top) / r.height * 100; });
  const step = () => { cx += (tx - cx) * 0.04; cy += (ty - cy) * 0.04; au.style.setProperty('--ax', cx + '%'); au.style.setProperty('--ay', cy + '%'); requestAnimationFrame(step); };
  step();
}
}
