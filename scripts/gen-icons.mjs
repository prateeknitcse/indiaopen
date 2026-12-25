// Generates the PWA icons (PNG) without any image library: a tiny rasterizer + PNG encoder.
// Run: node scripts/gen-icons.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

const NAVY = [11, 18, 32];
const RED = [214, 47, 58];
const WHITE = [255, 255, 255];

function png(width, height, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Colour of one sample point in unit coordinates (0..1), or null for transparent. */
function sample(x, y, { maskable }) {
  const r = maskable ? 0 : 0.2; // corner radius of the tile
  const inTile = (() => {
    const cx = Math.min(Math.max(x, r), 1 - r);
    const cy = Math.min(Math.max(y, r), 1 - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  })();
  if (!inTile) return null;
  const ballR = maskable ? 0.28 : 0.33;
  const dx = x - 0.5;
  const dy = y - 0.5;
  const d = Math.hypot(dx, dy);
  if (d > ballR) return NAVY;
  // Seam: two arcs of large circles left and right of the ball, dashed.
  const seamR = ballR * 1.25;
  const offset = ballR * 1.7;
  const width = ballR * 0.07;
  for (const side of [-1, 1]) {
    const sx = 0.5 + side * offset;
    const ds = Math.abs(Math.hypot(x - sx, y - 0.5) - seamR);
    if (ds < width) {
      const angle = Math.atan2(y - 0.5, x - sx);
      if (Math.sin(angle * 38) > -0.2) return WHITE;
    }
  }
  // Soft highlight.
  const hl = Math.hypot(x - (0.5 - ballR * 0.4), y - (0.5 - ballR * 0.4));
  if (hl < ballR * 0.22) return RED.map((c) => Math.round(c + (255 - c) * 0.22));
  return RED;
}

function render(size, opts) {
  const ss = 4; // 4x4 supersampling for smooth edges
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size, opts);
          if (!c) continue;
          r += c[0];
          g += c[1];
          b += c[2];
          a += 1;
        }
      }
      const i = (py * size + px) * 4;
      if (a > 0) {
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
      }
      out[i + 3] = Math.round((a / (ss * ss)) * 255);
    }
  }
  return png(size, size, out);
}

const dir = new URL('../web/public/icons/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('icon-192.png', dir), render(192, { maskable: false }));
writeFileSync(new URL('icon-512.png', dir), render(512, { maskable: false }));
writeFileSync(new URL('maskable-512.png', dir), render(512, { maskable: true }));
console.log('icons written to web/public/icons');
