const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export class OrbitCamera {
  constructor(onChange) {
    this.onChange = onChange;
    this.target = [0, 0, 0];
    this.yaw = 0;
    this.pitch = 0;
    this.roll = 0;
    this.extraRoll = 0; // set by the user, kept across resets
    this.distance = 2.8;
    this.halfX = 0.8; // tangent of the half field of view
    this.halfY = 0.5;
  }

  basis() {
    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    const sp = Math.sin(this.pitch);
    const cp = Math.cos(this.pitch);
    const forward = [sy * cp, sp, cy * cp];
    const right = [cy, 0, -sy];
    const up = cross(right, forward);
    const c = Math.cos(this.roll + this.extraRoll);
    const s = Math.sin(this.roll + this.extraRoll);
    return {
      forward,
      right: right.map((v, i) => v * c - up[i] * s),
      up: up.map((v, i) => v * c + right[i] * s),
      origin: this.target.map((v, i) => v - this.distance * forward[i]),
    };
  }

  // Look from `position` at `target` with the given up vector.
  reset({ position, target, up }) {
    const delta = target.map((v, i) => v - position[i]);
    this.distance = Math.hypot(...delta);
    const dir = delta.map((v) => v / this.distance);
    this.target = [...target];
    this.yaw = Math.atan2(dir[0], dir[2]);
    this.pitch = Math.asin(clamp(dir[1], -1, 1));
    this.roll = 0;
    const extra = this.extraRoll;
    this.extraRoll = 0;
    const b = this.basis();
    this.roll = Math.atan2(dot(up, b.right), dot(up, b.up));
    this.extraRoll = extra;
    this.onChange();
  }

  setRoll(angle) {
    if (angle === this.extraRoll) return;
    this.extraRoll = angle;
    this.onChange();
  }

  // Choose a field of view that frames almost all points of `frame`.
  fit(frame) {
    const b = this.basis();
    const xs = [];
    const ys = [];
    for (let i = 0; i < frame.edge.length; i += 29) {
      if (frame.edge[i] === 255) continue;
      const d = [0, 1, 2].map((a) => frame.position[i * 3 + a] - b.origin[a]);
      const z = dot(d, b.forward);
      if (z <= 0.02) continue;
      xs.push(Math.abs(dot(d, b.right) / z));
      ys.push(Math.abs(dot(d, b.up) / z));
    }
    if (!xs.length) return;
    xs.sort((a, b) => a - b);
    ys.sort((a, b) => a - b);
    this.halfX = Math.max(0.05, xs[Math.floor(xs.length * 0.997)] * 1.4);
    this.halfY = Math.max(0.05, ys[Math.floor(ys.length * 0.997)] * 1.4);
  }

  focal(width, height) {
    return Math.min(width / (2 * this.halfX), height / (2 * this.halfY));
  }

  orbit(dx, dy) {
    this.yaw -= dx * 0.006;
    this.pitch = clamp(this.pitch + dy * 0.006, -1.53, 1.53);
    this.onChange();
  }

  zoom(factor) {
    this.distance = clamp(this.distance * factor, 0.08, 22);
    this.onChange();
  }

  pan(dx, dy, width, height) {
    const { right, up } = this.basis();
    const scale = this.distance / this.focal(width, height);
    for (let i = 0; i < 3; i++) this.target[i] += (-dx * right[i] + dy * up[i]) * scale;
    this.onChange();
  }

  bind(canvas) {
    const pointers = new Map();
    const pinch = () => {
      const [a, b] = pointers.values();
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
    };

    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    });
    canvas.addEventListener('pointermove', (e) => {
      const last = pointers.get(e.pointerId);
      if (!last) return;
      const before = pointers.size === 2 ? pinch() : null;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (before) {
        const after = pinch();
        if (after.d > 2) this.zoom(before.d / after.d);
        this.pan(after.x - before.x, after.y - before.y, w, h);
      } else if (e.shiftKey || e.buttons === 2 || e.buttons === 4) {
        this.pan(e.clientX - last.x, e.clientY - last.y, w, h);
      } else {
        this.orbit(e.clientX - last.x, e.clientY - last.y);
      }
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(type, (e) => pointers.delete(e.pointerId));
    }
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const delta = clamp(e.deltaY * (e.deltaMode ? 15 : 1), -180, 180);
        this.zoom(Math.exp(delta * 0.0018));
      },
      { passive: false },
    );
    canvas.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: [-9, 0], ArrowRight: [9, 0], ArrowUp: [0, -9], ArrowDown: [0, 9] }[e.key];
      if (step) {
        e.preventDefault();
        this.orbit(...step);
      } else if (e.key === '+' || e.key === '=' || e.key === '-') {
        e.preventDefault();
        this.zoom(e.key === '-' ? 1.12 : 0.89);
      }
    });
  }
}
