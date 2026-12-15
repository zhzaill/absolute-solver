#!/usr/bin/env python3
"""Absolute Solver brand mark — geometry, SVG and PNG generation.

One geometry definition, three backends:

  * SVG — vector artwork, glow via stacked ``feGaussianBlur`` layers.
  * PNG — Pillow raster, additive multi-radius bloom, supersampled.
  * lite SVG — the same forms with each emitter's shapes written once, small enough to
    inline in a script that can only ship js and css.

Artwork is emissive: every shape is described once, then painted through a
stack of passes — white-hot core, saturated red bloom, deep haze — which is how
the reference frames read (a mass of light, not an outline drawing).

Design space is a fixed 512x512 box for every state, so the four forms share a
frame and can be cross-faded into one another.

Usage:
    python tools/brand/build-solver-mark.py            # write every asset
    python tools/brand/build-solver-mark.py --only force
    python tools/brand/build-solver-mark.py --lite     # only assets/brand/lite/*.svg
"""

from __future__ import annotations

import argparse
import math
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

# --------------------------------------------------------------------------
# palette — emissive red on near-black
# --------------------------------------------------------------------------

HOT = (255, 248, 245)      # white-hot core of every stroke
RED_BRIGHT = (255, 104, 82)
RED_MID = (232, 32, 26)
RED_DEEP = (128, 4, 10)
RED_HAZE = (58, 0, 6)
BG_IN = (26, 2, 4)         # icon plate centre
BG_OUT = (0, 0, 0)         # icon plate edge

# --------------------------------------------------------------------------
# shared composition constants (design units, 512 box)
# --------------------------------------------------------------------------

BOX = 512.0
CX, CY = 256.0, 302.0      # centre node / medallion centre
R_CENTRE = 86.0            # centre node circumradius
R_SAT = 62.0               # satellite circumradius

ORBIT = 185.0              # centre node -> satellite node distance
WIRE_R = 148.0             # faint background hexagon



# --------------------------------------------------------------------------
# primitives
# --------------------------------------------------------------------------


@dataclass
class Prim:
    """A stroked polyline or filled polygon in design units.

    ``hint`` names the curve the points were sampled from, so the lite SVG backend can
    emit a native arc instead of the polyline. The raster backend ignores it.
    """

    pts: list[tuple[float, float]]
    w: float = 0.0          # stroke width; 0 => filled polygon
    alpha: float = 1.0      # weight inside its own emitter
    closed: bool = False
    round_cap: bool = True
    hint: tuple | None = None


@dataclass
class Pass:
    """One additive paint pass over an emitter's mask."""

    color: tuple[int, int, int]
    radius: float = 0.0     # gaussian radius in design units; 0 => sharp
    gain: float = 1.0


@dataclass
class Emitter:
    """Shapes, paint passes and an optional occlusion mask.

    ``cls`` tags the emitted group so one radial layer can be spun on its own
    in the animated document (the raster backend ignores it).
    """

    prims: list[Prim]
    passes: list[Pass]
    occlude: list[Prim] = field(default_factory=list)
    cls: str = ""


# standard paint stack: hot core -> bright rim -> mid glow -> deep haze.
# Radii stay tight (about one stroke width) so the gaps between bands survive;
# wide kernels turn the whole glyph into a pale fog instead of neon.
TONE = 1.40  # exposure for the 1-e^-x tone curve


def bloom_stack(hot_gain: float = 1.0, glow_gain: float = 1.0, scale: float = 1.0) -> list[Pass]:
    """Paint passes for one emitter.

    ``scale`` shrinks the halo radii for large, already-bright shapes: a wide
    band blurred at the same radius as a hairline turns the frame into fog.
    """
    return [
        Pass(HOT, 0.0, hot_gain),          # screened on top, after the tone curve
        Pass(HOT, 0.8 * scale, 0.35 * hot_gain),
        Pass(RED_BRIGHT, 2.2 * scale, 1.35 * glow_gain),
        Pass(RED_MID, 5.5 * scale, 1.05 * glow_gain),
        Pass(RED_DEEP, 14.0 * scale, 0.70 * glow_gain),
        Pass(RED_HAZE, 40.0 * scale, 0.30 * glow_gain),
    ]


# --------------------------------------------------------------------------
# geometry helpers
# --------------------------------------------------------------------------


def hex_pts(cx: float, cy: float, r: float, rot_deg: float = -90.0):
    """Pointy-top hexagon: first vertex straight up."""
    return [
        (
            cx + r * math.cos(math.radians(rot_deg + 60.0 * i)),
            cy + r * math.sin(math.radians(rot_deg + 60.0 * i)),
        )
        for i in range(6)
    ]


def circle_pts(cx, cy, r, n=128, a0=0.0, a1=360.0):
    steps = max(12, int(n * abs(a1 - a0) / 360.0))
    return [
        (
            cx + r * math.cos(math.radians(a0 + (a1 - a0) * i / steps)),
            cy + r * math.sin(math.radians(a0 + (a1 - a0) * i / steps)),
        )
        for i in range(steps + 1)
    ]


def ring(cx, cy, r, w, alpha=1.0):
    return Prim(circle_pts(cx, cy, r), w=w, alpha=alpha, closed=True, hint=("circle", cx, cy, r))


def arc(cx, cy, r, a0, a1, w, alpha=1.0):
    return Prim(circle_pts(cx, cy, r, 200, a0, a1), w=w, alpha=alpha, closed=False,
                hint=("arc", cx, cy, r, a0, a1))


def teeth(cx, cy, r_in, r_out, count, angular_fill=0.55, alpha=1.0):
    """Ring of radial teeth, like the machined bezel in the references."""
    out = []
    step = 360.0 / count
    for i in range(count):
        a0, a1 = i * step, i * step + step * angular_fill
        out.append(
            Prim(
                [
                    (cx + r_in * math.cos(math.radians(a0)), cy + r_in * math.sin(math.radians(a0))),
                    (cx + r_out * math.cos(math.radians(a0)), cy + r_out * math.sin(math.radians(a0))),
                    (cx + r_out * math.cos(math.radians(a1)), cy + r_out * math.sin(math.radians(a1))),
                    (cx + r_in * math.cos(math.radians(a1)), cy + r_in * math.sin(math.radians(a1))),
                ],
                alpha=alpha,
                closed=True,
            )
        )
    return out


def taper(p0, p1, profile, alpha=1.0):
    """Tapered beam between two points; ``profile`` is ``[(t, half_width), ...]``."""
    dx, dy = p1[0] - p0[0], p1[1] - p0[1]
    length = math.hypot(dx, dy)
    ux, uy = dx / length, dy / length
    nx, ny = -uy, ux
    left, right = [], []
    for t, hw in profile:
        bx, by = p0[0] + ux * length * t, p0[1] + uy * length * t
        left.append((bx + nx * hw, by + ny * hw))
        right.append((bx - nx * hw, by - ny * hw))
    return Prim(left + right[::-1], alpha=alpha, closed=True)


def node_hex(cx, cy, r):
    """One node of the first form: hairline bezel, bright ring, solid core.

    Proportions come from the reference frames: the core takes about two thirds
    of the node radius, the ring sits close to it, and the bezel is a hairline
    with a wide dark gap around it.
    """
    return [
        Prim(hex_pts(cx, cy, r * 0.970), w=max(2.2, r * 0.045), alpha=0.62, closed=True),
        Prim(hex_pts(cx, cy, r * 0.800), w=max(3.0, r * 0.085), alpha=1.0, closed=True),
        Prim(hex_pts(cx, cy, r * 0.645), w=0.0, alpha=1.0, closed=True),
    ]


def node_disc(cx, cy, r, outward_deg):
    """Second form: double circle bezel plus a long outward arrow."""
    prims = [
        Prim(circle_pts(cx, cy, r * 0.975), w=max(2.4, r * 0.050), alpha=0.68, closed=True,
             hint=("circle", cx, cy, r * 0.975)),
        Prim(circle_pts(cx, cy, r * 0.895), w=max(2.2, r * 0.042), alpha=0.85, closed=True,
             hint=("circle", cx, cy, r * 0.895)),
    ]
    ua = math.radians(outward_deg)
    ux, uy = math.cos(ua), math.sin(ua)
    vx, vy = -uy, ux

    def pt(t, s):
        return (cx + ux * r * t + vx * r * s, cy + uy * r * t + vy * r * s)

    prims.append(
        Prim([pt(0.93, 0.0), pt(-0.66, -0.40), pt(-0.44, 0.0), pt(-0.66, 0.40)], closed=True)
    )
    return prims


SAT_ANGLES = (-90.0, 150.0, 30.0)


def sat_centre(deg):
    a = math.radians(deg)
    return (CX + ORBIT * math.cos(a), CY + ORBIT * math.sin(a))


def spoke_profile(waist=11.0, flare=14.5, reach=0.70):
    """Beam between the two node centres, in absolute design units.

    ``reach`` is the fraction of each node radius the beam runs under, so it
    tucks behind the ring instead of stopping in the dark gap.
    """
    t0 = reach * R_CENTRE / ORBIT
    t1 = 1.0 - reach * R_SAT / ORBIT
    span = t1 - t0

    def t(f):
        return t0 + span * f

    return [
        (t0, flare),
        (t(0.10), waist + 1.2),
        (t(0.30), waist),
        (t(0.70), waist),
        (t(0.90), waist + 1.2),
        (t1, flare),
    ]


# --------------------------------------------------------------------------
# form 1 — trident, hexagon nodes
# --------------------------------------------------------------------------


def form_trident_hex():
    spokes = [taper((CX, CY), sat_centre(d), spoke_profile()) for d in SAT_ANGLES]
    nodes = node_hex(CX, CY, R_CENTRE)
    for d in SAT_ANGLES:
        nodes += node_hex(*sat_centre(d), R_SAT)
    return _trident_emitters(spokes, nodes)


def form_trident_disc():
    spokes = [taper((CX, CY), sat_centre(d), spoke_profile(waist=10.0, flare=13.0)) for d in SAT_ANGLES]
    nodes = node_hex(CX, CY, R_CENTRE)
    for d in SAT_ANGLES:
        nodes += node_disc(*sat_centre(d), R_SAT, d)
    return _trident_emitters(spokes, nodes)


def _trident_emitters(spokes, nodes):
    occl = spokes + [
        Prim(circle_pts(*sat_centre(d), R_SAT * 1.02, 64), closed=True,
             hint=("circle", *sat_centre(d), R_SAT * 1.02)) for d in SAT_ANGLES
    ] + [Prim(circle_pts(CX, CY, R_CENTRE * 1.02, 64), closed=True,
              hint=("circle", CX, CY, R_CENTRE * 1.02))]

    wire = Emitter(
        [Prim(hex_pts(CX, CY, WIRE_R), w=2.4, alpha=1.0, closed=True)],
        [Pass(RED_DEEP, 0.0, 0.30), Pass(RED_DEEP, 2.0, 0.22), Pass(RED_MID, 7.0, 0.10)],
        occlude=occl,
    )
    return [
        wire,
        Emitter(spokes, bloom_stack(hot_gain=1.0, glow_gain=1.15)),
        Emitter(nodes, bloom_stack(hot_gain=1.0, glow_gain=1.15)),
    ]


# --------------------------------------------------------------------------
# forms 3 and 4 — the two medallions
# --------------------------------------------------------------------------
#
# Both share one outer shell so the pair can cross-fade without the frame
# jumping: machined bezel, a wide glowing collar, hairlines, then an interior
# that differs — four clamp plates, or the orbit weave.
#
# Band radii come from the 1000px artwork masks (IconEdit / IconRotate),
# rescaled to MED_R; a medallion is radially symmetric, so it gets its own
# centre rather than the trident's optically-shifted one.

MED_CX, MED_CY = 256.0, 256.0
MED_R = 228.0

TEETH_IN, TEETH_OUT = MED_R - 12.0, MED_R
COLLAR_R, COLLAR_W = MED_R - 48.0, 30.0
EDGE_IN, EDGE_OUT = COLLAR_R - COLLAR_W / 2 - 2.0, COLLAR_R + COLLAR_W / 2 + 2.0
INNER_EDGE = MED_R - 96.0

CLAMP_ANGLES = (45.0, 135.0, 225.0, 315.0)
CLAMP_SPAN = 54.0
CLAMP_R = MED_R - 124.0
CLAMP_W = 30.0

FINE_IN, FINE_OUT = MED_R - 160.0, MED_R - 145.0
HEX_R = 58.0
STROKE_DIM = 0.42
MED_GAIN = 0.62   # the medallions are dense: keep the exposure below the trident's


def dim(passes: list[Pass], factor: float) -> list[Pass]:
    """Turn down the halo of a pass list without dulling its white-hot core.

    Intermediate grey is the one thing the references never show: a stroke is
    either clipped white or it is red. So only the coloured passes are scaled.
    """
    return [
        Pass(p.color, p.radius, p.gain if p.color == HOT else p.gain * factor) for p in passes
    ]


def _bevel():
    """Machined bezel at the rim."""
    return [
        *teeth(MED_CX, MED_CY, TEETH_IN, TEETH_OUT, 72, angular_fill=0.52, alpha=0.95),
        ring(MED_CX, MED_CY, TEETH_IN - 4.0, 2.2, alpha=0.50),
    ]


def _collar():
    """The wide glowing band plus its two rims — one rotating layer."""
    return [
        ring(MED_CX, MED_CY, COLLAR_R, COLLAR_W, alpha=1.0),
        ring(MED_CX, MED_CY, EDGE_IN, 4.6, alpha=1.0),
        ring(MED_CX, MED_CY, EDGE_OUT, 4.6, alpha=1.0),
    ]


def _inner_edge():
    return [ring(MED_CX, MED_CY, INNER_EDGE, 2.6, alpha=0.45)]


def _fine_teeth():
    return [
        *teeth(MED_CX, MED_CY, FINE_IN, FINE_OUT, 48, angular_fill=0.44, alpha=0.45),
        ring(MED_CX, MED_CY, FINE_IN - 4.0, 2.2, alpha=0.45),
    ]


def _hex_core():
    return [
        Prim(hex_pts(MED_CX, MED_CY, HEX_R), w=4.6, closed=True),
        Prim(hex_pts(MED_CX, MED_CY, HEX_R * 0.78), w=2.8, alpha=STROKE_DIM, closed=True),
    ]


# Each medallion is cut into radial layers so the animation can spin them at
# different rates, in alternating directions: bezel, collar, inner scale, detail
# (plates or orbits), core hexagon.
def form_medallion_clamps():
    plates = [
        arc(MED_CX, MED_CY, CLAMP_R, a - CLAMP_SPAN / 2, a + CLAMP_SPAN / 2, CLAMP_W, alpha=1.0)
        for a in CLAMP_ANGLES
    ]
    return [
        Emitter(_bevel(), dim(bloom_stack(scale=0.85), MED_GAIN), cls="la"),
        Emitter(_collar(), bloom_stack(hot_gain=1.0, glow_gain=0.32, scale=0.30), cls="lb"),
        Emitter(_inner_edge() + _fine_teeth(), dim(bloom_stack(scale=0.85), MED_GAIN), cls="lc"),
        Emitter(plates, dim(bloom_stack(glow_gain=0.8), MED_GAIN), cls="ld"),
        Emitter(_hex_core(), dim(bloom_stack(scale=0.85), MED_GAIN), cls="le"),
    ]


ORBITS = ((18.0, 172.0, 74.0), (-24.0, 168.0, 70.0), (68.0, 166.0, 78.0), (-72.0, 164.0, 72.0))


def ellipse_pts(cx, cy, rx, ry, rot_deg, n=260):
    cr, sr = math.cos(math.radians(rot_deg)), math.sin(math.radians(rot_deg))
    out = []
    for i in range(n + 1):
        a = math.radians(360.0 * i / n)
        x, y = rx * math.cos(a), ry * math.sin(a)
        out.append((cx + x * cr - y * sr, cy + x * sr + y * cr))
    return out


def form_medallion_orbits():
    hub = Prim(circle_pts(MED_CX, MED_CY, HEX_R * 1.10, 96), closed=True,
               hint=("circle", MED_CX, MED_CY, HEX_R * 1.10))
    orbit_emitters = [
        Emitter(
            [Prim(ellipse_pts(MED_CX, MED_CY, rx, ry, rot), w=2.8, alpha=0.9,
                  hint=("ellipse", MED_CX, MED_CY, rx, ry, rot))],
            dim(bloom_stack(hot_gain=0.7, glow_gain=0.9), MED_GAIN),
            occlude=[hub],
            cls=f"orb{i + 1}",
        )
        for i, (rot, rx, ry) in enumerate(ORBITS)
    ]
    return [
        Emitter(_bevel(), dim(bloom_stack(scale=0.85), MED_GAIN), cls="la"),
        Emitter(_collar(), bloom_stack(hot_gain=1.0, glow_gain=0.32, scale=0.30), cls="lb"),
        Emitter(_inner_edge(), dim(bloom_stack(scale=0.85), MED_GAIN), cls="lc"),
        *orbit_emitters,
        Emitter(_hex_core(), dim(bloom_stack(scale=0.85), MED_GAIN), cls="le"),
    ]

# Named after the run state each form reports, not after the shape. The order is
# one run lifecycle: at rest -> solving -> dispatching to devices -> held/stopped.
FORMS = {
    "rest": (form_trident_hex, "静息", "在场未运行 · 三叉六边形节点"),
    "solve": (form_medallion_orbits, "求解", "推理中 · 轨道徽章"),
    "dispatch": (form_trident_disc, "派发", "意图已出 · 圆节点外向箭头"),
    "hold": (form_medallion_clamps, "驻止", "停止/取消/异常 · 夹板徽章"),
}


# --------------------------------------------------------------------------
# rasteriser
# --------------------------------------------------------------------------


def _mask_of(prims: list[Prim], px: int, ss: int) -> np.ndarray:
    k = px * ss / BOX
    size = px * ss
    buckets: dict[float, list[Prim]] = {}
    for p in prims:
        buckets.setdefault(round(p.alpha, 3), []).append(p)
    out = np.zeros((size, size), dtype=np.float32)
    for alpha, group in buckets.items():
        img = Image.new("L", (size, size), 0)
        d = ImageDraw.Draw(img)
        for p in group:
            pts = [(x * k, y * k) for x, y in p.pts]
            if p.w <= 0:
                d.polygon(pts, fill=255)
                continue
            path = pts + [pts[0]] if p.closed else pts
            d.line(path, fill=255, width=max(1, int(round(p.w * k))), joint="curve")
            if p.round_cap and not p.closed:
                rad = max(0.5, p.w * k / 2.0)
                for cx, cy in (path[0], path[-1]):
                    d.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=255)
        out = np.maximum(out, np.asarray(img, dtype=np.float32) / 255.0 * alpha)
    return out


def _blur(arr: np.ndarray, radius_px: float) -> np.ndarray:
    if radius_px < 0.4:
        return arr
    img = Image.fromarray((np.clip(arr, 0, 1) * 255).astype(np.uint8), "L")
    return np.asarray(img.filter(ImageFilter.GaussianBlur(radius_px)), dtype=np.float32) / 255.0


def render(emitters: list[Emitter], size: int = 512, ss: int = 3, plate: bool = False) -> Image.Image:
    """Additive glow accumulates in linear-ish emit units, is tone mapped so the
    halo stays red instead of clipping to grey, then every white-hot core is
    screened on top."""
    W = size * ss
    k = W / BOX
    glow = np.zeros((W, W, 3), dtype=np.float32)
    hot = np.zeros((W, W), dtype=np.float32)
    cov = np.zeros((W, W), dtype=np.float32)

    for em in emitters:
        m = _mask_of(em.prims, size, ss)
        for occ in em.occlude:
            m = m * (1.0 - _mask_of([occ], size, ss))
        if not m.any():
            continue
        for p in em.passes:
            tint = np.array(p.color, dtype=np.float32) / 255.0
            if p.color == HOT and p.radius == 0.0:
                hot = np.maximum(hot, np.clip(np.maximum(m, _blur(m, 0.7 * k)) * p.gain, 0, 1))
                continue
            glow += _blur(m, p.radius * k)[..., None] * tint * p.gain
        cov = np.maximum(cov, _blur(m, 1.0 * k))

    base = 1.0 - np.exp(-np.clip(glow, 0, 24.0) * TONE)
    hot_rgb = hot[..., None] * (np.array(HOT, dtype=np.float32) / 255.0)
    lit = 1.0 - (1.0 - base) * (1.0 - hot_rgb)

    if plate:
        yy, xx = np.mgrid[0:W, 0:W].astype(np.float32) / W
        r = np.clip(np.sqrt((xx - 0.5) ** 2 + (yy - 0.52) ** 2) / 0.74, 0, 1) ** 1.5
        canvas = np.zeros((W, W, 3), dtype=np.float32)
        for c in range(3):
            canvas[..., c] = (BG_IN[c] / 255.0) * (1 - r) + (BG_OUT[c] / 255.0) * r
        out = np.clip(canvas + lit, 0, 1)
        img = Image.fromarray((out * 255).astype(np.uint8), "RGB").resize((size, size), Image.LANCZOS)
        return _rounded_plate(img)

    # Straight-alpha output. Light is additive over black, so the composited rgb
    # *is* premultiplied colour; alpha is derived from its luminance. Dividing by
    # a tight-blur coverage instead would blow the wide halo out to white.
    lum = lit @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)
    a = np.clip(lum * 2.4, 0, 1)
    rgb = np.clip(lit / np.maximum(a, 1e-4)[..., None], 0, 1) * (a[..., None] > 0.002)
    out = np.concatenate([rgb, a[..., None]], axis=2)
    img = Image.fromarray((np.clip(out, 0, 1) * 255).astype(np.uint8), "RGBA")
    return img.resize((size, size), Image.LANCZOS)


def _rounded_plate(img: Image.Image) -> Image.Image:
    size = img.size[0]
    s = 8
    mask = Image.new("L", (size * s, size * s), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, size * s - 1, size * s - 1], radius=int(size * s * 0.22), fill=255
    )
    out = img.convert("RGBA")
    out.putalpha(mask.resize((size, size), Image.LANCZOS))
    return out


# --------------------------------------------------------------------------
# SVG backend
# --------------------------------------------------------------------------


SVG_GAIN = 0.55   # vector halos composite with screen, not additive light


def _path(prim: Prim) -> str:
    pts = prim.pts + ([prim.pts[0]] if prim.closed and prim.w > 0 else [])
    body = " ".join(f"{'M' if i == 0 else 'L'} {x:.2f} {y:.2f}" for i, (x, y) in enumerate(pts))
    return body + (" Z" if prim.closed and prim.w <= 0 else "")


def _paint(prim: Prim, color: str, alpha: float = 1.0) -> str:
    if prim.w > 0:
        cap = "round" if prim.round_cap else "miter"
        return (
            f'<path d="{_path(prim)}" fill="none" stroke="{color}" stroke-width="{prim.w:.2f}"'
            f' stroke-linecap="{cap}" stroke-linejoin="round" opacity="{prim.alpha * alpha:.3f}"/>'
        )
    return f'<path d="{_path(prim)}" fill="{color}" opacity="{prim.alpha * alpha:.3f}"/>'


def _rgb(c) -> str:
    return "#{:02X}{:02X}{:02X}".format(*c)


def _occlusion_mask(polys: list[Prim], ident: str) -> str:
    # mask-type defaults to luminance: white keeps, black hides
    shapes = "".join(f'<path d="{_path(p)}" fill="#000"/>' for p in polys)
    return (
        f'<mask id="{ident}" maskUnits="userSpaceOnUse" x="-64" y="-64" width="640" height="640">'
        f'<rect x="-64" y="-64" width="640" height="640" fill="#fff"/><g>{shapes}</g></mask>'
    )


def _form_parts(key: str):
    """Filter/mask defs plus body markup for one form."""
    build, _, _ = FORMS[key]
    emitters = build()
    defs, masks, body = [], [], []

    for i, em in enumerate(emitters):
        use = ""
        if em.occlude:
            masks.append(_occlusion_mask(em.occlude, f"m{i}"))
            use = f' mask="url(#m{i})"'
        chunk = []
        for j, p in enumerate(em.passes):
            if p.color == HOT:
                continue  # the white pass is emitted once, unblurred, below
            fid = f"f{i}_{j}"
            defs.append(
                f'<filter id="{fid}" x="-60%" y="-60%" width="220%" height="220%" '
                f'color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="{p.radius:.2f}"/></filter>'
            )
            # source-over accumulates differently from the additive raster
            # pipeline, so the vector halo runs dimmer and screens into place
            shapes = "".join(_paint(pr, _rgb(p.color), p.gain * SVG_GAIN) for pr in em.prims)
            chunk.append(f'<g{use} filter="url(#{fid})" style="mix-blend-mode:screen">{shapes}</g>')
        hot = "".join(_paint(pr, _rgb(HOT)) for pr in em.prims)
        chunk.append(f"<g{use}>{hot}</g>")
        if em.cls:
            body.append(f'<g class="{em.cls}">{"".join(chunk)}</g>')
        else:
            body.extend(chunk)

    return defs, masks, "".join(body)


PLATE_DEFS = (
    '<radialGradient id="plate" cx="50%" cy="48%" r="72%">'
    f'<stop offset="0" stop-color="{_rgb(BG_IN)}"/><stop offset="1" stop-color="#000000"/>'
    "</radialGradient>"
)
PLATE_RECT = '<rect width="512" height="512" rx="112" fill="url(#plate)"/>'


def form_svg(key: str, plate: bool = False, maskable: bool = False) -> str:
    _, label, _ = FORMS[key]
    defs, masks, body = _form_parts(key)
    bg, wrap_open, wrap_close = "", "", ""
    plate_defs = ""
    if plate:
        plate_defs, bg = PLATE_DEFS, PLATE_RECT
    if maskable:
        # full-bleed plate and the glyph inside the 80% safe circle
        s = 0.72
        off = 256.0 * (1 - s)
        plate_defs = PLATE_DEFS
        bg = '<rect width="512" height="512" fill="url(#plate)"/>'
        wrap_open, wrap_close = f'<g transform="translate({off:.2f},{off:.2f}) scale({s})">', "</g>"
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" '
        f'aria-label="Absolute Solver — {label}"><title>Absolute Solver · {label}</title>'
        f'<defs>{plate_defs}{"".join(defs)}{"".join(masks)}</defs>{bg}{wrap_open}{body}{wrap_close}</svg>'
    )


# --------------------------------------------------------------------------
# lite SVG backend
# --------------------------------------------------------------------------
#
# Same geometry, same passes, same 512 frame as form_svg, but each emitter's shapes are
# written once and every paint pass references them, curves become native arcs, and
# coordinates carry one decimal. That takes a medallion from ~190 KB to ~13 KB: small enough
# to inline in a script that can only ship js and css.


def _lite_d(prim: Prim) -> str:
    """Path data for one prim."""
    h = prim.hint
    if h:
        kind = h[0]
        if kind == "circle":
            _, cx, cy, r = h
            return (f"M{cx - r:.1f} {cy:.1f}a{r:.1f} {r:.1f} 0 1 0 {2 * r:.1f} 0"
                    f"a{r:.1f} {r:.1f} 0 1 0 {-2 * r:.1f} 0Z")
        if kind == "arc":
            _, cx, cy, r, a0, a1 = h
            x0, y0 = cx + r * math.cos(math.radians(a0)), cy + r * math.sin(math.radians(a0))
            x1, y1 = cx + r * math.cos(math.radians(a1)), cy + r * math.sin(math.radians(a1))
            large = 1 if abs(a1 - a0) > 180.0 else 0
            sweep = 1 if a1 > a0 else 0
            return f"M{x0:.1f} {y0:.1f}A{r:.1f} {r:.1f} 0 {large} {sweep} {x1:.1f} {y1:.1f}"
        if kind == "ellipse":
            _, cx, cy, rx, ry, rot = h
            cr, sr = math.cos(math.radians(rot)), math.sin(math.radians(rot))
            x0, y0 = cx - rx * cr, cy - rx * sr
            x1, y1 = cx + rx * cr, cy + rx * sr
            return (f"M{x0:.1f} {y0:.1f}A{rx:.1f} {ry:.1f} {rot:.1f} 0 0 {x1:.1f} {y1:.1f}"
                    f"A{rx:.1f} {ry:.1f} {rot:.1f} 0 0 {x0:.1f} {y0:.1f}Z")
    body = "".join(f"{'M' if i == 0 else 'L'}{x:.1f} {y:.1f}" for i, (x, y) in enumerate(prim.pts))
    return body + ("Z" if prim.closed else "")


def _lite_shapes(prims: list[Prim]) -> str:
    """One emitter's shapes as one <path> per style, painted in the referencing colour."""
    buckets: dict[tuple, list[str]] = {}
    for p in prims:
        buckets.setdefault((p.w, round(p.alpha, 3), p.round_cap), []).append(_lite_d(p))
    out = []
    for (w, alpha, round_cap), ds in buckets.items():
        op = f' opacity="{alpha:.2f}"' if alpha < 1.0 else ""
        if w > 0:
            cap = "round" if round_cap else "miter"
            out.append(f'<path d="{"".join(ds)}" fill="none" stroke="currentColor"'
                       f' stroke-width="{w:.1f}" stroke-linecap="{cap}" stroke-linejoin="round"{op}/>')
        else:
            out.append(f'<path d="{"".join(ds)}" fill="currentColor"{op}/>')
    return "".join(out)


def lite_form_svg(key: str) -> str:
    _, label, _ = FORMS[key]
    defs, body, blurs = [], [], {}
    for i, em in enumerate(FORMS[key][0]()):
        defs.append(f'<g id="g{i}">{_lite_shapes(em.prims)}</g>')
        use = ""
        if em.occlude:
            cut = "".join(_lite_d(p) for p in em.occlude)
            defs.append(f'<mask id="m{i}" maskUnits="userSpaceOnUse" x="-64" y="-64" width="640" height="640">'
                        f'<rect x="-64" y="-64" width="640" height="640" fill="#fff"/>'
                        f'<path d="{cut}" fill="#000"/></mask>')
            use = f' mask="url(#m{i})"'
        for p in em.passes:
            if p.color == HOT and p.radius == 0.0:
                continue  # the white core is drawn once, unblurred, on top
            # emitters share the stack's radii, so one filter per radius serves them all
            fid = blurs.setdefault(f"{p.radius:.1f}", f"b{len(blurs)}")
            body.append(f'<use href="#g{i}"{use} color="{_rgb(p.color)}" filter="url(#{fid})"'
                        f' opacity="{p.gain * SVG_GAIN:.2f}" style="mix-blend-mode:screen"/>')
        body.append(f'<use href="#g{i}"{use} color="{_rgb(HOT)}"/>')
    filters = "".join(
        f'<filter id="{fid}" x="-60%" y="-60%" width="220%" height="220%"'
        f' color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="{radius}"/></filter>'
        for radius, fid in blurs.items()
    )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" '
        f'aria-label="Absolute Solver — {label}"><title>Absolute Solver · {label}</title>'
        f'<defs>{filters}{"".join(defs)}</defs>{"".join(body)}</svg>'
    )


# One document that cycles the four forms. The forms share a frame and a palette,
# so a cross-fade plus a slow spin on the medallions reads as one machine.
LIVE_CSS = """
  @keyframes slot {
    0%   { opacity: 0 }
    6%   { opacity: 1 }
    18%  { opacity: 1 }
    24%  { opacity: 0 }
    100% { opacity: 0 }
  }
  @keyframes swoop {
    0%   { transform: scale(.92); }
    10%  { transform: scale(1); }
    100% { transform: scale(1); }
  }
  @keyframes spin {
    from { transform: rotate(0deg) }
    to   { transform: rotate(360deg) }
  }
  .slot { animation: slot 16s linear infinite, swoop 16s ease-out infinite;
          opacity: 0; transform-origin: 256px 256px }
  .s1 { animation-delay: 0s }
  .s2 { animation-delay: 4s }
  .s3 { animation-delay: 8s }
  .s4 { animation-delay: 12s }
  /* the trident turns about its own centre node */
  .turn { animation: spin 34s linear infinite; transform-origin: 256px 302px }
  /* the medallions spin layer against layer: bezel, collar, inner scale,
     detail plates / orbit loops, core hexagon */
  .la { animation: spin 40s linear infinite;        transform-origin: 256px 256px }
  .lb { animation: spin 66s linear infinite reverse; transform-origin: 256px 256px }
  .lc { animation: spin 30s linear infinite;         transform-origin: 256px 256px }
  .ld { animation: spin 19s linear infinite reverse; transform-origin: 256px 256px }
  .le { animation: spin 150s linear infinite;        transform-origin: 256px 256px }
  .orb1 { animation: spin 26s linear infinite;         transform-origin: 256px 256px }
  .orb2 { animation: spin 38s linear infinite reverse; transform-origin: 256px 256px }
  .orb3 { animation: spin 50s linear infinite;         transform-origin: 256px 256px }
  .orb4 { animation: spin 64s linear infinite reverse; transform-origin: 256px 256px }
"""

# The trident sweeps a circle of radius ~247 around its centre node, so the whole
# stage is inset a little; both families then stay inside the frame while turning.
STAGE_TRANSFORM = "translate(256,256) scale(.86) translate(-256,-256)"


def live_svg() -> str:
    keys = list(FORMS)
    defs, masks, groups = [], [], []
    for i, key in enumerate(keys):
        d, m, body = _form_parts(key)
        defs += [x.replace('id="f', f'id="s{i}f') for x in d]
        masks += [x.replace('id="m', f'id="s{i}m') for x in m]
        body = body.replace("url(#f", f"url(#s{i}f").replace("url(#m", f"url(#s{i}m")
        inner = f'<g class="turn">{body}</g>' if i < 2 else body
        groups.append(f'<g class="slot s{i + 1}">{inner}</g>')
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" '
        'aria-label="Absolute Solver">'
        "<title>Absolute Solver · live</title>"
        f"<style>{LIVE_CSS}</style>"
        f"<defs>{PLATE_DEFS}{''.join(defs)}{''.join(masks)}</defs>"
        f'{PLATE_RECT}<g transform="{STAGE_TRANSFORM}">{"".join(groups)}</g></svg>'
    )


# --------------------------------------------------------------------------
# entry point
# --------------------------------------------------------------------------


def project_root() -> Path:
    """Repo root: the nearest ancestor that owns both package.json and packages/.

    ``tools/`` has its own package.json, so a plain package.json walk stops too
    early and would write the assets into tools/assets/.
    """
    here = Path(__file__).resolve()
    for parent in here.parents:
        if (parent / "package.json").exists() and (parent / "packages").is_dir():
            return parent
    return Path.cwd()


ASSETS = project_root() / "assets" / "brand"


def preview_html() -> str:
    cards = "\n".join(
        f'<figure><img src="states/solver-{key}.svg" alt="{label}" width="200" height="200">'
        f"<figcaption><b>{label}</b><span>{note}</span></figcaption></figure>"
        for key, (_, label, note) in FORMS.items()
    )
    sizes = "\n".join(
        f'<img src="png/absolute-solver-{s}.png" alt="{s} px" width="{s}" height="{s}">'
        for s in (256, 128, 64, 32)
    )
    swatches = "\n".join(
        f'<div class="sw" style="background:{hex_}" title="{hex_}"><span>{name}</span></div>'
        for name, hex_ in (
            ("hot", "#FFF8F5"),
            ("bright", "#FF6852"),
            ("mid", "#E8201A"),
            ("deep", "#80040A"),
            ("haze", "#3A0006"),
        )
    )
    return f"""<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>Absolute Solver · 品牌资产</title>
<style>
  :root {{ color-scheme: dark }}
  body {{ margin: 0; background: #060304; color: #f2e8e6; padding: 36px 40px 64px;
         font: 14px/1.65 "Segoe UI", "Microsoft YaHei", sans-serif }}
  h1 {{ font-size: 18px; font-weight: 600; letter-spacing: .14em; margin: 0 0 2px }}
  h2 {{ font-size: 11px; font-weight: 600; letter-spacing: .18em; color: #8d6f6c;
        margin: 44px 0 14px; text-transform: uppercase }}
  p.lead {{ color: #9c807d; margin: 0 }}
  code {{ color: #ff8a72; font-size: 12px }}
  .row {{ display: flex; gap: 22px; align-items: flex-end; flex-wrap: nowrap }}
  .hero img {{ width: 300px; height: 300px; display: block }}
  figure {{ margin: 0; display: flex; flex-direction: column; gap: 10px }}
  figure img {{ border-radius: 12px; border: 1px solid #24100f; background: #000 }}
  figcaption {{ display: flex; flex-direction: column; font-size: 11.5px; color: #8d6f6c }}
  figcaption b {{ color: #ff6a52; font-size: 12.5px; letter-spacing: .08em }}
  .sw {{ width: 150px; height: 54px; border-radius: 10px; border: 1px solid #24100f;
        display: flex; align-items: flex-end; padding: 6px 8px; font-size: 10.5px;
        color: #0a0405; font-weight: 600; letter-spacing: .06em }}
</style>
<h1>ABSOLUTE SOLVER</h1>
<p class="lead">红色主视觉 · 四形态 · 生成器 <code>tools/brand/build-solver-mark.py</code></p>

<h2>Live</h2>
<div class="row hero"><img src="absolute-solver-live.svg" alt="loop"></div>

<h2>States</h2>
<div class="row">{cards}</div>

<h2>Icon sizes</h2>
<div class="row">{sizes}</div>

<h2>Palette</h2>
<div class="row">{swatches}</div>
"""

def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default=None, choices=sorted(FORMS))
    ap.add_argument("--lite", action="store_true", help="write only the inline-ready SVGs")
    args = ap.parse_args()

    if args.lite:
        out = ASSETS / "lite"
        out.mkdir(parents=True, exist_ok=True)
        for key in ([args.only] if args.only else list(FORMS)):
            svg = lite_form_svg(key)
            (out / f"solver-{key}.svg").write_text(svg, encoding="utf-8")
            print(f"wrote lite {key} ({len(svg.encode('utf-8'))} bytes)")
        return

    for sub in ("states", "png", "preview"):
        (ASSETS / sub).mkdir(parents=True, exist_ok=True)

    for key in ([args.only] if args.only else list(FORMS)):
        (ASSETS / "states" / f"solver-{key}.svg").write_text(form_svg(key), encoding="utf-8")
        render(build_form(key), 512, ss=3).save(ASSETS / "preview" / f"solver-{key}.png")
        print("wrote", key)

    if args.only:
        return

    (ASSETS / "absolute-solver.svg").write_text(form_svg("rest"), encoding="utf-8")
    (ASSETS / "absolute-solver-icon.svg").write_text(form_svg("rest", plate=True), encoding="utf-8")
    (ASSETS / "absolute-solver-live.svg").write_text(live_svg(), encoding="utf-8")
    (ASSETS / "absolute-solver-icon-maskable.svg").write_text(form_svg("rest", maskable=True), encoding="utf-8")
    (ASSETS / "preview.html").write_text(preview_html(), encoding="utf-8")

    for size in (32, 64, 128, 256, 512):
        render(build_form("rest"), size, ss=4 if size <= 128 else 3, plate=True).save(
            ASSETS / "png" / f"absolute-solver-{size}.png"
        )
    render(build_form("rest"), 1024, ss=2).save(ASSETS / "png" / "absolute-solver-1024.png")
    # iOS only accepts PNG for home-screen icons
    render(build_form("rest"), 180, ss=4, plate=True).save(ASSETS / "png" / "absolute-solver-180.png")
    print("wrote icon set")


def build_form(key: str):
    return FORMS[key][0]()


if __name__ == "__main__":
    main()
