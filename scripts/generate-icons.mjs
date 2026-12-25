import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";

const SIZES = [16, 32, 48, 128];
const SCALE = 4;

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i];
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function mix(base, color, alpha) {
  const a = alpha + base[3] * (1 - alpha);
  if (a <= 0) return [0, 0, 0, 0];
  const r = (color[0] * alpha + base[0] * base[3] * (1 - alpha)) / a;
  const g = (color[1] * alpha + base[1] * base[3] * (1 - alpha)) / a;
  const b = (color[2] * alpha + base[2] * base[3] * (1 - alpha)) / a;
  return [r, g, b, a];
}

function paint(target, color, alpha) {
  if (alpha <= 0) return;
  const mixed = mix(target, color, Math.min(1, alpha));
  target[0] = mixed[0];
  target[1] = mixed[1];
  target[2] = mixed[2];
  target[3] = mixed[3];
}

function roundedRectContains(x, y, rx, ry, rw, rh, radius) {
  const cx = Math.max(rx + radius, Math.min(x, rx + rw - radius));
  const cy = Math.max(ry + radius, Math.min(y, ry + rh - radius));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2));
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.sqrt(dx * dx + dy * dy);
}

function sampleColor(x, y) {
  const color = [0, 0, 0, 0];
  if (!roundedRectContains(x, y, 6, 6, 116, 116, 28)) return color;

  const t = Math.max(0, Math.min(1, (x + y - 12) / 232));
  paint(color, [29 + (14 - 29) * t, 78 + (165 - 78) * t, 216 + (233 - 216) * t], 1);

  const gx = x - 64;
  const gy = y - 58;
  const gr = Math.sqrt(gx * gx + gy * gy);
  if (Math.abs(gr - 30) <= 3) paint(color, [255, 255, 255], 0.95);
  const ell = Math.sqrt((gx * gx) / (14 * 14) + (gy * gy) / (30 * 30));
  if (Math.abs(ell - 1) * 14 <= 2.6) paint(color, [255, 255, 255], 0.85);
  if (gr <= 30) {
    for (const lineY of [42, 58, 74]) {
      if (Math.abs(y - lineY) <= 2) {
        paint(color, [255, 255, 255], 0.7);
      }
    }
  }

  const bx = x - 92;
  const by = y - 88;
  const br = Math.sqrt(bx * bx + by * by);
  if (br <= 24) {
    if (br >= 19) {
      paint(color, [255, 255, 255], 1);
    } else {
      paint(color, [15, 23, 42], 1);
    }
  }

  const d1 = distanceToSegment(x, y, 81, 88, 89, 96);
  const d2 = distanceToSegment(x, y, 89, 96, 104, 79);
  if (Math.min(d1, d2) <= 3) paint(color, [74, 222, 128], 1);

  return color;
}

function render(size) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SCALE; sy++) {
        for (let sx = 0; sx < SCALE; sx++) {
          const x = ((px + (sx + 0.5) / SCALE) / size) * 128;
          const y = ((py + (sy + 0.5) / SCALE) / size) * 128;
          const sample = sampleColor(x, y);
          const alpha = sample[3];
          r += sample[0] * alpha;
          g += sample[1] * alpha;
          b += sample[2] * alpha;
          a += alpha;
        }
      }
      const count = SCALE * SCALE;
      const alpha = a / count;
      const offset = (py * size + px) * 4;
      if (alpha > 0) {
        rgba[offset] = Math.round(r / a);
        rgba[offset + 1] = Math.round(g / a);
        rgba[offset + 2] = Math.round(b / a);
      }
      rgba[offset + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

const outDir = resolve("icons");
mkdirSync(outDir, { recursive: true });
for (const size of SIZES) {
  const file = resolve(outDir, `icon-${size}.png`);
  writeFileSync(file, render(size));
  console.log(`Generated icons/icon-${size}.png`);
}
