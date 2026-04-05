#!/usr/bin/env python3
"""Generate og-image.png (1200x630) for mysdrtracker.com social sharing."""

from PIL import Image, ImageDraw, ImageFont
import os

W, H = 1200, 630

# Colors matching the app
BG_DARK    = (15, 23, 42)      # #0f172a
BG_CARD    = (30, 41, 59)      # #1e293b
ACCENT     = (99, 102, 241)    # #6366f1 indigo
ACCENT2    = (139, 92, 246)    # #8b5cf6 purple
WHITE      = (255, 255, 255)
GRAY       = (148, 163, 184)   # slate-400
GREEN      = (34, 197, 94)     # #22c55e

img  = Image.new('RGB', (W, H), BG_DARK)
draw = ImageDraw.Draw(img)

# ── Background gradient effect (manual bands) ─────────────────────────────────
for y in range(H):
    ratio = y / H
    r = int(15  + (30  - 15)  * ratio)
    g = int(23  + (41  - 23)  * ratio)
    b = int(42  + (59  - 42)  * ratio)
    draw.line([(0, y), (W, y)], fill=(r, g, b))

# ── Accent glow top-left ──────────────────────────────────────────────────────
for i in range(120, 0, -1):
    alpha = int(18 * (i / 120))
    draw.ellipse([-i, -i, i*2, i*2], fill=(99, 102, 241, alpha) if False else (
        min(255, BG_DARK[0] + int((ACCENT[0]-BG_DARK[0]) * (i/120) * 0.3)),
        min(255, BG_DARK[1] + int((ACCENT[1]-BG_DARK[1]) * (i/120) * 0.3)),
        min(255, BG_DARK[2] + int((ACCENT[2]-BG_DARK[2]) * (i/120) * 0.3)),
    ))

# ── Logo mark: "ST" badge ─────────────────────────────────────────────────────
badge_x, badge_y, badge_r = 96, H//2 - 10, 56
# Gradient circle — draw concentric circles
for i in range(badge_r, 0, -1):
    t = i / badge_r
    r = int(ACCENT[0] * t + ACCENT2[0] * (1 - t))
    g = int(ACCENT[1] * t + ACCENT2[1] * (1 - t))
    b = int(ACCENT[2] * t + ACCENT2[2] * (1 - t))
    draw.ellipse(
        [badge_x - i, badge_y - i, badge_x + i, badge_y + i],
        fill=(r, g, b)
    )

# "ST" text in badge
try:
    font_badge = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 42)
except:
    font_badge = ImageFont.load_default()

bbox = draw.textbbox((0, 0), "ST", font=font_badge)
tw, th = bbox[2]-bbox[0], bbox[3]-bbox[1]
draw.text((badge_x - tw//2, badge_y - th//2 - 2), "ST", font=font_badge, fill=WHITE)

# ── Main wordmark ─────────────────────────────────────────────────────────────
try:
    font_title = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 72)
    font_sub   = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 32)
    font_tag   = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 28)
    font_pill  = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 22)
except:
    font_title = font_sub = font_tag = font_pill = ImageFont.load_default()

text_x = badge_x + badge_r + 28
title_y = H//2 - 52

draw.text((text_x, title_y), "MySdrTracker", font=font_title, fill=WHITE)

# Tagline
draw.text((text_x, title_y + 84), "The SDR performance tracker built for quota.", font=font_sub, fill=GRAY)

# ── Metrics row (mini KPI cards) ──────────────────────────────────────────────
cards = [
    ("Calls", "247"),
    ("Connects", "38"),
    ("SALs", "12"),
    ("SQOs", "5"),
]
card_w, card_h = 168, 72
card_y = H - 140
gap = 24
total_w = len(cards) * card_w + (len(cards)-1) * gap
start_x = (W - total_w) // 2

for i, (label, val) in enumerate(cards):
    cx = start_x + i * (card_w + gap)
    # Card background
    draw.rounded_rectangle([cx, card_y, cx+card_w, card_y+card_h], radius=10, fill=BG_CARD)
    # Accent left border
    draw.rounded_rectangle([cx, card_y, cx+4, card_y+card_h], radius=2, fill=ACCENT)
    # Value
    try:
        fv = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 30)
        fl = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 16)
    except:
        fv = fl = ImageFont.load_default()
    bv = draw.textbbox((0,0), val, font=fv)
    vw = bv[2]-bv[0]
    draw.text((cx + card_w//2 - vw//2, card_y + 8), val, font=fv, fill=WHITE)
    bl = draw.textbbox((0,0), label, font=fl)
    lw = bl[2]-bl[0]
    draw.text((cx + card_w//2 - lw//2, card_y + 42), label, font=fl, fill=GRAY)

# ── Bottom tagline pill ───────────────────────────────────────────────────────
pill_text = "✦  Free 5-day trial  ·  No credit card required"
bp = draw.textbbox((0,0), pill_text, font=font_pill)
pw = bp[2]-bp[0]
px = (W - pw) // 2
py = H - 52
draw.text((px, py), pill_text, font=font_pill, fill=GRAY)

# ── Divider line ─────────────────────────────────────────────────────────────
draw.line([(start_x, card_y - 20), (start_x + total_w, card_y - 20)], fill=(51, 65, 85), width=1)

# ── Save ──────────────────────────────────────────────────────────────────────
out = os.path.join(os.path.dirname(__file__), "og-image.png")
img.save(out, "PNG", optimize=True)
print(f"Saved: {out}  ({W}x{H})")
