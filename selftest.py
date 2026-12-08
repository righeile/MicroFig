"""Self-check for the parts of MicroFig that can silently render the wrong thing.

    python3 selftest.py

The first checks are the ones this codebase actually needs: the levels math and
the compositor live twice, in render.py and in static/app.js, and the whole
WYSIWYG claim rests on the two agreeing.  Rather than restate them a third time,
the browser's own functions are sliced out of app.js and run under node, so a
change to either side that drifts from the other fails here.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import render as R                                                  # noqa: E402

APP_JS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static", "app.js")
LEVELS = [(0, 65535, 1.0, 1.0, "#00ff00"), (120, 4000, 1.0, 1.0, "#ff00ff"),
          (0, 4095, 0.45, 1.0, "#00ffff"), (300, 20000, 2.2, 1.7, "#ffff00"),
          (10, 11, 1.0, 1.0, "#ffffff")]
RAW = [0, 1, 9, 10, 11, 119, 120, 121, 500, 4000, 4095, 20000, 32768, 65534, 65535]
HAVE_NODE = shutil.which("node")


def run_js(names, driver, payload):
    """Run static/app.js's own `names` under node against `payload`."""
    src = open(APP_JS, encoding="utf-8").read()
    luts = os.path.join(os.path.dirname(APP_JS), "luts.json")
    parts = ["const lutCache = new Map();", f"const LUTS = require({json.dumps(luts)});"]
    for name in names:
        i = src.index(f"function {name}(")
        i -= 6 * (src[i - 6:i] == "async ")
        parts.append(src[i:src.index("\n}\n", i) + 2])
    parts.append(driver)
    with tempfile.TemporaryDirectory() as d:
        f = os.path.join(d, "slice.js")
        open(f, "w", encoding="utf-8").write("\n".join(parts))
        out = subprocess.run([HAVE_NODE, f, json.dumps(payload)],
                             capture_output=True, text=True)
    if out.returncode:
        raise AssertionError(out.stderr.strip()[-800:])
    return json.loads(out.stdout)


LUT_DRIVER = """
const inp = JSON.parse(process.argv[2]);
const l = lutFor(inp.channel);
console.log(JSON.stringify(inp.raw.map(v => [l.R[v], l.G[v], l.B[v], l.P[v]])));
"""

TILE_DRIVER = """
const inp = JSON.parse(process.argv[2]);
const lvls = inp.planes.map(pd => {
  let l = { data: Uint16Array.from(pd), w: inp.w, h: inp.h };
  for (let k = 1; k < inp.k; k <<= 1) l = reduceHalf(l.data, l.w, l.h);
  return l;
});
const ds = lvls.map(l => tileFrom(l, inp.x0, inp.y0, inp.tw, inp.th));
const ls = inp.channels.map(lutFor);
const rgba = new Uint8ClampedArray(inp.tw * inp.th * 4);
compositePixels(ds, ls, inp.tw * inp.th, inp.blend, inp.invert, rgba);
console.log(JSON.stringify({ lw: lvls[0].w, lh: lvls[0].h,
                             level: Array.from(lvls[0].data),
                             tile: Array.from(ds[0]), rgba: Array.from(rgba) }));
"""

BOUNDS_DRIVER = """
const i = JSON.parse(process.argv[2]);
console.log(JSON.stringify(rotatedBounds(i.deg, i.ox, i.oy, i.rx, i.ry, i.sx, i.sy, i.w, i.h)));
"""


def browser_lut(spec, raw):
    return run_js(["lutFor"], LUT_DRIVER, {"channel": spec, "raw": raw})


def half(a):
    """What reduceHalf does: a rounded 2x2 box average, odd last row/column
    dropped -- the same trim the server's own downsampling uses."""
    h, w = a.shape
    nh, nw = max(1, h // 2), max(1, w // 2)
    r0, c0 = np.arange(nh) * 2, np.arange(nw) * 2
    dy, dx = (1 if h > 1 else 0), (1 if w > 1 else 0)
    s = (a[np.ix_(r0, c0)].astype(np.int64) + a[np.ix_(r0, c0 + dx)] +
         a[np.ix_(r0 + dy, c0)] + a[np.ix_(r0 + dy, c0 + dx)] + 2) >> 2
    return s.astype(np.uint16)


def check_levels_match():
    if not HAVE_NODE:
        print("  levels: SKIPPED (no node) -- the browser half cannot be run here")
        return
    for black, white, gamma, gain, color in LEVELS:
        spec = dict(color=color, black=black, white=white, gamma=gamma, gain=gain)
        got = browser_lut(spec, RAW)
        want = R.composite(np.array(RAW, dtype=np.uint16).reshape(1, 1, -1),
                           [dict(index=0, **spec)])[0]
        for v, (r, g, b, packed), py in zip(RAW, got, want):
            assert (r, g, b) == tuple(int(x) for x in py), \
                f"levels drift at raw={v} {spec}: browser {(r, g, b)} vs render.py {tuple(py)}"
            assert packed == (0xFF000000 | b << 16 | g << 8 | r), \
                f"packed LUT word disagrees with its own bytes at raw={v}"
    # a color scale: t -> row round(t * 255) on both sides, over a dense run of raw values
    # (0, 510) and (0, 3000) put raw values on exact half rows (t * 255 = k + 0.5), where
    # a division and a multiply by the reciprocal round to neighboring rows
    dense = sorted(set(RAW) | set(range(0, 21000, 7)) | set(range(3001)))
    for black, white, gamma, gain, lut in [(0, 4095, 1.0, 1.0, "fire"), (120, 4000, 0.45, 1.3, "viridis"),
                                           (300, 20000, 2.2, 1.0, "magma"), (10, 11, 1.0, 1.0, "cividis"),
                                           (0, 510, 1.0, 1.0, "fire"), (0, 3000, 1.0, 1.0, "fire"),
                                           (0, 510, 1.0, 1.0, "viridis")]:   # raw 33: rows 16 vs 17 differ in color
        spec = dict(color="#00ff00", lut=lut, black=black, white=white, gamma=gamma, gain=gain)
        got = np.array(browser_lut(spec, dense))[:, :3]
        want = R.composite(np.array(dense, dtype=np.uint16).reshape(1, 1, -1), [dict(index=0, **spec)])[0]
        bad = np.flatnonzero((got != want).any(axis=1))
        assert not len(bad), f"{lut} drifts at raw={dense[bad[0]]}: browser {got[bad[0]]} vs render.py {want[bad[0]]}"
        assert lut == "cividis" or len(np.unique(want, axis=0)) > 100, f"{lut} did not spread over its table"
    print(f"  levels: browser and render.py agree exactly "
          f"({len(LEVELS)} settings x {len(RAW)} raw values; 7 color scales x {len(dense)})")


def check_tiles_match():
    """The preview composites a reduced tile of the plane rather than the whole
    thing at full resolution.  Reduce, crop and composite must each land where
    render.py lands, or a panel looks different from the file it exports to."""
    if not HAVE_NODE:
        print("  tiles: SKIPPED (no node)")
        return
    rng = np.random.default_rng(3)
    src = rng.integers(0, 4096, size=(37, 41), dtype=np.uint16)     # odd on purpose
    src[5:9, 5:9] = 4095
    specs = [dict(color="#00ff00", black=40, white=3000, gamma=1.0, gain=1.0),
             dict(color="#ff00ff", black=0, white=4095, gamma=1.8, gain=1.2)]
    cases = [(1, 0, 0, 41, 37, "add", False, 1), (2, 0, 0, 20, 18, "add", False, 1),
             (4, 0, 0, 10, 9, "max", False, 2), (2, -6, -4, 32, 32, "add", False, 2),
             (2, 8, 8, 32, 32, "screen", True, 2), (8, 0, 0, 8, 8, "add", True, 1)]
    for k, x0, y0, tw, th, blend, invert, nch in cases:
        planes = [src, (src // 3 + 200).astype(np.uint16)][:nch]
        got = run_js(["lutFor", "reduceHalf", "tileFrom", "compositePixels"], TILE_DRIVER,
                     {"planes": [p.ravel().tolist() for p in planes],
                      "w": int(src.shape[1]), "h": int(src.shape[0]), "k": k,
                      "x0": x0, "y0": y0, "tw": tw, "th": th,
                      "blend": blend, "invert": invert,
                      "channels": specs[:nch]})

        lvls = []
        for p in planes:
            a = p
            j = 1
            while j < k:
                a = half(a)
                j <<= 1
            lvls.append(a)
        assert (lvls[0].shape[1], lvls[0].shape[0]) == (got["lw"], got["lh"]), \
            f"level {k} size {got['lw']}x{got['lh']} vs {lvls[0].shape[::-1]}"
        assert np.array_equal(lvls[0].ravel(), np.array(got["level"], dtype=np.uint16)), \
            f"reduceHalf differs from a rounded box average at level {k}"

        # the crop, zero-padded exactly the way _crop_stack pads it
        stack = np.stack(lvls)
        cut = R._crop_stack(stack, x0, y0, tw, th)
        assert cut.shape == (nch, th, tw), (cut.shape, (nch, th, tw))
        assert np.array_equal(cut[0].ravel(), np.array(got["tile"], dtype=np.uint16)), \
            "tileFrom pads differently from render.py's _crop_stack"

        want = R.composite(cut, [dict(index=i, **s) for i, s in enumerate(specs[:nch])],
                           blend, invert)
        rgba = np.array(got["rgba"], dtype=np.int16).reshape(th, tw, 4)
        assert (rgba[:, :, 3] == 255).all(), "tile must be opaque"
        d = np.abs(rgba[:, :, :3].astype(int) - want.astype(int))
        tol = 0 if nch == 1 else 1     # a merge sums rounded bytes here, floats there
        assert d.max() <= tol, \
            f"tile k={k} {blend} invert={invert} {nch}ch differs by {d.max()} (tol {tol})"
    print(f"  tiles: reduce, crop and composite match render.py over {len(cases)} cases")


def bounds(deg, ox, oy, rx, ry, sx, sy, w, h):
    return run_js(["rotatedBounds"], BOUNDS_DRIVER,
                  {"deg": deg, "ox": ox, "oy": oy, "rx": rx, "ry": ry,
                   "sx": sx, "sy": sy, "w": w, "h": h})


def check_rotation_frame():
    """A rotated panel's coordinates are cut out of the stack the *server* turned,
    so the browser has to turn them back the same way round and about the same
    center.  Turning the wrong way looks plausible and puts the panel somewhere
    else entirely, which is why this is pinned to scipy rather than restated."""
    if not HAVE_NODE:
        print("  rotation: SKIPPED (no node)")
        return
    import imgio
    n = 41
    py, px = 14.0, 11.0
    ys, xs = np.mgrid[0:n, 0:n]
    for deg in (23.0, -23.0, 90.0, 7.5, 180.0):
        a = np.zeros((1, n, n), np.uint16)
        a[0, int(py), int(px)] = 20000
        rot = imgio._rotate_stack(a, deg)[0].astype(np.float64)
        # bilinear resampling spreads the mark over four pixels but keeps its
        # center of mass, so this is where the server put it
        tot = rot.sum()
        assert tot > 0, f"the mark rotated out of the frame at {deg} deg"
        qy, qx = (rot * ys).sum() / tot, (rot * xs).sum() / tot
        o = (n - 1) / 2
        x0, y0, x1, y1 = bounds(deg, o, o, 1, 1, qx, qy, 0, 0)
        assert abs(x0 - px) < 0.05 and abs(y0 - py) < 0.05, (
            f"{deg} deg: the server put ({px}, {py}) at ({qx:.2f}, {qy:.2f}); the browser "
            f"reads that back as ({x0:.2f}, {y0:.2f})")
        assert x1 == x0 and y1 == y0, "a zero-sized rect should not grow a bounding box"

        # A coarse level of a non-square plane does not halve both sides by the
        # same fraction -- 600 x 450 becomes 150 x 112 -- and turning in that
        # frame shears the picture.  The same physical point has to come back.
        rx, ry = 150 / 600, 112 / 450
        sx0, sy0, _, _ = bounds(deg, o * rx, o * ry, rx, ry, qx * rx, qy * ry, 0, 0)
        assert abs(sx0 - x0 * rx) < 1e-9 and abs(sy0 - y0 * ry) < 1e-9, (
            f"{deg} deg at rx={rx:.4f} ry={ry:.4f}: shrinking the plane and turning it "
            f"gives ({sx0:.4f}, {sy0:.4f}), turning it and shrinking "
            f"({x0 * rx:.4f}, {y0 * ry:.4f})")

    # and a real rectangle has to contain its own turned corners
    x0, y0, x1, y1 = bounds(30.0, 20.0, 20.0, 1, 1, 4.0, 6.0, 10.0, 8.0)
    assert x1 - x0 > 10 and y1 - y0 > 8, "the box must cover the turned rectangle"
    print("  rotation: the browser turns a panel back the way scipy turned it")


def check_merge_within_one():
    """Merges sum bytes on the client and floats on the server, so they are close
    but not identical -- one level, and no more, is the documented tolerance."""
    if not HAVE_NODE:
        return
    specs = [dict(color="#00ff00", black=0, white=4095, gamma=1.0, gain=1.0),
             dict(color="#ff00ff", black=200, white=3000, gamma=1.6, gain=1.0)]
    luts = [browser_lut(s, RAW) for s in specs]
    stack = np.array([RAW, RAW], dtype=np.uint16).reshape(2, 1, -1)
    want = R.composite(stack, [dict(index=i, **s) for i, s in enumerate(specs)])[0]
    for k, v in enumerate(RAW):
        for ch in range(3):
            client = min(255, luts[0][k][ch] + luts[1][k][ch])
            assert abs(client - int(want[k][ch])) <= 1, \
                f"merge differs by more than one level at raw={v}: {client} vs {want[k][ch]}"
    print("  merge: additive blend within one level of the server")


def check_flatten_background():
    """A transparent canvas exported to a format with no alpha used to come out
    black whatever background was asked for."""
    img = Image.new("RGBA", (2, 2), (0, 0, 0, 0))
    img.putpixel((0, 0), (10, 20, 30, 255))
    assert R.flatten_rgba(img, "#204080").getpixel((1, 1)) == (32, 64, 128)
    assert R.flatten_rgba(img, "#204080").getpixel((0, 0)) == (10, 20, 30)
    assert R.flatten_rgba(img, "none").getpixel((1, 1)) == (255, 255, 255)
    assert R.flatten_rgba(Image.new("RGB", (2, 2), (1, 2, 3)), "#000000").mode == "RGB"
    print("  flatten: transparency lands on the named background, white for 'none'")


def check_svg_background():
    plan = dict(width=100, height=50, dpi=300, items=[])
    assert '<rect' in R.build_svg({**plan, "background": "#ffffff"})
    assert '<rect' not in R.build_svg({**plan, "background": "none"})
    assert 'width="8.467mm"' in R.build_svg({**plan, "background": "none"})
    # _fmt must not eat a trailing zero that belongs to the integer part
    assert R._fmt(1000) == "1000" and R._fmt(0) == "0" and R._fmt(0.5) == "0.5"
    print("  svg: background rect only when opaque, physical size intact")


def check_text_halo():
    """A white scale bar on a brightfield merge is invisible without one, and the
    two backends have to agree that the halo sits behind the glyph, not over it."""
    bar = dict(type="rect", x=1, y=20, w=20, h=3, fill="#ffffff",
               stroke="#000000", stroke_width=0.75)
    txt = dict(bar, type="text", text="20", size=10, anchor="middle", y=15)
    plan = dict(width=40, height=30, dpi=150, background="#cccccc", items=[bar, txt])
    svg = R.build_svg(plan)
    assert 'paint-order="stroke"' in svg, "svg text lost its halo"
    assert np.array(R.build_raster(plan, scale=3).convert("L")).min() < 60, \
        "raster text lost its halo"
    plan["items"] = [dict(txt, stroke="none")]
    assert 'paint-order' not in R.build_svg(plan), "halo drawn where none was asked for"
    print("  halo: scale bar and its label stay readable on a light panel")


def check_plane_clamp():
    """?max=0 once downsampled a plane to nothing, which handed the browser a
    0 x 0 canvas and killed the preview."""
    import app as A
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "probe.png")
        Image.fromarray(np.arange(64 * 64, dtype=np.uint16).reshape(64, 64) % 255,
                        mode="L").save(path)
        meta = A.STORE.load(path)
        client = A.app.test_client()
        for q in ("0", "-5", "1", "1400", "99999"):
            r = client.get(f"/api/image/{meta.id}/plane/0?max={q}")
            assert r.status_code == 200, (q, r.status_code)
            assert int(r.headers["X-Width"]) >= 1 and int(r.headers["X-Height"]) >= 1, q
            assert len(r.data) == int(r.headers["X-Width"]) * int(r.headers["X-Height"]) * 2, q
        assert client.get(f"/api/image/{meta.id}/plane/9").status_code == 400
        assert client.get("/api/image/nope/plane/0").status_code == 404
    print("  plane: every requested size returns a usable plane")


def check_thumbnail_scene_hidden():
    """Zeiss LSM keeps a reduced RGB thumbnail beside every image, and bioio
    offers it as a second scene.  Pick it and the figure gets a 128x128 preview
    instead of the data, so imgio drops the scenes carrying an S axis -- unless
    that is all there is, as in a plain RGB file."""
    import imgio

    class Dims:
        def __init__(self, order): self.order = order
    class Fake:
        def __init__(self, orders): self.scenes = [f"Image:{i}" for i in range(len(orders))]; self._o = orders; self.i = 0
        def set_scene(self, i): self.i = i
        @property
        def dims(self): return Dims(self._o[self.i])

    assert imgio._real_scenes(Fake(["TCZYX", "TCZYXS"])) == [0]        # LSM: image + thumbnail
    assert imgio._real_scenes(Fake(["TCZYXS"])) == [0]                 # plain RGB: keep the only one
    assert imgio._real_scenes(Fake(["TCZYX", "TCZYX"])) == [0, 1]      # two real scenes, both kept
    assert imgio._real_scenes(Fake(["TCZYXS", "TCZYX"])) == [1]        # thumbnail need not be last
    print("  scenes: the LSM thumbnail is hidden, real scenes are not")


def check_own_readers():
    """TILLvisION, OIF, Imaris and DeltaVision, written here and read back
    through STORE.load -- the path a dropped file takes.  ZVI is left out: no
    writer exists, so it was checked against the ten real ones on this machine."""
    import struct
    import h5py
    import mrc
    import imgio
    rng = np.random.default_rng(0)
    load = lambda p, t=0: (lambda m: (m, imgio.STORE.get(m.id).data))(imgio.STORE.load(p, t=t))
    with tempfile.TemporaryDirectory() as d:
        # TILL: a 3-frame series and a 1-frame snapshot whose header claims more
        # frames than were written; the workspace is not OLE, so names fall back
        ws, pst = os.path.join(d, "w.vws"), os.path.join(d, "w.pst")
        os.makedirs(pst)
        open(ws, "wb").write(b"not a workspace")
        series = rng.integers(0, 4096, (3, 8, 9), dtype=np.uint16)
        snap = rng.integers(0, 4096, (1, 8, 9), dtype=np.uint16)
        for stem, a, claim in (("dbb1", series, 3), ("dbb2", snap, 5)):
            open(os.path.join(pst, stem + ".inf"), "w").write(
                f"[Info]\nWidth=9\nHeight=8\nBands=1\nSlices=1\nFrames={claim}\nDatatype=4\n")
            a.tofile(os.path.join(pst, stem + ".pst"))
        m, a = load(ws, t=2)
        assert m.n_t == 3 and [c.name for c in m.channels] == ["dbb1", "dbb2"], (m.n_t, m.channels)
        assert (a[0] == series[2]).all() and (a[1] == snap[0]).all(), "TILL frames misread"
        # the same snapshot kept inside a workspace, as the folderless ones are
        blob = (b"junk" + struct.pack("<6i", 9, 8, 1, 1, 1, 4) + b"\x05C:\\x\\"
                + struct.pack("<2I", 144, 144) + snap.tobytes() + b"tail")
        from labkit import till
        got = till.embedded(blob)
        assert len(got) == 1 and (got[0] == snap).all(), "embedded TILL snapshot misread"
        # OIF: a text main file and a folder of one TIFF per plane
        oif = os.path.join(d, "t.oif")
        size = dict(X=6, Y=5, Z=3, C=2, T=1, A=1, L=1, P=1)
        ini = ["[ProfileSaveInfo]", 'Name="t"', 'Version="1"', "[Axis Parameter Common]",
               'AxisOrder="XYZC"', "[Reference Image Parameter]", "ValidBitCounts=12",
               "WidthConvertValue=0,25.0", 'WidthUnit="um"', "[Channel 2 Parameters]", 'DyeName="Cy5"']
        for i, c in enumerate(size):
            ini += [f"[Axis {i} Parameters Common]", f'AxisCode="{c}"', f"MaxSize={size[c]}"]
        open(oif, "w", encoding="utf-16").write("\r\n".join(ini) + "\r\n")
        os.makedirs(oif + ".files")
        czyx = rng.integers(0, 4096, (2, 3, 5, 6), dtype=np.uint16)
        import tifffile
        for c in range(2):
            for z in range(3):
                tifffile.imwrite(os.path.join(oif + ".files", f"s_C{c + 1:03d}Z{z + 1:03d}.tif"), czyx[c, z])
        m, a = load(oif)
        assert (a == czyx.max(axis=1)).all() and m.n_z == 3, "OIF misread"
        assert [c.name for c in m.channels] == ["Channel 1", "Cy5"] and m.pixel_size_um == 0.25
        # Imaris: chunk-padded planes, the true size and extent in byte-array attributes
        ims = os.path.join(d, "t.ims")
        tczyx = rng.integers(0, 4096, (2, 2, 3, 5, 6), dtype=np.uint16)
        asb = lambda v: np.frombuffer(str(v).encode(), "S1")
        with h5py.File(ims, "w") as f:
            info = f.create_group("DataSetInfo/Image")
            for k, v in dict(X=6, Y=5, Z=3, Unit="um", ExtMin0=0, ExtMax0=1.5).items():
                info.attrs[k] = asb(v)
            f.create_group("DataSetInfo/Channel 1").attrs["Name"] = asb("mCherry")
            for t in range(2):
                for c in range(2):
                    pad = np.zeros((4, 8, 8), np.uint16)
                    pad[:3, :5, :6] = tczyx[t, c]
                    f[f"DataSet/ResolutionLevel 0/TimePoint {t}/Channel {c}/Data"] = pad
        m, a = load(ims, t=1)
        assert a.shape == (2, 5, 6) and (a == tczyx[1].max(axis=1)).all(), "Imaris misread"
        assert [c.name for c in m.channels] == ["Channel 1", "mCherry"] and m.pixel_size_um == 0.25
        # DeltaVision, through bioio-dv rather than the imageio video reader.
        # mrc writes no wavelength header, so the three sections read as channels
        dv = os.path.join(d, "t.dv")
        cyx = rng.integers(0, 4096, (3, 5, 6), dtype=np.uint16)
        mrc.imsave(dv, cyx, resolution=(0.1, 0.1, 0.3))
        m, a = load(dv)
        assert (a == cyx).all() and abs(m.pixel_size_um - 0.1) < 1e-6, "DV misread"
        # BigTIFF under its own extension, through bioio-tifffile
        btf = os.path.join(d, "t.btf")
        tifffile.imwrite(btf, cyx, bigtiff=True, metadata={"axes": "CYX"})
        m, a = load(btf)
        assert (a == cyx).all(), "BigTIFF misread"
    # liffile, oirfile and obffile all hand over sizes/coords/asarray; no writer
    # exists for any of them, so a stand-in object takes the adapter's path:
    # RGB samples become channels, mosaic tiles are cut to the first, metres scale
    from types import SimpleNamespace as NS
    six = rng.integers(0, 4096, (2, 3, 4, 5, 6, 2), dtype=np.uint16)   # T M Z Y X S
    lif = NS(sizes=dict(zip("TMZYXS", six.shape)), name="Series 1", asarray=lambda: six,
             coords={"X": np.linspace(0, 5 * 0.2e-6, 6), "S": ["R", "G"]})
    f = imgio._labelled([lif], 1e6)
    assert (f.dims.T, f.dims.Z, f.channel_names) == (2, 4, ["R", "G"])
    assert abs(f.physical_pixel_sizes.X - 0.2) < 1e-9
    assert (f.get_image_data("CZYX", T=1) == six[1, 0].transpose(3, 0, 1, 2)).all(), "adapter misread"
    # an OBF file: two 2D stacks of one shape are one scene's two channels
    sted, conf = (NS(sizes={"Y": 5, "X": 6}, name=n, coords={}, asarray=lambda a=a: a)
                  for n, a in (("STED", cyx[0]), ("Confocal", cyx[1])))
    sc = imgio._Scenes([imgio._labelled([sted, conf], 1e6), imgio._labelled([lif], 1e6)])
    assert sc.channel_names == ["STED", "Confocal"] and (sc.get_image_data("CZYX")[:, 0] == cyx[:2]).all()
    # a lambda scan's bands are its channels; pixel-index coords mean no calibration
    lam = NS(sizes={"L": 3, "Y": 5, "X": 6}, name="", asarray=lambda: cyx,
             coords={"L": [420.0, 470.0, 520.0], "X": np.arange(6.0)})
    f = imgio._labelled([lam], 1e6)
    assert f.channel_names == ["420 nm", "470 nm", "520 nm"] and f.physical_pixel_sizes.X is None
    sc.set_scene(1)
    assert sc.dims.Z == 4 and len(sc.scenes) == 2
    print("  readers: TILLvisION, OIF, Imaris, DeltaVision, BigTIFF and the "
          "Leica/OIR/OBF adapter read back what was written")


def check_channel_stats():
    """The levels and histogram from value counts are np.percentile's and
    np.histogram's on the pixels -- same numbers, a tenth the time."""
    import imgio
    rng = np.random.default_rng(1)
    for a in (rng.integers(0, 4096, (2, 700, 513)), rng.integers(0, 65535, (1, 2100, 2100)), rng.integers(0, 9000, (1, 5000, 4100)),
              np.full((1, 9, 9), 7), rng.poisson(30, (1, 300, 300))):
        a = a.astype(np.uint16)
        for ch, plane in zip(imgio._describe_channels(a, []), a):
            step = int(np.ceil(np.sqrt(plane.size / 4e6))) if plane.size > 4e6 else 1
            s = plane[::step, ::step]
            lo, hi = (float(v) for v in np.percentile(s, [0.35, 99.85]))
            hi = hi if hi > lo else lo + 1.0
            hm = max(float(s.max()), hi, 1.0)
            ref, _ = np.histogram(s, bins=256, range=(float(s.min()), hm + 1e-6))
            assert abs(ch.lo - lo) < 1e-9 and abs(ch.hi - hi) < 1e-9, (ch.lo, lo, ch.hi, hi)
            assert ch.histogram == [int(c) for c in ref] and ch.dmin == float(s.min())
    print("  stats: levels and histogram from counts equal numpy's on the pixels")


def check_fast_paths():
    """A quarter turn as a flip is the interpolated rotation bit for bit, and the
    OpenCV block mean is numpy's within rounding."""
    from scipy.ndimage import rotate as ndrotate
    import imgio
    rng = np.random.default_rng(2)
    for shape, angles in (((2, 64, 64), (90, 180, 270, -90, 450)), ((1, 41, 70), (180, 540))):
        a = rng.integers(0, 65535, shape).astype(np.uint16)
        for ang in angles:
            ref = np.clip(ndrotate(a, ang % 360, axes=(2, 1), reshape=False, order=1, mode="constant",
                                   cval=0, prefilter=False), 0, 65535).astype(np.uint16)
            assert np.array_equal(imgio._rotate_stack(a, ang % 360), ref), (shape, ang)
    p = rng.integers(0, 65535, (1003, 777)).astype(np.uint16)
    for fy, fx in ((2, 2), (5, 3), (12, 12)):
        ny, nx = 1003 // fy * fy, 777 // fx * fx
        ref = p[:ny, :nx].reshape(ny // fy, fy, nx // fx, fx).mean(axis=(1, 3))
        got = imgio.block_mean(p, fy, fx)
        assert got.shape == ref.shape and np.abs(got - ref).max() <= 0.5 + 1e-9, (fy, fx)
    print("  fast: quarter turns flip exactly, block means within rounding")


def check_tiff_pages():
    """A big TIFF projected page by page equals the whole read through bioio."""
    import tempfile, tifffile, imgio
    a = np.random.default_rng(3).integers(0, 65535, (3, 4, 2, 50, 60)).astype(np.uint16)   # T Z C Y X
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "s.ome.tif")
        tifffile.imwrite(p, a, ome=True, metadata={"axes": "TZCYX"})
        for t in (0, 2):
            for mode, zi in (("max", 0), ("mean", 0), ("sum", 0), ("single", 3), ("single", 9)):
                ref = np.ascontiguousarray(imgio._project(a[t].transpose(1, 0, 2, 3), mode, zi), dtype=np.uint16)
                got = imgio._tiff_planes(p, 0, t, mode, zi)
                assert got is not None and np.array_equal(got, ref), (t, mode, zi)
    print("  tiff: page-by-page projection equals the whole read")


def check_frames():
    """Expand to frames: one file opened at two time points is two images, each
    knowing which request it answers, and the stamp reads the file's interval."""
    import tifffile
    import app as A
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "series.tif")
        a = (np.arange(4)[:, None, None] * 1000 + np.zeros((4, 32, 40))).astype(np.uint16)
        tifffile.imwrite(p, a, imagej=True, metadata={"axes": "TYX", "finterval": 30})
        r = A.app.test_client().post("/api/open", json={"paths": [{"path": p, "t": 3}, {"path": p, "t": 0}]})
        imgs = r.get_json()["images"]
        assert [m["req"] for m in imgs] == [0, 1] and imgs[0]["id"] != imgs[1]["id"], imgs
        assert imgs[0]["channels"][0]["dmax"] == 3000 and imgs[1]["channels"][0]["dmax"] == 0
        assert imgs[0]["time_interval_s"] == 30, imgs[0]["time_interval_s"]
        p = os.path.join(d, "series.ome.tif")   # Micro-Manager's way: only the planes' DeltaT
        tifffile.imwrite(p, np.zeros((3, 2, 8, 8), np.uint16), ome=True,
                         metadata={"axes": "TCYX", "Plane": {"DeltaT": [0, 0, 6, 6, 12, 12]}})
        assert A.STORE.load(p, t=1).time_interval_s == 6
        p = os.path.join(d, "min.tif")   # ImageJ's finterval is in its tunit, OME's DeltaT in DeltaTUnit
        tifffile.imwrite(p, a, imagej=True, metadata={"axes": "TYX", "finterval": 0.5, "tunit": "min"})
        assert A.STORE.load(p, t=1).time_interval_s == 30
        p = os.path.join(d, "min.ome.tif")
        tifffile.imwrite(p, np.zeros((3, 8, 8), np.uint16), ome=True,
                         metadata={"axes": "TYX", "Plane": {"DeltaT": [0, 0.1, 0.2], "DeltaTUnit": ["min"] * 3}})
        assert abs(A.STORE.load(p, t=1).time_interval_s - 6) < 1e-9
    if not HAVE_NODE:
        print("  frames: open checked; stamp skipped, no node")
        return
    cases = [({"t": 0}, {"time_interval_s": 30}, "0 s"), ({"t": 1}, {"time_interval_s": 30}, "30 s"),
             ({"t": 3}, {"time_interval_s": 30}, "1:30 min"), ({"t": 3}, {"time_interval_s": 0.5}, "1.5 s"),
             ({"t": 2}, {"time_interval_s": 1800}, "1:00:00 h"), ({"t": 4}, {}, "t = 4"),
             ({"zMode": "single", "zIndex": 3}, {"z_step_um": 0.5}, "1.5 µm"),
             ({"zMode": "single", "zIndex": 2}, {}, "z = 2"), (None, {}, ""),
             ({"t": 3, "zMode": "single", "zIndex": 2, "axis": "z"}, {"time_interval_s": 30, "z_step_um": 0.5}, "1 µm"),
             ({"t": 3, "zMode": "single", "zIndex": 2, "axis": "t"}, {"time_interval_s": 30, "z_step_um": 0.5}, "1:30 min")]
    got = run_js(["formatNum", "stampText"],
                 "console.log(JSON.stringify(JSON.parse(process.argv[2]).map(c => stampText(c[0], c[1]))));",
                 [c[:2] for c in cases])
    assert got == [c[2] for c in cases], got
    # the in-panel stamp drops below an inside title, an inside-top row label, a top-left bar
    ys = run_js(["stampY"], """const S = { labels: { titleMode: 'none', titleSize: 12, rowSize: 14 },
  scale: { margin: 10, thick: 4, label: true, labelSize: 11 } };
const p = { x: 0, y: 100, row: 0, first: true }, out = [stampY(p, 'none', false)];
S.labels.titleMode = 'inside'; out.push(stampY(p, 'none', false));
S.labels.titleMode = 'none'; out.push(stampY(p, 'inside_top', false), stampY(p, 'none', true));
console.log(JSON.stringify(out));""", {})
    assert ys == [115, 129, 131, 140], ys
    print("  frames: one file at two time points is two images; stamps read 0 s, 1:30 min, z = 2; "
          "a z frame of a time frame reads its depth; tunit min is read")


def check_ortho():
    """Orthogonal views: the XZ slice at a row and the YZ max equal numpy's on the
    same stack when the z step is the pixel size; a 2x z step doubles the rows."""
    import tifffile
    import app as A
    rng = np.random.default_rng(1)
    a = rng.integers(0, 4000, (2, 5, 12, 16)).astype(np.uint16)   # C Z Y X
    with tempfile.TemporaryDirectory() as d:
        def write(name, dz):
            p = os.path.join(d, name)
            tifffile.imwrite(p, a, ome=True, metadata={"axes": "CZYX", "PhysicalSizeX": 0.5,
                                                       "PhysicalSizeY": 0.5, "PhysicalSizeZ": dz})
            return p
        p = write("same.ome.tif", 0.5)
        r = A.app.test_client().post("/api/open", json={"paths": [
            {"path": p, "derive": {"kind": "ortho", "axis": "xz", "at": 7}},
            {"path": p, "derive": {"kind": "ortho", "axis": "yz", "at": "max"}}]}).get_json()
        assert not r["errors"] and [m["req"] for m in r["images"]] == [0, 1], r["errors"]
        xz, yz = (A.STORE.get(m["id"]).data for m in r["images"])
        assert np.array_equal(xz, a[:, :, 7, :]) and np.array_equal(yz, a.max(axis=3)), (xz.shape, yz.shape)
        assert r["images"][1]["derive"]["z_scale"] == 1 and r["images"][0]["pixel_size_um"] == 0.5
        m = A.STORE.load(write("deep.ome.tif", 1.0), derive={"kind": "ortho", "axis": "yz", "at": 3})
        assert (m.height, m.width, m.derive["z_scale"]) == (10, 12, 2), (m.height, m.width, m.derive)
        flat = os.path.join(d, "flat.tif")
        tifffile.imwrite(flat, a[0, 0])
        r = A.app.test_client().post("/api/open", json={"paths": [
            {"path": flat, "derive": {"kind": "ortho", "axis": "xz", "at": "max"}}]}).get_json()
        assert not r["images"] and "one z plane" in r["errors"][0]["error"], r
    if HAVE_NODE:   # the crop center of a turned image goes back to the source pixel it shows
        import imgio
        src = np.zeros((1, 9, 11), np.uint16)
        src[0, 2, 7] = 60000
        shown = [[ang] + [int(v) for v in np.unravel_index(np.argmax(imgio._rotate_stack(src, ang)[0]), (9, 11))[::-1]]
                 for ang in (90, 180, 30)]
        got = run_js(["unrotatedPoint"], "console.log(JSON.stringify(JSON.parse(process.argv[2]).map(([a, x, y]) => "
                     "unrotatedPoint({rotation: a, meta: {width: 11, height: 9}}, x, y))));", shown)
        assert all(abs(x - 7) <= 1 and abs(y - 2) <= 1 for x, y in got), (shown, got)
        said = run_js(["addOrthoViews"], "let said = ''; const status = m => { said = m; }, "   # a ratio keeps the file's n_z
                      "jpost = () => { throw new Error('cut a derived image'); }, activeImage = () => JSON.parse(process.argv[2]); "
                      "addOrthoViews().then(() => console.log(JSON.stringify(said)));",
                      {"meta": {"n_z": 5, "name": "r"}, "src": {"path": "x", "derive": {"kind": "ratio"}}})
        assert "derived" in said, said
    print("  ortho: XZ at a row and YZ max equal numpy's; a 1 µm z step at 0.5 µm pixels gives 10 rows")


def check_marks():
    """Marks: an arrow in source pixels lands where its panel shows that spot --
    scaled on the overview, magnified in a cut-out, its width and head in figure
    units either way -- and the writers draw the new poly/ellipse items, clipped."""
    import xml.etree.ElementTree as ET
    if HAVE_NODE:
        arrow = {"kind": "arrow", "x": 10, "y": 10, "x2": 30, "y2": 20, "color": "#ff0000", "width": 2, "size": 8}
        over = [{"x": 0, "y": 0, "w": 100, "h": 50, "cell": {"source": "full"}}, {"x": 0, "y": 0, "w": 200, "h": 100}]
        cut = [{"x": 200, "y": 0, "w": 100, "h": 100, "cell": {"source": "inset"}}, {"x": 20, "y": 10, "w": 20, "h": 20}]
        away = [cut[0], {"x": 100, "y": 100, "w": 20, "h": 20}]
        got = run_js(["toPanel", "markItems"], "const i = JSON.parse(process.argv[2]); console.log(JSON.stringify("
                     "i.cases.map(([p, s]) => markItems(i.m, p, s)).concat([markItems(Object.assign({}, i.m, "
                     "{insets: false}), i.cut[0], i.cut[1])])));", {"m": arrow, "cases": [over, cut, away], "cut": cut})
        (shaft, head), (cshaft, chead), none, hidden = got
        assert (shaft["x1"], shaft["y1"]) == (5, 5) and head["points"][0] == [15, 10], (shaft, head)
        assert (cshaft["x1"], cshaft["y1"]) == (150, 0) and chead["points"][0] == [250, 50], (cshaft, chead)
        assert chead["clip"] == {"x": 200, "y": 0, "w": 100, "h": 100} and cshaft["stroke_width"] == 2
        for sh, hd in ((shaft, head), (cshaft, chead)):   # head is 8 units long whatever the zoom
            (tx, ty), b, c = hd["points"]
            assert abs(np.hypot(tx - (b[0] + c[0]) / 2, ty - (b[1] + c[1]) / 2) - 8) < 1e-9, hd
        assert none == [] and hidden == [], (none, hidden)
        # click or not is the mark's, not the panel's: a 0.2 px jitter (0.1 unit on the
        # overview) points its head the same way in both panels; a true click points down-left
        dirs = run_js(["toPanel", "markItems"], "const i = JSON.parse(process.argv[2]); console.log(JSON.stringify("
                      "i.ms.map(m => i.cases.map(([p, s]) => { const [t, b, c] = markItems(m, p, s)[1].points;"
                      "const dx = t[0] - (b[0] + c[0]) / 2, dy = t[1] - (b[1] + c[1]) / 2, L = Math.hypot(dx, dy);"
                      "return [dx / L, dy / L]; }))));",
                      {"ms": [dict(arrow, x=29.8, y=20), dict(arrow, x=30, y=20)], "cases": [over, cut]})
        (jo, jc), (co, cc) = dirs
        assert np.allclose(jo, [1, 0]) and np.allclose(jc, [1, 0]), dirs
        assert np.allclose(co, cc) and co[0] < 0 < co[1], dirs
        # a mark is hit only inside its panel: the cut-out's arrow tail runs off it, clipped
        hit = run_js(["toPanel", "markAt"], "const clamp = (v, a, b) => Math.max(a, Math.min(b, v)); const S = { zoom: 1 };"
                     "const i = JSON.parse(process.argv[2]); const lastPlan = { _layout: { marks: [i.h] } };"
                     "console.log(JSON.stringify(i.pts.map(pt => !!markAt(pt))));",
                     {"h": {"m": arrow, "p": cut[0], "src": cut[1]}, "pts": [{"x": 150, "y": 0}, {"x": 220, "y": 35}]})
        assert hit == [False, True], hit
    clip = {"x": 50, "y": 0, "w": 50, "h": 50}
    plan = {"width": 100, "height": 50, "background": "#ffffff", "items": [
        {"type": "line", "x1": 10, "y1": 25, "x2": 90, "y2": 25, "stroke": "#ff0000", "stroke_width": 4, "clip": clip},
        {"type": "poly", "closed": True, "points": [[95, 25], [80, 18], [80, 32]], "fill": "#ff0000",
         "stroke": "none", "stroke_width": 0, "clip": clip},
        {"type": "ellipse", "cx": 25, "cy": 25, "rx": 10, "ry": 6, "fill": "none", "stroke": "#0000ff", "stroke_width": 2}]}
    root = ET.fromstring(R.build_svg(plan))
    ns = "{http://www.w3.org/2000/svg}"
    assert root.find(f"{ns}clipPath") is not None and len(root.findall(f"{ns}g")) == 2
    assert root.find(f"{ns}g/{ns}polygon").get("points") == "95,25 80,18 80,32"
    assert root.find(f"{ns}ellipse").get("rx") == "10"
    a = np.asarray(R.build_raster(plan, scale=1.0))
    red = (a[..., 0] > 200) & (a[..., 1] < 60) & (a[..., 2] < 60)
    assert red[25, 88] and red[25, 60] and not red[:, :50].any(), "clip or arrow lost"
    assert (a[25, 34:37, 2] > 200).any() and (a[25, 34:37, 0] < 60).any(), "ellipse stroke missing"
    print("  marks: an arrow maps onto the overview and a cut-out at a fixed width; poly, ellipse, clip draw")


def check_ratio_and_cbar():
    """Ratio image: (A - bgA) / (B - bgB) x 1000 as uint16, 0 under the threshold,
    equal to numpy's; the color bar strip lands in the SVG as a stretched image
    with the plan's colors."""
    import tifffile
    import xml.etree.ElementTree as ET
    import app as A
    rng = np.random.default_rng(2)
    a = rng.integers(0, 3000, (2, 10, 12)).astype(np.uint16)
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "two.tif")
        tifffile.imwrite(p, a, imagej=True, metadata={"axes": "CYX"})
        rec = {"kind": "ratio", "a": 1, "b": 0, "bgA": 100, "bgB": 50, "min": 200}
        r = A.app.test_client().post("/api/open", json={"paths": [p, {"path": p, "derive": rec}]}).get_json()
        assert not r["errors"] and [m["req"] for m in r["images"]] == [0, 1], r
        m = r["images"][1]
        got = A.STORE.get(m["id"]).data
        num, den = a[1].astype(float) - 100, a[0].astype(float) - 50
        ok = (num >= 200) & (den >= 200)
        want = np.where(ok, np.clip(np.rint(num / np.where(ok, den, 1) * 1000), 0, 65535), 0).astype(np.uint16)
        assert got.shape == (1, 10, 12) and np.array_equal(got[0], want), "ratio differs from numpy"
        assert m["value_scale"] == 1000 and m["n_channels"] == 1 and m["channels"][0]["name"].endswith(" ratio"), m
        assert (~ok).any() and ok.any(), "the threshold case is not exercised"
    colors = [[255, 0, 0]] * 128 + [[0, 0, 255]] * 128
    svg = R.build_svg({"width": 50, "height": 100, "background": "#ffffff", "items": [
        {"type": "gradient", "x": 30, "y": 10, "w": 10, "h": 80, "colors": colors}]})
    el = ET.fromstring(svg).find("{http://www.w3.org/2000/svg}image")
    assert el is not None and el.get("preserveAspectRatio") == "none" and el.get("height") == "80", svg[-400:]
    import base64
    import io
    strip = np.asarray(Image.open(io.BytesIO(base64.b64decode(
        el.get("{http://www.w3.org/1999/xlink}href").split(",", 1)[1]))).convert("RGB"))
    assert strip.shape == (256, 1, 3) and strip[0, 0].tolist() == [255, 0, 0] and strip[-1, 0].tolist() == [0, 0, 255]
    if HAVE_NODE:   # channel 0 picked on the ratio is the ratio's, not its source's, which comes first
        got = run_js(["chanSettings", "figureImages", "imageKey", "cbarSource"],
                     "const S = JSON.parse(process.argv[2]); const r = cbarSource(); "
                     "console.log(JSON.stringify([r.c.black, r.img.meta.path]));",
                     {"channels": [{"index": 0, "black": 120, "white": 3400}], "perImageLevels": False,
                      "labels": {"cbarChannel": "0", "cbarImage": 'a.tif|{"derive":{"kind":"ratio"}}'},
                      "images": [{"enabled": True, "meta": {"path": "a.tif"}},
                                 {"enabled": True, "src": {"derive": {"kind": "ratio"}},
                                  "meta": {"path": "a.tif", "value_scale": 1000},
                                  "levels": [{"index": 0, "black": 500, "white": 2000, "lut": "fire"}]}]})
        assert got == [500, "a.tif"], got
    print("  ratio: (A - bg) / (B - bg) x 1000 equals numpy's, 0 under the threshold; color bar strip in the SVG")


def check_profile():
    """Line profile: the server's values along a diagonal of a linear ramp are the
    ramp itself (bilinear is exact on it), distance in µm; the plot is one
    polyline per channel and stays inside its cell."""
    import tifffile
    import app as A
    yy, xx = np.mgrid[0:6, 0:12]
    a = np.stack([10 * xx + 3 * yy, 10 * xx + 3 * yy + 1000]).astype(np.uint16)
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "ramp.ome.tif")
        tifffile.imwrite(p, a, ome=True, metadata={"axes": "CYX", "PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5})
        c = A.app.test_client()
        m = c.post("/api/open", json={"paths": [p]}).get_json()["images"][0]
        # pixel centers (0, 0) .. (8, 4): source px are pixel edges, so +0.5
        r = c.post(f"/api/image/{m['id']}/profile", json={"x1": 0.5, "y1": 0.5, "x2": 8.5, "y2": 4.5, "n": 9}).get_json()
        x = np.arange(9.0)
        assert np.allclose(r["values"][0], 10 * x + 3 * x / 2) and np.allclose(r["values"][1], 10 * x + 1.5 * x + 1000), r
        assert r["unit"] == "µm" and abs(r["distance"][-1] - np.hypot(8, 4) * 0.5) < 1e-6, r["distance"]
        assert c.post("/api/image/nope/profile", json={"x1": 0, "y1": 0, "x2": 1, "y2": 1}).status_code == 404
    if not HAVE_NODE:
        print("  profile: server values checked; plot skipped, no node")
        return
    box = {"x": 100, "y": 50, "w": 140, "h": 100}
    chans = [{"index": 0, "color": "#ff0000"}, {"index": 1, "color": "#00ff00"}]
    got = run_js(["formatNum", "niceStep", "profileItems"], "const i = JSON.parse(process.argv[2]); console.log(JSON.stringify("
                 "[true, false].map(nm => profileItems(i.box, i.d, i.chans, {normalize: nm, color: '#000000', font: 'Arial', size: 9}))));",
                 {"box": box, "d": r, "chans": chans})
    for items in got:
        polys = [i for i in items if i["type"] == "poly"]
        assert [q["stroke"] for q in polys] == ["#ff0000", "#00ff00"] and len(polys[0]["points"]) == 9, polys
        pts = [pt for q in polys for pt in q["points"]] + [[i["x"], i["y"]] for i in items if i["type"] == "text"] + \
              [[i[k], i[k.replace("x", "y")]] for i in items if i["type"] == "line" for k in ("x1", "x2")]
        assert all(box["x"] <= px <= box["x"] + box["w"] and box["y"] <= py <= box["y"] + box["h"] for px, py in pts), pts
    # two panels 10 apart show 50,50-150,50; (130, 50) is in panel 2 on panel 1's clipped-off part
    drv = """const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const S = { zoom: 1 }, img = { profile: { x1: 50, y1: 50, x2: 150, y2: 50 } }, src = { x: 0, y: 0, w: 100, h: 100 };
const lastPlan = { _layout: { profLines: [{ img, p: { x: 0, y: 0, w: 100, h: 100 }, src },
                                          { img, p: { x: 110, y: 0, w: 100, h: 100 }, src }] } };
const at = (x, y) => { const h = profileAt({ x, y }); return h && [h.p.x, h.end]; };
console.log(JSON.stringify([at(130, 50), at(80, 50), at(170, 50)]));"""
    assert run_js(["toPanel", "profileAt"], drv, {}) == [None, [0, 0], [110, 0]]
    print("  profile: values along a ramp's diagonal are the ramp, in µm; one polyline per channel inside the cell; "
          "a click off the panel misses its line")


def check_same_scale():
    """Same scale across images: equal crops at 0.1 and 0.2 µm/px give overview
    panels 1:2 tall when on, equal when off -- in a block template and in images as columns."""
    if not HAVE_NODE:
        print("  same scale: skipped, no node")
        return
    # figureImages and chansAll are one-liners: each slice runs on through the next function
    names = ["figureImages", "pixelSizeOf", "chanSettings", "chansAll", "chansInsets", "insetRect",
             "cellsForImage", "cellSource", "cellKey", "computeLayout"]
    driver = """const PROF_ASPECT = 1.4;
const ch = [{ index: 0, name: 'a', visible: true }];
const im = (id, px) => ({ id, enabled: true, label: id, meta: { width: 100, height: 100, pixel_size_um: px },
                          crop: null, insets: [], levels: null });
const S = { images: [im('a', 0.1), im('b', 0.2), im('c', null)], channels: ch, perImageLevels: false,
  layout: { panelSize: 300, gap: 6, gridCols: 1, outerPad: 10, insetCount: 1, insetSize: 50, insetSizeH: 50 },
  labels: { rowMode: 'none', titleMode: 'none' } };
const out = [];
for (const t of ['channels_over_insets', 'channels_columns']) for (const on of [false, true]) {
  Object.assign(S.layout, { template: t, sameScale: on });
  const lay = computeLayout();
  out.push(['a', 'b', 'c'].map(id => lay.panels.filter(p => p.img.id === id).map(p => p.h)).concat([lay.unscaled.length]));
}
// batch export lays out one image at a time against the whole batch
S.images[1].enabled = S.images[2].enabled = false;
out.push(computeLayout(S.images).panels.map(p => p.h));
console.log(JSON.stringify(out));"""
    got = run_js(names, driver, {})
    (off, on, coff, con, alone) = got
    assert alone == [150], alone
    assert off[:3] == [[300, 300], [300, 300], [300, 300]] and off[3] == 0, off
    # overview and cut-out each 1:2; the image with no pixel size keeps 300 and is named
    assert on[:3] == [[150, 150], [300, 300], [300, 300]] and on[3] == 1, on
    assert coff[:3] == [[300], [300], [300]] and con[:3] == [[150], [300], [300]], (coff, con)
    print("  same scale: 0.1 vs 0.2 µm/px overviews and cut-outs 1:2 when on, equal when off; "
          "alone against the batch still 1:2")


def check_show_clipped():
    """Show clipped marks exactly the pixels at/above a channel's white point red and
    those below every channel's black point blue; a max-reduced level keeps a lone
    clipped pixel that the mean pyramid would average away -- and so do the server's
    op=max/min planes, where its mean downsample (a 2048 px frame at 1000) would not."""
    import app as A
    with tempfile.TemporaryDirectory() as d:
        path = os.path.join(d, "lone.tif")
        f = np.full((256, 256), 1000, np.uint16)
        f[101, 37], f[7, 200] = 4095, 0
        import tifffile
        tifffile.imwrite(path, f)
        meta, client = A.STORE.load(path), A.app.test_client()
        top = {op: np.frombuffer(client.get(f"/api/image/{meta.id}/plane/0?max=64&op={op}").data, "<u2")
               for op in ("max", "min", "mean")}
        assert len(top["max"]) == 64 * 64, len(top["max"])
        assert top["max"].max() == 4095 and top["min"].min() == 0, "op=max/min lost the lone pixel"
        assert top["mean"].max() < 4095 and top["mean"].min() > 0, "the mean should average it away"
    if not HAVE_NODE:
        print("  show clipped: skipped, no node")
        return
    rng = np.random.default_rng(4)
    a, b = rng.integers(0, 200, size=(2, 6, 8), dtype=np.uint16)
    cs = [dict(white=150, black=30), dict(white=180, black=20)]
    lone = np.full((4, 4), 10, np.uint16)
    lone[1, 2] = 150
    driver = """const i = JSON.parse(process.argv[2]);
const mark = (ds, n, cs) => { const out = new Uint8ClampedArray(n * 4).fill(7); markClipped(ds, ds, cs, n, out); return Array.from(out); };
const tile = mark(i.planes.map(p => Uint16Array.from(p)), 48, i.cs), one = [{ white: 150, black: 0 }];
const l = Uint16Array.from(i.lone), mx = reduceHalf(l, 4, 4, 'max').data, mean = reduceHalf(l, 4, 4).data;
console.log(JSON.stringify({ tile, mx: mark([mx], 4, one), mean: mark([mean], 4, one) }));"""
    got = run_js(["reduceHalf", "markClipped"], driver,
                 {"planes": [a.ravel().tolist(), b.ravel().tolist()], "cs": cs,
                  "lone": lone.ravel().tolist()})
    rgba = np.array(got["tile"]).reshape(6, 8, 4)
    over = (a >= 150) | (b >= 180)
    under = ~over & (a < 30) & (b < 20)
    assert over.any() and under.any() and (~over & ~under).any()
    assert (rgba[over] == [255, 0, 0, 255]).all() and (rgba[under] == [0, 0, 255, 255]).all()
    assert (rgba[~over & ~under] == 7).all(), "an unclipped pixel was touched"
    # the lone 150 sits in the top-right 2x2 block: red at the max level, gone at the mean
    assert got["mx"][4:8] == [255, 0, 0, 255] and got["mx"][:4] == [7] * 4, got["mx"]
    assert 255 not in got["mean"][::4], "the mean level should have averaged the pixel away"
    print("  show clipped: exactly the pixels >= white red, < black blue; max level keeps a lone one")


def check_adjustments_report():
    """The adjustments report names each file, flags a gamma as nonlinear, gives a
    cut-out's magnification and says when compared images have different levels."""
    if not HAVE_NODE:
        print("  adjustments report: skipped, no node")
        return
    names = ["adjustmentsReport", "formatNum", "stampText", "figureImages", "srcOf", "pixelSizeOf",
             "chanSettings", "insetRect", "insetIndicesInUse", "pickScalebarPanels", "barUmOf",
             "cellSource", "niceBar"]
    driver = """const ch = (black, gamma) => [{ index: 0, name: 'GFP', color: '#00ff00', visible: true, black, white: 4000, gamma, gain: 1 }];
const meta = { path: '/data/cell_01.czi', name: 'cell_01.czi', width: 100, height: 100, n_channels: 1,
               n_z: 5, n_t: 1, n_scenes: 1, pixel_size_um: 0.1, pixel_size_source: 'metadata' };
const im = (id, levels) => ({ id, enabled: true, label: id, meta: Object.assign({}, meta, { path: `/data/${id}.czi` }),
  crop: { x: 0, y: 0, w: 100, h: 100 }, rotation: 0, insets: [{ x: 10, y: 10, w: 25, h: 25 }], levels });
const S = { images: [im('a', ch(100, 0.8)), im('b', ch(300, 1))], channels: ch(0, 1), perImageLevels: true,
  blend: 'add', invert: false, src: { zMode: 'max', zIndex: 0, t: 0, scene: 0 },
  layout: { insetSize: 50, mono: 'none', sameScale: false, showProfiles: true },
  scale: { on: true, auto: false, len: 20, autoInset: false, lenInset: 5, where: 'first' },
  exp: { widthMm: 180, dpi: 300, upsample: false } };
const panels = [];
S.images.forEach((img, row) => panels.push(
  { img, row, x: 0, y: row * 300, w: 300, h: 300, cell: { source: 'full', insetIndex: 0 } },
  { img, row, x: 300, y: row * 300, w: 300, h: 300, cell: { source: 'inset', insetIndex: 0 } }));
console.log(JSON.stringify(adjustmentsReport({ panels }, 'fig')));"""
    rep = run_js(names, driver, {})
    assert "file: /data/a.czi" in rep and "file: /data/b.czi" in rep, rep
    assert "Gamma 0.8 (nonlinear) was applied to GFP in a." in rep, rep
    assert "4× the overview" in rep and "maximum-intensity projection of all 5 slices" in rep, rep
    assert "Levels differ between images" in rep and "a 100..4000, gamma 0.8; b 300..4000" in rep, rep
    # Two folders, one file name, no labels; gamma 0.5 with gain 2 clips the top 1 - 2^-0.5;
    # a quarter turn of a non-square frame is interpolated by imgio._rotate_stack.
    same = driver.replace("label: id,", "label: '',").replace("rotation: 0,", "rotation: 90,").replace(
        "meta: Object.assign({}, meta, { path: `/data/${id}.czi` })",
        "meta: Object.assign({}, meta, { path: `/data/${id}/cell.czi`, name: 'cell.czi', height: 99 })").replace(
        "S.images.forEach", "S.images[0].levels[0].gain = 2; S.images[0].levels[0].gamma = 0.5; S.images.forEach")
    rep = run_js(names, same, {})
    assert "Levels differ between images" in rep and "cell.czi (image 1) 100..4000" in rep, rep
    assert "the top 29 % of the" in rep and "rotation: 90° (resampled, bilinear)" in rep, rep
    print("  adjustments report: file paths, the gamma flag, 4× cut-out, differing levels, same names, gain clip, rotation")


if __name__ == "__main__":
    print("MicroFig self-check")
    check_levels_match()
    check_tiles_match()
    check_rotation_frame()
    check_merge_within_one()
    check_flatten_background()
    check_svg_background()
    check_text_halo()
    check_plane_clamp()
    check_thumbnail_scene_hidden()
    check_own_readers()
    check_channel_stats()
    check_fast_paths()
    check_tiff_pages()
    check_frames()
    check_ortho()
    check_marks()
    check_ratio_and_cbar()
    check_profile()
    check_same_scale()
    check_show_clipped()
    check_adjustments_report()
    print("all checks passed")
