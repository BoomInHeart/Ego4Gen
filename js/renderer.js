import { NO_POINT } from './scene.js';

// Splats are drawn at least as large as the local sample spacing (times FILL), so surfaces stay closed at any
// distance, but never more than GAP_CAP median gaps, which keeps stretched border samples from turning into blobs.
const FILL = 1.5;
const GAP_CAP = 3;
const MAX_ARROWS = 6000; // per frame, as in the viser viewer
const LINE_WIDTH = 1;

const CAMERA = `
uniform vec3 uOrigin, uRight, uUp, uForward;
uniform vec2 uViewport;
uniform float uFocal, uNear, uFar;

vec4 project(vec3 p, float bias) {
  vec3 d = p - uOrigin;
  float z = dot(d, uForward);
  vec2 xy = vec2(dot(d, uRight), dot(d, uUp)) * 2.0 * uFocal / uViewport;
  float zb = max(z - bias, uNear);
  float depth = (zb * (uFar + uNear) - 2.0 * uFar * uNear) / (uFar - uNear);
  return vec4(xy, depth * z / zb, z);
}`;

const POINT_VS = `#version 300 es
in vec3 aPosition;
in vec4 aColor;
in float aGap;
${CAMERA}
uniform float uSize, uMaxGap, uEdgeCut, uMaxPx;
out vec3 vColor;

void main() {
  vec4 p = project(aPosition, 0.0);
  float edge = aColor.a * 255.0;
  if (edge > uEdgeCut || p.w < uNear) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }
  gl_Position = p;
  float size = max(uSize, ${FILL.toFixed(2)} * min(aGap, uMaxGap));
  gl_PointSize = clamp(size * uFocal / p.w, 1.0, uMaxPx);
  vColor = aColor.rgb;
}`;

const POINT_FS = `#version 300 es
precision mediump float;
in vec3 vColor;
out vec4 color;

void main() {
  vec2 c = gl_PointCoord * 2.0 - 1.0;
  if (dot(c, c) > 1.0) discard;
  color = vec4(vColor, 1.0);
}`;

// Each arrow is an instanced quad, widened in screen space.
const LINE_VS = `#version 300 es
in vec2 aCorner;
in vec3 aStart;
in vec3 aEnd;
in vec4 aColor;
${CAMERA}
uniform float uWidth, uBias;
out vec3 vColor;

void main() {
  vec4 a = project(aStart, uBias);
  vec4 b = project(aEnd, uBias);
  if (a.w < uNear || b.w < uNear) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 sa = a.xy / a.w * uViewport;  // two units per pixel
  vec2 sb = b.xy / b.w * uViewport;
  vec2 dir = length(sb - sa) < 1e-4 ? vec2(1.0, 0.0) : normalize(sb - sa);
  vec2 normal = vec2(-dir.y, dir.x);
  vec4 p = mix(a, b, aCorner.x);
  vec2 s = mix(sa, sb, aCorner.x) + (normal * aCorner.y + dir * (aCorner.x - 0.5)) * 2.0 * uWidth;
  gl_Position = vec4(s / uViewport * p.w, p.z, p.w);
  vColor = aColor.rgb;
}`;

const LINE_FS = `#version 300 es
precision mediump float;
in vec3 vColor;
out vec4 color;
void main() { color = vec4(vColor, 1.0); }`;

function program(gl, vsSource, fsSource) {
  const prog = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vsSource],
    [gl.FRAGMENT_SHADER, fsSource],
  ]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    gl.attachShader(prog, shader);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const uniforms = {};
  const count = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const { name } = gl.getActiveUniform(prog, i);
    uniforms[name] = gl.getUniformLocation(prog, name);
  }
  return { prog, uniforms, attr: (name) => gl.getAttribLocation(prog, name) };
}

// Arrow colour depends on the pixel, like the viser viewer: hsv(0.65 x + 0.35 y, 0.85, 1).
function hue(h) {
  const f = (n) => {
    const k = (n + h * 6) % 6;
    return 1 - 0.85 * Math.min(1, Math.max(0, Math.min(k, 4 - k)));
  };
  return [f(5), f(3), f(1)].map((v) => Math.round(v * 255));
}
const WHEEL = Array.from({ length: 256 }, (_, i) => hue(i / 255));

function spread(items, limit) {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, i) => items[Math.round((i * (items.length - 1)) / (limit - 1))]);
}

export class Renderer {
  constructor(canvas, camera) {
    const gl = canvas.getContext('webgl2', { antialias: true, premultipliedAlpha: true });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    this.canvas = canvas;
    this.camera = camera;
    this.points = program(gl, POINT_VS, POINT_FS);
    this.lines = program(gl, LINE_VS, LINE_FS);
    this.maxPointSize = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1];

    this.pointVao = gl.createVertexArray();
    gl.bindVertexArray(this.pointVao);
    this.positionBuffer = this.vertexBuffer(this.points.attr('aPosition'), 3, gl.FLOAT, false);
    this.colorBuffer = this.vertexBuffer(this.points.attr('aColor'), 4, gl.UNSIGNED_BYTE, true);
    this.gapBuffer = this.vertexBuffer(this.points.attr('aGap'), 1, gl.FLOAT, false);

    // Arrow instances: start xyz, end xyz, rgba = 28 bytes.
    this.lineVao = gl.createVertexArray();
    gl.bindVertexArray(this.lineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, -0.5, 1, -0.5, 0, 0.5, 1, 0.5]), gl.STATIC_DRAW);
    const corner = this.lines.attr('aCorner');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    this.arrowBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.arrowBuffer);
    for (const [name, size, type, norm, offset] of [
      ['aStart', 3, gl.FLOAT, false, 0],
      ['aEnd', 3, gl.FLOAT, false, 12],
      ['aColor', 4, gl.UNSIGNED_BYTE, true, 24],
    ]) {
      const loc = this.lines.attr(name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, type, norm, 28, offset);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);

    this.arrowData = new ArrayBuffer(0);
    this.arrowCache = new Map();
  }

  vertexBuffer(loc, size, type, normalized) {
    const gl = this.gl;
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, type, normalized, 0, 0);
    return buffer;
  }

  upload(frame) {
    if (this.current === frame) return;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, frame.position, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.colorBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, frame.color, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gapBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, frame.gap, gl.DYNAMIC_DRAW);
    this.current = frame;
  }

  // Pixels of `frame` that get an arrow: a fixed grid, moving fast enough, not on an edge.
  arrowPixels(scene, f, opts) {
    const key = `${f}/${opts.edges}/${opts.edgeLimit}/${opts.spacing}/${opts.motionMin}`;
    if (this.arrowCache.has(key)) return this.arrowCache.get(key);
    const { width, height } = scene.meta;
    const frame = scene.frames[f];
    const cut = opts.edges ? opts.edgeLimit * 2 : NO_POINT - 1;
    const s = opts.spacing;
    const start = Math.floor(s / 2);
    const picked = [];
    for (let y = start; y < height; y += s) {
      for (let x = start; x < width; x += s) {
        const i = y * width + x;
        const v = frame.speed[i];
        if (frame.edge[i] <= cut && v > 0 && v >= opts.motionMin) picked.push(i);
      }
    }
    const result = spread(picked, MAX_ARROWS);
    if (this.arrowCache.size > 200) this.arrowCache.clear();
    this.arrowCache.set(key, result);
    return result;
  }

  // Raw scene flow of the last `history` steps: P[t] -> P[t] + F[t] for t < index.
  buildArrows(scene, index, opts) {
    const { width, height } = scene.meta;
    const lists = [];
    let total = 0;
    for (let f = Math.max(0, index - opts.history); f < index; f++) {
      const pixels = this.arrowPixels(scene, f, opts);
      lists.push([scene.frames[f], pixels]);
      total += pixels.length;
    }
    if (this.arrowData.byteLength < total * 28) this.arrowData = new ArrayBuffer(Math.ceil(total * 1.5) * 28);
    const f32 = new Float32Array(this.arrowData);
    const u8 = new Uint8Array(this.arrowData);
    let n = 0;
    for (const [frame, pixels] of lists) {
      const p = frame.position;
      const v = frame.flow;
      for (const i of pixels) {
        const j = i * 3;
        const o = n * 7;
        f32[o] = p[j];
        f32[o + 1] = p[j + 1];
        f32[o + 2] = p[j + 2];
        f32[o + 3] = p[j] + v[j];
        f32[o + 4] = p[j + 1] + v[j + 1];
        f32[o + 5] = p[j + 2] + v[j + 2];
        const x = (i % width) / (width - 1);
        const y = Math.floor(i / width) / (height - 1);
        u8.set(WHEEL[Math.round(255 * ((0.65 * x + 0.35 * y) % 1))], o * 4 + 24);
        u8[o * 4 + 27] = 255;
        n++;
      }
    }
    return n;
  }

  setCamera({ uniforms: u }, width, height) {
    const gl = this.gl;
    const b = this.view;
    gl.uniform3fv(u.uOrigin, b.origin);
    gl.uniform3fv(u.uRight, b.right);
    gl.uniform3fv(u.uUp, b.up);
    gl.uniform3fv(u.uForward, b.forward);
    gl.uniform2f(u.uViewport, width, height);
    gl.uniform1f(u.uFocal, this.focal);
    gl.uniform1f(u.uNear, this.near);
    gl.uniform1f(u.uFar, this.far);
  }

  draw(scene, index, opts) {
    const frame = scene.frames[index];
    if (!frame) return;
    if (this.scene !== scene) {
      this.scene = scene;
      this.current = null;
      this.arrowCache.clear();
    }
    const gl = this.gl;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.view = this.camera.basis();
    this.focal = this.camera.focal(width, height);
    this.near = Math.max(0.005, this.camera.distance * 0.004);
    this.far = this.camera.distance * 40 + 20;

    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);

    this.upload(frame);
    const pts = this.points;
    gl.useProgram(pts.prog);
    this.setCamera(pts, width, height);
    gl.uniform1f(pts.uniforms.uSize, opts.pointSize);
    gl.uniform1f(pts.uniforms.uMaxGap, scene.meta.medianGap * GAP_CAP);
    gl.uniform1f(pts.uniforms.uEdgeCut, opts.edges ? opts.edgeLimit * 2 : NO_POINT - 1);
    gl.uniform1f(pts.uniforms.uMaxPx, Math.min(this.maxPointSize, 12 * ratio));
    gl.bindVertexArray(this.pointVao);
    gl.drawArrays(gl.POINTS, 0, frame.edge.length);

    const arrows = opts.mode === 'arrows' ? this.buildArrows(scene, index, opts) : 0;
    if (arrows) {
      const ln = this.lines;
      gl.useProgram(ln.prog);
      this.setCamera(ln, width, height);
      gl.uniform1f(ln.uniforms.uWidth, LINE_WIDTH * ratio);
      gl.uniform1f(ln.uniforms.uBias, scene.meta.medianGap * 3);
      gl.bindVertexArray(this.lineVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.arrowBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(this.arrowData, 0, arrows * 28), gl.STREAM_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, arrows);
    }
    gl.bindVertexArray(null);
  }
}
