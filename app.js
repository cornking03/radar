// One hour of NOAA radar on a canvas. No dependencies, no server, no accounts.
// Coordinates are Web Mercator metres; view.mpp is Mercator metres per CSS pixel.
const WMS = 'https://opengeo.ncep.noaa.gov/geoserver/conus/conus_bref_qcd/ows?service=WMS';
const HOUR = 3600e3;
const BUCKET = 4 * 60e3;      // NOAA publishes every ~2 min; one frame per 4 min is plenty
const REFRESH = 2 * 60e3;
const TIMEOUT = 15e3;
const STALE = 15 * 60e3;
const STEP_MS = 160;          // animation speed
const HOLD_MS = 1200;         // pause on the newest frame
const NATIVE_M = 700;         // radar pixels are ~1 km; asking for finer only costs time
const MARGIN = 1.15;          // load slightly more than the screen so small drags have data
const R = 6378137;
const US = { x: -10630000, y: 4700000, width: 6200000 };

const $ = (id) => document.getElementById(id);
const mapEl = $('map'), radar = $('radar'), lines = $('lines'), slider = $('slider');
const rctx = radar.getContext('2d'), lctx = lines.getContext('2d');

const mercX = (lon) => (lon * Math.PI / 180) * R;
const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI / 180) / 2)) * R;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let W = 0, H = 0, dpr = 1;
let view = null;              // { x, y, mpp }
let me = store.get('me');     // { x, y }, stays on this device
let outlines = null;
let frames = [];              // oldest first: { t, time, img, box }
let quick = null;             // newest image, shown before the time list is known
let current = 0;
let playing = false;
let wantPlay = !matchMedia('(prefers-reduced-motion: reduce)').matches;
let job = null;               // AbortController for the load in progress
let lastLoad = 0;

// ---------- drawing ----------

function draw() {
  const f = frames[current]?.img ? frames[current] : quick;
  rctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  rctx.clearRect(0, 0, W, H);
  if (f?.img) {
    const [x0, y0, x1, y1] = f.box;
    rctx.drawImage(f.img, sx(x0), sy(y1), (x1 - x0) / view.mpp, (y1 - y0) / view.mpp);
  }
}
const sx = (x) => (x - view.x) / view.mpp + W / 2;
const sy = (y) => (view.y - y) / view.mpp + H / 2;

function drawLines() {
  lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  lctx.clearRect(0, 0, W, H);
  if (outlines) {
    if (view.mpp < 2500) strokeSet(outlines.county, '#8b949e', 0.75, '#0d111799', 2.25);
    strokeSet(outlines.state, '#f0f6fc', 1.5, '#0d1117', 3.5);
  }
  if (me) {
    lctx.beginPath();
    lctx.arc(sx(me.x), sy(me.y), 6, 0, 7);
    lctx.fillStyle = '#58a6ff';
    lctx.fill();
    lctx.lineWidth = 2.5;
    lctx.strokeStyle = '#fff';
    lctx.stroke();
  }
}

// Each line gets a dark edge so it stays visible on top of solid radar.
function strokeSet(set, color, width, edge, edgeWidth) {
  const hw = (W / 2) * view.mpp, hh = (H / 2) * view.mpp;
  const x0 = view.x - hw, x1 = view.x + hw, y0 = view.y - hh, y1 = view.y + hh;
  lctx.beginPath();
  for (const { p, b } of set) {
    if (b[0] > x1 || b[2] < x0 || b[1] > y1 || b[3] < y0) continue;
    lctx.moveTo(sx(p[0]), sy(p[1]));
    for (let i = 2; i < p.length; i += 2) lctx.lineTo(sx(p[i]), sy(p[i + 1]));
  }
  lctx.lineJoin = 'round';
  lctx.strokeStyle = edge;
  lctx.lineWidth = edgeWidth;
  lctx.stroke();
  lctx.strokeStyle = color;
  lctx.lineWidth = width;
  lctx.stroke();
}

function decodeOutlines({ scale, translate, state, county }) {
  const decode = (arc) => {
    const p = new Float64Array(arc.length), b = [Infinity, Infinity, -Infinity, -Infinity];
    let x = 0, y = 0;
    for (let i = 0; i < arc.length; i += 2) {
      x += arc[i]; y += arc[i + 1];
      const mx = p[i] = mercX(x * scale[0] + translate[0]);
      const my = p[i + 1] = mercY(y * scale[1] + translate[1]);
      b[0] = Math.min(b[0], mx); b[1] = Math.min(b[1], my);
      b[2] = Math.max(b[2], mx); b[3] = Math.max(b[3], my);
    }
    return { p, b };
  };
  return { state: state.map(decode), county: county.map(decode) };
}

let redrawQueued = false;
function redraw() {
  if (redrawQueued) return;
  redrawQueued = true;
  requestAnimationFrame(() => { redrawQueued = false; draw(); drawLines(); });
}

function showFrame(i) {
  current = clamp(i, 0, Math.max(0, frames.length - 1));
  slider.value = current;
  draw();
  label();
}

function label() {
  const f = frames[current];
  if (!f) return;
  const min = Math.max(0, Math.round((Date.now() - f.t) / 60e3));
  const text = new Date(f.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  $('when').firstElementChild.textContent = text;
  $('when').lastElementChild.textContent = !f.img ? 'not loaded' : min < 1 ? 'just now' : `${min} min ago`;
  $('when').classList.toggle('old', Date.now() - frames.at(-1).t > STALE);
  slider.setAttribute('aria-valuetext', text);
}

function message(text) {
  $('msg').textContent = text || '';
  $('msg').hidden = !text;
}

// ---------- loading ----------

async function get(url, signal) {
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

async function frameTimes(signal) {
  const xml = await (await get(`${WMS}&version=1.3.0&request=GetCapabilities`, signal)).text();
  const list = xml.match(/<Dimension[^>]*name="time"[^>]*>([^<]+)</)?.[1].split(',') ?? [];
  const all = list.map((s) => ({ time: s.trim(), t: Date.parse(s) })).filter((f) => f.t);
  if (!all.length) throw new Error('no frame times');
  return pickFrames(all.sort((a, b) => a.t - b.t));
}

// First frame of each 4-minute slot, so a refresh keeps the frames it already has, plus the newest.
export function pickFrames(all) {
  const newest = all.at(-1), slots = new Map();
  for (const f of all) {
    const slot = Math.floor(f.t / BUCKET);
    if (f.t >= newest.t - HOUR && !slots.has(slot)) slots.set(slot, f);
  }
  const picked = [...slots.values()];
  if (picked.at(-1) !== newest) picked.push(newest);
  return picked;
}

function request() {
  const w = W * MARGIN, h = H * MARGIN;
  const ground = view.mpp * Math.cos(2 * Math.atan(Math.exp(view.y / R)) - Math.PI / 2);
  const k = Math.min(dpr, ground / NATIVE_M, 1600 / Math.max(w, h));
  const width = Math.max(64, Math.round(w * k)), height = Math.max(64, Math.round(h * k));
  const hw = (w / 2) * view.mpp, hh = (h / 2) * view.mpp;
  const box = [view.x - hw, view.y - hh, view.x + hw, view.y + hh].map(Math.round);
  const url = `${WMS}&version=1.1.1&request=GetMap&layers=conus_bref_qcd&styles=&srs=EPSG:3857`
    + `&format=image/png8&transparent=true&width=${width}&height=${height}&bbox=${box}`;
  return { url, box };
}

async function image(url, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      const blob = await (await get(url, signal)).blob();
      if (!blob.type.startsWith('image/')) throw new Error('not an image'); // WMS errors are XML with HTTP 200
      return await createImageBitmap(blob);
    } catch (e) {
      if (signal.aborted || attempt) throw e;
    }
  }
}

async function load() {
  job?.abort();
  const { signal } = job = new AbortController();
  lastLoad = Date.now();
  const { url, box } = request();
  const sameBox = (f) => f.img && String(f.box) === String(box);
  const progress = (p) => { $('bar').firstElementChild.style.width = p >= 1 ? 0 : `${p * 100}%`; };
  progress(0.05);

  // Paint the newest image without waiting for the list of times.
  if (!frames.length) {
    image(url, signal).then((img) => {
      if (signal.aborted) return;
      quick = { img, box };
      draw();
    }).catch(() => {});
  }

  try {
    const next = await frameTimes(signal);
    if (signal.aborted) return;
    const wasNewest = current >= frames.length - 1, shown = frames[current]?.t;
    const old = new Map(frames.map((f) => [f.t, f]));
    frames = next.map((f) => old.get(f.t) ?? f);
    for (const [t, f] of old) if (!frames.includes(f)) { f.img?.close(); old.delete(t); }
    slider.max = frames.length - 1;
    const same = frames.findIndex((f) => f.t === shown);
    showFrame(wasNewest || same < 0 ? frames.length - 1 : same);

    const todo = frames.filter((f) => !sameBox(f)).reverse(); // newest first
    let done = 0, failed = 0;
    await Promise.all(todo.map(async (f) => {
      try {
        const img = await image(`${url}&time=${f.time}`, signal);
        if (signal.aborted) return img.close();
        f.img?.close();
        f.img = img;
        f.box = box;
        if (f === frames[current]) { draw(); label(); }
      } catch { failed++; }
      if (!signal.aborted) progress(++done / todo.length);
    }));
    if (signal.aborted) return;
    const newestFailed = !sameBox(frames.at(-1));
    message(failed === 0 ? '' : failed === todo.length ? 'NOAA radar isn’t responding. Trying again in 2 minutes.'
      : newestFailed ? 'The newest radar image didn’t load.' : '');
    if (Date.now() - frames.at(-1).t > STALE) message('NOAA’s newest radar image is old. Conditions may have changed.');
    if (wantPlay && failed < todo.length) play(true);
    wantPlay = false;
  } catch {
    if (signal.aborted) return;
    message(navigator.onLine ? 'NOAA radar isn’t responding. Trying again in 2 minutes.' : 'You’re offline.');
    if (!frames.length) $('when').firstElementChild.textContent = 'No radar';
  }
  progress(1);
}

let settle = 0;
function viewChanged(delay = 250) {
  store.set('view', view);
  redraw();
  clearTimeout(settle);
  settle = setTimeout(load, delay);
}

// ---------- playback ----------

let timer = 0;
function play(on) {
  playing = on;
  clearTimeout(timer);
  $('play').setAttribute('aria-label', on ? 'Pause' : 'Play');
  $('play').querySelector('path').setAttribute('d', on ? 'M8 5v14M16 5v14' : 'M7 5l12 7-12 7z');
  if (on) tick();
}
function tick() {
  if (!playing) return;
  let i = current;
  do i = (i + 1) % frames.length; while (!frames[i]?.img && i !== current);
  if (frames.length) showFrame(i);
  timer = setTimeout(tick, i === frames.length - 1 ? HOLD_MS : STEP_MS);
}
$('play').onclick = () => { wantPlay = false; if (frames.length) play(!playing); };
// Pause on touch, before the animation can move the slider out from under the finger.
slider.onpointerdown = () => { wantPlay = false; play(false); };
slider.oninput = () => { wantPlay = false; play(false); showFrame(+slider.value); };
$('msg').onclick = () => message('');

// ---------- moving the map ----------

function zoom(factor, px = W / 2, py = H / 2) {
  const mpp = clamp(view.mpp * factor, 150, US.width * 1.3 / Math.min(W, H));
  view.x += (px - W / 2) * (view.mpp - mpp);
  view.y -= (py - H / 2) * (view.mpp - mpp);
  view.mpp = mpp;
}
$('in').onclick = () => { zoom(0.5); viewChanged(); };
$('out').onclick = () => { zoom(2); viewChanged(); };

const touches = new Map();
const pinch = () => {
  const [a, b] = [...touches.values()];
  return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) } : { ...a, d: 0 };
};
const point = (e) => { const r = mapEl.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
mapEl.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button') || touches.size > 1) return;
  mapEl.setPointerCapture(e.pointerId);
  touches.set(e.pointerId, point(e));
  clearTimeout(settle);
});
mapEl.addEventListener('pointermove', (e) => {
  if (!touches.has(e.pointerId)) return;
  const before = pinch();
  touches.set(e.pointerId, point(e));
  const after = pinch();
  view.x -= (after.x - before.x) * view.mpp;
  view.y += (after.y - before.y) * view.mpp;
  if (before.d && after.d) zoom(before.d / after.d, after.x, after.y);
  redraw();
});
for (const type of ['pointerup', 'pointercancel']) {
  mapEl.addEventListener(type, (e) => { if (touches.delete(e.pointerId) && !touches.size) viewChanged(); });
}
mapEl.addEventListener('wheel', (e) => {
  e.preventDefault();
  const p = point(e);
  zoom(Math.exp(clamp(e.deltaY, -60, 60) * 0.006), p.x, p.y);
  viewChanged();
}, { passive: false });

// ---------- location (kept in this browser only) ----------

function locate(recenter) {
  if (!navigator.geolocation) return recenter && message('This browser can’t share your location.');
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    me = { x: mercX(coords.longitude), y: mercY(coords.latitude) };
    store.set('me', me);
    if (recenter) {
      view = { x: me.x, y: me.y, mpp: Math.min(view.mpp, 450000 / Math.min(W, H)) };
      viewChanged(0);
    } else redraw();
  }, () => { if (recenter) message('Couldn’t get your location. Check that location is allowed for this page.'); },
  { maximumAge: 5 * 60e3, timeout: 10e3 });
}
$('me').onclick = () => locate(true);

// ---------- start ----------

function resize() {
  const w = mapEl.clientWidth, h = mapEl.clientHeight;
  if (!w || !h || (w === W && h === H && dpr === devicePixelRatio)) return;
  W = w; H = h; dpr = devicePixelRatio || 1;
  for (const c of [radar, lines]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  const first = !view;
  if (first) {
    const v = store.get('view');
    view = v && [v.x, v.y, v.mpp].every(Number.isFinite) ? v : { x: US.x, y: US.y, mpp: US.width / W };
  }
  draw(); drawLines();
  if (first) load(); else viewChanged();
}
new ResizeObserver(resize).observe(mapEl);
play(false);
resize();

fetch('map.json').then((r) => r.json()).then((j) => { outlines = decodeOutlines(j); redraw(); })
  .catch(() => message('Map outlines didn’t load.'));

navigator.permissions?.query({ name: 'geolocation' })
  .then((p) => { if (p.state === 'granted') locate(false); }).catch(() => {});

setInterval(() => {
  label();
  if (!document.hidden && !touches.size && Date.now() - lastLoad >= REFRESH) load();
}, 10e3);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Date.now() - lastLoad >= REFRESH) load();
});
addEventListener('online', load);
