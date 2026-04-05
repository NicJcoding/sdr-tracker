from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas
from reportlab.lib.colors import HexColor, white
import math

output_path = "/Users/nicolasj/Desktop/SDR_Tracker_Logo.pdf"

# Page setup — small artboard centered on the logo
W, H = 400, 200
c = canvas.Canvas(output_path, pagesize=(W, H))

# ── Background ────────────────────────────────────────────────────────────────
c.setFillColor(HexColor("#0d0d14"))
c.rect(0, 0, W, H, fill=1, stroke=0)

# ── ST Mark — gradient rounded square ────────────────────────────────────────
# Simulate gradient by layering slices from purple (#a78bfa) to blue (#4f9cf9)
mark_x, mark_y = 40, 68  # bottom-left of the 64x64 mark
mark_size = 64
radius = 14
steps = 60

for i in range(steps):
    t = i / steps
    # Interpolate purple → blue (bottom-left to top-right)
    r = int(0xa7 + (0x4f - 0xa7) * t)
    g = int(0x8b + (0x9c - 0x8b) * t)
    b = int(0xfa + (0xf9 - 0xfa) * t)
    c.setFillColor(HexColor("#{:02x}{:02x}{:02x}".format(r, g, b)))
    # Draw a thin vertical slice
    x = mark_x + (mark_size / steps) * i
    slice_w = mark_size / steps + 0.5
    c.rect(x, mark_y, slice_w, mark_size, fill=1, stroke=0)

# Clip corners to simulate rounded rect (draw white corner covers)
corner = HexColor("#0d0d14")
c.setFillColor(corner)
# Top-left corner
c.rect(mark_x, mark_y + mark_size - radius, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + radius, mark_y + mark_size - radius, radius, fill=1, stroke=0)
# Top-right corner
c.setFillColor(corner)
c.rect(mark_x + mark_size - radius, mark_y + mark_size - radius, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + mark_size - radius, mark_y + mark_size - radius, radius, fill=1, stroke=0)
# Bottom-left corner
c.setFillColor(corner)
c.rect(mark_x, mark_y, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + radius, mark_y + radius, radius, fill=1, stroke=0)
# Bottom-right corner
c.setFillColor(corner)
c.rect(mark_x + mark_size - radius, mark_y, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + mark_size - radius, mark_y + radius, radius, fill=1, stroke=0)

# ── Draw S letterform (stroke) ───────────────────────────────────────────────
c.setStrokeColor(white)
c.setLineWidth(4.5)
c.setLineCap(1)  # round cap

# Scale from SVG 36x36 to 64x64 mark
scale = mark_size / 36.0
ox = mark_x
oy = mark_y + mark_size  # flip Y (PDF y=0 is bottom)

def svg_to_pdf(sx, sy):
    return ox + sx * scale, oy - sy * scale

# S path: M14,8 C14,8 3,8 3,14 C3,20 14,20 14,24 C14,28 3,28 3,28
p = c.beginPath()
x0, y0 = svg_to_pdf(14, 8)
p.moveTo(x0, y0)
# Curve 1: C14,8 3,8 3,14
c1x, c1y = svg_to_pdf(14, 8)
c2x, c2y = svg_to_pdf(3, 8)
ex, ey   = svg_to_pdf(3, 14)
p.curveTo(c1x, c1y, c2x, c2y, ex, ey)
# Curve 2: C3,20 14,20 14,24
c1x, c1y = svg_to_pdf(3, 20)
c2x, c2y = svg_to_pdf(14, 20)
ex, ey   = svg_to_pdf(14, 24)
p.curveTo(c1x, c1y, c2x, c2y, ex, ey)
# Curve 3: C14,28 3,28 3,28
c1x, c1y = svg_to_pdf(14, 28)
c2x, c2y = svg_to_pdf(3, 28)
ex, ey   = svg_to_pdf(3, 28)
p.curveTo(c1x, c1y, c2x, c2y, ex, ey)
c.drawPath(p, fill=0, stroke=1)

# T path: M18,8 L33,8  (crossbar)
p2 = c.beginPath()
x1, y1 = svg_to_pdf(18, 8)
x2, y2 = svg_to_pdf(33, 8)
p2.moveTo(x1, y1)
p2.lineTo(x2, y2)
c.drawPath(p2, fill=0, stroke=1)

# T path: M25.5,8 L25.5,28  (stem)
p3 = c.beginPath()
x1, y1 = svg_to_pdf(25.5, 8)
x2, y2 = svg_to_pdf(25.5, 28)
p3.moveTo(x1, y1)
p3.lineTo(x2, y2)
c.drawPath(p3, fill=0, stroke=1)

# ── Wordmark ──────────────────────────────────────────────────────────────────
c.setFillColor(white)
c.setFont("Helvetica-Bold", 28)
c.drawString(mark_x + mark_size + 20, mark_y + mark_size / 2 + 4, "SDR Tracker")

# ── Tagline ───────────────────────────────────────────────────────────────────
c.setFillColor(HexColor("#94a3b8"))
c.setFont("Helvetica", 11)
c.drawString(mark_x + mark_size + 20, mark_y + mark_size / 2 - 16, "Own Your Sales Career")

c.save()
print(f"Logo saved to: {output_path}")
