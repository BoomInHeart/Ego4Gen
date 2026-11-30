"""Convert one Ego4Gen prediction into the files read by the 4D viewer on the project page.

Input: a sample directory with pointmap.npz, pointflow.npz, vision.mp4 and sample_args.json (or orin_job.json).
Output: scene.json, rgb.mp4 and gzip chunks of `--chunk-size` frames.

Every frame stores, for each pixel and as row-delta coded byte planes:
  x, y, z   uint16 inside the scene box (low plane, high plane)
  r, g, b   uint8
  edge      uint8, the largest gap to a 4-neighbour in half median gaps (0..61); 255 means no point
  flow      int16 per axis, scaled by flowScale; -32768 means no flow

Run it with the Python environment of the orin repo, which provides the camera helper of the viser viewer:
  python tools/pack.py SAMPLE_DIR assets/examples/NAME --viewer ~/orin/geometry_inference/viser_viewer.py
"""
import argparse
import gzip
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

NO_POINT = 255
NO_FLOW = -32768


def load_module(path):
    spec = importlib.util.spec_from_file_location('viser_viewer', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def edge_codes(points):
    """Edge code per pixel and the median neighbour gap, matching the edge filter of the viser viewer."""
    dx = np.linalg.norm(points[:, 1:] - points[:, :-1], axis=-1)
    dy = np.linalg.norm(points[1:] - points[:-1], axis=-1)
    gaps = np.concatenate((dx.ravel(), dy.ravel()))
    median = np.median(gaps[np.isfinite(gaps)])
    largest = np.zeros(points.shape[:2], dtype=np.float32)
    for part, gap in ((largest[:, 1:], dx), (largest[:, :-1], dx), (largest[1:], dy), (largest[:-1], dy)):
        np.fmax(part, gap, out=part)
    steps = np.arange(61, dtype=np.float32) * np.float32(0.5) * median
    return np.searchsorted(steps, largest, side='left').astype(np.uint8), float(median)


def row_delta(values):
    out = values.copy()
    out[:, 1:] = values[:, 1:] - values[:, :-1]  # wraps around, undone the same way in the browser
    return out


def split16(values):
    d = row_delta(values)
    return [(d & 0xFF).astype(np.uint8), (d >> 8).astype(np.uint8)]


def encode_frame(xyz, rgb, edge, box_min, box_span, flow, flow_scale):
    height, width, _ = xyz.shape
    valid = np.isfinite(xyz).all(-1) & (xyz >= box_min).all(-1) & (xyz <= box_min + box_span).all(-1)
    q = np.clip(np.rint((np.nan_to_num(xyz) - box_min) / box_span * 65534), 0, 65534).astype(np.uint16)
    for x in range(1, width):  # repeat the left neighbour in holes so they cost nothing after compression
        hole = ~valid[:, x]
        q[hole, x] = q[hole, x - 1]
    planes = []
    for axis in range(3):
        planes += split16(q[:, :, axis])
    for channel in range(3):
        planes.append(row_delta(rgb[:, :, channel]))
    planes.append(np.where(valid, edge, NO_POINT).astype(np.uint8))
    has_flow = np.isfinite(flow).all(-1)
    qf = np.clip(np.rint(np.nan_to_num(flow) / flow_scale * 32767), -32767, 32767).astype(np.int16)
    qf[~has_flow] = NO_FLOW
    for axis in range(3):
        planes += split16(qf[:, :, axis].view(np.uint16))
    return b''.join(p.tobytes() for p in planes)


def read_rgb(ffmpeg, video, frames, width, height, stride):
    cmd = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-i', str(video), '-an',
           '-vf', f'select=not(mod(n\\,{stride})),scale={width}:{height}', '-fps_mode', 'passthrough',
           '-frames:v', str(frames), '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']
    raw = subprocess.check_output(cmd)
    return np.frombuffer(raw, dtype=np.uint8).reshape(frames, height, width, 3)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--viewer', type=Path, required=True, help='geometry_inference/viser_viewer.py of the orin repo')
    parser.add_argument('--prompt', help='prompt shown on the page (default: from sample_args.json)')
    parser.add_argument('--chunk-size', type=int, default=6)
    parser.add_argument('--rgb-stride', type=int, default=2, help='RGB frames per geometry frame')
    parser.add_argument('--video-height', type=int, default=288)
    parser.add_argument('--ffmpeg', default='ffmpeg', help='needs ffmpeg >= 5 for -fps_mode')
    args = parser.parse_args()

    src, out = args.source, args.output
    out.mkdir(parents=True, exist_ok=True)
    viewer = load_module(args.viewer)
    with np.load(src / 'pointmap.npz') as f:
        points = viewer._to_thwc(f['point_map'], 'point_map').astype(np.float32)
        fps = float(f['fps'])
    with np.load(src / 'pointflow.npz') as f:
        flow = viewer._to_thwc(f['pointflow' if 'pointflow' in f else 'scene_flow'], 'flow').astype(np.float32)
    if points.shape != flow.shape:
        raise SystemExit(f'point map {points.shape} and flow {flow.shape} differ')
    frames, height, width, _ = points.shape

    rgb = read_rgb(args.ffmpeg, src / 'vision.mp4', frames, width, height, args.rgb_stride)
    subprocess.run([args.ffmpeg, '-hide_banner', '-loglevel', 'error', '-i', str(src / 'vision.mp4'), '-an',
                    '-vf', f'scale=-2:{args.video_height}', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
                    '-crf', '18', '-movflags', '+faststart', '-y', str(out / 'rgb.mp4')], check=True)

    # A cubic box around the scene, with a margin; far outliers are dropped.
    finite = points[np.isfinite(points).all(-1)]
    lo, hi = np.percentile(finite, 0.05, axis=0), np.percentile(finite, 99.95, axis=0)
    margin = 0.5 * (hi - lo)
    box_min = (lo - margin).astype(np.float64)
    box_span = float((hi - lo + 2 * margin).max())
    moving = np.abs(flow[np.isfinite(flow).all(-1)])
    flow_scale = float(max(np.percentile(moving, 99.99) * 1.25, 1e-6)) if moving.size else 1.0

    chunks, medians, pending = [], [], []
    for t in range(frames):
        edge, median = edge_codes(points[t])
        medians.append(median)
        pending.append(encode_frame(points[t], rgb[t], edge, box_min, box_span, flow[t], flow_scale))
        if len(pending) == args.chunk_size or t == frames - 1:
            name = f'frames-{len(chunks):02d}.bin.gz'
            (out / name).write_bytes(gzip.compress(b''.join(pending), compresslevel=9, mtime=0))
            chunks.append(name)
            pending = []

    if args.prompt:
        prompt = args.prompt
    else:
        meta = src / 'orin_job.json'
        prompt = json.loads((meta if meta.exists() else src / 'sample_args.json').read_text())['prompt']
    position, target, up = viewer.first_frame_view(points[0])
    scene = {
        'version': 3,
        'frames': frames,
        'fps': fps,
        'width': width,
        'height': height,
        'chunkSize': args.chunk_size,
        'chunks': chunks,
        'box': {'min': box_min.tolist(), 'span': box_span},
        'flowScale': flow_scale,
        'medianGap': float(np.median(medians)),
        'prompt': prompt,
        'rgb': 'rgb.mp4',
        'camera': {'position': position.tolist(), 'target': target.tolist(), 'up': up.tolist()},
    }
    (out / 'scene.json').write_text(json.dumps(scene, indent=2) + '\n')
    size = sum(p.stat().st_size for p in out.iterdir()) / 1e6
    print(f'{out}: {frames} frames, {width}x{height}, {size:.1f} MB')


if __name__ == '__main__':
    main()
