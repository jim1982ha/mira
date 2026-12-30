"""Generate all UI assets: favicons, app icons, maskable icons, iOS splash screens.

Usage:  pip install cairocffi pillow && python tools/make_assets.py
Writes into mira/static/. Re-run after changing colors or the logo.
"""
from __future__ import annotations

import math
import os

import cairocffi as cairo
from PIL import Image

ROOT = os.path.join(os.path.dirname(__file__), "..", "mira", "static")
ICONS = os.path.join(ROOT, "icons")
SPLASH = os.path.join(ROOT, "splash")

# Brand
GRAD_A = (0.055, 0.647, 0.588)   # #0EA596 teal
GRAD_B = (0.145, 0.388, 0.922)   # #2563EB blue
LIGHT_BG = (0.827, 0.894, 0.922) # #D3E4EB: --bg in app.css
DARK_BG = (0.051, 0.180, 0.259)  # #0D2E42
LIGHT_FG = (0.098, 0.110, 0.118)
DARK_FG = (0.953, 0.961, 0.965)

# iOS portrait splash screens: (px width, px height, css width, css height, dpr)
SPLASHES = [
    (1320, 2868, 440, 956, 3), (1206, 2622, 402, 874, 3), (1290, 2796, 430, 932, 3),
    (1179, 2556, 393, 852, 3), (1284, 2778, 428, 926, 3), (1170, 2532, 390, 844, 3),
    (1125, 2436, 375, 812, 3), (1242, 2688, 414, 896, 3), (828, 1792, 414, 896, 2),
    (750, 1334, 375, 667, 2), (2048, 2732, 1024, 1366, 2), (1668, 2388, 834, 1194, 2),
    (1640, 2360, 820, 1180, 2), (1620, 2160, 810, 1080, 2),
]


def rounded_rect(ctx, x, y, w, h, r):
    ctx.new_sub_path()
    ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    ctx.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    ctx.close_path()


def draw_glyph(ctx, cx, cy, s, color=(1, 1, 1), small=False):
    """Person in the middle with signal waves on both sides. s = glyph size."""
    ctx.set_source_rgb(*color)
    # head
    ctx.arc(cx, cy - s * 0.17, s * 0.085, 0, 2 * math.pi)
    ctx.fill()
    # body (rounded shoulders)
    bw, bh = s * 0.26, s * 0.24
    rounded_rect(ctx, cx - bw / 2, cy - s * 0.05, bw, bh, s * 0.1)
    ctx.fill()
    # waves
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    waves = [(0.29, 1.0), (0.46, 0.7)] if small else [(0.27, 1.0), (0.40, 0.75), (0.53, 0.5)]
    for i, (r, a) in enumerate(waves):
        ctx.set_line_width(s * (0.085 if small else 0.055))
        ctx.set_source_rgba(*color, a)
        span = math.radians(38 - i * 4)
        for base in (0, math.pi):
            ctx.new_sub_path()
            ctx.arc(cx, cy, s * r, base - span, base + span)
            ctx.stroke()


def gradient(ctx, x, y, w, h):
    g = cairo.LinearGradient(x, y, x + w, y + h)
    g.add_color_stop_rgb(0, *GRAD_A)
    g.add_color_stop_rgb(1, *GRAD_B)
    return g


def icon(size: int, path: str, maskable: bool = False, rounded: bool = True):
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    ctx = cairo.Context(surf)
    if maskable or not rounded:
        ctx.rectangle(0, 0, size, size)
    else:
        rounded_rect(ctx, 0, 0, size, size, size * 0.22)
    ctx.set_source(gradient(ctx, 0, 0, size, size))
    ctx.fill()
    # maskable: keep the glyph inside the 80% safe circle
    small = size <= 64
    draw_glyph(ctx, size / 2, size / 2 + size * 0.02,
               size * (0.62 if maskable else (0.80 if small else 0.70)), small=small)
    surf.write_to_png(path)


def splash(w, h, dark: bool, path: str):
    surf = cairo.ImageSurface(cairo.FORMAT_RGB24, w, h)
    ctx = cairo.Context(surf)
    ctx.set_source_rgb(*(DARK_BG if dark else LIGHT_BG))
    ctx.paint()
    s = min(w, h) * 0.28
    x, y = (w - s) / 2, h * 0.40 - s / 2
    rounded_rect(ctx, x, y, s, s, s * 0.22)
    ctx.set_source(gradient(ctx, x, y, s, s))
    ctx.fill()
    draw_glyph(ctx, w / 2, y + s / 2 + s * 0.02, s * 0.70)
    ctx.set_source_rgb(*(DARK_FG if dark else LIGHT_FG))
    ctx.select_font_face("sans-serif", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    ctx.set_font_size(min(w, h) * 0.055)
    text = "MIRA"
    ctx.set_font_size(min(w, h) * 0.085)
    xb, _, tw, _, _, _ = ctx.text_extents(text)
    ctx.move_to((w - tw) / 2 - xb, y + s + min(w, h) * 0.14)
    ctx.show_text(text)
    # tagline
    ctx.select_font_face("sans-serif", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(min(w, h) * 0.034)
    ctx.set_source_rgba(*(DARK_FG if dark else LIGHT_FG), 0.6)
    tag = "Motion & Indoor Radio Analytics"
    xb, _, tw, _, _, _ = ctx.text_extents(tag)
    ctx.move_to((w - tw) / 2 - xb, y + s + min(w, h) * 0.205)
    ctx.show_text(tag)
    surf.write_to_png(path)


def main():
    os.makedirs(ICONS, exist_ok=True)
    os.makedirs(SPLASH, exist_ok=True)
    for n in (16, 32, 48, 64, 96, 128, 192, 256, 384, 512):
        icon(n, os.path.join(ICONS, f"icon-{n}.png"))
    for n in (192, 512):
        icon(n, os.path.join(ICONS, f"maskable-{n}.png"), maskable=True)
    icon(180, os.path.join(ICONS, "apple-touch-icon.png"), rounded=False)  # iOS rounds it
    icon(1024, os.path.join(ICONS, "icon-1024.png"))
    imgs = [Image.open(os.path.join(ICONS, f"icon-{n}.png")) for n in (16, 32, 48, 64)]
    imgs[-1].save(os.path.join(ROOT, "favicon.ico"), sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])

    links = []
    for pw, ph, cw, chh, dpr in SPLASHES:
        for dark in (False, True):
            name = f"splash-{pw}x{ph}-{'dark' if dark else 'light'}.png"
            splash(pw, ph, dark, os.path.join(SPLASH, name))
            media = (f"(device-width: {cw}px) and (device-height: {chh}px) and "
                     f"(-webkit-device-pixel-ratio: {dpr}) and (orientation: portrait) and "
                     f"(prefers-color-scheme: {'dark' if dark else 'light'})")
            links.append(f'<link rel="apple-touch-startup-image" media="{media}" href="splash/{name}">')
    # inject the splash links into index.html
    idx = os.path.join(ROOT, "index.html")
    html = open(idx, encoding="utf-8").read()
    a, b = html.index("<!--SPLASH-->") + len("<!--SPLASH-->"), html.index("<!--/SPLASH-->")
    html = html[:a] + "\n" + "\n".join(links) + "\n" + html[b:]
    open(idx, "w", encoding="utf-8").write(html)
    print(f"icons: {len(os.listdir(ICONS))}, splash: {len(SPLASHES) * 2}")


if __name__ == "__main__":
    main()
