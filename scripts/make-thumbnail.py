#!/usr/bin/env python3
"""DEPRECATED 28 Dec 2026: superseded by thumbnail v5
(public/assets/orbit-thumbnail-v5.png, Muse Image 2 + official
Stellar symbol composited unmodified), which is the YouTube
thumbnail and site OG/Twitter image. This generator is kept for
reference only and refuses to run so the old code-built image
cannot silently resurface as the OG image.
"""
import sys as _sys
_sys.exit("deprecated: thumbnail v5 is canonical (public/assets/orbit-thumbnail-v5.png)")
from PIL import Image, ImageDraw, ImageFont
import math, os

W, H = 1280, 720
BG = (7, 11, 26); INK = (242, 246, 255); MUT = (165, 185, 220)
CYAN = (80, 200, 255); GOLD = (255, 209, 102); GREEN = (64, 224, 160)
ROOT = os.path.join(os.path.dirname(__file__), "..")
OUT = os.path.join(ROOT, "public", "assets", "orbit-thumbnail.png")

def font(size, bold=True):
    name = "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"
    for d in ("/usr/share/fonts/truetype/dejavu/", "/usr/share/fonts/truetype/noto/"):
        p = os.path.join(d, name)
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img, "RGBA")
# subtle starfield + orbit rings (deterministic)
for i in range(140):
    x = (i * 173) % W; y = (i * 271) % H; r = 1 + (i % 3)
    d.ellipse([x, y, x + r, y + r], fill=(255, 255, 255, 70))
cx, cy = 1010, 300
for rx, ry, col, wd in [(330, 120, CYAN, 7), (270, 200, GOLD, 5), (390, 90, GREEN, 4)]:
    pts = []
    for t in range(0, 361, 3):
        a = math.radians(t); ca, sa = math.cos(a), math.sin(a)
        # rotate -24 degrees
        x = rx * ca; y = ry * sa
        xr = x * math.cos(math.radians(-24)) - y * math.sin(math.radians(-24))
        yr = x * math.sin(math.radians(-24)) + y * math.cos(math.radians(-24))
        pts.append((cx + xr, cy + yr))
    d.line(pts, fill=col + (210,), width=wd)
d.ellipse([cx - 52, cy - 52, cx + 52, cy + 52], fill=GOLD)
d.ellipse([cx - 52, cy - 52, cx + 52, cy + 52], outline=(255, 255, 255, 220), width=4)

# live pill
d.rounded_rectangle([64, 56, 512, 118], radius=31, fill=(16, 42, 72), outline=GREEN, width=3)
d.ellipse([88, 78, 106, 96], fill=GREEN)
d.text((120, 70), "LIVE ON STELLAR MAINNET", font=font(27), fill=INK)

d.text((64, 150), "ORBIT", font=font(118), fill=INK)
d.text((64, 268), "LENS", font=font(118), fill=CYAN)
d.text((68, 404), "Agent payments, graded + guarded", font=font(40, False), fill=MUT)

# judge rail: ALLOW -> SETTLE -> RECEIPT -> EXPLORER -> 402
steps = ["1 ALLOW", "2 SETTLE", "3 RECEIPT", "4 EXPLORER", "5 402→200"]
x = 64
for i, s in enumerate(steps):
    f = font(27); tw = d.textlength(s, font=f)
    d.rounded_rectangle([x, 486, x + tw + 34, 548], radius=16,
                        fill=(18, 58, 52) if i < 3 else (20, 34, 66),
                        outline=GREEN if i < 3 else CYAN, width=3)
    d.text((x + 17, 501), s, font=f, fill=INK)
    x += tw + 52
    if i < len(steps) - 1:
        d.text((x - 40, 502), "›", font=font(30), fill=GOLD)

d.text((64, 584), "x402 USDC  ·  cold admin ≠ hot facilitator  ·  receipt for every decision",
       font=font(30, False), fill=MUT)
d.text((64, 648), "@stellarlumens29", font=font(28), fill=(140, 160, 195))
d.text((W - 64 - d.textlength("Stellar Hacks · Full Orbit", font=font(28)), 648),
       "Stellar Hacks · Full Orbit", font=font(28), fill=(140, 160, 195))

os.makedirs(os.path.dirname(OUT), exist_ok=True)
img.save(OUT, optimize=True)
print("wrote", OUT, img.size, os.path.getsize(OUT), "bytes")
