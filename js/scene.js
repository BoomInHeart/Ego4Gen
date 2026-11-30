// Loads a scene packed by tools/pack.py. Each chunk holds a few frames; a frame is a sequence of byte planes,
// each `width * height` long, row-delta coded:
//   x, y, z (uint16, low byte plane then high byte plane), r, g, b, edge code (255 = no point),
//   flow x, y, z (int16 in the same two-plane form, -32768 = no flow).
export const NO_POINT = 255;
const NO_FLOW = -32768;
const PLANES = 16;

async function fetchBytes(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const data = await res.arrayBuffer();
  const head = new Uint8Array(data, 0, 2);
  if (head[0] !== 0x1f || head[1] !== 0x8b) return data; // already decompressed by the server
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

// Undo the row-delta coding of a 16-bit value split into two byte planes.
function readWords(bytes, plane, width, height, out) {
  const n = width * height;
  const lo = plane * n;
  const hi = lo + n;
  for (let y = 0; y < height; y++) {
    let v = 0;
    for (let i = y * width, end = i + width; i < end; i++) {
      v = (v + (bytes[lo + i] | (bytes[hi + i] << 8))) & 0xffff;
      out[i] = v;
    }
  }
}

function decodeFrame(buffer, offset, meta) {
  const { width, height } = meta;
  const n = width * height;
  const bytes = new Uint8Array(buffer, offset, n * PLANES);
  const words = new Uint16Array(n);

  const position = new Float32Array(n * 3);
  const step = meta.box.span / 65534;
  for (let axis = 0; axis < 3; axis++) {
    readWords(bytes, axis * 2, width, height, words);
    const base = meta.box.min[axis];
    for (let i = 0; i < n; i++) position[i * 3 + axis] = base + words[i] * step;
  }

  const color = new Uint8Array(n * 4); // rgb + edge code, uploaded as one attribute
  for (let c = 0; c < 3; c++) {
    const plane = (6 + c) * n;
    for (let y = 0; y < height; y++) {
      let v = 0;
      for (let i = y * width, end = i + width; i < end; i++) {
        v = (v + bytes[plane + i]) & 0xff;
        color[i * 4 + c] = v;
      }
    }
  }
  const edge = bytes.subarray(9 * n, 10 * n);
  for (let i = 0; i < n; i++) color[i * 4 + 3] = edge[i];

  const flow = new Float32Array(n * 3);
  const flowStep = meta.flowScale / 32767;
  for (let axis = 0; axis < 3; axis++) {
    readWords(bytes, 10 + axis * 2, width, height, words);
    const signed = new Int16Array(words.buffer);
    for (let i = 0; i < n; i++) flow[i * 3 + axis] = signed[i] === NO_FLOW ? NaN : signed[i] * flowStep;
  }

  // Per point: the distance to its neighbours. `gap` (second smallest) sizes the splats; `speed` divides the
  // flow by the median distance, i.e. motion in pixels per frame as in the viser viewer.
  const gap = new Float32Array(n);
  const speed = new Float32Array(n);
  const d = [0, 0, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (edge[i] === NO_POINT) continue;
      let k = 0;
      const near = (j) => {
        if (edge[j] === NO_POINT) return;
        const a = i * 3;
        const b = j * 3;
        d[k++] = Math.hypot(position[b] - position[a], position[b + 1] - position[a + 1], position[b + 2] - position[a + 2]);
      };
      if (x > 0) near(i - 1);
      if (x < width - 1) near(i + 1);
      if (y > 0) near(i - width);
      if (y < height - 1) near(i + width);
      if (k === 0) {
        gap[i] = meta.medianGap;
        continue;
      }
      for (let a = 1; a < k; a++) {
        const v = d[a];
        let b = a - 1;
        for (; b >= 0 && d[b] > v; b--) d[b + 1] = d[b];
        d[b + 1] = v;
      }
      gap[i] = d[Math.min(1, k - 1)];
      const median = k % 2 ? d[k >> 1] : (d[k / 2 - 1] + d[k / 2]) / 2;
      const f = i * 3;
      const len = Math.hypot(flow[f], flow[f + 1], flow[f + 2]);
      speed[i] = median > 0 && Number.isFinite(len) ? len / median : 0;
    }
  }
  return { position, color, edge, gap, flow, speed };
}

export class Scene {
  constructor(meta, url, signal) {
    this.meta = meta;
    this.url = url;
    this.signal = signal;
    this.frames = new Array(meta.frames);
    this.loads = new Map();
    this.frameBytes = meta.width * meta.height * PLANES;
  }

  static async open(url, signal) {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const meta = await res.json();
    if (meta.version !== 3 || meta.frames < 1) throw new Error(`${url}: unsupported scene`);
    return new Scene(meta, url, signal);
  }

  asset(name) {
    return new URL(name, this.url).href;
  }

  loadChunk(index) {
    if (!this.loads.has(index)) {
      const job = this.fetchChunk(index).catch((err) => {
        this.loads.delete(index);
        throw err;
      });
      this.loads.set(index, job);
    }
    return this.loads.get(index);
  }

  async fetchChunk(index) {
    const { frames, chunkSize, chunks } = this.meta;
    const buffer = await fetchBytes(this.asset(chunks[index]), this.signal);
    const first = index * chunkSize;
    const count = Math.min(chunkSize, frames - first);
    if (buffer.byteLength !== count * this.frameBytes) throw new Error(`${chunks[index]}: truncated`);
    for (let i = 0; i < count; i++) this.frames[first + i] = decodeFrame(buffer, i * this.frameBytes, this.meta);
  }

  // Make sure frames first..last are decoded.
  async load(first, last) {
    const size = this.meta.chunkSize;
    const jobs = [];
    for (let c = Math.floor(first / size); c <= Math.floor(last / size); c++) jobs.push(this.loadChunk(c));
    await Promise.all(jobs);
  }

  has(first, last) {
    for (let i = first; i <= last; i++) if (!this.frames[i]) return false;
    return true;
  }
}
