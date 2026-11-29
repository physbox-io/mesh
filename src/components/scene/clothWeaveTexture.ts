/**
 * Each fabric's surface, as a normal map drawn once and shared: the knit of
 * jersey and rib, the over-and-under of a plain weave, denim's twill, the
 * grid of a ripstop shell, leather's grain. Laid on the cloth by its flat
 * pattern in metres (the `uv1` channel), so a tile is a real size of cloth
 * and every panel of a garment shows the same weave at the same scale.
 * Without it every fabric read as smooth plastic up close.
 */
import * as THREE from 'three';
import type { ClothMaterialName } from '../../types/cloth';

const SIZE = 128;

interface Weave {
  /** Metres of cloth one tile covers. */
  tile: number;
  /** How strongly it shows. */
  depth: number;
  /** Height of the surface at (x, y) in [0, 1) of the tile, about 0..1. */
  height: (x: number, y: number) => number;
}

/** A hash in [0, 1), for grain. */
const hash = (i: number, j: number) => { const s = Math.sin(i * 127.1 + j * 311.7) * 43758.5453; return s - Math.floor(s); };
/** Smooth value noise, tiling with period `p` cells. */
function noise(x: number, y: number, p: number) {
  const fx = x * p, fy = y * p, i = Math.floor(fx), j = Math.floor(fy), u = fx - i, v = fy - j;
  const w = (a: number) => ((a % p) + p) % p;
  const s = (t: number) => t * t * (3 - 2 * t);
  const a = hash(w(i), w(j)), b = hash(w(i + 1), w(j)), c = hash(w(i), w(j + 1)), d = hash(w(i + 1), w(j + 1));
  return a + (b - a) * s(u) + (c - a) * s(v) + (a - b - c + d) * s(u) * s(v);
}
/** A thread's rounded profile across it, t in [0, 1). */
const thread = (t: number) => Math.sin(Math.PI * (t - Math.floor(t)));

/** Knit: columns of interlocking V loops, `cols` across and `rows` up a tile. */
const knit = (cols: number, rows: number) => (x: number, y: number) => {
  const c = x * cols, r = y * rows, side = c - Math.floor(c) < 0.5 ? 1 : -1;
  // Each loop leans out from its column's middle, a V.
  return thread(c * 2 + side * (r - Math.floor(r)) * 0.6) * (0.6 + 0.4 * thread(r));
};
/** Plain weave: warp and weft over and under, `n` threads a tile. */
const plain = (n: number) => (x: number, y: number) => {
  const i = Math.floor(x * n), j = Math.floor(y * n);
  return (i + j) % 2 ? thread(x * n) * 0.9 + 0.1 * thread(y * n) : thread(y * n) * 0.9 + 0.1 * thread(x * n);
};
/** Twill: diagonal ribs, `n` threads a tile, warp over three under one. */
const twill = (n: number) => (x: number, y: number) => 0.75 * thread(x * n + y * n) + 0.25 * thread(y * n) + 0.15 * noise(x, y, 16);

/** Satin: long floats of one yarn, each crossing once in five, offset two a row; nearly smooth, a faint diagonal. */
const satinWeave = (n: number) => (x: number, y: number) => {
  const j = Math.floor(y * n), u = x * n + 2 * j, k = ((Math.floor(u) % 5) + 5) % 5;
  return 0.8 + 0.2 * (k === 0 ? 1 - thread(u) : thread(y * n));
};
/** Net: a hexagonal mesh of fine threads, `n` cells across a tile; mostly holes. */
const net = (n: number) => (x: number, y: number) => {
  const sx = x * n, sy = y * n * 1.1547;
  const row = Math.floor(sy), off = row % 2 ? 0.5 : 0, cx = sx - off - Math.floor(sx - off) - 0.5, cy = sy - row - 0.5;
  const d = Math.max(Math.abs(cx) * 1.1547 + Math.abs(cy) * 0.5, Math.abs(cy));
  return d > 0.42 ? 1 : 0.1;
};
/** Wales: raised cut-pile ribs `n` a tile, soft on top. */
const wales = (n: number) => (x: number, y: number) => Math.pow(thread(x * n), 0.6) * (0.85 + 0.15 * noise(x, y, 32));
/** Brushed: fibres raised off the weave, a soft fuzz over it. */
const brushed = (n: number, weave: (x: number, y: number) => number, fuzz: number) => (x: number, y: number) => (1 - fuzz) * weave(x, y) + fuzz * noise(x, y, n);
/** Crepe: twisted yarns, a fine pebble. */
const pebble = (x: number, y: number) => 0.55 * noise(x, y, 24) + 0.45 * noise(x, y, 64);
/** Quilting: stitched diamond channels, puffed between. */
const quilt = (x: number, y: number) => {
  const a = x + y, b = x - y, da = Math.abs(a * 2 - Math.round(a * 2)), db = Math.abs(b * 2 - Math.round(b * 2));
  return Math.min(1, Math.min(da, db) * 4);
};

const knit12 = knit(12, 12);
const plain32 = plain(32);
const plain48 = plain(48);

const WEAVES: Record<ClothMaterialName, Weave> = {
  jersey: { tile: 0.012, depth: 0.6, height: knit(8, 10) },
  rib: { tile: 0.016, depth: 0.9, height: (x, y) => 0.7 * thread(x * 6) + 0.3 * knit12(x, y) },
  spandex: { tile: 0.006, depth: 0.3, height: knit(8, 10) },
  woven: { tile: 0.008, depth: 0.45, height: plain(16) },
  canvas: { tile: 0.012, depth: 0.8, height: plain(12) },
  // Marine ripstop nylon: tight 70D plain weave crossed every 5 mm by crisp reinforcing rip-arrest ribs.
  ripstop: {
    tile: 0.02,
    depth: 0.55,
    height: (x, y) => {
      const tx = thread(x * 4), ty = thread(y * 4);
      const tx2 = tx * tx, tx4 = tx2 * tx2, ty2 = ty * ty, ty4 = ty2 * ty2;
      const rx = tx4 * tx4 * tx2, ry = ty4 * ty4 * ty2;
      return 0.45 * plain32(x, y) + 0.55 * (rx > ry ? rx : ry);
    },
  },
  shadeCloth: { tile: 0.02, depth: 0.9, height: plain(8) },
  denim: { tile: 0.012, depth: 0.8, height: twill(12) },
  leather: { tile: 0.04, depth: 0.5, height: (x, y) => 0.6 * noise(x, y, 24) + 0.4 * noise(x, y, 48) },
  // A ripstop shell: a fine weave with a heavier thread every 6 mm, barely
  // proud of it (stronger, a puffer read as waffle).
  taffeta: {
    tile: 0.024,
    depth: 0.25,
    height: (x, y) => {
      const tx = thread(x * 4), ty = thread(y * 4);
      const tx2 = tx * tx, tx4 = tx2 * tx2, ty2 = ty * ty, ty4 = ty2 * ty2;
      const rx = tx4 * tx4, ry = ty4 * ty4;
      return 0.6 * plain48(x, y) + 0.4 * (rx > ry ? rx : ry);
    },
  },
  velvet: { tile: 0.01, depth: 0.25, height: (x, y) => noise(x, y, 32) },
  chiffon: { tile: 0.006, depth: 0.25, height: (x, y) => 0.7 * plain(24)(x, y) + 0.3 * pebble(x, y) },
  organza: { tile: 0.005, depth: 0.2, height: plain(24) },
  tulle: { tile: 0.012, depth: 0.9, height: net(6) },
  cottonLawn: { tile: 0.005, depth: 0.3, height: plain(20) },
  // Poplin: fine plain weave, the weft heavier, so faint ribs across.
  cottonPoplin: { tile: 0.006, depth: 0.35, height: (x, y) => 0.75 * plain(24)(x, y) + 0.25 * thread(y * 12) },
  chambray: { tile: 0.008, depth: 0.45, height: (x, y) => 0.85 * plain(16)(x, y) + 0.15 * noise(x, y, 32) },
  // Linen: plain weave of uneven (slubbed) yarns.
  linen: { tile: 0.012, depth: 0.6, height: (x, y) => 0.7 * plain(14)(x, y) + 0.3 * noise(x * 0.25, y, 8) },
  silkCharmeuse: { tile: 0.006, depth: 0.12, height: satinWeave(30) },
  satin: { tile: 0.008, depth: 0.15, height: satinWeave(30) },
  crepe: { tile: 0.01, depth: 0.5, height: pebble },
  twill: { tile: 0.01, depth: 0.6, height: twill(14) },
  corduroy: { tile: 0.025, depth: 1, height: wales(7) },
  woolSuiting: { tile: 0.008, depth: 0.35, height: twill(20) },
  woolMelton: { tile: 0.02, depth: 0.35, height: (x, y) => 0.6 * noise(x, y, 32) + 0.4 * noise(x, y, 64) },
  flannel: { tile: 0.012, depth: 0.4, height: brushed(32, twill(12), 0.6) },
  fleece: { tile: 0.02, depth: 0.45, height: (x, y) => 0.5 * noise(x, y, 16) + 0.5 * noise(x, y, 48) },
  frenchTerry: { tile: 0.012, depth: 0.6, height: knit(8, 10) },
  ponte: { tile: 0.01, depth: 0.45, height: knit(10, 12) },
  fusibleWoven: { tile: 0.008, depth: 0.35, height: plain(18) },
  fusibleKnit: { tile: 0.012, depth: 0.45, height: knit(8, 10) },
  quilted: { tile: 0.08, depth: 1, height: (x, y) => 0.85 * quilt(x, y) + 0.15 * plain48(x, y) },
};

const cache = new Map<ClothMaterialName, THREE.DataTexture>();

/** The fabric's normal map, shared by every panel of it; its repeat in metres is `1 / weaveTile(name)`. */
export function weaveTexture(name: ClothMaterialName): THREE.DataTexture {
  let tex = cache.get(name);
  if (tex) return tex;
  const w = WEAVES[name] ?? WEAVES.woven;
  const h = new Float32Array(SIZE * SIZE);
  const invSize = 1 / SIZE;
  const heightFn = w.height;
  for (let j = 0; j < SIZE; j++) {
    const y = j * invSize, row = j * SIZE;
    for (let i = 0; i < SIZE; i++) h[row + i] = heightFn(i * invSize, y);
  }
  const px = new Uint8Array(SIZE * SIZE * 4);
  const mask = SIZE - 1;
  const k = w.depth * 4;
  for (let j = 0; j < SIZE; j++) {
    const row = j * SIZE, rowUp = ((j + 1) & mask) * SIZE, rowDn = ((j - 1) & mask) * SIZE;
    for (let i = 0; i < SIZE; i++) {
      const dx = (h[row + ((i + 1) & mask)] - h[row + ((i - 1) & mask)]) * k;
      const dy = (h[rowUp + i] - h[rowDn + i]) * k;
      const invL = 1 / Math.sqrt(dx * dx + dy * dy + 1), o = 4 * (row + i);
      px[o] = Math.round((0.5 - dx * invL * 0.5) * 255);
      px[o + 1] = Math.round((0.5 - dy * invL * 0.5) * 255);
      px[o + 2] = Math.round((0.5 + 0.5 * invL) * 255);
      px[o + 3] = 255;
    }
  }
  tex = new THREE.DataTexture(px, SIZE, SIZE, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.channel = 1;
  tex.repeat.set(1 / w.tile, 1 / w.tile);
  tex.needsUpdate = true;
  cache.set(name, tex);
  return tex;
}
