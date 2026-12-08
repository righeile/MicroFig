/* MicroFig -- client.
   The layout engine here is the single source of truth: the preview draws it on a
   canvas, and export posts the very same resolved geometry to the server, which
   re-renders it at full resolution.  Levels math mirrors render.py exactly. */
'use strict';

// ===================================================================== state
let board = null;        // Send to board's handle, once the buttons are wired
let boardSession = null; // the loaded session, if it is saved as linked to omnifig
const S = {
  images: [],            // {id, meta, label, enabled, crop, rotation, insets[], levels?}
  activeId: null,
  channels: [],          // global per-index channel settings
  perImageLevels: false,
  blend: 'add',
  invert: false,
  layout: {
    template: 'channels_merge', panelSize: 300, gap: 6, gridCols: 1, outerPad: 10,
    colGap: null, rowGap: null,
    insetCount: 1, insetSize: 200, insetSizeH: 200, linkInsetSize: true,
    insetBox: true, insetLeader: false,
    insetColor: '#ffffff', insetStroke: 1.5, insetBorder: true,
    mono: 'none', monoColor: '#ffffff',
    bg: '#ffffff', bgTransparent: false,
    showProfiles: true, profNormalize: true,   // line profiles: the plot cell, 0..1 per channel
    sameScale: false,   // one µm per figure unit across images (overviews, and cut-outs apart)
  },
  scale: {
    on: true, len: 20, auto: true, lenInset: 5, autoInset: true,
    where: 'first', corner: 'br', thick: 4, margin: 10,
    color: '#ffffff', label: false, labelSize: 11, units: 'um',
  },
  labels: {
    font: 'Arial',
    titleMode: 'top', titleSize: 12, titleColor: '#000000', titleBold: false, titleByChannel: true,
    linkLabels: true,
    rowMode: 'left', rowSize: 12, rowWidth: 70, rowRotate: false,
    rowColor: '#000000', rowItalic: false,
    figTitle: '', figTitleSize: 14, figTitleColor: '#000000',
    letters: 'none', letterSize: 13, titleFirstOnly: false,
    stampInPanel: false,
    cbar: false, cbarChannel: '', cbarTitle: '',   // color bar; channel '' = first color scale
    cbarImage: '',   // imageKey of the image whose channel was picked under 'for'
  },
  exp: { widthMm: 180, dpi: 300, upsample: false, name: 'figure', dir: '', format: 'svg' },
  src: { zMode: 'max', zIndex: 0, t: 0, scene: 0, previewMax: 1000 },
  textOffsets: {},   // label key -> {dx, dy, rot}: hand placement, survives a relayout
  // the Annotate tool's next mark; picking a mark loads its own style here
  mark: { kind: 'arrow', color: '#ffffff', width: 1.5, size: 12, text: 'text', insets: true },
  tool: 'select', zoom: 1, showGuides: true, showClipped: false,
};

let selText = null;  // key of the label picked up by the last click
let selMark = null;  // the mark (an entry of some img.marks) picked with Select
let selProfile = null;  // the image whose profile line is picked with Select

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const NICE = [0.1,0.2,0.5,1,2,2.5,5,10,20,25,50,100,200,250,500,1000,2000,5000];

/* Named palettes use the pure primaries/secondaries -- cyan is 00FFFF, not a
   tinted approximation.  Only Okabe-Ito is deliberately off-primary: it is a
   published color-blind-safe set whose whole point is its exact hexes. */
const PALETTES = [
  { name: 'cyan/magenta/yellow/blue', colors: ['#00FFFF', '#FF00FF', '#FFFF00', '#0000FF'] },
  { name: 'green/magenta', colors: ['#00FF00', '#FF00FF', '#00FFFF', '#FFFF00'] },
  { name: 'magenta/green', colors: ['#FF00FF', '#00FF00', '#0000FF', '#FFFFFF'] },
  { name: 'classic RGB', colors: ['#FF0000', '#00FF00', '#0000FF', '#FFFFFF'] },
  { name: 'cyan/yellow/magenta', colors: ['#00FFFF', '#FFFF00', '#FF00FF', '#FFFFFF'] },
  { name: 'Okabe-Ito', colors: ['#56B4E9', '#E69F00', '#009E73', '#CC79A7'] },
  { name: 'all gray', colors: ['#FFFFFF', '#FFFFFF', '#FFFFFF', '#FFFFFF'] },
];

function busy(on, text) {
  $('busy').classList.toggle('hidden', !on);
  if (text) $('busy-text').textContent = text;
}
function status(msg) { $('status').textContent = msg; }

async function jget(url) { const r = await fetch(url); return r.json(); }
async function jpost(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                               body: JSON.stringify(body) });
  return r.json();
}

// ============================================================ image plumbing
const planes = new Map();      // `${imgId}:${ch}` -> {data:Uint16Array, w, h, factor}

async function loadPlane(imgId, ch, op) {
  const key = `${imgId}:${ch}${op ? ':' + op : ''}`;
  if (planes.has(key)) return planes.get(key);
  const r = await fetch(`/api/image/${imgId}/plane/${ch}?max=${S.src.previewMax}${op ? '&op=' + op : ''}`);
  if (!r.ok) throw new Error('plane fetch failed');
  const buf = await r.arrayBuffer();
  const rec = {
    data: new Uint16Array(buf),
    w: +r.headers.get('X-Width'), h: +r.headers.get('X-Height'),
    factor: +r.headers.get('X-Factor') || 1,
  };
  planes.set(key, rec);
  return rec;
}

function clearPlanes() { planes.clear(); mips.clear(); }

async function ensurePlanes(img) {
  // In flight together: the browser caps its own connections, and the server is
  // threaded, so this is round-trips in parallel rather than one after another.
  const jobs = [];
  for (let c = 0; c < img.meta.n_channels; c++) jobs.push(loadPlane(img.id, c));
  await Promise.all(jobs);
  // show clipped reads the server's max/min-reduced planes: its mean downsample
  // would already have averaged a lone clipped pixel away
  if (S.showClipped && planes.get(`${img.id}:0`).factor > 1) {
    const ext = [];
    for (let c = 0; c < img.meta.n_channels; c++) ext.push(loadPlane(img.id, c, 'max'), loadPlane(img.id, c, 'min'));
    await Promise.all(ext);
  }
}

// a ratio image always keeps its own levels: its one channel is nothing like channel 0
function chanSettings(img) {
  return (img && img.levels && (S.perImageLevels || img.meta.value_scale)) ? img.levels : S.channels;
}

function visibleChannels(img) {
  return chanSettings(img).filter(c => c.visible);
}

// ------------------------------------------------------- composite LUT cache
/* Color scales (fire, viridis, ...): 256 [r, g, b] rows each, static/luts.json --
   the same file render.py reads.  A channel with `lut` set draws in it instead of
   its color; until the file has arrived it draws in its color. */
let LUTS = {};
const lutCache = new Map();
function lutFor(c) {
  const tab = c.lut && LUTS[c.lut];
  const key = `${tab ? c.lut : c.color}|${c.black}|${c.white}|${c.gamma}|${c.gain}`;
  let l = lutCache.get(key);
  if (l) return l;
  const N = 65536, R = new Uint8Array(N), G = new Uint8Array(N), B = new Uint8Array(N);
  const P = new Uint32Array(N);   // same values packed as one RGBA word per level
  const hex = c.color.replace('#', '');
  const cr = parseInt(hex.slice(0, 2), 16), cg = parseInt(hex.slice(2, 4), 16),
        cb = parseInt(hex.slice(4, 6), 16);
  let black = +c.black, white = +c.white;
  if (white <= black) white = black + 1e-6;
  const invSpan = 1 / (white - black), invGamma = 1 / (+c.gamma > 0 ? +c.gamma : 1);
  const gain = +c.gain;
  for (let v = 0; v < N; v++) {
    let t = (v - black) * invSpan;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    if (invGamma !== 1) t = Math.pow(t, invGamma);
    if (gain !== 1) { t *= gain; if (t > 1) t = 1; }
    if (tab) { const row = tab[Math.floor(t * 255 + 0.5)]; R[v] = row[0]; G[v] = row[1]; B[v] = row[2]; }
    // +0.5 because a Uint8Array store truncates while render.py rounds; without it
    // every preview pixel sits up to one level below the exported one
    else { R[v] = t * cr + 0.5; G[v] = t * cg + 0.5; B[v] = t * cb + 0.5; }
    // ponytail: little-endian byte order, as every machine this runs on is
    P[v] = (255 << 24 | B[v] << 16 | G[v] << 8 | R[v]) >>> 0;
  }
  l = { R, G, B, P };
  if (lutCache.size > 200) lutCache.clear();
  lutCache.set(key, l);
  return l;
}

/* ---- plane pyramid ----
   A panel almost always shows fewer pixels than the plane holds: a 300-unit
   panel at 40% zoom is about 250 device pixels of a 1000-pixel plane, so
   compositing all 1,000,000 of them to draw 62,000 was most of the work in a
   redraw.  Each plane therefore keeps halved copies and the compositor reads
   the coarsest one that still has a sample per device pixel.  Averaging the raw
   plane and only then applying levels is also what render.py does before it
   composites, so this moves the preview towards the export, not away from it. */
const mips = new Map();               // `${imgId}:${ch}:${k}` -> {data, w, h}

// op 'max' / 'min' keeps the extreme of each 2x2 block instead of the mean:
// the levels that show clipped pixels read, so a lone clipped pixel survives
function reduceHalf(data, w, h, op) {
  const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
  const out = new Uint16Array(nw * nh);
  const dy = h > 1 ? w : 0, dx = w > 1 ? 1 : 0;
  for (let y = 0; y < nh; y++) {
    const r0 = (y << 1) * w, r1 = r0 + dy;
    for (let x = 0, i = y * nw; x < nw; x++, i++) {
      const c0 = x << 1, c1 = c0 + dx;
      const a = data[r0 + c0], b = data[r0 + c1], c = data[r1 + c0], d = data[r1 + c1];
      out[i] = op === 'max' ? Math.max(a, b, c, d) : op === 'min' ? Math.min(a, b, c, d)
             : (a + b + c + d + 2) >> 2;
    }
  }
  return { data: out, w: nw, h: nh };
}

function planeLevel(imgId, ch, k, op) {
  let base = planes.get(`${imgId}:${ch}`);
  if (op && base && base.factor > 1) base = planes.get(`${imgId}:${ch}:${op}`);
  if (!base || k <= 1) return base || null;
  const key = `${imgId}:${ch}:${k}${op ? ':' + op : ''}`;
  let m = mips.get(key);
  if (!m) {
    const prev = planeLevel(imgId, ch, k >> 1, op);
    if (!prev) return null;
    m = reduceHalf(prev.data, prev.w, prev.h, op);
    mips.set(key, m);
  }
  return m;
}

// --------------------------------------------------- per-panel composite tiles
const compCache = new Map();          // key -> {canvas, px}
let compCachePixels = 0;
const COMP_CACHE_MAX_PX = 24e6;
const COMP_CACHE_MAX_N = 240;
// Tile origins snap to this grid so that panning slides through a tile rather
// than rebuilding one every frame; it costs up to 64 pixels of margin per side.
const TILE_GRID = 32;

function compKey(img, chList, k, x0, y0, tw, th) {
  const sig = chList.map(c => `${c.index}:${c.color}:${c.lut || ''}:${c.black}:${c.white}:${c.gamma}:${c.gain}`).join(',');
  return `${img.id}|${sig}|${S.blend}|${S.invert}|${k}|${x0},${y0},${tw},${th}${S.showClipped ? '|clip' : ''}`;
}

/* Cut tw x th out of a plane at (x0, y0), zero outside it -- the same zero
   padding render.py's _crop_stack uses, so a cut-out hanging off the edge of
   the image looks on screen the way it comes out in the file. */
function tileFrom(lvl, x0, y0, tw, th) {
  const out = new Uint16Array(tw * th);
  const sx0 = Math.max(0, x0), sx1 = Math.min(lvl.w, x0 + tw);
  const sy0 = Math.max(0, y0), sy1 = Math.min(lvl.h, y0 + th);
  if (sx1 > sx0) {
    for (let y = sy0; y < sy1; y++)
      out.set(lvl.data.subarray(y * lvl.w + sx0, y * lvl.w + sx1), (y - y0) * tw + (sx0 - x0));
  }
  return out;
}

/* The pixel loop, kept free of the DOM so selftest.py can run it against
   render.py's compositor.  `out` is RGBA, four bytes per pixel. */
function compositePixels(ds, ls, n, blend, invert, out) {
  const m = ds.length;
  if (m === 1 && !invert) {
    // One channel is the same picture under every blend, so the packed LUT can
    // go straight out as whole pixels -- the path most panels in a figure take.
    const o32 = new Uint32Array(out.buffer, out.byteOffset, n), d = ds[0], P = ls[0].P;
    for (let i = 0; i < n; i++) o32[i] = P[d[i]];
  } else if (blend === 'screen') {
    const acc = new Float32Array(n * 3);
    for (let ci = 0; ci < m; ci++) {
      const d = ds[ci], { R, G, B } = ls[ci];
      for (let i = 0, j = 0; i < n; i++, j += 3) {
        const v = d[i];
        acc[j] = 255 - (255 - acc[j]) * (255 - R[v]) / 255;
        acc[j + 1] = 255 - (255 - acc[j + 1]) * (255 - G[v]) / 255;
        acc[j + 2] = 255 - (255 - acc[j + 2]) * (255 - B[v]) / 255;
      }
    }
    for (let i = 0, j = 0, k = 0; i < n; i++, j += 3, k += 4) {
      let r = acc[j], g = acc[j + 1], b = acc[j + 2];
      if (r > 255) r = 255; if (g > 255) g = 255; if (b > 255) b = 255;
      out[k] = invert ? 255 - r : r;
      out[k + 1] = invert ? 255 - g : g;
      out[k + 2] = invert ? 255 - b : b;
      out[k + 3] = 255;
    }
  } else {
    const mx = blend === 'max';
    for (let i = 0, k = 0; i < n; i++, k += 4) {
      let r = 0, g = 0, b = 0;
      for (let ci = 0; ci < m; ci++) {
        const p = ls[ci].P[ds[ci][i]], x = p & 255, y = (p >> 8) & 255, z = (p >> 16) & 255;
        if (mx) { if (x > r) r = x; if (y > g) g = y; if (z > b) b = z; }
        else { r += x; g += y; b += z; }
      }
      if (r > 255) r = 255; if (g > 255) g = 255; if (b > 255) b = 255;
      out[k] = invert ? 255 - r : r;
      out[k + 1] = invert ? 255 - g : g;
      out[k + 2] = invert ? 255 - b : b;
      out[k + 3] = 255;
    }
  }
}

function compositeTile(img, chList, k, x0, y0, tw, th) {
  const key = compKey(img, chList, k, x0, y0, tw, th);
  const hit = takeTile(key);
  if (hit) return hit;

  const ds = [], ls = [], cs = [];
  for (const c of chList) {
    const lvl = planeLevel(img.id, c.index, k);
    if (!lvl) continue;
    ds.push(tileFrom(lvl, x0, y0, tw, th)); ls.push(lutFor(c)); cs.push(c);
  }
  const tile = document.createElement('canvas');
  tile.width = tw; tile.height = th;
  const ctx = tile.getContext('2d', { willReadFrequently: false });
  const id = ctx.createImageData(tw, th);
  compositePixels(ds, ls, tw * th, S.blend, S.invert, id.data);
  if (S.showClipped) {
    // ponytail: until ensurePlanes has fetched the max/min planes, the mean level stands in
    const ext = (op) => cs.map((c, i) => { const l = planeLevel(img.id, c.index, k, op); return l ? tileFrom(l, x0, y0, tw, th) : ds[i]; });
    markClipped(ext('max'), ext('min'), cs, tw * th, id.data);
  }
  ctx.putImageData(id, 0, 0);

  return cacheTile(key, tile);
}

/* "show clipped" (preview only): red where any channel is at or above its white
   point, blue where every channel is below its black point (a black point of 0
   clips nothing, so a dark background is not painted blue).  hi / lo are
   tiles of the max- and min-reduced levels (down from the server's max/min
   planes when it downsampled), so a block turns red if any one of its
   full-resolution pixels is clipped -- not averaged away.
   ponytail: the raw white point, so gain > 1 saturates before the red starts. */
function markClipped(hi, lo, cs, n, out) {
  const o32 = new Uint32Array(out.buffer, out.byteOffset, n), m = cs.length;
  const wh = cs.map(c => +c.white), bl = cs.map(c => +c.black);
  for (let i = 0; i < n; i++) {
    let over = false, under = m > 0;
    for (let ci = 0; ci < m; ci++) {
      if (hi[ci][i] >= wh[ci]) over = true;
      if (lo[ci][i] >= bl[ci]) under = false;   // at the black point is still black, not clipped
    }
    if (over) o32[i] = 0xff0000ff;          // RGBA bytes, little-endian: red
    else if (under) o32[i] = 0xffff0000;    // blue
  }
}

/* A hit moves back to the end of the Map, so the entry cacheTile drops is the
   one nothing has asked for in longest.  Dropping the oldest instead throws
   away a tile that is about to be drawn again the moment a figure needs more
   tiles than the cache holds. */
function takeTile(key) {
  const hit = compCache.get(key);
  if (!hit) return null;
  compCache.delete(key); compCache.set(key, hit);
  return hit.canvas;
}

function cacheTile(key, canvas) {
  const px = canvas.width * canvas.height;
  compCachePixels += px;
  compCache.set(key, { canvas, px });
  while ((compCachePixels > COMP_CACHE_MAX_PX || compCache.size > COMP_CACHE_MAX_N) &&
         compCache.size > 1) {
    const cold = compCache.keys().next().value;
    compCachePixels -= compCache.get(cold).px;
    compCache.delete(cold);
  }
  return canvas;
}

/* A rotated panel shows a rectangle of the *turned* plane, so the pixels it
   needs are that rectangle's four corners turned back into the plane's own
   frame.  Compositing their bounding box and turning that is the same picture
   as turning the whole plane and cutting the rectangle out, for a fraction of
   the pixels once the panel is a cut-out or a zoom.

   The box is clipped to the plane, and the corners the turn exposes are filled
   with the color a raw zero comes out as -- which is what the server paints
   there too, since it rotates the raw planes with cval=0 and composites
   afterwards.  Those corners used to be left transparent and show the figure
   background instead. */
function rotatedTile(img, chList, k, pl, deg, sx, sy, w, h) {
  const ow = Math.max(1, Math.ceil(w)), oh = Math.max(1, Math.ceil(h));
  const key = compKey(img, chList, k, sx, sy, ow, oh) + `|r${deg}`;
  const hit = takeTile(key);
  if (hit) return hit;

  const lvl = planeLevel(img.id, chList[0].index, k);
  const rx = lvl.w / pl.w, ry = lvl.h / pl.h;
  // scipy turns the plane about the center of its pixel grid, at (n - 1) / 2, and
  // it is the server's turn that the panel's coordinates were cut out of
  const ox = (pl.w - 1) / 2 * rx, oy = (pl.h - 1) / 2 * ry;
  const [x0, y0, x1, y1] = rotatedBounds(deg, ox, oy, rx, ry, sx, sy, ow, oh);
  const a = deg * Math.PI / 180;
  // a pixel of margin so the interpolation along the edge has a neighbor to read
  const tx = clamp(Math.floor((x0 - 1) / TILE_GRID) * TILE_GRID, 0, lvl.w);
  const ty = clamp(Math.floor((y0 - 1) / TILE_GRID) * TILE_GRID, 0, lvl.h);
  const tw = clamp(Math.ceil((x1 + 1) / TILE_GRID) * TILE_GRID - tx, 0, lvl.w - tx);
  const th = clamp(Math.ceil((y1 + 1) / TILE_GRID) * TILE_GRID - ty, 0, lvl.h - ty);

  const out = document.createElement('canvas');
  out.width = ow; out.height = oh;
  const c = out.getContext('2d');
  c.fillStyle = zeroColor(chList);
  c.fillRect(0, 0, ow, oh);
  if (tw > 0 && th > 0) {
    c.translate(-sx, -sy);
    c.translate(ox, oy); c.scale(rx, ry);           // rotatedBounds' map, forwards
    c.rotate(-a);
    c.scale(1 / rx, 1 / ry); c.translate(-ox, -oy);
    c.drawImage(compositeTile(img, chList, k, tx, ty, tw, th), tx, ty);
  }
  return cacheTile(key, out);
}

/* Where a rectangle of the turned plane comes from in the plane's own frame:
   the bounding box of its four corners, turned back.  Kept to plain arithmetic
   so selftest.py can check which way round it turns against the server's. */
function rotatedBounds(deg, ox, oy, rx, ry, sx, sy, w, h) {
  const a = deg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [qx, qy] of [[sx, sy], [sx + w, sy], [sx, sy + h], [sx + w, sy + h]]) {
    // out to the plane's own frame, turn there, back again: halving 600 x 450
    // twice gives 150 x 112, and turning in *that* frame shears the picture
    const u = (qx - ox) / rx, v = (qy - oy) / ry;
    const px = ox + (u * ca - v * sa) * rx, py = oy + (u * sa + v * ca) * ry;
    if (px < x0) x0 = px; if (px > x1) x1 = px;
    if (py < y0) y0 = py; if (py > y1) y1 = py;
  }
  return [x0, y0, x1, y1];
}

/* What a raw zero looks like once the levels, the blend and invert are through
   with it -- one pixel of the real compositor rather than a second guess. */
function zeroColor(chList) {
  const one = new Uint16Array(1), rgba = new Uint8ClampedArray(4);
  compositePixels(chList.map(() => one), chList.map(lutFor), 1, S.blend, S.invert, rgba);
  return `rgb(${rgba[0]},${rgba[1]},${rgba[2]})`;
}

/* Only for a change of the plane data itself (a reload, a different preview
   resolution, images closed).  Color, levels, blend and invert are all part of
   compKey, so clearing the cache for those just throws away cached panels that
   are about to be asked for again. */
function invalidateComposites() { compCache.clear(); compCachePixels = 0; }

// ================================================================== geometry
function imgById(id) { return S.images.find(i => i.id === id); }
function activeImage() { return imgById(S.activeId) || S.images[0] || null; }
function figureImages() { return S.images.filter(i => i.enabled); }

function fullCrop(img) {
  const c = img.crop;
  if (c && c.w > 0 && c.h > 0) return c;
  return { x: 0, y: 0, w: img.meta.width, h: img.meta.height };
}

function insetRect(img, k) {
  const list = img.insets || [];
  if (list[k]) return list[k];
  const crop = fullCrop(img);
  const sw = Math.min(S.layout.insetSize, crop.w);
  const sh = Math.min(S.layout.insetSizeH || S.layout.insetSize, crop.h);
  return { x: crop.x + crop.w * 0.5 - sw / 2 + k * sw * 0.15,
           y: crop.y + crop.h * 0.5 - sh / 2 + k * sh * 0.15, w: sw, h: sh };
}

/* Resize cut-outs to a given source-pixel box, each about its own center so a
   ROI the user has already aimed stays aimed.  With "link across images" on
   this is how one resize reaches the whole figure. */
function applyInsetSize(w, h, opts) {
  const o = opts || {};
  const n = Math.max(1, Math.round(S.layout.insetCount) || 1);
  const targets = o.only ? [o.only] : S.images.filter(i => !o.except || i.id !== o.except.id);
  targets.forEach(img => {
    for (let k = 0; k < n; k++) {
      const r = insetRect(img, k);
      img.insets[k] = { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
    }
  });
}

function pixelSizeOf(img) {
  if (img.pixelSize != null) return img.pixelSize;
  return img.meta.pixel_size_um || null;
}

function niceBar(umWide, frac) {
  const target = umWide * frac;
  let best = NICE[0];
  for (const n of NICE) if (n <= target) best = n;
  return best;
}

// the scale bar a panel gets, in µm; null when its image has no pixel size
function barUmOf(p) {
  const px = pixelSizeOf(p.img), SC = S.scale;
  if (!px) return null;
  const umWide = cellSource(p.img, p.cell).w * px;
  return p.cell.source === 'inset' ? (SC.autoInset ? niceBar(umWide, 0.3) : SC.lenInset)
                                   : (SC.auto ? niceBar(umWide, 0.25) : SC.len);
}

/* ---- which channels apply where ----
   visible  = used at all
   inMerge  = contributes to a merge composite
   inInsets = appears in zoomed cut-outs (nuclei are usually off here) */
function chansAll(img) { return chanSettings(img).filter(c => c.visible); }
function chansMerge(img, source) {
  return chanSettings(img).filter(c => c.visible && c.inMerge !== false &&
    (source !== 'inset' || c.inInsets !== false));
}
function chansInsets(img) {
  return chanSettings(img).filter(c => c.visible && c.inInsets !== false);
}

/* ---- build the cell list for one image, per template ----
   A null entry keeps a column slot empty so rows stay aligned when a channel
   is excluded from the cut-outs. */
function cellsForImage(img) {
  const L = S.layout;
  const all = chansAll(img);
  const zoomable = chansInsets(img);
  const hasMerge = chansMerge(img, 'full').length > 1;
  const mk = (kind, channel, source, insetIndex, title) =>
    ({ imageId: img.id, kind, channel, source, insetIndex, title });
  const mergeTitle = 'Merge';

  switch (L.template) {
    case 'channels_merge': {
      const row = all.map(c => mk('channel', c.index, 'full', 0, c.name));
      if (hasMerge) row.push(mk('merge', null, 'full', 0, mergeTitle));
      return [row];
    }
    case 'channels_over_insets': {
      const top = all.map(c => mk('channel', c.index, 'full', 0, c.name));
      const bot = all.map(c => (c.inInsets === false) ? null
                                : mk('channel', c.index, 'inset', 0, c.name));
      if (hasMerge) {
        top.push(mk('merge', null, 'full', 0, mergeTitle));
        bot.push(mk('merge', null, 'inset', 0, mergeTitle));
      }
      return [top, bot];
    }
    case 'merge_inset_row': {
      const row = [mk('merge', null, 'full', 0, mergeTitle)];
      for (let k = 0; k < L.insetCount; k++)
        row.push(mk('merge', null, 'inset', k, `Zoom ${k + 1}`));
      return [row];
    }
    case 'merge_inset_stack': {
      const row = [mk('merge', null, 'full', 0, mergeTitle)];
      zoomable.forEach(c => row.push(mk('channel', c.index, 'inset', 0, c.name)));
      return [row];
    }
    case 'grid':
      return [[mk('merge', null, 'full', 0, img.label || img.meta.name)]];
    case 'channels_columns': {
      const col = all.map(c => mk('channel', c.index, 'full', 0, c.name));
      if (hasMerge) col.push(mk('merge', null, 'full', 0, mergeTitle));
      return [col];
    }
  }
  return [[]];
}

function cellSource(img, cell) {
  return cell.source === 'inset' ? insetRect(img, cell.insetIndex) : fullCrop(img);
}

/* ---- resolve the whole figure into placed rectangles ----
   Each image becomes a self-contained block; blocks are tiled into a grid of
   L.gridCols columns, so "design one cell, repeat it" works for every template.
   refImgs: the images same scale measures against (batch export: every image
   of the batch, though one is laid out at a time); default the figure's own. */
function computeLayout(refImgs) {
  const L = S.layout, LB = S.labels;
  const imgs = figureImages();
  const out = { width: 0, height: 0, panels: [], rows: [], headerCells: [], profiles: [] };
  if (!imgs.length) { out.width = 400; out.height = 200; return out; }

  const pad = L.outerPad, gap = L.gap, H = L.panelSize;
  const gutter = (LB.rowMode === 'left' && L.template !== 'grid') ? LB.rowWidth : 0;
  const titleTop = LB.titleMode === 'top' ? LB.titleSize + 6 : 0;
  const titleEach = LB.titleMode === 'each' ? LB.titleSize + 4 : 0;
  const figTop = LB.figTitle ? LB.figTitleSize + 8 : 0;
  const top0 = pad + figTop + titleTop;
  const cols = Math.max(1, Math.round(L.gridCols) || 1);
  // blank = derived from the gap; set to match a layout drawn elsewhere (an .ai)
  const colGap = L.colGap ?? gap * 3, rowGap = L.rowGap ?? gap * 2;
  const aspect = (img, cell) => {
    if (cell.kind === 'profile') return PROF_ASPECT;
    const s = cellSource(img, cell); return s.w / s.h;
  };
  /* Same scale across images: every overview shows one µm per figure unit, every
     cut-out another.  The largest physical height of each kind keeps the slot
     height; the rest shrink inside their slot.  No pixel size: kept at full size.
     ponytail: rows and columns keep their slot size, so a small image leaves room around it. */
  const umH = (img, cell) => (pixelSizeOf(img) || 0) * cellSource(img, cell).h;
  const ref = { full: 0, inset: 0 };
  if (L.sameScale) (refImgs || imgs).forEach(img => cellsForImage(img).flat().forEach(c => {
    if (c) ref[c.source] = Math.max(ref[c.source], umH(img, c));
  }));
  const shrink = (img, cell) => (cell.kind !== 'profile' && ref[cell.source] && umH(img, cell))
    ? umH(img, cell) / ref[cell.source] : 1;
  const natW = (img, cell, h) => h * shrink(img, cell) * aspect(img, cell);
  out.unscaled = L.sameScale ? imgs.filter(i => !pixelSizeOf(i)) : [];
  // a line profile is one more cell, after every other column (row, in images as columns)
  const profCell = (img) => ({ imageId: img.id, kind: 'profile', source: 'full', insetIndex: 0, title: 'Profile' });
  // a first line grows the figure only once it is let go: the centered canvas would slide under the drag
  const hasProf = (img) => L.showProfiles && !!img.profile &&
    !(typeof drag !== 'undefined' && drag && drag.mode === 'draw-prof' && drag.img === img && !drag.prev);
  /* A panel never stretches what it shows.  The grid hands out a slot; the panel
     takes its own source aspect inside it and sits centered, so a cut-out that is
     no longer square comes out as a rectangle rather than a squashed square. */
  const fit = (img, cell, x, y, slotW, slotH) => {
    const a = aspect(img, cell), k = shrink(img, cell);
    let w = slotH * k * a, h = slotH * k;
    if (w > slotW + 1e-6) { w = slotW; h = slotW / a; }
    return { x: x + (slotW - w) / 2, y: y + (slotH - h) / 2, w, h };
  };

  // ---- images as columns: a single shared grid rather than per-image blocks ----
  if (L.template === 'channels_columns') {
    const grid = imgs.map(img => cellsForImage(img)[0]);
    const nBase = Math.max(...grid.map(g => g.length));
    grid.forEach((g, ci) => { if (hasProf(imgs[ci])) { while (g.length < nBase) g.push(null); g.push(profCell(imgs[ci])); } });
    const nRows = Math.max(...grid.map(g => g.length));
    const cw = grid.map((cells, ci) => {      // the profile takes the column's width, not its own
      let w = 0; cells.forEach(c => { if (c && c.kind !== 'profile') w = Math.max(w, natW(imgs[ci], c, H)); });
      return w;
    });
    let x = pad + gutter;
    grid.forEach((cells, ci) => {
      cells.forEach((cell, ri) => {
        if (!cell) return;
        const b = fit(imgs[ci], cell, x, top0 + ri * (H + gap), cw[ci], H);
        if (cell.kind === 'profile') { out.profiles.push({ img: imgs[ci], x: b.x, y: b.y, w: b.w, h: b.h }); return; }
        out.panels.push({ img: imgs[ci], cell, x: b.x, y: b.y, w: b.w, h: b.h,
                          row: ri, subrow: 0, col: ci,
                          first: ci === 0, last: ci === grid.length - 1 });
      });
      out.headerCells.push({ cell: { title: imgs[ci].label || imgs[ci].meta.name, kind: 'merge' },
                             x, w: cw[ci], key: `hdr/${imgs[ci].id}` });
      x += cw[ci] + gap;
    });
    for (let ri = 0; ri < nRows; ri++) {          // the gutter names channels here
      const c = grid[0][ri];
      out.rows.push({ img: imgs[0], y: top0 + ri * (H + gap), h: H, row: ri,
                      label: c ? c.title : '', labelX: pad + gutter - 8 });
    }
    out.width = pad * 2 + gutter + cw.reduce((a, b) => a + b, 0) + (cw.length - 1) * gap;
    out.height = top0 + nRows * (H + gap) - gap + pad;
    return out;
  }

  // ---- one block per image ----
  const blocks = imgs.map(img => cellsForImage(img));
  let place, blockW = 0, blockH = 0, colX = null, colW = null;

  if (L.template === 'merge_inset_stack') {
    let n = 1;
    blocks.forEach(b => { n = Math.max(n, b[0].length - 1); });
    const insetH = (H - (n - 1) * gap) / n;
    let mergeW = 0, insetW = 0;
    imgs.forEach(img => {
      mergeW = Math.max(mergeW, natW(img, { source: 'full' }, H));
      insetW = Math.max(insetW, natW(img, { source: 'inset', insetIndex: 0 }, insetH));
    });
    const profW = imgs.some(hasProf) ? H * PROF_ASPECT : 0;
    blockW = mergeW + gap + insetW + (profW ? gap + profW : 0);
    blockH = H;
    place = (img, rows, bx, by, bi) => {
      const cells = rows[0];
      if (hasProf(img)) {
        const b = fit(img, profCell(img), bx + mergeW + gap + insetW + gap, by, profW, H);
        out.profiles.push({ img, x: b.x, y: b.y, w: b.w, h: b.h });
      }
      const m = fit(img, cells[0], bx, by, mergeW, H);
      out.panels.push({ img, cell: cells[0], x: m.x, y: m.y, w: m.w, h: m.h,
                        row: bi, subrow: 0, col: 0, first: true, last: false });
      cells.slice(1).forEach((cell, k) => {
        const b = fit(img, cell, bx + mergeW + gap, by + k * (insetH + gap), insetW, insetH);
        out.panels.push({ img, cell, x: b.x, y: b.y, w: b.w, h: b.h,
                          row: bi, subrow: 0, col: 1 + k,
                          first: false, last: k === cells.length - 2 });
      });
    };
  } else {
    const nBase = Math.max(...blocks.map(b => Math.max(...b.map(r => r.length))));
    blocks.forEach((b, bi) => {
      if (!hasProf(imgs[bi])) return;
      while (b[0].length < nBase) b[0].push(null);
      b[0].push(profCell(imgs[bi]));
    });
    const nCols = Math.max(...blocks.map(b => Math.max(...b.map(r => r.length))));
    colW = new Array(nCols).fill(0);
    blocks.forEach((rows, bi) => rows.forEach(cells => cells.forEach((cell, ci) => {
      if (cell) colW[ci] = Math.max(colW[ci], natW(imgs[bi], cell, H));
    })));
    colX = []; let acc = 0;
    for (let c = 0; c < nCols; c++) { colX.push(acc); acc += colW[c] + gap; }
    blockW = acc - gap;
    const nRows = Math.max(...blocks.map(b => b.length));
    blockH = nRows * (H + titleEach) + (nRows - 1) * gap;
    place = (img, rows, bx, by, bi) => {
      rows.forEach((cells, ri) => {
        const rowY = by + ri * (H + titleEach + gap) + titleEach;
        cells.forEach((cell, ci) => {
          if (!cell) return;
          const b = fit(img, cell, bx + colX[ci], rowY, colW[ci], H);
          if (cell.kind === 'profile') { out.profiles.push({ img, x: b.x, y: b.y, w: b.w, h: b.h }); return; }
          out.panels.push({ img, cell, x: b.x, y: b.y, w: b.w, h: b.h,
                            row: bi, subrow: ri, col: ci,
                            first: ci === 0 && ri === 0, last: ci === cells.length - 1 });
        });
      });
    };
  }

  const cellW = gutter + blockW;
  const nGridRows = Math.ceil(imgs.length / cols);
  imgs.forEach((img, bi) => {
    const gc = bi % cols, gr = (bi / cols) | 0;
    const bx = pad + gc * (cellW + colGap) + gutter;
    const by = top0 + gr * (blockH + rowGap);
    place(img, blocks[bi], bx, by, bi);
    out.rows.push({ img, y: by, h: blockH, row: bi,
                    label: img.label || img.meta.name, labelX: bx - 8 });
  });

  const usedCols = Math.min(cols, imgs.length);
  out.width = pad * 2 + usedCols * cellW + (usedCols - 1) * colGap;
  out.height = top0 + nGridRows * (blockH + rowGap) - rowGap + pad;

  if (LB.titleMode === 'top' && colX) {
    for (let gc = 0; gc < usedCols; gc++) {
      const bx = pad + gc * (cellW + colGap) + gutter;
      blocks[gc][0].forEach((cell, ci) => {
        if (cell) out.headerCells.push({ cell, x: bx + colX[ci], w: colW[ci],
                                         key: `hdr/${gc}/${cellKey(cell)}` });
      });
    }
  }
  return out;
}

// ============================================================== render plan
function chanSpec(img, c) {
  return { index: c.index, color: c.color, black: +c.black, white: +c.white,
           gamma: +c.gamma, gain: +c.gain, ...(c.lut ? { lut: c.lut } : {}) };
}

function monoApplies(cell) {
  const m = S.layout.mono;
  return m === 'all' || (m === 'insets' && cell.source === 'inset');
}

function panelChannels(img, cell) {
  let out;
  if (cell.kind === 'channel') {
    const c = chanSettings(img).find(x => x.index === cell.channel);
    out = c ? [chanSpec(img, c)] : [];
  } else {
    out = chansMerge(img, cell.source).map(c => chanSpec(img, c));
  }
  // a lone channel can be drawn in gray instead of its own color
  if (out.length === 1 && monoApplies(cell)) {
    out = [Object.assign({}, out[0], { color: S.layout.monoColor })];
  }
  return out;
}

function letterFor(i, style) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const s = A[i % 26] + (i >= 26 ? String(i / 26 | 0) : '');
  return style.startsWith('lower') ? s.toLowerCase() : s;
}

/* ---- hand-placed labels ----
   Every text item carries a stable key, and S.textOffsets[key] holds the nudge it
   was dragged by plus its rotation, so hand placement survives a relayout. */
function cellKey(cell) {
  return `${cell.kind}${cell.channel ?? ''}/${cell.source}/${cell.insetIndex || 0}`;
}
function textItem(key, it) {
  const o = S.textOffsets[key];
  if (o) {
    it.x += o.dx || 0;
    it.y += o.dy || 0;
    if (o.rot) it.rotate = (it.rotate || 0) + o.rot;
  }
  it.key = key;
  return it;
}
function labelOffset(key) {
  let o = S.textOffsets[key];
  if (!o) o = S.textOffsets[key] = { dx: 0, dy: 0, rot: 0 };
  return o;
}

/* Every label of the same kind -- all row labels, all channel titles, all scale
   captions -- so one turn or one nudge lands on the whole figure and they stay
   aligned with each other.  Untick "apply to every label of the same kind" to
   place one on its own. */
function labelPeers(key) {
  if (!S.labels.linkLabels || !lastPlan) return [key];
  const kind = key.split('/')[0];
  const set = new Set([key]);
  lastPlan.items.forEach(i => {
    if (i.type === 'text' && i.key && i.key.split('/')[0] === kind) set.add(i.key);
  });
  return [...set];
}
function setLabelOffset(key, patch) {
  labelPeers(key).forEach(k => Object.assign(labelOffset(k), patch));
}

/* ---- marks ----
   An arrow, arrowhead, asterisk, text, box or ellipse belongs to its image, in the
   source pixels the crop and cut-outs use: {kind, x, y, x2, y2, color, width, size,
   text, insets}.  (x, y)-(x2, y2) is the drag -- tail to tip, or the box's corners.
   Each panel showing the spot draws it there, line width and size in figure units
   so a cut-out does not fatten it; not at all when the anchor (tip, center, the
   point) is outside the panel, and clipped to the panel otherwise. */
function toPanel(p, src, x, y) {
  return [p.x + (x - src.x) / src.w * p.w, p.y + (y - src.y) / src.h * p.h];
}
function markItems(m, p, src) {
  if (m.insets === false && p.cell.source === 'inset') return [];
  const tip = m.kind === 'arrow' || m.kind === 'head', box = m.kind === 'box' || m.kind === 'ellipse';
  const ax = box ? (m.x + m.x2) / 2 : tip ? m.x2 : m.x, ay = box ? (m.y + m.y2) / 2 : tip ? m.y2 : m.y;
  if (ax < src.x || ax > src.x + src.w || ay < src.y || ay > src.y + src.h) return [];
  const [x1, y1] = toPanel(p, src, m.x, m.y), [x2, y2] = toPanel(p, src, m.x2, m.y2);
  const s = +m.size || 12, col = m.color || '#ffffff';
  const clip = { x: p.x, y: p.y, w: p.w, h: p.h };
  const base = { stroke: col, stroke_width: +m.width || 1, clip };
  const line = (ax, ay, bx, by) => Object.assign({ type: 'line', x1: ax, y1: ay, x2: bx, y2: by }, base);
  if (tip) {
    let dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy);
    // no drag (snapped to zero length at mouseup, so every panel agrees): point down-left, from three sizes out
    const click = m.x === m.x2 && m.y === m.y2;
    if (click) { dx = -1; dy = 1; L = Math.SQRT2; }
    const ux = dx / L, uy = dy / L, bx = x2 - ux * s, by = y2 - uy * s, hw = s * 0.4;
    const head = { type: 'poly', closed: true, fill: col, stroke: 'none', stroke_width: 0, clip,
                   points: [[x2, y2], [bx - uy * hw, by + ux * hw], [bx + uy * hw, by - ux * hw]] };
    if (m.kind === 'head') return [head];
    // the shaft stops inside the head, so its square end never shows past the tip
    return [line(click ? x2 - ux * 3 * s : x1, click ? y2 - uy * 3 * s : y1,
                 x2 - ux * s * 0.5, y2 - uy * s * 0.5), head];
  }
  if (m.kind === 'asterisk')
    return [90, 30, 150].map(a => {
      const c = Math.cos(a * Math.PI / 180) * s / 2, d = Math.sin(a * Math.PI / 180) * s / 2;
      return line(x1 - c, y1 - d, x1 + c, y1 + d);
    });
  if (m.kind === 'text')
    return [{ type: 'text', x: x1, y: y1 + s * 0.355, text: m.text || '', fill: col, size: s,
              family: S.labels.font, weight: 'normal', anchor: 'middle', baseline: 'alphabetic', clip }];
  if (m.kind === 'box')
    return [Object.assign({ type: 'poly', closed: true, fill: 'none',
                            points: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]] }, base)];
  if (m.kind === 'ellipse')
    return [Object.assign({ type: 'ellipse', cx: (x1 + x2) / 2, cy: (y1 + y2) / 2,
                            rx: Math.abs(x2 - x1) / 2, ry: Math.abs(y2 - y1) / 2, fill: 'none' }, base)];
  return [];
}

/* The mark drawn under pt (lastPlan's layout lists where each one landed), near
   its line rather than anywhere in its box, so a box mark does not swallow clicks. */
function markAt(pt) {
  const hits = (lastPlan && lastPlan._layout.marks) || [];
  const tol = 5 / S.zoom;
  for (let i = hits.length - 1; i >= 0; i--) {
    const { m, p, src } = hits[i];
    if (pt.x < p.x || pt.x > p.x + p.w || pt.y < p.y || pt.y > p.y + p.h) continue;  // the clip hides it there
    const [x1, y1] = toPanel(p, src, m.x, m.y), [x2, y2] = toPanel(p, src, m.x2, m.y2);
    const s = +m.size || 12, near = (x, y, r) => Math.hypot(pt.x - x, pt.y - y) <= r;
    let hit = false;
    if (m.kind === 'arrow') {
      const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy || 1;
      const t = clamp(((pt.x - x1) * dx + (pt.y - y1) * dy) / L2, 0, 1);
      hit = near(x1 + t * dx, y1 + t * dy, tol) || near(x2, y2, s);
    } else if (m.kind === 'head') hit = near(x2, y2, s);
    else if (m.kind === 'asterisk') hit = near(x1, y1, s / 2 + tol);
    else if (m.kind === 'text')
      hit = Math.abs(pt.x - x1) <= s * (m.text || '').length * 0.3 + tol && Math.abs(pt.y - y1) <= s * 0.6;
    else if (m.kind === 'box') {
      const l = Math.min(x1, x2), r = Math.max(x1, x2), t = Math.min(y1, y2), b = Math.max(y1, y2);
      const inside = (g) => pt.x >= l - g && pt.x <= r + g && pt.y >= t - g && pt.y <= b + g;
      hit = inside(tol) && !inside(-tol);
    } else if (m.kind === 'ellipse') {
      const rx = Math.max(1, Math.abs(x2 - x1) / 2), ry = Math.max(1, Math.abs(y2 - y1) / 2);
      const r = Math.hypot((pt.x - (x1 + x2) / 2) / rx, (pt.y - (y1 + y2) / 2) / ry);
      hit = Math.abs(r - 1) * Math.min(rx, ry) <= tol;
    }
    if (hit) return hits[i];
  }
  return null;
}

const MARK_KEYS = ['kind', 'color', 'width', 'size', 'text', 'insets'];
function pickMark(m) {
  selMark = m;
  if (!m) return;
  MARK_KEYS.forEach(k => { if (m[k] !== undefined) S.mark[k] = m[k]; });
  MARK_KEYS.forEach(k => { const el = $('mark-' + k); if (el && el._sync) el._sync(); });
}

/* ---- line profiles ----
   img.profile = {x1, y1, x2, y2} in the same source pixels as the crop and marks.
   The line is drawn on the image's overview panels; its values come from the
   server at full resolution, cached per line, and are plotted -- vector items
   only -- in one extra cell of the image's block. */
const PROF_ASPECT = 1.4;
const profCache = new Map();    // line key -> {promise, data once it has come}
function profileFetch(img) {
  const p = img.profile, px = pixelSizeOf(img);
  const key = JSON.stringify([img.id, img.rotation || 0, px, p.x1, p.y1, p.x2, p.y2]);
  let e = profCache.get(key);
  if (!e) {
    if (profCache.size > 64) profCache.clear();   // ponytail: drop all, an LRU if lines get many
    e = {};
    e.promise = jpost(`/api/image/${img.id}/profile`, {
      x1: p.x1, y1: p.y1, x2: p.x2, y2: p.y2, rotation: img.rotation || 0, pixel_size: px,
      n: Math.min(4096, Math.ceil(Math.hypot(p.x2 - p.x1, p.y2 - p.y1)) + 1),   // a sample per pixel
    }).then(d => {
      if (d.error) throw new Error(d.error);
      e.data = d; refresh(true); return d;
    });
    e.promise.catch(err => { profCache.delete(key); status('profile: ' + err.message); });   // the next redraw asks again
    profCache.set(key, e);
  }
  return e;
}
// the line on an overview panel, thin, in the cut-out color, with a tick across each end
function profileLineItems(pr, p, src) {
  const [x1, y1] = toPanel(p, src, pr.x1, pr.y1), [x2, y2] = toPanel(p, src, pr.x2, pr.y2);
  const L = Math.hypot(x2 - x1, y2 - y1) || 1, nx = -(y2 - y1) / L * 3, ny = (x2 - x1) / L * 3;
  const clip = { x: p.x, y: p.y, w: p.w, h: p.h };
  const line = (ax, ay, bx, by) => ({ type: 'line', x1: ax, y1: ay, x2: bx, y2: by,
                                      stroke: S.layout.insetColor, stroke_width: 1, clip });
  return [line(x1, y1, x2, y2), line(x1 - nx, y1 - ny, x1 + nx, y1 + ny), line(x2 - nx, y2 - ny, x2 + nx, y2 + ny)];
}
// the profile line under pt: end 1 or 2 near an end, 0 along it
function profileAt(pt) {
  const hits = (lastPlan && lastPlan._layout.profLines) || [], tol = 5 / S.zoom;
  for (let i = hits.length - 1; i >= 0; i--) {
    const { img, p, src } = hits[i], pr = img.profile;
    // the line is clipped to its panel, so a part outside it is not there to grab
    if (pt.x < p.x || pt.x > p.x + p.w || pt.y < p.y || pt.y > p.y + p.h) continue;
    const [x1, y1] = toPanel(p, src, pr.x1, pr.y1), [x2, y2] = toPanel(p, src, pr.x2, pr.y2);
    const near = (x, y) => Math.hypot(pt.x - x, pt.y - y) <= tol;
    if (near(x1, y1)) return Object.assign({ end: 1 }, hits[i]);
    if (near(x2, y2)) return Object.assign({ end: 2 }, hits[i]);
    const dx = x2 - x1, dy = y2 - y1, t = clamp(((pt.x - x1) * dx + (pt.y - y1) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    if (near(x1 + t * dx, y1 + t * dy)) return Object.assign({ end: 0 }, hits[i]);
  }
  return null;
}
function niceStep(r) {
  const p = 10 ** Math.floor(Math.log10(r > 0 ? r : 1)), m = (r > 0 ? r : 1) / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
}
// a color-scale channel plots in its scale's color at 70 %
function profileChans(img) {
  const hex = (rgb) => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
  return chansAll(img).map(c => ({ index: c.index,
    color: c.lut && LUTS[c.lut] ? hex(LUTS[c.lut][Math.floor(0.7 * 255 + 0.5)]) : c.color }));
}
/* The plot in box b: axes, ticks at nice steps, one polyline per channel.
   d = the server's {distance, unit, values[channel]}; o = {normalize, color,
   font, size, vs (value_scale)}.  Widths of labels are estimated (0.6 em). */
function profileItems(b, d, chans, o) {
  const s = o.size, col = o.color, n = d.distance.length, xMax = d.distance[n - 1] || 1;
  const ys = chans.map(c => (d.values[c.index] || []).map(v => v / (o.vs || 1))).map(v => {
    if (!o.normalize) return v;
    const lo = Math.min(...v), hi = Math.max(...v);
    return v.map(u => (hi > lo ? (u - lo) / (hi - lo) : 0));
  });
  const top = o.normalize ? 1 : Math.max(0, ...ys.map(v => Math.max(0, ...v))) || 1;
  const ty = niceStep(top / 4), yHi = o.normalize ? 1 : Math.ceil(top / ty - 1e-9) * ty, tx = niceStep(xMax / 4);
  const yt = [], xt = [];
  for (let i = 0; i * ty <= yHi + 1e-9; i++) yt.push(i * ty);
  for (let i = 0; i * tx <= xMax + 1e-9; i++) xt.push(i * tx);
  const wOf = (v) => formatNum(v).length * s * 0.6;
  const x0 = b.x + s * 1.2 + Math.max(...yt.map(wOf)) + 5, x1 = b.x + b.w - wOf(xt[xt.length - 1]) / 2 - 2;
  const y0 = b.y + s * 0.6, y1 = b.y + b.h - s * 2.2 - 4;
  const X = (v) => x0 + v / xMax * (x1 - x0), Y = (v) => y1 - v / yHi * (y1 - y0);
  const line = (ax, ay, bx, by) => ({ type: 'line', x1: ax, y1: ay, x2: bx, y2: by, stroke: col, stroke_width: 0.75 });
  const text = (x, y, t, anchor, baseline, rotate) => ({ type: 'text', x, y, text: t, fill: col, size: s,
    family: o.font, weight: 'normal', anchor, baseline, ...(rotate ? { rotate } : {}) });
  const out = [line(x0, y0, x0, y1), line(x0, y1, x1, y1)];
  xt.forEach(v => out.push(line(X(v), y1, X(v), y1 + 3), text(X(v), y1 + 4 + s * 0.8, formatNum(v), 'middle', 'alphabetic')));
  yt.forEach(v => out.push(line(x0 - 3, Y(v), x0, Y(v)), text(x0 - 5, Y(v), formatNum(v), 'end', 'middle')));
  out.push(text((x0 + x1) / 2, b.y + b.h - s * 0.25, `distance (${d.unit})`, 'middle', 'alphabetic'));
  out.push(text(b.x + s * 0.8, (y0 + y1) / 2, o.normalize ? 'normalized' : 'intensity', 'middle', 'alphabetic', -90));
  chans.forEach((c, i) => out.push({ type: 'poly', closed: false, fill: 'none', stroke: c.color, stroke_width: 1,
                                     points: ys[i].map((v, k) => [X(d.distance[k]), Y(v)]) }));
  return out;
}
async function downloadProfileCsv() {
  const img = activeImage();
  if (!img || !img.profile) { status('draw a line with the Profile tool (P) first'); return; }
  const d = await profileFetch(img).promise.catch(() => null);
  if (!d) return;
  const vs = img.meta.value_scale || 1, names = chanSettings(img);
  const head = [`distance (${d.unit})`].concat(d.values.map((_, c) => {
    const nm = (names.find(x => x.index === c) || {}).name || `channel ${c + 1}`;
    return /[",\n]/.test(nm) ? `"${nm.replace(/"/g, '""')}"` : nm;
  }));
  const rows = d.distance.map((x, k) => [x].concat(d.values.map(v => v[k] / vs)).join(','));
  const name = img.meta.name.replace(/\.[^.]+$/, '').replace(/\.ome$/i, '') + '_profile.csv';
  downloadText([head.join(',')].concat(rows).join('\n') + '\n', name);
  status(`saved ${name}`);
}

function buildPlan(refImgs) {
  const L = S.layout, LB = S.labels, SC = S.scale;
  const lay = computeLayout(refImgs);
  const items = [];
  const bg = L.bgTransparent ? 'none' : L.bg;
  const fontFamily = LB.font;
  let letterIdx = 0;

  // figure title
  if (LB.figTitle) {
    items.push(textItem('fig', { type: 'text', x: lay.width / 2, y: L.outerPad + LB.figTitleSize,
                 text: LB.figTitle, fill: LB.figTitleColor, size: LB.figTitleSize,
                 family: fontFamily, weight: 'bold', anchor: 'middle', baseline: 'alphabetic' }));
  }

  // column headers
  if (LB.titleMode === 'top' && lay.headerCells.length) {
    const yTitle = L.outerPad + (LB.figTitle ? LB.figTitleSize + 8 : 0) + LB.titleSize;
    lay.headerCells.forEach(hc => {
      items.push(textItem(hc.key, { type: 'text', x: hc.x + hc.w / 2, y: yTitle,
                   text: hc.cell.title || '',
                   fill: LB.titleByChannel ? titleColorOf(hc.cell) : LB.titleColor,
                   size: LB.titleSize, family: fontFamily,
                   weight: LB.titleBold ? 'bold' : 'normal',
                   anchor: 'middle', baseline: 'alphabetic' }));
    });
  }

  // row labels
  const rowMode = (L.template === 'grid' && LB.rowMode === 'left') ? 'inside' : LB.rowMode;
  if (rowMode === 'left') {
    lay.rows.forEach(r => {
      const label = r.label != null ? r.label : (r.img.label || r.img.meta.name);
      const rk = `row/${r.img.id}/${r.row}`;
      if (LB.rowRotate) {
        items.push(textItem(rk, { type: 'text',
                     x: (r.labelX != null ? r.labelX - 2 : L.outerPad), y: r.y + r.h / 2,
                     text: label, fill: LB.rowColor, size: LB.rowSize, family: fontFamily,
                     weight: 'normal', italic: LB.rowItalic, anchor: 'middle',
                     baseline: 'alphabetic', rotate: -90 }));
      } else {
        items.push(textItem(rk, { type: 'text',
                     x: (r.labelX != null ? r.labelX : L.outerPad + LB.rowWidth - 8),
                     y: r.y + r.h / 2, text: label, fill: LB.rowColor, size: LB.rowSize,
                     family: fontFamily, weight: 'normal', italic: LB.rowItalic,
                     anchor: 'end', baseline: 'middle' }));
      }
    });
  }

  // panels + overlays
  const barTL = new Set(SC.on && SC.corner === 'tl' ? pickScalebarPanels(lay) : []);
  lay.panels.forEach(p => {
    const img = p.img, cell = p.cell, src = cellSource(img, cell);
    items.push({
      type: 'panel', id: `${img.meta.name}-${cell.kind}${cell.channel ?? ''}-${cell.source}`,
      x: p.x, y: p.y, w: p.w, h: p.h,
      image_id: img.id, rotation: img.rotation || 0,
      src: { x: src.x, y: src.y, w: src.w, h: src.h },
      channels: panelChannels(img, cell), blend: S.blend, invert: S.invert,
      background: L.bgTransparent ? '#000000' : L.bg,
    });

    if (cell.source === 'inset' && L.insetBorder) {
      items.push({ type: 'rect', x: p.x, y: p.y, w: p.w, h: p.h, fill: 'none',
                   stroke: L.insetColor, stroke_width: L.insetStroke });
    }
    if (LB.titleMode === 'each') {
      items.push(textItem(`te/${img.id}/${cellKey(cell)}`,
                 { type: 'text', x: p.x + p.w / 2, y: p.y - 4, text: cell.title || '',
                   fill: LB.titleByChannel ? titleColorOf(cell) : LB.titleColor,
                   size: LB.titleSize, family: fontFamily,
                   weight: LB.titleBold ? 'bold' : 'normal', anchor: 'middle',
                   baseline: 'alphabetic' }));
    }
    if (LB.titleMode === 'inside' && !(LB.titleFirstOnly && p.row !== 0)) {
      items.push(textItem(`ti/${img.id}/${cellKey(cell)}`,
                 { type: 'text', x: p.x + 6, y: p.y + LB.titleSize + 3, text: cell.title || '',
                   fill: LB.titleByChannel ? titleColorOf(cell) : LB.titleColor,
                   size: LB.titleSize, family: fontFamily,
                   weight: LB.titleBold ? 'bold' : 'normal', anchor: 'start',
                   baseline: 'alphabetic' }));
    }
    if ((rowMode === 'inside' || rowMode === 'inside_top') && p.first) {
      items.push(textItem(`ri/${img.id}`,
                 { type: 'text', x: p.x + 6,
                   y: rowMode === 'inside_top' ? p.y + LB.rowSize + 3 : p.y + p.h - 6,
                   text: img.label || img.meta.name, fill: LB.rowColor, size: LB.rowSize,
                   family: fontFamily, italic: LB.rowItalic, weight: 'bold',
                   anchor: 'start', baseline: 'alphabetic' }));
    }
    // a frame's time stamp, in the scale bar caption's color, size and halo
    const stamp = LB.stampInPanel && cell.source === 'full' && stampText(img.src, img.meta);
    if (stamp) {
      items.push(textItem(`ts/${img.id}/${cellKey(cell)}`,
                 { type: 'text', x: p.x + 6, y: stampY(p, rowMode, barTL.has(p)), text: stamp,
                   fill: SC.color, stroke: contrastTo(SC.color), stroke_width: 1,
                   size: SC.labelSize, family: fontFamily, weight: 'normal',
                   anchor: 'start', baseline: 'alphabetic' }));
    }
  });

  // ROI boxes + leader lines drawn on the parent panels
  if (L.insetBox) {
    lay.panels.filter(p => p.cell.source === 'full').forEach(p => {
      const img = p.img, crop = fullCrop(img);
      const targets = lay.panels.filter(q => q.img.id === img.id && q.cell.source === 'inset');
      const seen = new Set();
      targets.forEach(q => {
        if (seen.has(q.cell.insetIndex)) return;
        seen.add(q.cell.insetIndex);
        const r = insetRect(img, q.cell.insetIndex);
        const sx = p.x + (r.x - crop.x) / crop.w * p.w;
        const sy = p.y + (r.y - crop.y) / crop.h * p.h;
        const sw = r.w / crop.w * p.w, sh = r.h / crop.h * p.h;
        items.push({ type: 'rect', x: sx, y: sy, w: sw, h: sh, fill: 'none',
                     stroke: L.insetColor, stroke_width: L.insetStroke });
        if (L.insetLeader && q.x > p.x) {
          items.push({ type: 'line', x1: sx + sw, y1: sy, x2: q.x, y2: q.y,
                       stroke: L.insetColor, stroke_width: L.insetStroke * 0.7, dash: '3 3' });
          items.push({ type: 'line', x1: sx + sw, y1: sy + sh, x2: q.x, y2: q.y + q.h,
                       stroke: L.insetColor, stroke_width: L.insetStroke * 0.7, dash: '3 3' });
        }
      });
    });
  }

  // marks, on every panel of their image that shows the spot
  lay.marks = [];
  lay.panels.forEach(p => {
    const src = cellSource(p.img, p.cell);
    (p.img.marks || []).forEach(m => {
      const its = markItems(m, p, src);
      if (its.length) { items.push(...its); lay.marks.push({ img: p.img, m, p, src }); }
    });
  });

  // line profiles: the line on the overview panels, the plot in the image's extra cell
  lay.profLines = [];
  if (L.showProfiles) {
    lay.panels.forEach(p => {
      if (!p.img.profile || p.cell.source !== 'full') return;
      const src = cellSource(p.img, p.cell);
      items.push(...profileLineItems(p.img.profile, p, src));
      lay.profLines.push({ img: p.img, p, src });
    });
  }
  lay.profiles.forEach(b => {
    if (drag && drag.prof === b.img) return;          // read again once the line is let go
    const e = profileFetch(b.img);
    if (e.data) items.push(...profileItems(b, e.data, profileChans(b.img),
      { normalize: L.profNormalize, color: LB.rowColor, font: fontFamily, size: LB.titleSize,
        vs: b.img.meta.value_scale || 1 }));
  });

  // scale bars
  if (SC.on) {
    const chosen = pickScalebarPanels(lay);
    chosen.forEach(p => {
      const barUm = barUmOf(p);
      if (!barUm || barUm <= 0) return;
      const umWide = cellSource(p.img, p.cell).w * pixelSizeOf(p.img);
      const barLen = barUm / umWide * p.w;
      const m = SC.margin, th = SC.thick;
      const right = SC.corner.endsWith('r');
      const bottom = SC.corner.startsWith('b');
      const bx = right ? p.x + p.w - m - barLen : p.x + m;
      const by = bottom ? p.y + p.h - m - th : p.y + m;
      const halo = contrastTo(SC.color);
      items.push({ type: 'rect', x: bx, y: by, w: barLen, h: th,
                   fill: SC.color, stroke: halo, stroke_width: 0.75 });
      if (SC.label) {
        const txt = SC.units === 'nm' ? `${Math.round(barUm * 1000)} nm`
                                      : `${formatNum(barUm)} µm`;
        items.push(textItem(`sb/${p.img.id}/${cellKey(p.cell)}`,
                   { type: 'text', x: bx + barLen / 2,
                     y: bottom ? by - 3 : by + th + SC.labelSize + 1,
                     text: txt, fill: SC.color, stroke: halo, stroke_width: 1,
                     size: SC.labelSize, family: fontFamily,
                     weight: 'normal', anchor: 'middle', baseline: 'alphabetic' }));
      }
    });
  }

  // panel letters
  if (LB.letters !== 'none') {
    const perPanel = LB.letters === 'upper_all';
    lay.panels.forEach(p => {
      if (!perPanel && !p.first) return;
      items.push(textItem(`ltr/${p.img.id}/${cellKey(p.cell)}`,
                 { type: 'text', x: p.x + 4, y: p.y + LB.letterSize + 1,
                   text: letterFor(letterIdx++, LB.letters), fill: '#ffffff',
                   size: LB.letterSize, family: fontFamily, weight: 'bold',
                   anchor: 'start', baseline: 'alphabetic' }));
    });
  }

  // color bar: a strip right of the figure, beside its first panel, ticks at the
  // black and white points; the figure grows to the right to hold it
  const cb = LB.cbar && lay.panels.length && cbarSource();
  if (cb) {
    const p0 = lay.panels[0], vs = cb.img.meta.value_scale || 1, sz = LB.titleSize;
    const x = lay.width - L.outerPad + 8, w = 10;
    items.push({ type: 'gradient', x, y: p0.y, w, h: p0.h, colors: cbarColors(cb.c) });
    let tw = 0;
    [[cb.c.white, p0.y, 'cb/hi'], [cb.c.black, p0.y + p0.h, 'cb/lo']].forEach(([v, y, key]) => {
      const t = formatNum(v / vs);
      items.push({ type: 'line', x1: x + w, y1: y, x2: x + w + 3, y2: y, stroke: LB.rowColor, stroke_width: 0.75 });
      items.push(textItem(key, { type: 'text', x: x + w + 5, y, text: t, fill: LB.rowColor, size: sz,
                   family: fontFamily, weight: 'normal', anchor: 'start', baseline: 'middle' }));
      tw = Math.max(tw, t.length * sz * 0.6);   // ponytail: estimated width, no font metrics here
    });
    let right = x + w + 5 + tw;
    if (LB.cbarTitle) {
      items.push(textItem('cbt', { type: 'text', x: right + 4 + sz * 0.8, y: p0.y + p0.h / 2,
                   text: LB.cbarTitle, fill: LB.rowColor, size: sz, family: fontFamily,
                   weight: 'normal', anchor: 'middle', baseline: 'alphabetic', rotate: -90 }));
      right += 4 + sz;
    }
    lay.width = right + L.outerPad;
  }

  return {
    width: lay.width, height: lay.height, background: bg, dpi: S.exp.dpi,
    physical_width_mm: S.exp.widthMm, allow_upsample: S.exp.upsample,
    font_family: fontFamily, items, _layout: lay,
  };
}

/* The color bar's channel: the chosen channel index of the image it was picked
   on (else the first figure image that has it), or the first color-scale channel. */
function cbarSource() {
  const want = S.labels.cbarChannel, imgs = figureImages();
  const mine = imgs.find(i => imageKey(i.meta.path, i.src) === S.labels.cbarImage);
  for (const img of mine ? [mine, ...imgs] : imgs)
    for (const c of chanSettings(img))
      if (want == null || want === '' ? c.lut : c.index === +want) return { img, c };
  return null;
}
// the strip, white point at the top: lutFor's own colors along black..white
function cbarColors(c) {
  const l = lutFor(c), out = [];
  for (let i = 0; i < 256; i++) {
    const v = clamp(Math.round(+c.black + (c.white - c.black) * (255 - i) / 255), 0, 65535);
    const rgb = [l.R[v], l.G[v], l.B[v]];
    out.push(S.invert ? rgb.map(u => 255 - u) : rgb);
  }
  return out;
}
function refreshCbarChannels() {
  const el = $('cbar-channel'), img = activeImage();
  if (!el) return;
  el.innerHTML = '<option value="">first color scale</option>' + (img ? chanSettings(img) : [])
    .map(c => `<option value="${c.index}">${escapeHtml(c.name)}</option>`).join('');
  if (el._sync) el._sync();
}

// Rec. 709 luma: picks the halo that makes the bar readable on either background.
function contrastTo(hex) {
  const h = (hex || '#ffffff').replace('#', '');
  const n = h.length === 3 ? h.split('').map(c => parseInt(c + c, 16)) : [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
  return (0.2126 * n[0] + 0.7152 * n[1] + 0.0722 * n[2]) > 140 ? '#000000' : '#ffffff';
}
function formatNum(v) { return (Math.round(v * 100) / 100).toString(); }

function titleColorOf(cell) {
  if (cell.kind === 'merge') return S.labels.titleColor;
  const c = chanSettings(activeImage()).find(x => x.index === cell.channel);
  return c && !c.lut ? c.color : S.labels.titleColor;
}

/* Titles, row labels and the figure title sit on the canvas rather than on an
   image, so they have to contrast with it: white text on a white background is
   the one setting that makes a figure look empty.  Only pure black and pure
   white are moved, so a color actually picked in the color well survives. */
const ON_BACKGROUND = [['titleColor', 'title-color'], ['rowColor', 'rowlabel-color'],
                       ['figTitleColor', 'fig-title-color']];
function contrastLabelsWithBg() {
  const raw = String(S.layout.bg).replace('#', '');
  const h = raw.length === 3 ? raw.replace(/./g, ch => ch + ch) : raw;   // as render.py reads it
  // an unparseable color reads as NaN, falls through as light, and gets dark
  // labels -- the same way hex_to_rgb falls back to white on the server
  const luma = parseInt(h.slice(0, 2), 16) * 0.299 + parseInt(h.slice(2, 4), 16) * 0.587 +
               parseInt(h.slice(4, 6), 16) * 0.114;
  // the transparency checkerboard is dark, so treat it as a dark background
  const want = (S.layout.bgTransparent || luma < 128) ? '#ffffff' : '#000000';
  ON_BACKGROUND.forEach(([prop, id]) => {
    const cur = String(S.labels[prop]).toLowerCase();
    if (cur !== '#ffffff' && cur !== '#000000') return;
    S.labels[prop] = want;
    const el = $(id);
    if (el) el.value = want;
  });
}

function pickScalebarPanels(lay) {
  const w = S.scale.where;
  if (w === 'all') return lay.panels;
  if (w === 'once') return lay.panels.slice(0, 1);
  const byRow = new Map();
  lay.panels.forEach(p => {
    const key = `${p.row}|${p.subrow ?? 0}|${p.cell.source}`;
    if (!byRow.has(key)) byRow.set(key, []);
    byRow.get(key).push(p);
  });
  const out = [];
  byRow.forEach(list => {
    list.sort((a, b) => (a.y - b.y) || (a.x - b.x));
    out.push(w === 'last' ? list[list.length - 1] : list[0]);
  });
  return out;
}

// =============================================================== canvas draw
const cv = $('fig'), cx = cv.getContext('2d');
let lastPlan = null;
let textBoxes = [];       // on-canvas footprint of every label, refilled each draw

let curDpr = 1;                  // device pixel ratio of the last draw

function drawPreview() {
  const plan = buildPlan();
  lastPlan = plan;
  const dpr = curDpr = Math.min(window.devicePixelRatio || 1, 2);
  const z = S.zoom;
  const bw = Math.max(1, Math.round(plan.width * z * dpr));
  const bh = Math.max(1, Math.round(plan.height * z * dpr));
  // assigning width/height reallocates and clears the backing store even when the
  // value is unchanged, and clearRect below covers the canvas anyway
  if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
  cv.style.width = (plan.width * z) + 'px';
  cv.style.height = (plan.height * z) + 'px';
  cx.setTransform(dpr * z, 0, 0, dpr * z, 0, 0);
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';

  cx.clearRect(0, 0, plan.width, plan.height);
  if (plan.background !== 'none') {
    cx.fillStyle = plan.background;
    cx.fillRect(0, 0, plan.width, plan.height);
  } else {
    drawChecker(plan.width, plan.height);
  }

  textBoxes = [];
  for (const it of plan.items) drawItem(it);
  if (S.showGuides) drawGuides(plan);
  drawSelection();
  updateStageInfo(plan);
  // A linked board copy follows what is drawn, not the zoom or the selection.
  if (board) board.changed(JSON.stringify(plan, (k, v) => (k === '_layout' ? undefined : v)));
}

function drawChecker(w, h) {
  const s = 8;
  cx.fillStyle = '#2a2a2a'; cx.fillRect(0, 0, w, h);
  cx.fillStyle = '#343434';
  for (let y = 0; y < h; y += s)
    for (let x = 0; x < w; x += s)
      if (((x / s | 0) + (y / s | 0)) % 2) cx.fillRect(x, y, s, s);
}

function drawItem(it) {
  if (it.clip) {
    const c = it.clip;
    cx.save(); cx.beginPath(); cx.rect(c.x, c.y, c.w, c.h); cx.clip();
    drawItem(Object.assign({}, it, { clip: null }));
    cx.restore();
    return;
  }
  switch (it.type) {
    case 'panel': return drawPanelItem(it);
    case 'rect': {
      if (it.fill && it.fill !== 'none') { cx.fillStyle = it.fill; cx.fillRect(it.x, it.y, it.w, it.h); }
      if (it.stroke && it.stroke !== 'none' && it.stroke_width > 0) {
        cx.strokeStyle = it.stroke; cx.lineWidth = it.stroke_width;
        cx.setLineDash(it.dash ? it.dash.split(/[\s,]+/).map(Number) : []);
        cx.strokeRect(it.x + it.stroke_width / 2, it.y + it.stroke_width / 2,
                      it.w - it.stroke_width, it.h - it.stroke_width);
        cx.setLineDash([]);
      }
      return;
    }
    case 'line': {
      cx.strokeStyle = it.stroke; cx.lineWidth = it.stroke_width;
      cx.setLineDash(it.dash ? it.dash.split(/[\s,]+/).map(Number) : []);
      cx.beginPath(); cx.moveTo(it.x1, it.y1); cx.lineTo(it.x2, it.y2); cx.stroke();
      cx.setLineDash([]);
      return;
    }
    case 'text': {
      cx.save();
      cx.fillStyle = it.fill;
      cx.font = `${it.italic ? 'italic ' : ''}${it.weight || 'normal'} ${it.size}px ${it.family}, sans-serif`;
      cx.textAlign = it.anchor === 'middle' ? 'center' : it.anchor === 'end' ? 'right' : 'left';
      cx.textBaseline = it.baseline === 'middle' || it.baseline === 'central' ? 'middle'
                       : it.baseline === 'hanging' ? 'top' : 'alphabetic';
      if (it.key) recordTextBox(it);
      let tx = it.x, ty = it.y;
      if (it.rotate) { cx.translate(it.x, it.y); cx.rotate(it.rotate * Math.PI / 180); tx = ty = 0; }
      // the halo behind the glyph, as the SVG's paint-order="stroke" draws it
      if (it.stroke && it.stroke !== 'none' && it.stroke_width > 0) {
        cx.strokeStyle = it.stroke; cx.lineWidth = it.stroke_width; cx.lineJoin = 'round';
        cx.strokeText(it.text, tx, ty);
      }
      cx.fillText(it.text, tx, ty);
      cx.restore();
      return;
    }
    case 'gradient': {   // a 1-pixel-wide strip, stretched with smoothing as render.py does
      const g = document.createElement('canvas');
      g.width = 1; g.height = it.colors.length;
      const id = g.getContext('2d').createImageData(1, it.colors.length);
      it.colors.forEach((c, i) => id.data.set([c[0], c[1], c[2], 255], i * 4));
      g.getContext('2d').putImageData(id, 0, 0);
      cx.drawImage(g, it.x, it.y, it.w, it.h);
      return;
    }
    case 'poly': case 'ellipse': {
      cx.save();
      cx.beginPath();
      if (it.type === 'ellipse') cx.ellipse(it.cx, it.cy, Math.abs(it.rx), Math.abs(it.ry), 0, 0, 2 * Math.PI);
      else {
        it.points.forEach(([x, y], i) => (i ? cx.lineTo(x, y) : cx.moveTo(x, y)));
        if (it.closed) cx.closePath();
      }
      if (it.fill && it.fill !== 'none' && (it.closed || it.type === 'ellipse')) { cx.fillStyle = it.fill; cx.fill(); }
      if (it.stroke && it.stroke !== 'none' && it.stroke_width > 0) {
        cx.strokeStyle = it.stroke; cx.lineWidth = it.stroke_width; cx.lineJoin = 'round';
        cx.setLineDash(it.dash ? it.dash.split(/[\s,]+/).map(Number) : []);
        cx.stroke();
      }
      cx.restore();
      return;
    }
  }
}

function drawPanelItem(it) {
  const img = imgById(it.image_id);
  if (!img) return;
  const chList = it.channels.map(c => {
    const full = chanSettings(img).find(x => x.index === c.index);
    return Object.assign({}, full, c);
  });
  if (!chList.length) { cx.fillStyle = '#111'; cx.fillRect(it.x, it.y, it.w, it.h); return; }
  const pl = planes.get(`${img.id}:${chList[0].index}`);
  if (!pl) {
    cx.fillStyle = '#181b20'; cx.fillRect(it.x, it.y, it.w, it.h);
    cx.fillStyle = '#555'; cx.font = '10px sans-serif'; cx.textAlign = 'center';
    cx.fillText('loading…', it.x + it.w / 2, it.y + it.h / 2);
    return;
  }
  const f = pl.factor;
  // the coarsest pyramid level that still holds a sample per device pixel --
  // render.py's own rule for the same decision, one panel at a time
  const dw = Math.max(1, it.w * S.zoom * curDpr), dh = Math.max(1, it.h * S.zoom * curDpr);
  const sw = it.src.w / f, sh = it.src.h / f;
  let k = 1;
  while (k < 16 && sw >= dw * k * 2 && sh >= dh * k * 2) k <<= 1;
  const lvl = planeLevel(img.id, chList[0].index, k);
  const rx = lvl.w / pl.w, ry = lvl.h / pl.h;     // exact even when a level is odd-sized
  const sx = it.src.x / f * rx, sy = it.src.y / f * ry;
  const swk = sw * rx, shk = sh * ry;

  cx.save();
  cx.beginPath(); cx.rect(it.x, it.y, it.w, it.h); cx.clip();
  if (img.rotation) {
    cx.drawImage(rotatedTile(img, chList, k, pl, img.rotation, sx, sy, swk, shk),
                 0, 0, swk, shk, it.x, it.y, it.w, it.h);
  } else {
    const x0 = Math.floor(sx / TILE_GRID) * TILE_GRID, y0 = Math.floor(sy / TILE_GRID) * TILE_GRID;
    const tw = clamp(Math.ceil((sx + swk) / TILE_GRID) * TILE_GRID - x0, 1, 4096);
    const th = clamp(Math.ceil((sy + shk) / TILE_GRID) * TILE_GRID - y0, 1, 4096);
    cx.drawImage(compositeTile(img, chList, k, x0, y0, tw, th),
                 sx - x0, sy - y0, swk, shk, it.x, it.y, it.w, it.h);
  }
  cx.restore();
}

/* Remember where a label ended up on the canvas so it can be picked up and
   dragged.  measureText already accounts for textAlign/textBaseline, so this
   runs right after the context is set up and before the fill. */
function recordTextBox(it) {
  if (!it.text) return;
  const m = cx.measureText(it.text);
  const size = +it.size || 12;
  const l = -(m.actualBoundingBoxLeft ?? 0), r = m.actualBoundingBoxRight ?? m.width;
  const t = -(m.actualBoundingBoxAscent ?? size * 0.8), b = m.actualBoundingBoxDescent ?? size * 0.2;
  const pad = 3;
  const th = (it.rotate || 0) * Math.PI / 180, co = Math.cos(th), si = Math.sin(th);
  const xs = [], ys = [];
  [[l - pad, t - pad], [r + pad, t - pad], [r + pad, b + pad], [l - pad, b + pad]]
    .forEach(([px, py]) => { xs.push(it.x + px * co - py * si); ys.push(it.y + px * si + py * co); });
  textBoxes.push({ key: it.key, item: it,
                   x0: Math.min(...xs), x1: Math.max(...xs),
                   y0: Math.min(...ys), y1: Math.max(...ys) });
}

function textAt(pt) {
  for (let i = textBoxes.length - 1; i >= 0; i--) {
    const b = textBoxes[i];
    if (pt.x >= b.x0 && pt.x <= b.x1 && pt.y >= b.y0 && pt.y <= b.y1) return b;
  }
  return null;
}

function drawSelection() {
  ((lastPlan && lastPlan._layout.profLines) || []).filter(h => h.img === selProfile).forEach(({ img, p, src }) => {
    const pr = img.profile, r = 3 / S.zoom;
    cx.save();
    cx.beginPath(); cx.rect(p.x, p.y, p.w, p.h); cx.clip();  // handles clipped like the line
    cx.fillStyle = 'rgba(255,196,64,.95)';
    [[pr.x1, pr.y1], [pr.x2, pr.y2]].forEach(([x, y]) => {
      const [sx, sy] = toPanel(p, src, x, y);
      cx.fillRect(sx - r, sy - r, 2 * r, 2 * r);
    });
    cx.restore();
  });
  ((lastPlan && lastPlan._layout.marks) || []).filter(h => h.m === selMark).forEach(({ m, p, src }) => {
    const [x1, y1] = toPanel(p, src, m.x, m.y), [x2, y2] = toPanel(p, src, m.x2, m.y2);
    const s = +m.size || 12, padX = m.kind === 'text' ? s * (m.text || '').length * 0.3 : s / 2;
    cx.strokeStyle = 'rgba(255,196,64,.95)';
    cx.lineWidth = 1 / S.zoom;
    cx.setLineDash([3 / S.zoom, 2 / S.zoom]);
    cx.strokeRect(Math.min(x1, x2) - padX, Math.min(y1, y2) - s / 2,
                  Math.abs(x2 - x1) + 2 * padX, Math.abs(y2 - y1) + s);
    cx.setLineDash([]);
  });
  if (!selText) return;
  const b = textBoxes.find(x => x.key === selText);
  if (!b) return;
  cx.strokeStyle = 'rgba(255,196,64,.95)';
  cx.lineWidth = 1 / S.zoom;
  cx.setLineDash([3 / S.zoom, 2 / S.zoom]);
  cx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
  cx.setLineDash([]);
}

// ---- cut-out ROI, as it appears on an overview panel -----------------------
function roiScreenRect(p, k) {
  const crop = fullCrop(p.img), r = insetRect(p.img, k);
  return { x: p.x + (r.x - crop.x) / crop.w * p.w, y: p.y + (r.y - crop.y) / crop.h * p.h,
           w: r.w / crop.w * p.w, h: r.h / crop.h * p.h };
}
function insetIndicesInUse(lay, imgId) {
  const s = new Set();
  lay.panels.forEach(q => {
    if (q.img.id === imgId && q.cell.source === 'inset') s.add(q.cell.insetIndex || 0);
  });
  return [...s];
}
const HANDLE_PX = 7;
const CORNERS = [['nw', 0, 0], ['ne', 1, 0], ['sw', 0, 1], ['se', 1, 1]];
function roiHandleAt(p, pt) {
  if (!lastPlan) return null;
  const h = HANDLE_PX / S.zoom;
  for (const k of insetIndicesInUse(lastPlan._layout, p.img.id)) {
    const r = roiScreenRect(p, k);
    for (const [name, fx, fy] of CORNERS) {
      if (Math.abs(pt.x - (r.x + fx * r.w)) <= h && Math.abs(pt.y - (r.y + fy * r.h)) <= h)
        return { k, corner: name };
    }
  }
  return null;
}

function drawGuides(plan) {
  const act = activeImage();
  if (!act) return;
  plan._layout.panels.forEach(p => {
    if (p.img.id !== act.id) return;
    cx.strokeStyle = 'rgba(90,169,255,.85)';
    cx.lineWidth = 1 / S.zoom;
    cx.setLineDash([4 / S.zoom, 3 / S.zoom]);
    cx.strokeRect(p.x, p.y, p.w, p.h);
    cx.setLineDash([]);
    // grab handles on the cut-out box, so it can be moved and resized by hand
    if (p.cell.source !== 'full') return;
    const h = HANDLE_PX / S.zoom;
    insetIndicesInUse(plan._layout, act.id).forEach(k => {
      const r = roiScreenRect(p, k);
      cx.fillStyle = 'rgba(90,169,255,.95)';
      cx.strokeStyle = 'rgba(0,0,0,.7)';
      cx.lineWidth = 1 / S.zoom;
      CORNERS.forEach(([, fx, fy]) => {
        const hx = r.x + fx * r.w - h / 2, hy = r.y + fy * r.h - h / 2;
        cx.fillRect(hx, hy, h, h); cx.strokeRect(hx, hy, h, h);
      });
    });
  });
}

const MM_PER_INCH = 25.4;   // matches render.py, so this readout matches the export exactly
let unscaledSaid = '';   // the last same-scale warning, so a redraw does not repeat it
function updateStageInfo(plan) {
  const act = activeImage();
  const un = (plan._layout.unscaled || []).map(i => i.label || i.meta.name).join(', ');
  if (un !== unscaledSaid && un) status(`same scale: no pixel size for ${un} -- kept at full size`);
  unscaledSaid = un;
  const mmW = S.exp.widthMm;
  const mmH = plan.width ? mmW * plan.height / plan.width : mmW;
  const pxW = Math.round(mmW / MM_PER_INCH * S.exp.dpi);
  const pxH = Math.round(mmH / MM_PER_INCH * S.exp.dpi);
  let txt = `${formatNum(mmW)} × ${formatNum(mmH)} mm · ${pxW} × ${pxH} px @ ${S.exp.dpi} dpi · ` +
            `${plan._layout.panels.length} panels`;
  if (act) {
    const px = pixelSizeOf(act);
    txt += ` · ${act.meta.name}` + (px ? ` · ${px.toFixed(4)} µm/px` : ' · no pixel size!');
  }
  $('stage-info').textContent = txt;
}

// ==================================================================== UI glue
let redrawRaf = 0;
function refresh(immediate) {
  scheduleHistory();
  if (immediate) {
    if (redrawRaf) { cancelAnimationFrame(redrawRaf); redrawRaf = 0; }
    drawPreview();
    return;
  }
  // One draw per frame that still lands: a trailing debounce re-armed by every
  // slider event never draws until the drag stops.
  if (redrawRaf) return;
  redrawRaf = requestAnimationFrame(() => { redrawRaf = 0; drawPreview(); });
}

function bind(id, prop, target, cast, onChange) {
  const el = $(id);
  if (!el) return;
  const set = () => {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (cast === Number) v = parseFloat(v) || 0;
    else if (cast) v = cast(v);
    target[prop] = v;
    if (onChange) onChange(v);
    refresh();
  };
  el.addEventListener('input', set);
  el.addEventListener('change', set);
  el._sync = () => {
    if (el.type === 'checkbox') el.checked = !!target[prop];
    else el.value = target[prop] ?? '';
  };
  el._sync();
}

function syncAll() { document.querySelectorAll('[id]').forEach(el => el._sync && el._sync()); }

// ------------------------------------------------------------- channel cards
function isTransmitted(name) {
  return /phase|dic|trans|pmt|bright|\bbf\b/i.test(name || '');
}

// nuclear stains normally belong in the overview but not in the zoomed cut-outs
function isNuclear(name) {
  return /dapi|hoechst|draq|nucle/i.test(name || '');
}

function chanDefaults(meta) {
  return meta.channels.map(c => ({
    index: c.index, src: c.name, name: cleanName(c.name), color: c.color,
    black: Math.round(c.lo), white: Math.round(c.hi), gamma: 1, gain: 1,
    // a ratio's name carries its channels' names, "T PMT" included, and is never a stain
    visible: !!meta.value_scale || !isTransmitted(c.name), inMerge: true, inInsets: !!meta.value_scale || !isNuclear(c.name),
    ...(meta.value_scale ? { lut: 'fire' } : {}),   // a ratio image starts in a color scale
  }));
}
function initChannels(meta) { S.channels = chanDefaults(meta); }
// the image the shared channels are made from: the first one that is not a ratio
function baseImage() { return S.images.find(i => !i.meta.value_scale) || S.images[0]; }

// Do the settings fit this image?  Judged on the file's own channel names, not
// the shown ones, which the user may have renamed.  Settings saved before `src`
// existed keep their match on the count alone.
function sameChannels(meta) {
  return meta.channels.length === S.channels.length &&
         meta.channels.every((c, i) => S.channels[i].src == null || S.channels[i].src === c.name);
}

function cleanName(n) {
  return String(n || '').replace(/-T\d+$/, '').replace(/^Ch\d+\s*/, '').trim() || n;
}

/* Dragging the black/white handles has to follow the mouse off the histogram, so
   it listens on the window -- but once, not once per card: the cards are rebuilt
   on every image switch, palette and Auto, and a pair each time is an unbounded
   leak that also pins every retired canvas. */
let histDrag = null;
function histDragTo(e) {
  if (!histDrag) return;
  const { hc, c, m, card, ranges, nums, which, vs } = histDrag;
  const rect = hc.getBoundingClientRect();
  const val = Math.round(histValAt(m, clamp((e.clientX - rect.left) / rect.width, 0, 1)));
  if (which === 'black') c.black = Math.min(val, c.white - 1);
  else c.white = Math.max(val, c.black + 1);
  const ri = which === 'black' ? 0 : 1;
  ranges[ri].value = c[which]; nums[ri].value = c[which] / vs;
  drawHist(card, c, m); refresh();
}
window.addEventListener('mousemove', histDragTo);
window.addEventListener('mouseup', () => { histDrag = null; });

function renderChannelCards() {
  const host = $('channel-list');
  host.innerHTML = '';
  const act = activeImage();
  const list = chanSettings(act);
  const meta = act ? act.meta : null;
  // a ratio image stores ratio x value_scale: black and white are typed and shown as ratios
  const vs = (meta && meta.value_scale) || 1;
  list.forEach((c, i) => {
    const m = meta && meta.channels[c.index];
    const card = document.createElement('div');
    card.className = 'ch-card';
    card.innerHTML = `
      <div class="ch-head">
        <input type="checkbox" ${c.visible ? 'checked' : ''} title="show in merge">
        <input type="color" value="${c.color}" ${c.lut ? 'disabled' : ''}>
        <select class="ch-lut" title="a color scale instead of one color" style="flex:none;width:72px">
          <option value="">color</option>${Object.keys(LUTS).map(n => `<option${n === c.lut ? ' selected' : ''}>${n}</option>`).join('')}
        </select>
        <input type="text" value="${escapeHtml(c.name)}" title="channel title shown in the figure">
      </div>
      <div class="ch-scope">
        <label title="include this channel in merge panels"><input type="checkbox" class="sc-m" ${c.inMerge !== false ? 'checked' : ''}> merge</label>
        <label title="include this channel in the zoomed cut-outs"><input type="checkbox" class="sc-z" ${c.inInsets !== false ? 'checked' : ''}> cut-outs</label>
      </div>
      <canvas class="hist" width="260" height="44"></canvas>
      <div class="ch-grid">
        <span>black</span><input type="range" min="0" max="65535" value="${c.black}">
        <input type="number" value="${c.black / vs}" step="${1 / vs}">
        <span>white</span><input type="range" min="1" max="65535" value="${c.white}">
        <input type="number" value="${c.white / vs}" step="${1 / vs}">
        <span>gamma</span><input type="range" min="0.2" max="4" step="0.05" value="${c.gamma}">
        <input type="number" value="${c.gamma}" step="0.05">
        <span>gain</span><input type="range" min="0.1" max="6" step="0.05" value="${c.gain}">
        <input type="number" value="${c.gain}" step="0.05">
      </div>
      <div class="row" style="margin:6px 0 0">
        <button class="btn small auto">Auto</button>
        <button class="btn small full">Full range</button>
        <span class="dim mono" style="flex:1;text-align:right">${m ? `${formatNum(m.dmin / vs)}–${formatNum(m.dmax / vs)}` : ''}</span>
      </div>`;
    host.appendChild(card);

    const [vis, col, lut, nam] = card.querySelectorAll('.ch-head > *');
    const ranges = card.querySelectorAll('.ch-grid input[type=range]');
    const nums = card.querySelectorAll('.ch-grid input[type=number]');
    const keys = ['black', 'white', 'gamma', 'gain'];

    vis.onchange = () => { c.visible = vis.checked; refresh(); };
    card.querySelector('.sc-m').onchange = (e) => {
      c.inMerge = e.target.checked; refresh();
    };
    card.querySelector('.sc-z').onchange = (e) => {
      c.inInsets = e.target.checked; refresh();
    };
    col.oninput = () => { c.color = col.value; refresh(); };
    lut.onchange = () => { c.lut = lut.value; col.disabled = !!c.lut; refreshCbarChannels(); refresh(); };
    nam.oninput = () => { c.name = nam.value; refresh(); };

    keys.forEach((k, ki) => {
      const apply = (v) => {
        c[k] = (k === 'gamma' || k === 'gain') ? parseFloat(v) : Math.round(parseFloat(v));
        ranges[ki].value = c[k]; nums[ki].value = ki < 2 ? c[k] / vs : c[k];
        drawHist(card, c, m); refresh();
      };
      ranges[ki].oninput = () => apply(ranges[ki].value);
      nums[ki].oninput = () => apply(ki < 2 ? nums[ki].value * vs : nums[ki].value);
    });

    card.querySelector('.auto').onclick = () => {
      if (m) { c.black = Math.round(m.lo); c.white = Math.round(m.hi); }
      c.gamma = 1; c.gain = 1;
      renderChannelCards(); refresh();
    };
    card.querySelector('.full').onclick = () => {
      if (m) { c.black = Math.round(m.dmin); c.white = Math.round(m.dmax); }
      renderChannelCards(); refresh();
    };

    const hc = card.querySelector('.hist');
    drawHist(card, c, m);
    hc.addEventListener('mousedown', (e) => {
      const rect = hc.getBoundingClientRect();
      const val = histValAt(m, (e.clientX - rect.left) / rect.width);
      histDrag = { hc, c, m, card, ranges, nums, vs,
                   which: Math.abs(val - c.black) < Math.abs(val - c.white) ? 'black' : 'white' };
      histDragTo(e);
    });
  });
  refreshCbarChannels();
}

function histValAt(m, frac) {
  if (!m) return frac * 65535;
  return m.hist_min + frac * (m.hist_max - m.hist_min);
}

function drawHist(card, c, m) {
  const hc = card.querySelector('.hist'), g = hc.getContext('2d');
  const W = hc.width, H = hc.height;
  g.clearRect(0, 0, W, H);
  g.fillStyle = '#0d0f12'; g.fillRect(0, 0, W, H);
  if (m && m.histogram && m.histogram.length) {
    const hist = m.histogram, n = hist.length;
    const mx = Math.max(...hist.slice(1)) || 1;
    g.fillStyle = c.color + '99';
    for (let i = 0; i < n; i++) {
      const v = Math.log1p(hist[i]) / Math.log1p(mx);
      const bh = v * (H - 2);
      g.fillRect(i / n * W, H - bh, Math.ceil(W / n), bh);
    }
  }
  const span = m ? (m.hist_max - m.hist_min) : 65535, lo = m ? m.hist_min : 0;
  const fx = (v) => clamp((v - lo) / span, 0, 1) * W;
  g.strokeStyle = '#000'; g.lineWidth = 3;
  [c.black, c.white].forEach(v => { g.beginPath(); g.moveTo(fx(v), 0); g.lineTo(fx(v), H); g.stroke(); });
  g.strokeStyle = '#5aa9ff'; g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(fx(c.black), 0); g.lineTo(fx(c.black), H); g.stroke();
  g.strokeStyle = '#ffffff';
  g.beginPath(); g.moveTo(fx(c.white), 0); g.lineTo(fx(c.white), H); g.stroke();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// -------------------------------------------------------------- image list
function renderImageList() {
  const host = $('image-list');
  host.innerHTML = '';
  $('img-count').textContent = S.images.length;
  $('empty-hint').classList.toggle('hidden', S.images.length > 0);
  S.images.forEach((img, i) => {
    const el = document.createElement('div');
    el.className = 'img-item' + (img.id === S.activeId ? ' active' : '');
    el.draggable = true;
    el.innerHTML = `<span class="drag">⠿</span>
      <input type="checkbox" ${img.enabled ? 'checked' : ''} title="include in figure">
      <span class="nm" title="${escapeHtml(img.meta.path)}">${escapeHtml(img.meta.name)}</span>
      <span class="lb" title="row label">${escapeHtml(img.label || '')}</span>
      <span class="x" title="remove">✕</span>`;
    host.appendChild(el);
    el.querySelector('input').onchange = (e) => {
      img.enabled = e.target.checked; refresh(); e.stopPropagation();
    };
    el.querySelector('.x').onclick = (e) => {
      e.stopPropagation();
      S.images.splice(i, 1);
      if (S.activeId === img.id) S.activeId = S.images.length ? S.images[0].id : null;
      renderImageList(); renderChannelCards(); refresh();
    };
    el.querySelector('.lb').onclick = (e) => {
      e.stopPropagation();
      const v = prompt('Row label for ' + img.meta.name, img.label || '');
      if (v !== null) { img.label = v; renderImageList(); refresh(); }
    };
    el.onclick = () => setActive(img.id);
    el.ondragstart = (e) => { e.dataTransfer.setData('text/idx', String(i)); };
    el.ondragover = (e) => { e.preventDefault(); el.classList.add('dragover'); };
    el.ondragleave = () => el.classList.remove('dragover');
    el.ondrop = (e) => {
      e.preventDefault(); el.classList.remove('dragover');
      const from = +e.dataTransfer.getData('text/idx');
      if (Number.isInteger(from) && from !== i) {
        const [m] = S.images.splice(from, 1);
        S.images.splice(i, 0, m);
        renderImageList(); refresh();
      }
    };
  });
}

function setActive(id) {
  S.activeId = id;
  const img = imgById(id);
  if (img) {
    const c = fullCrop(img);
    $('crop-x').value = Math.round(c.x); $('crop-y').value = Math.round(c.y);
    $('crop-w').value = Math.round(c.w); $('crop-h').value = Math.round(c.h);
    $('rotation').value = img.rotation || 0;
    const px = pixelSizeOf(img);
    $('pixel-size').value = px != null ? px : 0;
    $('pixel-src').textContent = px
      ? `${img.meta.pixel_size_source === 'metadata' ? 'from file metadata' : img.meta.pixel_size_source}`
      : 'no pixel size in file — type it in, or scale bars are skipped';
  }
  renderImageList(); renderChannelCards(); refreshRatioChannels(); updateMagInfo(); refresh();
}

function updateMagInfo() {
  const img = activeImage();
  if (!img) { $('mag-info').textContent = ''; return; }
  const px = pixelSizeOf(img);
  const crop = fullCrop(img), ins = insetRect(img, 0);
  const lay = computeLayout();
  const full = lay.panels.find(p => p.img.id === img.id && p.cell.source === 'full');
  const inset = lay.panels.find(p => p.img.id === img.id && p.cell.source === 'inset');
  let t = `Crop ${Math.round(crop.w)}×${Math.round(crop.h)} px`;
  if (px) t += ` = ${(crop.w * px).toFixed(1)}×${(crop.h * px).toFixed(1)} µm`;
  if (inset && full) {
    const mag = (inset.w / ins.w) / (full.w / crop.w);
    t += `. Inset ${Math.round(ins.w)} px wide` + (px ? ` = ${(ins.w * px).toFixed(2)} µm` : '') +
         `, shown ${mag.toFixed(1)}× larger than the overview.`;
  }
  $('mag-info').textContent = t;
}

// ---------------------------------------------------------------- open files
/* The dialog is labkit's, so opening images here works exactly as it does in
   the stitcher and pHerret: folders on the left, the images
   actually in them on the right, select-all and shift for a run. */
async function openBrowser(mode) {
  const paths = await LK.browse({
    // No `exts`: the server filters by imgio.SUPPORTED_EXT, which is the one
    // list that knows what this app can actually read.
    mode: 'files',
    title: mode === 'add' ? 'Add images to figure' : 'Open images',
    hint: 'Pick the channels for one field — ⌘-click for several, shift for a run.',
  });
  if (paths && paths.length) await doOpen(paths, mode === 'open');
}

/* Where an image is read from in its file.  An image's own src fields (set by
   Expand to frames) win; the rest follow the global Source controls, so a time
   frame still takes the global z projection and scene. */
function srcOf(img) { return Object.assign({}, S.src, (img && img.src) || {}); }
function openSpec(path, own) {
  const s = srcOf({ src: own });
  return { path, t: s.t, z_mode: s.zMode, z_index: s.zIndex, scene: s.scene, derive: s.derive };
}
// the same file at another frame is another image, so a path alone is no key
function imageKey(path, own) { return `${path}|${JSON.stringify(own || {})}`; }

/* `paths` holds file paths or {path, src} for images with their own frame. */
async function doOpen(paths, replace) {
  if (!paths.length) return;
  busy(true, `loading ${paths.length} image${paths.length > 1 ? 's' : ''}…`);
  try {
    const entries = paths.map(p => (typeof p === 'string' ? { path: p } : p));
    const r = await jpost('/api/open', { paths: entries.map(e => openSpec(e.path, e.src)) });
    if (replace) { S.images = []; S.activeId = null; clearPlanes(); invalidateComposites(); }
    // Open replaces the figure: another file's channel names and levels go with
    // it -- unless it has the same channels, as the next field of one experiment
    // does, or Reload re-reading the same files at another time point
    const first = (r.images || []).find(m => !m.value_scale);   // a ratio's one channel is no template
    const fresh = !S.channels.length || (replace && first && !sameChannels(first));
    (r.images || []).forEach(meta => {
      if (S.images.some(i => i.meta.path === meta.path && i.meta.id === meta.id)) return;
      const own = (entries[meta.req] || {}).src;
      S.images.push({
        id: meta.id, meta, label: '', enabled: true,
        crop: null, rotation: 0, insets: [], pixelSize: null, ...(own ? { src: own } : {}),
        ...(meta.value_scale ? { levels: chanDefaults(meta) } : {}),
      });
    });
    if (fresh && S.images.length) initChannels(baseImage().meta);
    if (!S.activeId && S.images.length) S.activeId = S.images[0].id;
    await Promise.all(S.images.map(im => ensurePlanes(im)));
    if (r.errors && r.errors.length) {
      alert('Could not open:\n' + r.errors.map(e => `${e.path}\n  ${e.error}`).join('\n'));
    }
    applyAutoLabels();
    setActive(S.activeId);
    fitZoom();
    // channel settings are global, so an image with more channels than the first
    // one loses the extras -- say so instead of dropping them silently
    const over = S.images.filter(i => i.meta.n_channels > S.channels.length).length;
    if (over) status(`${over} image${over > 1 ? 's have' : ' has'} more channels than the ` +
                     `first — only the first ${S.channels.length} are used`);
  } finally { busy(false); }
}

function applyAutoLabels() {
  const mode = $('autolabel-mode').value;
  if (mode === 'none') return;
  S.images.forEach(img => {
    const stem = img.meta.name.replace(/\.[^.]+$/, '');
    if (mode === 'stem') img.label = stem;
    else if (mode === 'token') {
      const parts = stem.split('_');
      const i = parseInt($('autolabel-token').value, 10);
      img.label = parts[i] != null ? parts[i] : stem;
    } else if (mode === 'regex') {
      try {
        const m = stem.match(new RegExp($('autolabel-regex').value));
        img.label = m ? (m[1] != null ? m[1] : m[0]) : stem;
      } catch { img.label = stem; }
    }
  });
  renderImageList();
}

/* The stamp an image made by Expand to frames carries: its time from the file's
   frame interval, or its depth from the z step; the frame index when the file
   does not say.  Indices count from 0, as the T and slice boxes do.  own.axis
   names the axis the frame walks (a z frame of a time frame carries both t and
   zIndex); sessions from before it fall back to t first. */
function stampText(own, meta) {
  if (!own) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const axis = own.axis || (own.t != null ? 't' : 'z');
  if (axis === 't' && own.t != null) {
    const dt = meta && meta.time_interval_s;
    if (!dt) return `t = ${own.t}`;
    const sec = own.t * dt;
    if (sec < 60) return `${formatNum(sec)} s`;
    const r = Math.round(sec), h = Math.floor(r / 3600), m = Math.floor(r / 60) % 60;
    return h ? `${h}:${pad(m)}:${pad(r % 60)} h` : `${m}:${pad(r % 60)} min`;
  }
  if (axis === 'z' && own.zIndex != null) {
    const dz = meta && meta.z_step_um;
    return dz ? `${formatNum(own.zIndex * dz)} µm` : `z = ${own.zIndex}`;
  }
  return '';
}

/* The in-panel stamp's baseline: below whatever already sits in the panel's
   top-left corner -- an inside title, an inside-top row label, a top-left bar. */
function stampY(p, rowMode, barHere) {
  const LB = S.labels, SC = S.scale;
  let top = p.y + 4;
  if (LB.titleMode === 'inside' && !(LB.titleFirstOnly && p.row !== 0)) top = Math.max(top, p.y + LB.titleSize + 6);
  if (rowMode === 'inside_top' && p.first) top = Math.max(top, p.y + LB.rowSize + 6);
  if (barHere) top = Math.max(top, p.y + SC.margin + SC.thick + (SC.label ? SC.labelSize + 1 : 0) + 3);
  return top + SC.labelSize;
}

/* One image becomes one image per frame: same file, its own t or z slice, the
   active image's crop, cut-outs and levels, and its stamp as the label.  It
   replaces the image it came from, which is usually one of its own frames. */
async function expandFrames() {
  const img = activeImage();
  if (!img) return;
  const axis = $('fx-axis').value;
  const n = axis === 't' ? img.meta.n_t : img.meta.n_z;
  const a = clamp(Math.round(+$('fx-from').value || 0), 0, n - 1);
  const b = $('fx-to').value === '' ? n - 1 : clamp(Math.round(+$('fx-to').value), 0, n - 1);
  const step = Math.max(1, Math.round(+$('fx-step').value) || 1);
  const owns = [];
  for (let i = a; i <= b; i += step)
    owns.push(Object.assign({}, img.src, axis === 't' ? { t: i, axis } : { zMode: 'single', zIndex: i, axis }));
  if (owns.length < 2) { status(`${img.meta.name} has ${n} ${axis === 't' ? 'time points' : 'z slices'} -- nothing to expand`); return; }
  busy(true, `loading ${owns.length} frames…`);
  try {
    const r = await jpost('/api/open', { paths: owns.map(o => openSpec(img.meta.path, o)) });
    const keep = JSON.parse(JSON.stringify({ crop: img.crop, rotation: img.rotation, insets: img.insets,
                                             pixelSize: img.pixelSize, levels: img.levels, marks: img.marks,
                                             profile: img.profile }));
    const taken = new Set(S.images.filter(i => i !== img).map(i => i.id));
    const frames = (r.images || []).filter(m => !taken.has(m.id)).map(meta => {
      const own = owns[meta.req];
      return Object.assign(JSON.parse(JSON.stringify(keep)),
                           { id: meta.id, meta, src: own, enabled: true, label: stampText(own, meta) });
    });
    if (!frames.length) return;
    S.images.splice(S.images.indexOf(img), 1, ...frames);
    S.activeId = frames[0].id;
    await Promise.all(frames.map(ensurePlanes));
    setActive(S.activeId); fitZoom();
    status(`${frames.length} frames of ${img.meta.name}` +
           (r.errors && r.errors.length ? ` · ${r.errors.length} failed` : ''));
  } finally { busy(false); }
}

/* The source pixel a crop's center came from: the server turns the plane about
   ((w - 1) / 2, (h - 1) / 2), and the canvas draws source u at R(-a) u, so the
   source is R(a) of the shown point. */
function unrotatedPoint(img, x, y) {
  const a = (img.rotation || 0) * Math.PI / 180;
  const ox = (img.meta.width - 1) / 2, oy = (img.meta.height - 1) / 2, dx = x - ox, dy = y - oy;
  return [ox + dx * Math.cos(a) - dy * Math.sin(a), oy + dx * Math.sin(a) + dy * Math.cos(a)];
}

/* Two more images after the active one: its z-stack cut along X at the crop
   center's row (XZ) and along Y at its column (YZ), or the max across.  The cut
   is src.derive, so Reload, undo and sessions re-read it like any frame. */
async function addOrthoViews() {
  const img = activeImage();
  if (!img) return;
  if (img.src && img.src.derive) { status('an XZ / YZ view is cut from an image as read, not from a derived one'); return; }
  if (img.meta.n_z < 2) { status(`${img.meta.name} has one z plane -- no XZ / YZ view to make`); return; }
  const c = fullCrop(img);
  const [ux, uy] = unrotatedPoint(img, c.x + c.w / 2 - 0.5, c.y + c.h / 2 - 0.5);
  const max = $('ortho-at').value === 'max';
  const { zMode, zIndex, ...keep } = img.src || {};   // the view is the whole stack, not one slice
  const owns = ['xz', 'yz'].map(axis => Object.assign({}, keep, { derive: { kind: 'ortho', axis,
    at: max ? 'max' : clamp(Math.round(axis === 'xz' ? uy : ux), 0, (axis === 'xz' ? img.meta.height : img.meta.width) - 1) } }));
  busy(true, 'cutting XZ / YZ views…');
  try {
    const r = await jpost('/api/open', { paths: owns.map(o => openSpec(img.meta.path, o)) });
    if (r.errors && r.errors.length) { status(r.errors[0].error); return; }
    const taken = new Set(S.images.map(i => i.id));
    const views = (r.images || []).filter(m => !taken.has(m.id)).map(meta => {
      const own = owns[meta.req];
      return { id: meta.id, meta, src: own, enabled: true, label: `${img.label || img.meta.name} ${own.derive.axis.toUpperCase()}`,
               crop: null, rotation: 0, insets: [], pixelSize: img.pixelSize,
               levels: img.levels ? JSON.parse(JSON.stringify(img.levels)) : img.levels };
    });
    if (!views.length) { status('those XZ / YZ views are already open'); return; }
    S.images.splice(S.images.indexOf(img) + 1, 0, ...views);
    await Promise.all(views.map(ensurePlanes));
    setActive(img.id);
    const f = views[0].meta.derive.z_scale;
    status(`XZ / YZ of ${img.meta.name}` + (max ? ', max projection' : ` at y ${owns[0].derive.at}, x ${owns[1].derive.at}`) +
           (f === 1 && !(img.meta.z_step_um && img.meta.pixel_size_um)
             ? ' · no z step or pixel size in the file: one row per z slice, not to scale' : ''));
  } finally { busy(false); }
}

/* One more image after the active one: channel A over channel B, each less its
   background, 0 where either is below the threshold.  The recipe is src.derive,
   so Reload, undo and sessions re-read it as they do an orthogonal view. */
async function addRatio() {
  const img = activeImage();
  if (!img) return;
  if (img.src && img.src.derive) { status('a ratio is made from an image as read, not from a derived one'); return; }
  const a = +$('ratio-a').value, b = +$('ratio-b').value;
  if (a === b) { status('pick two different channels for the ratio'); return; }
  const own = Object.assign({}, img.src, { derive: { kind: 'ratio', a, b,
    bgA: +$('ratio-bg-a').value || 0, bgB: +$('ratio-bg-b').value || 0, min: +$('ratio-min').value || 0 } });
  busy(true, 'computing the ratio…');
  try {
    const r = await jpost('/api/open', { paths: [openSpec(img.meta.path, own)] });
    if (r.errors && r.errors.length) { status(r.errors[0].error); return; }
    const meta = (r.images || [])[0];
    if (!meta || S.images.some(i => i.id === meta.id)) { status('that ratio is already open'); return; }
    const nm = (i) => (chanSettings(img).find(x => x.index === i) || {}).name || cleanName(img.meta.channels[i].name);
    const ratioName = `${nm(a)}/${nm(b)}`;   // the names the user gave, e.g. LysS/RFP
    const view = { id: meta.id, meta, src: own, enabled: true, label: `${img.label || img.meta.name} ${ratioName}`,
                   crop: img.crop ? { ...img.crop } : null, rotation: img.rotation || 0, insets: [],
                   pixelSize: img.pixelSize, levels: chanDefaults(meta).map(c => ({ ...c, name: ratioName })) };
    S.images.splice(S.images.indexOf(img) + 1, 0, view);
    await ensurePlanes(view);
    setActive(view.id);
    status(`${ratioName} ratio of ${img.meta.name}`);
  } finally { busy(false); }
}
function refreshRatioChannels() {
  const img = activeImage();
  ['ratio-a', 'ratio-b'].forEach((id, k) => {
    const el = $(id), was = el.value;
    const cs = img ? chanSettings(img) : [];   // the names the user gave, not the file's
    el.innerHTML = (img ? img.meta.channels : [])
      .map(c => `<option value="${c.index}">${escapeHtml((cs.find(x => x.index === c.index) || {}).name || cleanName(c.name))}</option>`).join('');
    el.value = was && el.querySelector(`option[value="${was}"]`) ? was : String(Math.min(k, el.options.length - 1));
  });
}

/* ==================================================================== history
   Everything that changes the figure goes through refresh(), so history commits
   piggyback on it with a debounce: one entry per gesture, not per slider pixel.
   Snapshots hold only the mutable half of an image -- ImageMeta (histograms and
   all) lives in metaRegistry, which never forgets, so undoing "Clear all" can
   rebuild the list without re-reading the files. */
const HIST_MAX = 60;
const HIST_KEYS = ['images', 'channels', 'perImageLevels', 'blend', 'invert',
                   'layout', 'scale', 'labels', 'exp', 'src', 'textOffsets', 'activeId'];
const undoStack = [], redoStack = [];
const metaRegistry = new Map();
let histCurrent = null, histTimer = null;

function histSnapshot() {
  const o = {};
  HIST_KEYS.forEach(k => { o[k] = S[k]; });
  S.images.forEach(i => metaRegistry.set(i.id, i.meta));
  o.images = S.images.map(i => ({ id: i.id, label: i.label, enabled: i.enabled, crop: i.crop,
                                  rotation: i.rotation, insets: i.insets, pixelSize: i.pixelSize,
                                  levels: i.levels, src: i.src, marks: i.marks, profile: i.profile }));
  return JSON.stringify(o);
}

function pushHistory() {
  if (drag) return;                       // never commit mid-gesture
  const snap = histSnapshot();
  if (snap === histCurrent) return;
  if (histCurrent !== null) {
    undoStack.push(histCurrent);
    if (undoStack.length > HIST_MAX) undoStack.shift();
  }
  histCurrent = snap;
  redoStack.length = 0;
  updateUndoButtons();
}

function scheduleHistory() {
  clearTimeout(histTimer);
  histTimer = setTimeout(pushHistory, 350);
}

function applySnapshot(snap) {
  const d = JSON.parse(snap);
  HIST_KEYS.forEach(k => {
    if (d[k] === undefined || k === 'images') return;
    if (k === 'channels' || k === 'activeId' || k === 'textOffsets') S[k] = d[k];
    else if (S[k] && typeof S[k] === 'object') Object.assign(S[k], d[k]);
    else S[k] = d[k];
  });
  S.images = d.images
    .map(r => Object.assign({}, r, { meta: metaRegistry.get(r.id) }))
    .filter(r => r.meta);
  histCurrent = snap;
  selText = null; selMark = null; selProfile = null;
  invalidateComposites();
  syncAll(); setActive(S.activeId); drawPreview();
  // an image that came back from the dead needs its preview planes again
  S.images.forEach(img => {
    if (!planes.has(`${img.id}:0`)) ensurePlanes(img).then(() => drawPreview()).catch(() => {});
  });
  updateUndoButtons();
}

function undo() {
  clearTimeout(histTimer);
  pushHistory();                          // fold in anything not yet committed
  if (!undoStack.length) { status('nothing to undo'); return; }
  redoStack.push(histCurrent);
  applySnapshot(undoStack.pop());
  status(`undo · ${undoStack.length} step${undoStack.length === 1 ? '' : 's'} back available`);
}
function redo() {
  clearTimeout(histTimer);
  if (!redoStack.length) { status('nothing to redo'); return; }
  undoStack.push(histCurrent);
  applySnapshot(redoStack.pop());
  status(`redo · ${redoStack.length} step${redoStack.length === 1 ? '' : 's'} forward available`);
}
function updateUndoButtons() {
  const u = $('btn-undo'), r = $('btn-redo');
  if (u) u.disabled = !undoStack.length;
  if (r) r.disabled = !redoStack.length;
}

// ======================================================= canvas interaction
function canvasPoint(e) {
  const r = cv.getBoundingClientRect();
  return { x: (e.clientX - r.left) / S.zoom, y: (e.clientY - r.top) / S.zoom };
}
function panelAt(pt) {
  if (!lastPlan) return null;
  const ps = lastPlan._layout.panels;
  for (let i = ps.length - 1; i >= 0; i--) {
    const p = ps[i];
    if (pt.x >= p.x && pt.x <= p.x + p.w && pt.y >= p.y && pt.y <= p.y + p.h) return p;
  }
  return null;
}
/* pt -> source pixels of a panel.  Pass srcOverride with the rect frozen at
   mousedown: panning mutates the very rect the mapping is built from, and
   reading it live turns the drag into a feedback loop. */
function toSource(p, pt, srcOverride) {
  const src = srcOverride || cellSource(p.img, p.cell);
  return { x: src.x + (pt.x - p.x) / p.w * src.w, y: src.y + (pt.y - p.y) / p.h * src.h };
}

const CURSOR = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' };

function roiUnder(p, sp) {                 // index of the cut-out box the point is in
  if (!lastPlan) return -1;
  for (const k of insetIndicesInUse(lastPlan._layout, p.img.id)) {
    const r = insetRect(p.img, k);
    if (sp.x >= r.x && sp.x <= r.x + r.w && sp.y >= r.y && sp.y <= r.y + r.h) return k;
  }
  return -1;
}

function hoverCursor(pt) {
  if (textAt(pt)) return 'move';
  if (S.tool === 'select' && markAt(pt)) return 'move';
  const ph = S.tool === 'select' && profileAt(pt);
  if (ph) return ph.end ? 'crosshair' : 'move';
  const p = panelAt(pt);
  if (!p) return 'default';
  if (S.tool === 'mark' || S.tool === 'profile') return 'crosshair';
  if (p.cell.source === 'inset') return 'grab';
  if (S.tool !== 'select') return 'crosshair';
  const h = roiHandleAt(p, pt);
  if (h) return CURSOR[h.corner];
  return roiUnder(p, toSource(p, pt)) >= 0 ? 'move' : 'grab';
}

let drag = null;
cv.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  const pt = canvasPoint(e);

  // labels sit on top of everything and are grabbed first
  const tb = textAt(pt);
  if (tb) {
    selText = tb.key; selMark = null; selProfile = null;   // the last pick is the one Delete acts on
    const o = labelOffset(tb.key);
    drag = { mode: 'move-text', key: tb.key, start: pt, base: { dx: o.dx || 0, dy: o.dy || 0 } };
    const n = labelPeers(tb.key).length;
    status(`drag to place · right-click to turn 90° · arrows nudge · Esc deselects` +
           (n > 1 ? ` · moving all ${n} labels of this kind` : ''));
    refresh(true);
    e.preventDefault();
    return;
  }
  if (selText) { selText = null; refresh(true); }

  // then marks, with the Select tool: pick one up to move it
  const mh = S.tool === 'select' && markAt(pt);
  if (mh) {
    const m = mh.m;
    selProfile = null;
    pickMark(m);
    drag = { mode: 'move-mark', p: mh.p, img: mh.img, srcRef: Object.assign({}, mh.src), m,
             start: toSource(mh.p, pt, mh.src), base: { x: m.x, y: m.y, x2: m.x2, y2: m.y2 } };
    status('drag to move the mark · Delete removes it · the Marks controls edit it · Esc deselects');
    refresh(true);
    e.preventDefault();
    return;
  }
  if (selMark) { selMark = null; refresh(true); }

  // then a profile line: an end moves that end, the line moves it whole
  const ph = S.tool === 'select' && profileAt(pt);
  if (ph) {
    selProfile = ph.img;
    drag = { mode: 'move-prof', prof: ph.img, p: ph.p, img: ph.img, srcRef: Object.assign({}, ph.src),
             end: ph.end, start: toSource(ph.p, pt, ph.src), base: Object.assign({}, ph.img.profile) };
    status('drag to move the profile line · Delete removes it · Esc deselects');
    refresh(true);
    e.preventDefault();
    return;
  }
  if (selProfile) { selProfile = null; refresh(true); }

  const p = panelAt(pt);
  if (!p) return;
  if (p.img.id !== S.activeId) setActive(p.img.id);
  const img = p.img, sp = toSource(p, pt);
  // freeze the rect the panel is showing: several modes mutate it as they go
  const srcRef = Object.assign({}, cellSource(img, p.cell));

  if (S.tool === 'mark') {
    if (S.mark.kind === 'text' && !S.mark.text) { status('type the text in Labels ▸ Marks first'); return; }
    const m = Object.assign({ x: sp.x, y: sp.y, x2: sp.x, y2: sp.y }, S.mark);
    (img.marks = img.marks || []).push(m);
    pickMark(m);
    drag = { mode: 'draw-mark', p, img, srcRef, m };
  } else if (S.tool === 'profile') {
    if (p.cell.source !== 'full') { status('draw a profile on an overview panel, not a cut-out'); return; }
    if (!S.layout.showProfiles) { S.layout.showProfiles = true; syncAll(); }
    drag = { mode: 'draw-prof', prof: img, p, img, srcRef, prev: img.profile };
    img.profile = { x1: sp.x, y1: sp.y, x2: sp.x, y2: sp.y };
    selProfile = img;
  } else if (p.cell.source === 'inset') {
    // dragging inside a zoom panel slides the cut-out over the source image
    const k = p.cell.insetIndex || 0;
    drag = { mode: 'pan-inset', p, img, srcRef, k, start: sp, rect0: srcRef };
  } else if (S.tool === 'crop') {
    drag = { mode: 'crop', p, img, srcRef, start: sp };
  } else if (S.tool === 'inset') {
    drag = { mode: 'inset', p, img, srcRef, start: sp, k: 0 };
  } else {
    const h = roiHandleAt(p, pt);
    const hit = h ? h.k : roiUnder(p, sp);
    if (h) {
      drag = { mode: 'resize-inset', p, img, srcRef, k: h.k, corner: h.corner,
               rect0: Object.assign({}, insetRect(img, h.k)) };
    } else if (hit >= 0) {
      const r = insetRect(img, hit);
      drag = { mode: 'move-inset', p, img, srcRef, k: hit,
               off: { x: sp.x - r.x, y: sp.y - r.y } };
    } else {
      drag = { mode: 'pan-crop', p, img, srcRef, start: sp, crop0: srcRef };
    }
  }
  e.preventDefault();
});

/* the W/H boxes resize the cut-outs that already exist -- on their own they only
   ever seeded the default rect, which is why typing in them looked inert */
function resizeInsetsFromFields() {
  const act = activeImage();
  if (!act) return;
  const w = Math.max(8, +S.layout.insetSize || 8);
  const h = Math.max(8, +S.layout.insetSizeH || w);
  applyInsetSize(w, h, S.layout.linkInsetSize ? {} : { only: act });
  updateMagInfo();
}

function setInsetSizeFields(w, h) {
  S.layout.insetSize = Math.round(w);
  S.layout.insetSizeH = Math.round(h);
  $('inset-size').value = Math.round(w);
  $('inset-size-h').value = Math.round(h);
}

window.addEventListener('mousemove', (e) => {
  const pt = canvasPoint(e);
  if (!drag) {
    if (lastPlan && e.target === cv) cv.style.cursor = hoverCursor(pt);
    return;
  }
  if (drag.mode === 'move-text') {
    setLabelOffset(drag.key, { dx: drag.base.dx + (pt.x - drag.start.x),
                               dy: drag.base.dy + (pt.y - drag.start.y) });
    refresh(true);
    return;
  }
  const img = drag.img;
  const sp = toSource(drag.p, pt, drag.srcRef);
  if (drag.mode === 'crop' || drag.mode === 'inset') {
    const x = Math.min(drag.start.x, sp.x), y = Math.min(drag.start.y, sp.y);
    let w = Math.abs(sp.x - drag.start.x), h = Math.abs(sp.y - drag.start.y);
    if (e.shiftKey) { const s = Math.max(w, h); w = s; h = s; }
    if (w < 4 || h < 4) return;
    if (drag.mode === 'crop') img.crop = { x, y, w, h };
    else {
      img.insets[drag.k] = { x, y, w, h };
      setInsetSizeFields(w, h);
      if (S.layout.linkInsetSize) applyInsetSize(w, h, { except: img });
    }
  } else if (drag.mode === 'move-inset') {
    const r = insetRect(img, drag.k);
    img.insets[drag.k] = { x: sp.x - drag.off.x, y: sp.y - drag.off.y, w: r.w, h: r.h };
  } else if (drag.mode === 'pan-inset') {
    const r = drag.rect0;
    img.insets[drag.k] = { x: r.x - (sp.x - drag.start.x), y: r.y - (sp.y - drag.start.y),
                           w: r.w, h: r.h };
  } else if (drag.mode === 'resize-inset') {
    const r0 = drag.rect0;
    const ax = drag.corner.includes('e') ? r0.x : r0.x + r0.w;   // the corner that stays put
    const ay = drag.corner.includes('s') ? r0.y : r0.y + r0.h;
    let w = Math.max(8, Math.abs(sp.x - ax)), h = Math.max(8, Math.abs(sp.y - ay));
    if (e.shiftKey) { const s = Math.max(w, h); w = s; h = s; }
    img.insets[drag.k] = { x: sp.x < ax ? ax - w : ax, y: sp.y < ay ? ay - h : ay, w, h };
    setInsetSizeFields(w, h);
    if (S.layout.linkInsetSize) applyInsetSize(w, h, { except: img });
  } else if (drag.mode === 'pan-crop') {
    const c = drag.crop0;
    img.crop = { x: c.x - (sp.x - drag.start.x), y: c.y - (sp.y - drag.start.y), w: c.w, h: c.h };
  } else if (drag.mode === 'draw-mark') {
    // a point mark follows the pointer; the others stretch from where the drag began
    if (drag.m.kind === 'asterisk' || drag.m.kind === 'text') Object.assign(drag.m, { x: sp.x, y: sp.y });
    Object.assign(drag.m, { x2: sp.x, y2: sp.y });
  } else if (drag.mode === 'draw-prof') {
    img.profile = Object.assign({}, img.profile, { x2: sp.x, y2: sp.y });
  } else if (drag.mode === 'move-prof') {
    const b = drag.base, dx = sp.x - drag.start.x, dy = sp.y - drag.start.y;
    const one = drag.end !== 2, two = drag.end !== 1;
    img.profile = { x1: b.x1 + (one ? dx : 0), y1: b.y1 + (one ? dy : 0),
                    x2: b.x2 + (two ? dx : 0), y2: b.y2 + (two ? dy : 0) };
  } else if (drag.mode === 'move-mark') {
    const b = drag.base, dx = sp.x - drag.start.x, dy = sp.y - drag.start.y;
    Object.assign(drag.m, { x: b.x + dx, y: b.y + dy, x2: b.x2 + dx, y2: b.y2 + dy });
  }
  refresh(true);
});

window.addEventListener('mouseup', () => {
  if (drag && drag.mode === 'draw-mark') {
    // a box or ellipse needs a drag; a click leaves nothing behind
    const m = drag.m, k = drag.p.w / drag.srcRef.w;
    if ((m.kind === 'box' || m.kind === 'ellipse') &&
        (Math.abs(m.x2 - m.x) * k < 2 || Math.abs(m.y2 - m.y) * k < 2)) {
      drag.img.marks.splice(drag.img.marks.indexOf(m), 1);
    } else if ((m.kind === 'arrow' || m.kind === 'head') && Math.hypot(m.x2 - m.x, m.y2 - m.y) * k < 1) {
      m.x = m.x2; m.y = m.y2;            // a click, decided once here in the panel it was drawn in
    }
    selMark = null;                      // the controls now set up the next mark, not this one
    refresh(true);
  }
  if (drag && drag.mode === 'draw-prof') {
    // a click is not a line: the profile it replaced stays
    const pr = drag.img.profile, k = drag.p.w / drag.srcRef.w;
    if (Math.hypot(pr.x2 - pr.x1, pr.y2 - pr.y1) * k < 3) {
      if (drag.prev) drag.img.profile = drag.prev; else delete drag.img.profile;
    }
  }
  if (drag) {
    const prof = drag.prof;
    if (drag.img) { setActive(drag.img.id); updateMagInfo(); }
    drag = null;
    pushHistory();
    if (prof) refresh(true);             // the plot waited for the line to be let go
  }
});

// right-click turns a label a quarter turn; shift goes the other way
cv.addEventListener('contextmenu', (e) => {
  const tb = textAt(canvasPoint(e));
  if (!tb) return;
  e.preventDefault();
  selText = tb.key; selMark = null; selProfile = null;
  rotateLabel(tb.key, e.shiftKey ? 90 : -90);
});

function rotateLabel(key, deg) {
  const rot = ((labelOffset(key).rot || 0) + deg) % 360;
  const n = labelPeers(key).length;
  setLabelOffset(key, { rot });
  refresh(true);
  pushHistory();
  status(`${n > 1 ? n + ' labels' : 'label'} at ${rot}° — right-click again to keep turning, ` +
         'shift+right-click reverses');
}
function nudgeLabel(key, dx, dy) {
  const o = labelOffset(key);
  setLabelOffset(key, { dx: (o.dx || 0) + dx, dy: (o.dy || 0) + dy });
  refresh(true);
  scheduleHistory();
}

cv.addEventListener('dblclick', () => {
  const img = activeImage();
  if (img) { img.crop = null; setActive(img.id); }
});

// ------------------------------------------------------------------- zoom
function setZoom(z, evt) {
  z = clamp(z, 0.05, 8);
  if (Math.abs(z - S.zoom) < 1e-4) return;
  const wrap = $('canvas-wrap');
  let px = 0, py = 0, anchored = false;
  if (evt) {                              // keep the point under the cursor put
    const r = cv.getBoundingClientRect();
    px = (evt.clientX - r.left) / S.zoom;
    py = (evt.clientY - r.top) / S.zoom;
    anchored = true;
  }
  S.zoom = z;
  $('zoom').value = Math.round(z * 100);
  $('zoom-val').textContent = Math.round(z * 100) + '%';
  drawPreview();
  if (anchored) {
    const r2 = cv.getBoundingClientRect();
    wrap.scrollLeft += (r2.left + px * z) - evt.clientX;
    wrap.scrollTop += (r2.top + py * z) - evt.clientY;
  }
}

function fitZoom() {
  drawPreview();                 // refresh() is debounced -- make sure lastPlan is current
  if (!lastPlan) return;
  const wrap = $('canvas-wrap');
  // shrink first: while a big canvas is in the box the wrap reports the canvas size
  cv.style.width = '0px'; cv.style.height = '0px';
  const availW = wrap.clientWidth - 44, availH = wrap.clientHeight - 44;
  if (availW < 20 || availH < 20) { refresh(true); return; }   // window too narrow to measure
  const z = Math.min(availW / lastPlan.width, availH / lastPlan.height, 3);
  S.zoom = clamp(z, 0.05, 8);
  $('zoom').value = Math.round(S.zoom * 100);
  $('zoom-val').textContent = Math.round(S.zoom * 100) + '%';
  refresh(true);
}

// ======================================================== adjustments report
/* What was done to the pixels, for a journal's image-integrity questions: each
   figure image in order (where it was read from, how it was cut, its levels per
   channel), the figure-wide settings, and a methods paragraph that names every
   nonlinear step.  Plain text from state and the resolved layout `lay`. */
function adjustmentsReport(lay, name, widthMm = S.exp.widthMm) {
  const f = formatNum, g = (v) => +(+v).toPrecision(4), yn = (b) => (b ? 'yes' : 'no');
  const L = S.layout, SC = S.scale, imgs = figureImages(), out = [];
  const label = (img) => img.label || img.meta.name;
  // Keys name one image: two folders can hold the same file name, so a shared label gets its position.
  const tag = (img) => {
    const n = imgs.findIndex(o => o.id === img.id);
    return imgs.some((o, k) => k !== n && label(o) === label(img)) ? `${label(img)} (image ${n + 1})` : label(img);
  };
  const notes = new Map();   // methods sentence -> tags of the images it applies to
  const note = (s, img) => { if (!notes.has(s)) notes.set(s, new Set()); notes.get(s).add(tag(img)); };
  const levelsByName = new Map();   // channel name -> tag -> its levels, to spot differences
  const PROJ = { max: 'maximum-intensity', mean: 'mean-intensity', sum: 'sum' };
  out.push(`MicroFig adjustments report: ${name}`, '');
  imgs.forEach((img, n) => {
    const m = img.meta, s = srcOf(img), d = s.derive, px = pixelSizeOf(img), vs = m.value_scale || 1;
    const um = (w, h) => (px ? ` (${g(w * px)} × ${g(h * px)} µm)` : '');
    out.push(`Image ${n + 1}: ${label(img)}`, `  file: ${m.path}`);
    if (m.n_scenes > 1) out.push(`  scene: ${s.scene} of ${m.n_scenes} (counting from 0)`);
    if (m.n_t > 1) out.push(`  time point: ${s.t} of ${m.n_t} (counting from 0)` +
                            (m.time_interval_s ? `, ${stampText({ t: s.t }, m)}` : ''));
    if (m.n_z > 1) {
      out.push(s.zMode === 'single' ? `  z: slice ${s.zIndex} of ${m.n_z} (counting from 0)`
                                    : `  z: ${PROJ[s.zMode] || s.zMode} projection of all ${m.n_z} slices`);
      note(s.zMode === 'single' ? 'Z stacks are shown as single optical sections'
                                : `Z stacks are shown as ${PROJ[s.zMode] || s.zMode} projections`, img);
    }
    if (d && d.kind === 'ortho') {
      const zsc = m.derive && m.derive.z_scale;
      out.push(`  derived: ${d.axis.toUpperCase()} view of the whole z stack, ` +
               (d.at === 'max' ? 'maximum across' : `cut at ${d.axis === 'xz' ? 'row' : 'column'} ${d.at}`) +
               (zsc == null ? '' : zsc === 1 ? ', one row per z slice'
                                 : `, z stretched ×${g(zsc)} by linear interpolation`));
      if (zsc && zsc !== 1) note('Orthogonal views were stretched in z to the xy pixel size by linear interpolation', img);
    }
    if (d && d.kind === 'ratio') {
      out.push(`  derived: ratio of channel ${d.a + 1} over channel ${d.b + 1}` +
               (m.channels && m.channels[0] ? ` (${m.channels[0].name})` : '') +
               `, backgrounds ${g(d.bgA)} and ${g(d.bgB)} subtracted, 0 where either is below ${g(d.min)}` +
               ` or the denominator is 0 or less, stored ×${vs}`);
      note(`Ratio images are (A - background A) / (B - background B), set to 0 below a threshold`, img);
    }
    out.push('  pixel size: ' + (!px ? 'none (no scale bar)'
      : `${g(px)} µm (${img.pixelSize != null ? 'typed' : m.pixel_size_source || 'metadata'})`));
    const c = fullCrop(img);
    out.push(`  crop: x ${f(c.x)}, y ${f(c.y)}, ${f(c.w)} × ${f(c.h)} px${um(c.w, c.h)}` +
             (c === img.crop ? '' : ', the whole image'));
    const rot = +img.rotation || 0;
    // imgio._rotate_stack flips only 180° turns and square quarter turns; the rest it interpolates.
    const resampled = rot % 90 || (rot % 180 && m.width !== m.height);
    out.push(`  rotation: ${f(rot)}°` + (resampled ? ' (resampled, bilinear)' : ''));
    if (resampled) note(`A rotation by ${f(rot)}° was resampled by bilinear interpolation`, img);
    const ov = lay.panels.find(p => p.img.id === img.id && p.cell.source === 'full');
    insetIndicesInUse(lay, img.id).sort().forEach(k => {
      const r = insetRect(img, k);
      const q = lay.panels.find(p => p.img.id === img.id && p.cell.source === 'inset' && (p.cell.insetIndex || 0) === k);
      const mag = ov && (q.w / r.w) / (ov.w / c.w);
      out.push(`  cut-out ${k + 1}: x ${f(r.x)}, y ${f(r.y)}, ${f(r.w)} × ${f(r.h)} px${um(r.w, r.h)}` +
               (mag ? `, ${f(mag)}× the overview` : ''));
    });
    if ((img.marks || []).length) out.push(`  marks: ${img.marks.length}`);
    const pr = img.profile;
    if (pr) out.push(`  profile line: (${f(pr.x1)}, ${f(pr.y1)}) to (${f(pr.x2)}, ${f(pr.y2)}) px` +
      (px ? `, ${g(Math.hypot(pr.x2 - pr.x1, pr.y2 - pr.y1) * px)} µm` : '') + (L.showProfiles ? '' : ', not shown'));
    const cs = chanSettings(img);
    out.push(`  channels (black and white points ${cs === S.channels ? 'shared by every image' : "this image's own"}` +
             (vs !== 1 ? `, in ratio units: stored ÷ ${vs}` : '') + '):');
    cs.filter(ch => ch.index < m.n_channels).forEach(ch => {
      if (!ch.visible) { out.push(`    ${ch.name}: not shown`); return; }
      const gm = +ch.gamma, gn = +ch.gain;
      out.push(`    ${ch.name}: ${ch.lut ? `color scale ${ch.lut}` : `color ${ch.color}`}; ` +
               `black ${g(ch.black / vs)}, white ${g(ch.white / vs)}; gamma ${g(gm)}; gain ${g(gn)}; ` +
               `in merge ${yn(ch.inMerge !== false)}; in cut-outs ${yn(ch.inInsets !== false)}`);
      if (gm !== 1) note(`Gamma ${g(gm)} (nonlinear) was applied to ${ch.name}`, img);
      if (gn > 1) note(`Gain ${g(gn)} (nonlinear: the top ${Math.round(100 * (1 - Math.pow(gn, -(gm > 0 ? gm : 1))))} % of the ` +
                       `black-to-white range clips to full intensity) was applied to ${ch.name}`, img);
      if (gn < 1) note(`Gain ${g(gn)} dimmed ${ch.name} linearly`, img);
      if (ch.lut) note(`${ch.name} is shown in the ${ch.lut} color scale (a fixed lookup table from black to white point)`, img);
      if (!levelsByName.has(ch.name)) levelsByName.set(ch.name, new Map());
      levelsByName.get(ch.name).set(tag(img), `${g(ch.black / vs)}..${g(ch.white / vs)}` +
        (gm !== 1 ? `, gamma ${g(gm)}` : '') + (gn !== 1 ? `, gain ${g(gn)}` : ''));
    });
    out.push('');
  });

  const bars = new Set();
  if (SC.on) pickScalebarPanels(lay).forEach(p => {
    const b = barUmOf(p), auto = p.cell.source === 'inset' ? SC.autoInset : SC.auto;
    bars.add(`${tag(p.img)}, ${p.cell.source === 'inset' ? `cut-out ${(p.cell.insetIndex || 0) + 1}` : 'overview'}: ` +
             (b ? `${g(b)} µm (${auto ? 'auto' : 'fixed'})` : 'none, no pixel size'));
  });
  out.push('Figure',
    `  export: ${g(widthMm)} mm wide at ${S.exp.dpi} dpi; upsampling above native pixels ` +
      (S.exp.upsample ? 'allowed (small regions are interpolated up)' : 'not allowed (never more pixels than the source)'),
    `  merge blend: ${S.blend}; inverted: ${yn(S.invert)}`,
    `  lone channels drawn in: ${L.mono === 'none' ? 'their own color' : `${L.monoColor} (${L.mono === 'all' ? 'everywhere' : 'cut-outs only'})`}`,
    `  same scale across images: ${L.sameScale ? 'on' : 'off'}`,
    `  black and white points: ${S.perImageLevels ? 'per image' : 'shared by every image'}`,
    `  scale bars:${!SC.on ? ' off' : bars.size ? '' : ' none'}`);
  bars.forEach(b => out.push(`    ${b}`));

  const para = ['Images were adjusted linearly (black and white points) in MicroFig.'];
  notes.forEach((who, s) => para.push(`${s}${who.size === imgs.length ? '' : ` in ${[...who].join(', ')}`}.`));
  if (S.invert) para.push('Colors were inverted (dark on white) in every panel.');
  const differ = [];
  levelsByName.forEach((byImg, ch) => {
    if (new Set(byImg.values()).size > 1)
      differ.push(`${ch} (${[...byImg].map(([k, v]) => `${k} ${v}`).join('; ')})`);
  });
  if (differ.length) para.push(`Levels differ between images compared in this figure for ${differ.join(', ')}; ` +
                               'their intensities are not directly comparable.');
  else if (imgs.length > 1) para.push('Each channel had the same levels in every image.');
  out.push('', 'Methods', para.join(' '), '');
  return out.join('\n');
}

function downloadText(text, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ==================================================================== export
function planForExport() {
  const p = buildPlan();
  delete p._layout;
  return p;
}

async function exportFigure(fmt) {
  fmt = fmt || $('export-format').value;
  const dir = $('exp-dir').value.trim();
  const name = $('exp-name').value.trim() || 'figure';
  busy(true, `rendering ${fmt.toUpperCase()}…`);
  try {
    const plan = buildPlan(), lay = plan._layout;
    delete plan._layout;
    const body = { plan, format: fmt, filename: name };
    // a folder export also writes the adjustments report beside the figure
    if (dir) Object.assign(body, { out_dir: dir, report: adjustmentsReport(lay, name) });
    const r = await fetch('/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!r.ok) { alert('Export failed: ' + (await r.text()).slice(0, 400)); return; }
    if (dir) {
      const j = await r.json();
      status('saved ' + (j.saved || '?') + (j.bytes ? ` (${(j.bytes / 1048576).toFixed(2)} MB)` : '') +
             (j.report ? ' and its adjustments report' : ''));
    } else {
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name + '.' + (fmt === 'tiff' ? 'tif' : fmt);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      status(`exported ${a.download} (${(blob.size / 1048576).toFixed(2)} MB)`);
    }
  } finally { busy(false); }
}

/** The figure as the SVG export renders it, for omnifig's board when MicroFig
 *  is open in omnifig's tab (labkit's LK.board sends it); null when it failed. */
async function svgForBoard() {
  busy(true, 'rendering SVG…');
  try {
    const r = await fetch('/api/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plan: planForExport(), format: 'svg' }),
    });
    if (!r.ok) { alert('Send failed: ' + (await r.text()).slice(0, 400)); return null; }
    const svg = await r.text();
    status('sent to the board');
    return svg;
  } finally { busy(false); }
}

async function batchExport() {
  const dir = $('batch-dir').value.trim();
  if (!dir) { alert('Set an output folder for the batch export.'); return; }
  const fmt = $('export-format').value;
  const saved = S.images.map(i => i.enabled);
  const jobs = [], taken = new Set();
  const refs = S.layout.sameScale ? S.images.filter((_, k) => saved[k]) : null;
  for (let i = 0; i < S.images.length; i++) {
    if (!saved[i]) continue;
    S.images.forEach((im, k) => { im.enabled = (k === i); });
    const plan = buildPlan(refs), lay = plan._layout; delete plan._layout;
    // two folders can hold the same file name; without this the second one
    // silently overwrites the first in the output folder
    // .ome.tif loses both halves -- a figure called probe.ome.png reads like a mistake
    const stem = S.images[i].meta.name.replace(/\.[^.]+$/, '').replace(/\.ome$/i, '');
    let name = stem;
    for (let k = 2; taken.has(name); k++) name = `${stem}_${k}`;
    taken.add(name);
    jobs.push({ plan, filename: name, lay, i });
  }
  /* Same scale: one mm per figure unit in every file, so one µm per mm.  The
     widest file gets the export width, the rest their share of it. */
  const wMax = Math.max(...jobs.map(j => j.plan.width));
  jobs.forEach(j => {
    if (refs) j.plan.physical_width_mm = S.exp.widthMm * j.plan.width / wMax;
    S.images.forEach((im, k) => { im.enabled = (k === j.i); });   // the report reads the enabled image
    j.report = adjustmentsReport(j.lay, j.filename, j.plan.physical_width_mm);
    delete j.lay; delete j.i;
  });
  S.images.forEach((im, k) => { im.enabled = saved[k]; });
  refresh(true);
  if (!jobs.length) { alert('No images enabled.'); return; }
  busy(true, `exporting ${jobs.length} files…`);
  try {
    const r = await jpost('/api/export/batch', { jobs, out_dir: dir, format: fmt });
    status(`batch: ${(r.written || []).length} files → ${r.out_dir}`);
    if (r.errors && r.errors.length) alert('Some files failed:\n' + r.errors.map(e => e.filename + ': ' + e.error).join('\n'));
    else alert(`Wrote ${(r.written || []).length} files to\n${r.out_dir}`);
  } finally { busy(false); }
}

// =================================================================== presets
function presetPayload() {
  const { images, activeId, zoom, showClipped, ...rest } = S;   // a view toggle, not a look
  return JSON.parse(JSON.stringify(rest));
}
async function loadPresetList(sel) {
  const r = await jget('/api/presets');
  const el = $('preset-select');
  el.innerHTML = '<option value="">—</option>' +
    (r.presets || []).map(p => `<option${p === sel ? ' selected' : ''}>${escapeHtml(p)}</option>`).join('');
}

// ==================================================================== sessions
/* A preset is a reusable *look*; a session is a figure *in progress* -- it
   also remembers which images were open (by path) and every per-image edit,
   so loading one puts the whole figure back rather than just the style. */
function sessionPayload() {
  const o = presetPayload();
  o.images = S.images.map(i => ({
    path: i.meta.path, label: i.label, enabled: i.enabled,
    crop: i.crop, rotation: i.rotation, insets: i.insets,
    pixelSize: i.pixelSize, levels: i.levels, src: i.src, marks: i.marks, profile: i.profile,
  }));
  const active = activeImage();
  o.activePath = active ? active.meta.path : null;
  return o;
}

async function loadSessionList(sel) {
  const r = await jget('/api/sessions');
  const el = $('session-select');
  el.innerHTML = '<option value="">—</option>' +
    (r.sessions || []).map(s => `<option${s === sel ? ' selected' : ''}>${escapeHtml(s)}</option>`).join('');
}

async function applySession(d) {
  const paths = (d.images || []).map(im => ({ path: im.path, src: im.src }));
  if (d.src) Object.assign(S.src, d.src);   // doOpen reads S.src for t/z/scene
  S.channels = []; S.activeId = null;
  clearPlanes(); invalidateComposites();
  await doOpen(paths, true);

  const byKey = new Map((d.images || []).map(im => [imageKey(im.path, im.src), im]));
  S.images.forEach(img => {
    const saved = byKey.get(imageKey(img.meta.path, img.src));
    if (!saved) return;
    img.label = saved.label || '';
    img.enabled = saved.enabled !== false;
    img.crop = saved.crop || null;
    img.rotation = saved.rotation || 0;
    img.insets = saved.insets || [];
    img.pixelSize = saved.pixelSize != null ? saved.pixelSize : null;
    img.levels = saved.levels || null;
    img.marks = saved.marks || [];
    if (saved.profile) img.profile = saved.profile;
  });
  selMark = null; selProfile = null;

  // everything else is a full restore, not a merge onto whatever is current
  Object.assign(S.layout, { colGap: null, rowGap: null, sameScale: false });   // sessions older than these keys
  Object.assign(S.labels, { cbarImage: '', cbar: false, cbarChannel: '', cbarTitle: '', stampInPanel: false });   // and older than these
  Object.keys(d).forEach(k => {
    if (k === 'images' || k === 'activePath' || S[k] === undefined) return;
    if (k === 'textOffsets') { S.textOffsets = d.textOffsets || {}; selText = null; return; }
    if (Array.isArray(S[k])) S[k] = JSON.parse(JSON.stringify(d[k] || []));
    else if (S[k] && typeof S[k] === 'object') Object.assign(S[k], d[k] || {});
    else S[k] = d[k];
  });

  const found = d.activePath && S.images.find(i => i.meta.path === d.activePath);
  S.activeId = found ? found.id : (S.images[0] ? S.images[0].id : null);

  renderImageList(); syncAll(); renderChannelCards(); setActive(S.activeId);
  refresh(true); fitZoom();
}

// ====================================================================== init
function initUI() {
  // palettes
  const ph = $('palette-presets');
  PALETTES.forEach(p => {
    const b = document.createElement('button');
    b.className = 'btn small'; b.title = p.name;
    b.innerHTML = p.colors.map(c => `<span style="display:inline-block;width:9px;height:9px;background:${c};border-radius:2px;margin-right:2px"></span>`).join('') + ' ';
    b.onclick = () => {
      chanSettings(activeImage()).forEach((c, i) => { c.color = p.colors[i % p.colors.length]; c.lut = ''; });
      renderChannelCards(); refresh();
    };
    ph.appendChild(b);
  });

  // tabs
  $('tabs').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tabpage').forEach(x =>
      x.classList.toggle('hidden', x.dataset.page !== b.dataset.tab));
    if (b.dataset.tab === 'scale') updateMagInfo();
  };
  $('tool-seg').onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    S.tool = b.dataset.tool;
    document.querySelectorAll('#tool-seg button').forEach(x => x.classList.toggle('active', x === b));
    cv.style.cursor = S.tool === 'select' ? 'default' : 'crosshair';
  };

  // stage
  $('zoom').oninput = (e) => {
    S.zoom = clamp(+e.target.value / 100, 0.05, 8);
    $('zoom-val').textContent = e.target.value + '%';
    refresh(true);
  };
  $('btn-fit').onclick = fitZoom;
  $('show-guides').onchange = (e) => { S.showGuides = e.target.checked; refresh(true); };
  $('show-clipped').onchange = async (e) => {
    S.showClipped = e.target.checked;
    if (S.showClipped) { await Promise.all(S.images.map(ensurePlanes)).catch(() => {}); invalidateComposites(); }
    refresh(true);
  };
  $('btn-undo').onclick = undo;
  $('btn-redo').onclick = redo;

  /* Trackpad pinch arrives as a wheel event with ctrlKey set (Chrome/Edge/
     Firefox); Safari sends gesture* instead.  Plain two-finger scroll is left
     alone so the canvas still pans. */
  const wrap = $('canvas-wrap');
  wrap.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    setZoom(S.zoom * Math.exp(-e.deltaY * 0.012), e);
  }, { passive: false });
  let gestureZoom0 = 1;
  wrap.addEventListener('gesturestart', (e) => { e.preventDefault(); gestureZoom0 = S.zoom; });
  wrap.addEventListener('gesturechange', (e) => { e.preventDefault(); setZoom(gestureZoom0 * e.scale, e); });
  wrap.addEventListener('gestureend', (e) => e.preventDefault());

  $('btn-labels-reset').onclick = () => {
    S.textOffsets = {}; selText = null;
    refresh(true); pushHistory();
    status('label positions and rotations reset');
  };

  // layout / labels / scale / export bindings
  const optGap = (v) => (v === '' ? null : parseFloat(v) || 0);
  const B = [
    ['template', 'template', S.layout], ['panel-size', 'panelSize', S.layout, Number],
    ['gap', 'gap', S.layout, Number], ['grid-cols', 'gridCols', S.layout, Number],
    ['col-gap', 'colGap', S.layout, optGap], ['row-gap', 'rowGap', S.layout, optGap],
    ['outer-pad', 'outerPad', S.layout, Number],
    ['inset-count', 'insetCount', S.layout, Number],
    ['inset-size', 'insetSize', S.layout, Number, resizeInsetsFromFields],
    ['inset-size-h', 'insetSizeH', S.layout, Number, resizeInsetsFromFields],
    ['link-inset-size', 'linkInsetSize', S.layout], ['link-labels', 'linkLabels', S.labels],
    ['inset-box', 'insetBox', S.layout], ['inset-leader', 'insetLeader', S.layout],
    ['inset-color', 'insetColor', S.layout], ['inset-stroke', 'insetStroke', S.layout, Number],
    ['inset-border', 'insetBorder', S.layout],
    ['prof-show', 'showProfiles', S.layout], ['prof-normalize', 'profNormalize', S.layout],
    ['same-scale', 'sameScale', S.layout],
    ['mono-mode', 'mono', S.layout], ['mono-color', 'monoColor', S.layout],
    ['title-first-only', 'titleFirstOnly', S.labels], ['stamp-in-panel', 'stampInPanel', S.labels],
    ['cbar-on', 'cbar', S.labels], ['cbar-channel', 'cbarChannel', S.labels, null,
      (v) => { const a = activeImage(); S.labels.cbarImage = v !== '' && a ? imageKey(a.meta.path, a.src) : ''; }], ['cbar-title', 'cbarTitle', S.labels],
    ['bg-color', 'bg', S.layout, null, contrastLabelsWithBg],
    ['bg-transparent', 'bgTransparent', S.layout, null, contrastLabelsWithBg],
    ['sb-on', 'on', S.scale], ['sb-len', 'len', S.scale, Number], ['sb-auto', 'auto', S.scale],
    ['sb-len-inset', 'lenInset', S.scale, Number], ['sb-auto-inset', 'autoInset', S.scale],
    ['sb-where', 'where', S.scale], ['sb-corner', 'corner', S.scale],
    ['sb-thick', 'thick', S.scale, Number], ['sb-margin', 'margin', S.scale, Number],
    ['sb-color', 'color', S.scale], ['sb-label', 'label', S.scale],
    ['sb-label-size', 'labelSize', S.scale, Number], ['sb-units', 'units', S.scale],
    ['font-family', 'font', S.labels],
    ['title-mode', 'titleMode', S.labels], ['title-size', 'titleSize', S.labels, Number],
    ['title-color', 'titleColor', S.labels], ['title-bold', 'titleBold', S.labels],
    ['title-color-by-channel', 'titleByChannel', S.labels],
    ['rowlabel-mode', 'rowMode', S.labels], ['rowlabel-size', 'rowSize', S.labels, Number],
    ['rowlabel-width', 'rowWidth', S.labels, Number], ['rowlabel-rotate', 'rowRotate', S.labels],
    ['rowlabel-color', 'rowColor', S.labels], ['rowlabel-italic', 'rowItalic', S.labels],
    ['fig-title', 'figTitle', S.labels], ['fig-title-size', 'figTitleSize', S.labels, Number],
    ['fig-title-color', 'figTitleColor', S.labels],
    ['panel-letters', 'letters', S.labels], ['letter-size', 'letterSize', S.labels, Number],
    ['exp-width-mm', 'widthMm', S.exp, Number], ['exp-dpi', 'dpi', S.exp, Number],
    ['exp-upsample', 'upsample', S.exp], ['exp-name', 'name', S.exp],
    ['export-format', 'format', S.exp], ['exp-dir', 'dir', S.exp],
  ];
  B.forEach(([id, prop, obj, cast, onChange]) => bind(id, prop, obj, cast, onChange));
  MARK_KEYS.forEach(k => bind('mark-' + k, k, S.mark, k === 'width' || k === 'size' ? Number : null,
                              (v) => { if (selMark) selMark[k] = v; }));

  $('blend-mode').onchange = (e) => { S.blend = e.target.value; refresh(); };
  $('invert-lut').onchange = (e) => { S.invert = e.target.checked; refresh(); };

  $('per-image-levels').onchange = (e) => {
    S.perImageLevels = e.target.checked;
    if (S.perImageLevels) {
      S.images.forEach(img => { if (!img.levels) img.levels = JSON.parse(JSON.stringify(S.channels)); });
    }
    renderChannelCards(); refresh();
  };
  $('btn-auto-all').onclick = () => {
    const img = activeImage(); if (!img) return;
    chanSettings(img).forEach(c => {
      const m = img.meta.channels[c.index];
      if (m) { c.black = Math.round(m.lo); c.white = Math.round(m.hi); }
      c.gamma = 1; c.gain = 1;
    });
    renderChannelCards(); refresh();
  };

  // crop fields
  ['crop-x', 'crop-y', 'crop-w', 'crop-h'].forEach(id => {
    $(id).oninput = () => {
      const img = activeImage(); if (!img) return;
      img.crop = { x: +$('crop-x').value, y: +$('crop-y').value,
                   w: Math.max(1, +$('crop-w').value), h: Math.max(1, +$('crop-h').value) };
      updateMagInfo(); refresh();
    };
  });
  $('rotation').oninput = () => {
    const img = activeImage(); if (!img) return;
    img.rotation = +$('rotation').value; refresh();
  };
  $('btn-crop-reset').onclick = () => {
    const img = activeImage(); if (!img) return;
    img.crop = null; setActive(img.id);
  };
  $('btn-crop-all').onclick = () => {
    const img = activeImage(); if (!img) return;
    const c = fullCrop(img), rot = img.rotation || 0;
    S.images.forEach(o => {
      if (o.id === img.id) return;
      o.crop = { x: c.x, y: c.y, w: Math.min(c.w, o.meta.width), h: Math.min(c.h, o.meta.height) };
      o.rotation = rot;
      // copy the cut-out geometry too, but keep a ROI the user already placed --
      // only its size is forced to match, since the interesting spot differs per image
      for (let k = 0; k < Math.max(1, S.layout.insetCount); k++) {
        const src = insetRect(img, k), own = (o.insets || [])[k];
        // a ROI the user already aimed keeps its center; only its size is matched
        const mx = own ? own.x + own.w / 2 : src.x + src.w / 2;
        const my = own ? own.y + own.h / 2 : src.y + src.h / 2;
        o.insets[k] = { x: mx - src.w / 2, y: my - src.h / 2, w: src.w, h: src.h };
      }
    });
    updateMagInfo(); refresh();
    status('crop, rotation and cut-out size copied to all images');
  };

  // pixel size
  $('pixel-size').oninput = () => {
    const img = activeImage(); if (!img) return;
    img.pixelSize = parseFloat($('pixel-size').value) || null;
    updateMagInfo(); refresh();
  };
  $('btn-px-from-meta').onclick = () => {
    const img = activeImage(); if (!img) return;
    img.pixelSize = null; setActive(img.id);
  };
  $('btn-px-all').onclick = () => {
    const img = activeImage(); if (!img) return;
    const px = pixelSizeOf(img);
    S.images.forEach(o => { o.pixelSize = px; });
    status('pixel size applied to all images'); refresh();
  };

  // labels
  $('autolabel-mode').onchange = () => {
    const m = $('autolabel-mode').value;
    $('autolabel-token-row').classList.toggle('hidden', m !== 'token');
    $('autolabel-regex-row').classList.toggle('hidden', m !== 'regex');
    applyAutoLabels(); refresh();
  };
  $('btn-apply-labels').onclick = () => { applyAutoLabels(); refresh(); };
  $('autolabel-token').onchange = () => { applyAutoLabels(); refresh(); };
  $('autolabel-regex').onchange = () => { applyAutoLabels(); refresh(); };
  $('btn-sort-label').onclick = () => {
    S.images.sort((a, b) => (a.label || '').localeCompare(b.label || '') ||
                            a.meta.name.localeCompare(b.meta.name));
    renderImageList(); refresh();
  };
  $('btn-sort-name').onclick = () => {
    S.images.sort((a, b) => a.meta.name.localeCompare(b.meta.name, undefined, { numeric: true }));
    renderImageList(); refresh();
  };
  $('btn-clear').onclick = () => {
    if (!confirm('Remove all images from the figure?')) return;
    S.images = []; S.activeId = null; clearPlanes(); invalidateComposites();
    renderImageList(); renderChannelCards(); refresh(true);
  };

  // source
  bind('z-mode', 'zMode', S.src); bind('z-index', 'zIndex', S.src, Number);
  bind('t-index', 't', S.src, Number); bind('scene-index', 'scene', S.src, Number);
  $('preview-quality')._sync = () => { $('preview-quality').value = S.src.previewMax; };
  $('preview-quality').onchange = async () => {
    S.src.previewMax = +$('preview-quality').value;
    clearPlanes(); invalidateComposites();
    busy(true, 'reloading previews…');
    try { await Promise.all(S.images.map(im => ensurePlanes(im))); } finally { busy(false); }
    refresh(true);
  };
  $('btn-reload').onclick = async () => {
    const paths = S.images.map(i => ({ path: i.meta.path, src: i.src }));
    const labels = new Map(S.images.map(i => [imageKey(i.meta.path, i.src), i.label]));
    clearPlanes(); invalidateComposites();
    S.images = []; S.activeId = null;
    await doOpen(paths, true);
    S.images.forEach(im => { im.label = labels.get(imageKey(im.meta.path, im.src)) || im.label; });
    renderImageList(); refresh(true);
  };
  $('btn-expand').onclick = expandFrames;
  $('btn-ortho').onclick = addOrthoViews;
  $('btn-ratio').onclick = addRatio;
  $('btn-prof-csv').onclick = downloadProfileCsv;

  // browser
  // other images are not the session any more: its board link must not follow them
  $('btn-open').onclick = () => { $('session-select').value = ''; openBrowser('open'); };
  $('btn-add').onclick = () => openBrowser('add');

  // export
  $('btn-export-svg').onclick = () => exportFigure('svg');
  // Send to board, linked: the figure is its session (else its first image, which
  // two sessions can share), and a change here redraws it on omnifig's board.
  board = LK.board($('btn-export-svg'), svgForBoard, {
    app: 'MicroFig', key: () => ($('session-select').value ? 'session ' + $('session-select').value
      : S.images[0] ? 'figure of ' + S.images[0].meta.path : null),
    // a session saved as linked ("board": true) updates omnifig from any browser
    linked: (k) => k === 'session ' + boardSession });
  $('btn-export-2').onclick = () => exportFigure();
  $('btn-adj-report').onclick = () => {
    if (!figureImages().length) { status('no images in the figure'); return; }
    const name = $('exp-name').value.trim() || 'figure';
    downloadText(adjustmentsReport(buildPlan()._layout, name), name + '.adjustments.txt');
    status(`saved ${name}.adjustments.txt`);
  };
  $('btn-export-batch').onclick = () => {
    document.querySelector('#tabs button[data-tab=export]').click();
    $('batch-dir').focus();
  };
  $('btn-batch-run').onclick = batchExport;
  document.querySelectorAll('[data-mm]').forEach(b => {
    b.onclick = () => { S.exp.widthMm = +b.dataset.mm; $('exp-width-mm').value = b.dataset.mm; refresh(); };
  });
  $('btn-server-preview').onclick = async () => {
    busy(true, 'server render…');
    try {
      const r = await fetch('/api/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: planForExport(), scale: 1.5 }),
      });
      const blob = await r.blob();
      $('server-preview').innerHTML = '';
      const im = new Image(); im.src = URL.createObjectURL(blob);
      $('server-preview').appendChild(im);
    } finally { busy(false); }
  };

  // presets
  $('btn-preset-save').onclick = async () => {
    const name = prompt('Preset name', $('preset-select').value || 'my-figure');
    if (!name) return;
    await fetch('/api/presets/' + encodeURIComponent(name), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(presetPayload()),
    });
    await loadPresetList(name);
    status('preset saved: ' + name);
  };
  $('btn-preset-del').onclick = async () => {
    const name = $('preset-select').value;
    if (!name || !confirm('Delete preset ' + name + '?')) return;
    await fetch('/api/presets/' + encodeURIComponent(name), { method: 'DELETE' });
    await loadPresetList();
  };
  $('preset-select').onchange = async () => {
    const name = $('preset-select').value;
    if (!name) return;
    const d = await jget('/api/presets/' + encodeURIComponent(name));
    if (d.error) return;
    Object.keys(d).forEach(k => {
      if (k === 'channels') {
        // keep channel count of the current image, adopt colors/levels where they line up
        // a preset with no `lut` (older, or never set) means colors: clear the scale
        d.channels.forEach((c, i) => { if (S.channels[i]) Object.assign(S.channels[i], { lut: '' }, c); });
      } else if (k === 'textOffsets') {
        S.textOffsets = d.textOffsets || {};   // replace: merging would keep stale placements
        selText = null;
      } else if (S[k] && typeof S[k] === 'object') Object.assign(S[k], d[k]);
      else S[k] = d[k];
    });
    syncAll(); renderChannelCards(); refresh(true);
    status('preset loaded: ' + name);
  };

  // sessions -- a whole figure in progress, not just a look
  $('btn-session-save').onclick = async () => {
    const name = prompt('Session name', $('session-select').value || 'session');
    if (!name) return;
    await fetch('/api/sessions/' + encodeURIComponent(name), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...sessionPayload(), board: name === boardSession || undefined }),
    });
    await loadSessionList(name);
    status('session saved: ' + name);
  };
  $('btn-session-del').onclick = async () => {
    const name = $('session-select').value;
    if (!name || !confirm('Delete session ' + name + '?')) return;
    await fetch('/api/sessions/' + encodeURIComponent(name), { method: 'DELETE' });
    await loadSessionList();
  };
  $('session-select').onchange = async () => {
    const name = $('session-select').value;
    if (!name) return;
    const d = await jget('/api/sessions/' + encodeURIComponent(name));
    if (d.error) { alert(d.error); return; }
    busy(true, 'loading session…');
    boardSession = d.board ? name : null;   // before: its first redraw is already the update
    try { await applySession(d); } finally { busy(false); }
    status('session loaded: ' + name);
  };

  // drag & drop upload
  const ov = $('drop-overlay');
  window.addEventListener('dragover', (e) => { e.preventDefault(); ov.classList.remove('hidden'); });
  window.addEventListener('dragleave', (e) => { if (e.clientX === 0 && e.clientY === 0) ov.classList.add('hidden'); });
  window.addEventListener('drop', async (e) => {
    e.preventDefault(); ov.classList.add('hidden');
    const files = [...(e.dataTransfer.files || [])];
    if (!files.length) return;
    const fd = new FormData();
    files.forEach(f => fd.append('files', f));
    busy(true, `uploading ${files.length} file(s)…`);
    try {
      const r = await (await fetch('/api/upload', { method: 'POST', body: fd })).json();
      (r.images || []).forEach(meta => {
        S.images.push({ id: meta.id, meta, label: '', enabled: true,
                        crop: null, rotation: 0, insets: [], pixelSize: null });
      });
      if (!S.channels.length && S.images.length) initChannels(baseImage().meta);
      if (!S.activeId && S.images.length) S.activeId = S.images[0].id;
      await Promise.all(S.images.map(im => ensurePlanes(im)));
      applyAutoLabels(); setActive(S.activeId); fitZoom();
    } finally { busy(false); }
  });

  window.addEventListener('keydown', (e) => {
    const key = (e.key || '').toLowerCase();
    const mod = e.metaKey || e.ctrlKey;
    const t = e.target;
    const isEl = (sel) => !!(t && t.matches && t.matches(sel));
    // inside a text field the browser's own undo is the more useful one
    if (mod && (key === 'z' || key === 'y')) {
      if (isEl('input[type=text],input[type=search],textarea')) return;
      e.preventDefault();
      (key === 'y' || e.shiftKey) ? redo() : undo();
      return;
    }
    if (mod || isEl('input,select,textarea')) return;
    if (key === 'v') document.querySelector('[data-tool=select]').click();
    if (key === 'c') document.querySelector('[data-tool=crop]').click();
    if (key === 'i') document.querySelector('[data-tool=inset]').click();
    if (key === 'a') document.querySelector('[data-tool=mark]').click();
    if (key === 'p') document.querySelector('[data-tool=profile]').click();
    if (key === 'f') fitZoom();
    if (e.key === 'Escape' && (selText || selMark || selProfile)) { selText = null; selMark = null; selProfile = null; refresh(true); }
    if ((e.key === 'Delete' || e.key === 'Backspace') && selProfile) {
      delete selProfile.profile;
      selProfile = null;
      refresh(true); pushHistory();
      e.preventDefault();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && selMark) {
      const owner = S.images.find(i => (i.marks || []).includes(selMark));
      if (owner) owner.marks.splice(owner.marks.indexOf(selMark), 1);
      selMark = null;
      refresh(true); pushHistory();
      e.preventDefault();
      return;
    }
    if (!selText) return;
    if (key === 'r') { rotateLabel(selText, e.shiftKey ? 90 : -90); e.preventDefault(); }
    const step = e.shiftKey ? 10 : 1;
    const nudge = { ArrowLeft: [-step, 0], ArrowRight: [step, 0],
                    ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (nudge) { nudgeLabel(selText, nudge[0], nudge[1]); e.preventDefault(); }
  });
  window.addEventListener('resize', () => refresh());

  $('autolabel-mode').value = 'none';
  $('autolabel-token-row').classList.add('hidden');
  loadPresetList();
  loadSessionList();
  jget('/static/luts.json').then(t => {
    LUTS = t; lutCache.clear(); invalidateComposites(); renderChannelCards(); refresh(true);
  });
  refresh(true);
  pushHistory();                       // seed the baseline undo state
  updateUndoButtons();
  status('ready — open some images to start');
}

initUI();


/* One toggle, the same place in every tool, and the choice is remembered for
   the machine rather than for the app -- switching tools should not switch
   look.  Dark is the default: a microscope room is not a bright place. */
LK.mountThemeToggle('.topbar');
