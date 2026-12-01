import { OrbitCamera } from './camera.js';
import { Renderer } from './renderer.js';
import { Scene } from './scene.js';

const $ = (id) => document.getElementById(id);
const examples = window.SITE.examples;
const viewer = $('viewer');
const canvas = $('scene-canvas');
const video = $('rgb-video');
const timeline = $('timeline');
const playButton = $('play');

const opts = {
  mode: 'arrows',
  edges: true,
  edgeLimit: 6,
  pointSize: 0.003,
  motionMin: 0.5,
  spacing: 2,
  history: 5,
  roll: 0,
};

// slider id -> [option, label]
const sliders = {
  'edge-limit': ['edgeLimit', (v) => `${v}×`],
  'point-size': ['pointSize', (v) => String(v)],
  'motion-min': ['motionMin', (v) => `${v} px/frame`],
  spacing: ['spacing', (v) => `${v} px`],
  history: ['history', (v) => `${v} frames`],
  roll: ['roll', (v) => `${v}°`],
};

const camera = new OrbitCamera(requestDraw);
camera.bind(canvas);
let renderer = null;
try {
  renderer = new Renderer(canvas, camera);
} catch (err) {
  console.error(err);
}

let scene = null;
let frame = 0;
let ready = false; // the current frame (and its arrow history) is decoded
let visible = false;
let started = false;
let active = 0;
let loading = null; // AbortController of the example being opened
let token = 0; // guards against out-of-order frame loads
let drawId = 0;
let clockId = 0;
let seeking = false; // a seek started by the timeline, which the video must not override
let videoUrl = null;

function setStatus(text, busy = false) {
  $('status-text').textContent = text;
  $('status').classList.toggle('busy', busy);
  $('status').hidden = !text;
}

function requestDraw() {
  if (drawId || !ready || !visible || !renderer) return;
  drawId = requestAnimationFrame(() => {
    drawId = 0;
    if (ready && visible) renderer.draw(scene, frame, opts);
  });
}
new ResizeObserver(requestDraw).observe($('canvas-wrap'));

function readControls() {
  for (const [id, [key, label]] of Object.entries(sliders)) {
    opts[key] = Number($(id).value);
    document.querySelector(`output[for="${id}"]`).textContent = label(opts[key]);
  }
  opts.edges = $('edges').checked;
  camera.setRoll((opts.roll * Math.PI) / 180);
  $('edge-limit').disabled = !opts.edges;
  $('motion-controls').hidden = opts.mode !== 'arrows';
}

async function showFrame(index) {
  if (!scene) return;
  frame = index;
  const count = scene.meta.frames;
  timeline.value = frame;
  $('frame-counter').value = `${String(frame + 1).padStart(2, '0')} / ${count}`;

  const first = opts.mode === 'arrows' ? Math.max(0, frame - opts.history) : frame;
  const current = scene;
  const id = ++token;
  if (!current.has(first, frame)) {
    ready = false;
    setStatus('Loading…', true);
  }
  try {
    await current.load(first, frame);
  } catch (err) {
    if (id !== token || err.name === 'AbortError') return;
    console.error(err);
    stop();
    setStatus('Could not load this example.');
    $('retry').hidden = false;
    return;
  }
  if (id !== token || current !== scene) return;
  if (!current.framed) {
    camera.reset(current.meta.camera);
    camera.fit(current.frames[frame]);
    current.framed = true;
  }
  ready = true;
  setStatus('');
  timeline.disabled = false;
  playButton.disabled = false;
  requestDraw();
  // Fetch the next chunk ahead of playback.
  const next = Math.floor(frame / current.meta.chunkSize) + 1;
  if (next < current.meta.chunks.length) current.loadChunk(next).catch(() => {});
}

// Playback is driven by the RGB video so that both stay in sync.
function frameAt(time) {
  return Math.min(scene.meta.frames - 1, Math.max(0, Math.floor(time * scene.meta.fps + 1e-4)));
}

function follow(time) {
  if (!scene || video.seeking || seeking) return;
  const index = frameAt(time);
  if (index !== frame) showFrame(index);
}

function tick() {
  if (video.paused) return;
  if ('requestVideoFrameCallback' in video) {
    clockId = video.requestVideoFrameCallback((_, info) => {
      follow(info.mediaTime);
      tick();
    });
  } else {
    clockId = requestAnimationFrame(() => {
      follow(video.currentTime);
      tick();
    });
  }
}

function stopClock() {
  if (!clockId) return;
  if ('cancelVideoFrameCallback' in video) video.cancelVideoFrameCallback(clockId);
  else cancelAnimationFrame(clockId);
  clockId = 0;
}

function stop() {
  video.pause();
  stopClock();
}

function seek(index) {
  const time = (index + 0.5) / scene.meta.fps;
  seeking = true;
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) video.currentTime = time;
  else video.addEventListener('loadedmetadata', () => (video.currentTime = time), { once: true });
}

video.addEventListener('play', () => {
  stopClock();
  playButton.classList.add('playing');
  playButton.setAttribute('aria-label', 'Pause');
  tick();
});
video.addEventListener('pause', () => {
  stopClock();
  playButton.classList.remove('playing');
  playButton.setAttribute('aria-label', 'Play');
});
video.addEventListener('seeked', () => {
  seeking = false;
});
video.addEventListener('click', () => playButton.click());

playButton.addEventListener('click', () => {
  if (video.paused) video.play().catch((err) => console.error(err));
  else stop();
});
$('speed').addEventListener('change', (e) => (video.playbackRate = Number(e.target.value)));
timeline.addEventListener('input', () => {
  stop();
  showFrame(Number(timeline.value));
  seek(frame);
});

$('controls').addEventListener('input', () => {
  readControls();
  showFrame(frame);
});

const modeButtons = [...document.querySelectorAll('#mode-switch button')];
function setMode(mode) {
  opts.mode = mode;
  for (const b of modeButtons) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  readControls();
  showFrame(frame);
}
for (const b of modeButtons) b.addEventListener('click', () => setMode(b.dataset.mode));

$('reset-view').addEventListener('click', () => {
  if (!scene) return;
  camera.reset(scene.meta.camera);
  if (scene.frames[frame]) camera.fit(scene.frames[frame]);
});

const fullscreen = $('fullscreen');
fullscreen.hidden = !viewer.requestFullscreen && !viewer.webkitRequestFullscreen;
fullscreen.addEventListener('click', () => {
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  } else {
    (viewer.requestFullscreen || viewer.webkitRequestFullscreen).call(viewer);
  }
});
for (const type of ['fullscreenchange', 'webkitfullscreenchange']) {
  document.addEventListener(type, () => {
    viewer.classList.toggle('fullscreen', (document.fullscreenElement || document.webkitFullscreenElement) === viewer);
    requestDraw();
  });
}

async function open(index) {
  if (!renderer) {
    setStatus('Your browser does not support WebGL2.');
    return;
  }
  active = index;
  for (const [i, tab] of tabs.entries()) tab.setAttribute('aria-selected', String(i === index));
  loading?.abort();
  loading = new AbortController();
  const { signal } = loading;
  stop();
  token++;
  scene = null;
  ready = false;
  timeline.disabled = true;
  playButton.disabled = true;
  $('retry').hidden = true;
  setStatus('Loading…', true);

  const example = examples[index];
  $('scene-title').textContent = example.title;
  try {
    const opened = await Scene.open(new URL(`${example.path}/scene.json`, document.baseURI).href, signal);
    if (signal.aborted) return;
    scene = opened;
  } catch (err) {
    if (signal.aborted) return;
    console.error(err);
    setStatus('Could not load this example.');
    $('retry').hidden = false;
    return;
  }
  const { meta } = scene;
  // The clips are small; loading them whole makes seeking work on servers without range requests.
  try {
    const blob = await (await fetch(scene.asset(meta.rgb), { signal })).blob();
    if (signal.aborted) return;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    videoUrl = URL.createObjectURL(blob);
    video.src = videoUrl;
  } catch (err) {
    if (signal.aborted) return;
    video.src = scene.asset(meta.rgb);
  }
  video.playbackRate = Number($('speed').value);
  $('prompt').textContent = `“${meta.prompt}”`;
  $('sample-spec').textContent = `${meta.frames} frames · ${meta.fps} fps · ${(meta.frames / meta.fps).toFixed(1)} s`;
  $('roll').value = 0;
  timeline.max = meta.frames - 1;
  $('history').max = meta.frames - 1;
  readControls();
  await showFrame(0);
  seek(0);
}

const tabs = examples.map((example, i) => {
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.setAttribute('role', 'tab');
  tab.textContent = example.title;
  tab.addEventListener('click', () => {
    if (i !== active || !scene) open(i);
  });
  $('example-tabs').append(tab);
  return tab;
});
$('example-tabs').hidden = examples.length < 2;
$('retry').addEventListener('click', () => open(active));

// Load lazily, once the viewer is close to the viewport.
new IntersectionObserver(
  ([entry]) => {
    visible = entry.isIntersecting;
    if (visible && !started) {
      started = true;
      open(0);
    } else if (visible) {
      requestDraw();
    } else {
      stop();
    }
  },
  { rootMargin: '200px 0px' },
).observe(viewer);
