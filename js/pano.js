// 360 video player: equirect video on an inverted sphere, drag to look, HUD synced to the flight track.
// URL: ?w=birch|garden (video videos/<w>_360.mp4 + videos/<w>_hud.json), &lang=zh|en, ?img=<equirect still> for
//      checks, &yaw0=<deg> to shift which image column counts as "forward".
import * as THREE from 'three';

const Q = new URLSearchParams(location.search);
const W = ['birch', 'garden'].includes(Q.get('w')) ? Q.get('w') : 'birch';
const IMG = Q.get('img');
const YAW0 = parseFloat(Q.get('yaw0') || '0');
const LON_FWD = 180 + YAW0;          // image centre (u = 0.5) sits at -X on the inverted sphere

const el = document.getElementById('view');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
el.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 100);
const geo = new THREE.SphereGeometry(50, 96, 64);
geo.scale(-1, 1, 1);
const mat = new THREE.MeshBasicMaterial({ color: 0x222222 });
scene.add(new THREE.Mesh(geo, mat));

let video = null;
function useTexture(tex) {
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  mat.map = tex;
  mat.color.set(0xffffff);
  mat.needsUpdate = true;
}
if (IMG) {
  new THREE.TextureLoader().load(IMG, useTexture);
  document.querySelector('.bar').style.display = 'none';
} else {
  video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.loop = true;
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('webkit-playsinline', '');
  useTexture(new THREE.VideoTexture(video));
  attachSource(video, `videos/${W}`).catch((e) => { document.getElementById('wait').textContent = e.message || String(e); });
}

// ------------------------------------------------------------------ segmented source
// The take is cut into 4 s fMP4 segments (init.mp4 + seg_*.m4s, each far below GitHub's 100 MB file limit).
// Safari (and Chrome since ~v14x) plays the HLS playlist natively. Elsewhere the segments go through Media Source Extensions with a sliding
// window: Chrome caps a video SourceBuffer near 150 MB and a 4K 360 take is ~300 MB, so only ~24 s ahead and ~8 s
// behind the playhead are kept. Seeking and looping need no special case: the pump always fills from the
// playhead's buffered end.
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function attachSource(v, base) {
  const head = await fetch(`${base}/segments.json`, { method: 'HEAD' }).catch(() => null);
  if (!head || !head.ok) {
    throw new Error(Q.get('lang') === 'zh' ? '这段 360 视频还没上线。' : 'This 360 video is not online yet.');
  }
  if (Q.has('debug')) window.v360 = { video: v };            // checks only (&mse forces the MSE path)
  if (v.canPlayType('application/vnd.apple.mpegurl') && !Q.has('mse')) { v.src = `${base}/index.m3u8`; return; }
  if (!window.MediaSource) throw new Error('This browser cannot play segmented video.');
  const man = await (await fetch(`${base}/segments.json`)).json();
  const starts = [];
  let acc = 0;
  for (const d of man.durations) { starts.push(acc); acc += d; }
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  ms.duration = man.duration;
  const sb = ms.addSourceBuffer(man.mime);
  if (Q.has('debug')) window.v360.sb = sb;
  const idle = () => (sb.updating ? new Promise((r) => sb.addEventListener('updateend', r, { once: true })) : null);
  const op = async (f) => { await idle(); f(); await idle(); };
  const init = await (await fetch(`${base}/${man.init}`)).arrayBuffer();
  await op(() => sb.appendBuffer(init));
  const AHEAD = 24, BEHIND = 8, GAP = 0.25;
  // end of the buffered run that contains t (runs closer than GAP count as one), t itself if t is not buffered
  const runEnd = (t) => {
    const b = sb.buffered;
    let e = t;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= e + GAP && b.end(i) > e) e = b.end(i);
    return e;
  };
  const segAt = (t) => { let i = 0; while (i + 1 < starts.length && starts[i + 1] <= t + 0.05) i++; return i; };
  for (;;) {
   try {
    const t = v.currentTime;
    const b = sb.buffered;
    if (b.length && b.start(0) < t - BEHIND - 1) await op(() => sb.remove(0, t - BEHIND));
    if (b.length && b.end(b.length - 1) > t + AHEAD + 8 && runEnd(t) < b.end(b.length - 1)) {
      await op(() => sb.remove(runEnd(t) + 0.1, ms.duration));  // stale data ahead after a backward seek
    }
    const e = runEnd(t);
    if (e >= man.duration - 0.05) {                               // tail buffered: wait for the loop / a seek
      if (ms.readyState === 'open') { await idle(); ms.endOfStream(); }
      await sleep(300);
      continue;
    }
    if (e - t >= AHEAD) { await sleep(300); continue; }
    const i = segAt(e);
    let buf;
    try {
      buf = await (await fetch(`${base}/${man.segments[i]}`)).arrayBuffer();
    } catch (_) { await sleep(2000); continue; }
    try {
      await op(() => sb.appendBuffer(buf));
    } catch (err) {                                               // QuotaExceededError: drop more behind, retry
      if (sb.buffered.length && v.currentTime > 1.5) await op(() => sb.remove(0, v.currentTime - 1));
      await sleep(1000);
    }
   } catch (_) { await sleep(500); }                             // a remove raced a seek: try again
  }
}

// ------------------------------------------------------------------ look controls
let lon = LON_FWD, lat = 0, fov = 75;
let drag = null;
el.addEventListener('pointerdown', (e) => {
  drag = { x: e.clientX, y: e.clientY, lon, lat };
  el.setPointerCapture(e.pointerId);
  el.classList.add('drag');
  hideHint();
});
el.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const k = fov / el.clientHeight;          // degrees per pixel, so the image follows the finger
  lon = drag.lon - (e.clientX - drag.x) * k;
  lat = Math.max(-85, Math.min(85, drag.lat + (e.clientY - drag.y) * k));
});
const endDrag = () => { drag = null; el.classList.remove('drag'); };
el.addEventListener('pointerup', endDrag);
el.addEventListener('pointercancel', endDrag);
el.addEventListener('wheel', (e) => {
  e.preventDefault();
  fov = Math.max(35, Math.min(100, fov + e.deltaY * 0.03));
  hideHint();
}, { passive: false });

const hint = document.getElementById('hint');
if (matchMedia('(pointer: coarse)').matches) {      // phones: no scroll wheel, so drop that half of the hint
  hint.dataset.zh = '拖动画面看四周';
  hint.dataset.en = 'Drag to look around';
  hint.textContent = hint.dataset.zh;
}
let hintGone = false;
function hideHint() { if (!hintGone) { hintGone = true; hint.style.opacity = 0; } }
setTimeout(hideHint, 6000);

// ------------------------------------------------------------------ player bar
const playBtn = document.getElementById('play');
const seek = document.getElementById('seek');
const timeEl = document.getElementById('time');
let lang = Q.get('lang') === 'zh' ? 'zh' : 'en';
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function setPlayLabel() {
  if (!video) return;
  playBtn.textContent = video.paused ? (lang === 'zh' ? '播放' : 'Play') : (lang === 'zh' ? '暂停' : 'Pause');
}
playBtn.addEventListener('click', () => {
  if (!video) return;
  if (video.paused) video.play(); else video.pause();
  hideHint();
});
if (video) {
  video.addEventListener('play', setPlayLabel);
  video.addEventListener('pause', setPlayLabel);
  video.addEventListener('canplay', () => { video.play().catch(() => {}); }, { once: true });
  const waitEl = document.getElementById('wait');
  video.addEventListener('playing', () => { waitEl.style.display = 'none'; });
  video.addEventListener('waiting', () => { waitEl.style.display = ''; });
}
seek.addEventListener('input', () => {
  if (video && video.duration) video.currentTime = seek.value / 1000 * video.duration;
});
document.getElementById('front').addEventListener('click', () => { lon = LON_FWD; lat = 0; fov = 75; });

// ------------------------------------------------------------------ HUD from the flight track
const hud = document.getElementById('hud');
let H = null;
fetch(`videos/${W}_hud.json`).then((r) => (r.ok ? r.json() : null)).then((j) => {
  H = j;
  // optional per-video title / subtitle ({zh, en} each) in the HUD file; the page's own text is the plant video's
  if (H && H.title) {
    const h1 = document.querySelector('.title h1');
    h1.dataset.zh = H.title.zh; h1.dataset.en = H.title.en; h1.textContent = H.title[lang];
    document.title = H.title[lang];
  }
  if (H && H.subtitle) {
    const sub = document.querySelector('.title p');
    sub.dataset.zh = H.subtitle.zh; sub.dataset.en = H.subtitle.en; sub.textContent = H.subtitle[lang];
  }
}).catch(() => {});
function updateHud() {
  if (!H || !video) { hud.style.display = 'none'; return; }
  hud.style.display = '';
  const i = Math.max(0, Math.min(H.f.length - 1, Math.floor(video.currentTime * H.fps)));
  const [reg, speed, clear, goal] = H.f[i];
  const r = H.regions[reg] || { zh: '', en: '' };
  hud.innerHTML = lang === 'zh'
    ? `<b>${r.zh}</b><br>速度 ${speed.toFixed(2)} m/s<br>离障碍 ${clear.toFixed(2)} m<br>离终点 ${goal.toFixed(1)} m`
    : `<b>${r.en}</b><br>speed ${speed.toFixed(2)} m/s<br>clearance ${clear.toFixed(2)} m<br>to goal ${goal.toFixed(1)} m`;
}

// ------------------------------------------------------------------ scene switch
// one page for both flights: a button per scene that is online (its segments.json answers), shown once two are
const SCENES = [{ w: 'birch', zh: '白桦密林', en: 'Birch forest' }, { w: 'garden', zh: '韩式庭院', en: 'Korean garden' }];
Promise.all(SCENES.map((sc) => fetch(`videos/${sc.w}/segments.json`, { method: 'HEAD' })
  .then((r) => r.ok).catch(() => false))).then((ok) => {
  const live = SCENES.filter((_, i) => ok[i]);
  if (live.length < 2) return;
  const nav = document.getElementById('scenes');
  live.forEach((sc) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.zh = sc.zh;
    b.dataset.en = sc.en;
    b.textContent = sc[lang];
    b.classList.toggle('on', sc.w === W);
    b.addEventListener('click', () => {
      if (sc.w === W) return;
      const q = new URLSearchParams(location.search);
      q.set('w', sc.w);
      q.set('lang', lang);
      location.search = q.toString();
    });
    nav.appendChild(b);
  });
});

// ------------------------------------------------------------------ language
function setLang(l) {
  lang = l;
  document.documentElement.lang = lang;
  document.querySelectorAll('.lang button').forEach((x) => x.classList.toggle('on', x.dataset.l === lang));
  document.querySelectorAll('[data-zh]').forEach((n) => { n.textContent = n.dataset[lang]; });
  setPlayLabel();
}
document.querySelectorAll('.lang button').forEach((b) => b.addEventListener('click', () => setLang(b.dataset.l)));
setLang(lang);

// ------------------------------------------------------------------ loop
function resize() {
  const w = el.clientWidth, h = el.clientHeight;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();
const tgt = new THREE.Vector3();
renderer.setAnimationLoop(() => {
  const la = THREE.MathUtils.degToRad(lat), lo = THREE.MathUtils.degToRad(lon);
  tgt.set(Math.cos(la) * Math.cos(lo), Math.sin(la), Math.cos(la) * Math.sin(lo));
  camera.lookAt(tgt);
  if (camera.fov !== fov) { camera.fov = fov; camera.updateProjectionMatrix(); }
  if (video && video.duration) {
    if (!drag) seek.value = Math.round(video.currentTime / video.duration * 1000);
    timeEl.textContent = `${fmt(video.currentTime)} / ${fmt(video.duration)}`;
  }
  updateHud();
  renderer.render(scene, camera);
});
