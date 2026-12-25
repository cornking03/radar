// One hour of NOAA radar on a canvas. No dependencies, no server, no accounts.
// Coordinates are Web Mercator metres; view.mpp is Mercator metres per CSS pixel.
import { hideFaint } from './faint.js';

const GEO = 'https://opengeo.ncep.noaa.gov/geoserver';
// Two kinds of source: the national mosaic, and one radar station's own finer picture when zoomed in.
// detail = metres per image pixel worth asking for; stale = how old the newest frame may get.
const NATIONAL = { id: 'US', layer: 'conus_bref_qcd', wms: `${GEO}/conus/conus_bref_qcd/ows?service=WMS`,
  detail: 1000, stale: 15 * 60e3 };
const station = ([id, name, lon, lat]) => ({ id, name, x: mercX(lon), y: mercY(lat),
  layer: `${id.toLowerCase()}_sr_bref`, detail: 200, stale: 20 * 60e3,
  wms: `${GEO}/${id.toLowerCase()}/${id.toLowerCase()}_sr_bref/ows?service=WMS` });
const STATION_IN = 100e3;     // switch to a station when the screen is narrower than this (metres)
const STATION_OUT = 120e3;    // and back to national when wider than this
const STATION_RANGE = 150e3;  // beyond this a station's beam is too wide and too high to help
const DOWN_FOR = 5 * 60e3;    // wait this long before retrying a station that isn't reporting
const HOUR = 3600e3;
const BUCKET = 4 * 60e3;      // NOAA publishes every ~2 min; one frame per 4 min is plenty
const REFRESH = 2 * 60e3;
const STALL = 15e3;          // give up on a download after this long with no data at all
const FAST = 500;            // KB/s; above this, all images can download at once
const STEP_MS = 160;          // animation speed
const HOLD_MS = 1200;         // pause on the newest frame
const MAX_DPR = 2;           // sharper than this only makes downloads bigger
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
let frames = [];              // oldest first: { t, time, blob, img, box }
let quick = null;             // newest image, shown before the time list is known
let stations = [];
let shown = null;             // the source the frames came from
const down = new Map();       // station id -> when it last failed
let current = 0;
let playing = false;
let wantPlay = !matchMedia('(prefers-reduced-motion: reduce)').matches;
let job = null;               // AbortController for the load in progress
let lastLoad = 0;
let loading = false;
let showFaint = store.get('faint') === true;

// ---------- drawing ----------

function draw() {
  const f = [frames[current], frames.at(-1), quick].find((c) => c?.img);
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
  $('when').classList.toggle('old', Date.now() - frames.at(-1).t > shown.stale);
  slider.setAttribute('aria-valuetext', text);
}

function message(text) {
  $('msg').textContent = text || '';
  $('msg').hidden = !text;
}

// ---------- loading ----------

// Connection speed, judged only from downloads big enough to time that had the line mostly to
// themselves. Waiting for NOAA to start answering doesn't count.
const net = { fast: false, active: 0, seen: null, found: null };
net.seen = new Promise((resolve) => { net.found = resolve; });
function judge(bytes, ms) {
  if (bytes < 30e3 || net.active > 2) return;
  const fast = bytes / Math.max(ms, 1) > FAST;
  if (fast) net.found();
  else if (net.fast) net.seen = new Promise((resolve) => { net.found = resolve; });
  net.fast = fast;
}

// Downloads a file. A slow download is fine; one that stops sending is not.
async function get(url, signal) {
  const stalled = new AbortController();
  let timer, first = 0;
  net.active++;
  const beat = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(), STALL); };
  beat();
  try {
    const res = await fetch(url, { signal: AbortSignal.any([signal, stalled.signal]) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parts = [], reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const blob = new Blob(parts, { type: res.headers.get('content-type') ?? '' });
        judge(blob.size, performance.now() - first);
        return blob;
      }
      first ||= performance.now();
      parts.push(value);
      beat();
    }
  } finally { clearTimeout(timer); net.active--; }
}

async function frameTimes(src, signal) {
  const xml = await (await get(`${src.wms}&version=1.3.0&request=GetCapabilities`, signal)).text();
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

// Ground metres per Mercator metre at the middle of the view.
const shrink = () => 1 / Math.cosh(view.y / R);

// Picks what to load for this view. note explains why a zoomed-in view is still national.
function pickSource() {
  const wide = Math.min(W, H) * view.mpp * shrink();
  if (!stations.length || wide > (shown && shown !== NATIONAL ? STATION_OUT : STATION_IN)) return { src: NATIONAL, note: '' };
  let src = null, best = Infinity;
  for (const s of stations) {
    const d = Math.hypot(s.x - view.x, s.y - view.y) * shrink();
    if (d < best) { best = d; src = s; }
  }
  if (best > STATION_RANGE) return { src: NATIONAL, note: 'National view · no station close enough' };
  if (Date.now() - (down.get(src.id) ?? 0) < DOWN_FOR) return { src: NATIONAL, note: downNote(src) };
  return { src, note: `${src.name} (${src.id})` };
}
const downNote = (src) => `National view · ${src.name} (${src.id}) isn’t reporting`;

function setNote(text) {
  $('src').textContent = text;
  $('src').hidden = !text;
}

function request(src, detail = src.detail) {
  const w = W * MARGIN, h = H * MARGIN;
  const k = Math.min(dpr, MAX_DPR, view.mpp * shrink() / detail, 1600 / Math.max(w, h));
  const width = Math.max(64, Math.round(w * k)), height = Math.max(64, Math.round(h * k));
  const hw = (w / 2) * view.mpp, hh = (h / 2) * view.mpp;
  const box = [view.x - hw, view.y - hh, view.x + hw, view.y + hh].map(Math.round);
  const url = `${src.wms}&version=1.1.1&request=GetMap&layers=${src.layer}&styles=&srs=EPSG:3857`
    + `&format=image/png8&transparent=true&width=${width}&height=${height}&bbox=${box}`;
  return { url, box };
}

// Returns { blob, img }. The blob is kept so the Faint button can redraw without downloading again.
async function image(url, signal) {
  for (let attempt = 0; ; attempt++) {
    try {
      const blob = await get(url, signal);
      if (!blob.type.startsWith('image/')) throw new Error('not an image'); // WMS errors are XML with HTTP 200
      return { blob, img: await decode(blob) };
    } catch (e) {
      if (signal.aborted || attempt) throw e;
    }
  }
}

async function decode(blob) {
  for (;;) {
    const faint = showFaint;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const img = await createImageBitmap(new Blob([faint ? bytes : hideFaint(bytes)], { type: 'image/png' }));
    if (faint === showFaint) return img;
    img.close(); // the button was pressed meanwhile
  }
}

async function setFaint(on) {
  showFaint = on;
  store.set('faint', on);
  $('faint').setAttribute('aria-pressed', on);
  await Promise.all([...frames, quick].map(async (f) => {
    if (!f?.blob) return;
    const { blob } = f, img = await decode(blob);
    if (f.blob !== blob || showFaint !== on) return img.close();
    f.img.close();
    f.img = img;
  }));
  draw();
}
$('faint').onclick = () => setFaint(!showFaint);
$('faint').setAttribute('aria-pressed', showFaint);

const progress = (p) => { $('bar').firstElementChild.style.width = p >= 1 ? 0 : `${p * 100}%`; };

async function load() {
  job?.abort();
  const { signal } = job = new AbortController();
  lastLoad = Date.now();
  loading = true;
  progress(0.05);

  // Paint a small, rough national image first, without waiting for the list of times.
  if (!frames.length) {
    const { url, box } = request(NATIONAL, NATIONAL.detail * 2.5);
    image(url, signal).then((got) => {
      if (signal.aborted) return got.img.close();
      quick = { ...got, box };
      draw();
    }).catch(() => {});
  }

  const { src, note } = pickSource();
  try {
    if (src === NATIONAL) await loadFrames(NATIONAL, note, signal);
    else {
      try { await loadFrames(src, note, signal); } catch {
        if (signal.aborted) return;
        if (navigator.onLine) down.set(src.id, Date.now());
        await loadFrames(NATIONAL, navigator.onLine ? downNote(src) : '', signal);
      }
    }
  } catch {
    if (signal.aborted) return;
    message(navigator.onLine ? 'NOAA radar isn’t responding. Trying again in 2 minutes.' : 'You’re offline.');
    if (!frames.length) $('when').firstElementChild.textContent = 'No radar';
  }
  if (signal.aborted) return;
  loading = false;
  lastLoad = Date.now();
  progress(1);
}

// Loads an hour from one source. When the source changes, the old picture stays up until the new
// source's newest image has arrived. Throws if a station has nothing recent to show.
async function loadFrames(src, note, signal) {
  const { url, box } = request(src);
  const sameBox = (f) => f.img && String(f.box) === String(box);
  const next = await frameTimes(src, signal);
  if (signal.aborted) return;
  const isStation = src !== NATIONAL;
  if (isStation && Date.now() - next.at(-1).t > src.stale) throw new Error('station is stale');

  const old = new Map(src === shown ? frames.map((f) => [f.t, f]) : []);
  const list = next.map((f) => old.get(f.t) ?? f);
  const install = () => {
    const wasNewest = current >= frames.length - 1, t = frames[current]?.t;
    for (const f of frames) if (!list.includes(f)) f.img?.close();
    frames = list;
    shown = src;
    setNote(note);
    slider.max = frames.length - 1;
    const near = frames.reduce((a, f, i) => (Math.abs(f.t - t) < Math.abs(frames[a].t - t) ? i : a), 0);
    showFrame(wasNewest ? frames.length - 1 : near);
  };

  // Newest first, on its own until the connection proves fast. Then every other frame, so a rough
  // loop can start halfway through, then the ones in between.
  const need = list.filter((f) => !sameBox(f)).reverse();
  const rest = need.slice(1);
  const queue = [...rest.filter((_, i) => i % 2), ...rest.filter((_, i) => i % 2 === 0)];
  let done = 0, failed = 0;
  const fill = async (f) => {
    try {
      const got = await image(`${url}&time=${f.time}`, signal);
      if (signal.aborted) return got.img.close();
      f.img?.close();
      Object.assign(f, got, { box });
      if (f === frames[current] || f === frames.at(-1)) { draw(); label(); }
    } catch { failed++; }
    if (!signal.aborted) progress(++done / need.length);
  };
  if (src === shown) install();
  const autoplay = () => {
    if (!wantPlay || src !== shown || frames.filter((f) => f.img).length < 2) return;
    wantPlay = false;
    play(true);
  };
  const lane = async () => {
    while (queue.length && !signal.aborted) {
      await fill(queue.shift());
      if (!signal.aborted && done > need.length / 2) autoplay();
    }
  };
  const newest = need.length ? fill(need[0]) : null;
  const others = Promise.race([newest, net.seen])
    .then(() => Promise.all(Array.from({ length: net.fast ? 16 : 3 }, lane)));
  await newest;
  if (signal.aborted) return;
  if (src !== shown) {
    if (isStation && !list.at(-1).img) { queue.length = 0; throw new Error('station image failed'); }
    install();
  }
  await others;
  if (signal.aborted) return;

  message(failed === 0 ? '' : failed === need.length ? 'NOAA radar isn’t responding. Trying again in 2 minutes.'
    : !sameBox(frames.at(-1)) ? 'The newest radar image didn’t load.' : '');
  if (Date.now() - frames.at(-1).t > src.stale) message('NOAA’s newest radar image is old. Conditions may have changed.');
  autoplay();
  wantPlay = false;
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

// Without the station list the app still works, on the national view only.
fetch('stations.json').then((r) => r.json()).then((j) => {
  stations = j.map(station);
  const { src, note } = pickSource();
  if (src !== NATIONAL || note) load();
}).catch(() => {});

navigator.permissions?.query({ name: 'geolocation' })
  .then((p) => { if (p.state === 'granted') locate(false); }).catch(() => {});

setInterval(() => {
  label();
  if (!document.hidden && !loading && !touches.size && Date.now() - lastLoad >= REFRESH) load();
}, 10e3);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !loading && Date.now() - lastLoad >= REFRESH) load();
});
addEventListener('online', load);
