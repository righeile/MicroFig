"""Read a TILL Photonics TILLvisION workspace: its recordings and their names.

A ``.vws`` file is only the workspace, an OLE document whose ``Contents``
stream describes the experiment.  The pixels sit beside it in a folder of the
same name with ``.pst`` for its extension -- ``12.vws`` and ``12.pst/`` -- one
pair of files per recording:

    dbb1.inf   text: [Info] Width, Height, Bands, Slices, Frames, Datatype
    dbb1.pst   the frames, raw little-endian uint16 (Datatype=4 in all 86,800
               headers on the machine this was written on)

A folder mixes a time series with single snapshots of other wavelengths, so
recordings differ in frame count.  What a recording *is* lives only in
``Contents``: the line "Monochromator wavelength [nm]: W" comes just before
the ``\\dbbN.pst`` it belongs to, and the recording is named "W nm" (its stem,
when no wavelength precedes it).  The stem is not a channel order -- of 2,312
two-channel mKate-ArcLight workspaces, 3 list 540 nm first and the rest
488 nm -- so a caller picks channels by name.

Three things real workspaces do, and which this survives:

* renamed after recording, a workspace still names its old folder: the name
  precedes each ``.pst\\dbbN.pst`` in ``Contents``, length-prefixed;
* unsaved snapshots are kept inside ``Contents`` itself (see ``embedded``);
* an aborted recording's header promises frames its .pst never got: the
  frames that are there are kept, and a recording with none is dropped.

No pixel size is stored anywhere.  Nothing here writes.

Moved here from MicroFig's imgio (2026-11-16) so pHerret reads the same way.
"""

from __future__ import annotations

import configparser
import glob
import os
import re
import struct
from typing import Dict, List, Tuple

import numpy as np


def read(path: str) -> Tuple[List[np.ndarray], List[str]]:
    """Every non-empty recording of the workspace at *path*, and its name.

    Each recording is a (frames, height, width) uint16 array, in stem order.
    Raises ValueError when the pixels cannot be found, or every recording is
    empty.
    """
    try:
        import olefile
        with olefile.OleFileIO(path) as ole:
            ws = ole.openstream("Contents").read()
    except Exception:
        ws = b""
    here = os.path.dirname(path)
    folder = os.path.splitext(path)[0] + ".pst"
    if not glob.glob(os.path.join(folder, "*.inf")):
        # the name is length-prefixed, and the prefix byte can be printable:
        # take the first suffix that is a folder.  Anchored on the literal end:
        # pixel bytes run printable for 65 kB, and a leading [^...]+ scanned
        # them quadratically -- 4 s a workspace
        for m in re.finditer(rb"\.pst\\\w+\.pst", ws):
            name = re.search(rb"[^\x00-\x1f\\]*$", ws[max(0, m.start() - 255):m.start()])
            name = name.group().decode("latin-1") + ".pst"
            hit = next((name[k:] for k in range(len(name))
                        if os.path.isdir(os.path.join(here, name[k:]))), None)
            if hit:
                folder = os.path.join(here, hit)
                break
    infs = sorted(glob.glob(os.path.join(folder, "*.inf")))
    if not infs:
        chans = embedded(ws)
        if not chans:
            raise ValueError(f"no pixels: TILLvisION keeps them in {os.path.basename(folder)}/ "
                             "next to the workspace, and it is not there")
        return chans, [f"snapshot {k + 1}" for k in range(len(chans))]
    chans = []
    for inf in infs:
        c = configparser.ConfigParser()
        c.read(inf)
        w, h, n = (int(c["Info"][k]) for k in ("Width", "Height", "Frames"))
        # a .pst deleted under its .inf reads as an empty recording
        pst = inf[:-4] + ".pst"
        raw = np.fromfile(pst, "<u2") if os.path.exists(pst) else np.zeros(0, "<u2")
        n = min(n, raw.size // (w * h))          # an aborted recording stops short
        chans.append(raw[:n * w * h].reshape(n, h, w))
    wl = wavelengths(ws)
    names = [wl.get(os.path.basename(i)[:-4], os.path.basename(i)[:-4])
             for i, c in zip(infs, chans) if len(c)]
    chans = [c for c in chans if len(c)]
    if not chans:
        raise ValueError("every recording in this TILLvisION workspace is empty")
    return chans, names


def embedded(ws: bytes) -> List[np.ndarray]:
    """Snapshots inside the workspace: the six numbers of an .inf header as
    int32s (width, height, bands 1, slices, frames, datatype 4), then a path,
    then the byte count twice, then the pixels."""
    out = []
    for m in re.finditer(rb"(?s)(.{4})(.{4})\x01\0\0\0(.{4})(.{4})\x04\0\0\0", ws):
        w, h, sl, fr = (int.from_bytes(g, "little") for g in m.groups())
        if not (8 <= w <= 8192 and 8 <= h <= 8192 and 1 <= sl * fr <= 100_000):
            continue
        n = w * h * sl * fr
        j = ws.find(struct.pack("<2I", 2 * n, 2 * n), m.end(), m.end() + 400)
        if j >= 0 and j + 8 + 2 * n <= len(ws):
            out.append(np.frombuffer(ws, "<u2", n, j + 8).reshape(sl * fr, h, w))
    return [a for a in out if a.shape[1:] == out[0].shape[1:]]


def wavelengths(ws: bytes) -> Dict[str, str]:
    """Each recording's excitation wavelength, by stem, out of ``Contents``:
    the monochromator line comes just before the .pst file it belongs to."""
    names, last = {}, None
    for m in re.finditer(rb"Monochromator wavelength \[nm\]: (\d+)|\\(\w+)\.pst", ws):
        if m.group(1):
            last = m.group(1).decode() + " nm"
        elif last:
            names[m.group(2).decode()] = last
    return names
