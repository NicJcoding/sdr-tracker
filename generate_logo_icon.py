from reportlab.pdfgen import canvas
from reportlab.lib.colors import HexColor, white

output_path = "/Users/nicolasj/Desktop/SDR_Tracker_Icon.pdf"

# Square artboard — just the mark
SIZE = 120
c = canvas.Canvas(output_path, pagesize=(SIZE, SIZE))

# ── Background ────────────────────────────────────────────────────────────────
c.setFillColor(HexColor("#0d0d14"))
c.rect(0, 0, SIZE, SIZE, fill=1, stroke=0)

# ── ST Mark — gradient rounded square ────────────────────────────────────────
padding = 12
mark_x = padding
mark_y = padding
mark_size = SIZE - padding * 2
radius = int(mark_size * (14 / 64))  # proportional corner radius
steps = 80

for i in range(steps):
    t = i / steps
    r = int(0x4f + (0xa7 - 0x4f) * t)
    g = int(0x9c + (0x8b - 0x9c) * t)
    b = int(0xf9 + (0xfa - 0xf9) * t)
    c.setFillColor(HexColor("#{:02x}{:02x}{:02x}".format(r, g, b)))
    x = mark_x + (mark_size / steps) * i
    slice_w = mark_size / steps + 0.5
    c.rect(x, mark_y, slice_w, mark_size, fill=1, stroke=0)

# Clip corners (background color cover)
corner = HexColor("#0d0d14")
# Top-left
c.setFillColor(corner)
c.rect(mark_x, mark_y + mark_size - radius, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + radius, mark_y + mark_size - radius, radius, fill=1, stroke=0)
# Top-right
c.setFillColor(corner)
c.rect(mark_x + mark_size - radius, mark_y + mark_size - radius, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + mark_size - radius, mark_y + mark_size - radius, radius, fill=1, stroke=0)
# Bottom-left
c.setFillColor(corner)
c.rect(mark_x, mark_y, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + radius, mark_y + radius, radius, fill=1, stroke=0)
# Bottom-right
c.setFillColor(corner)
c.rect(mark_x + mark_size - radius, mark_y, radius, radius, fill=1, stroke=0)
c.setFillColor(HexColor("#0d0d14"))
c.circle(mark_x + mark_size - radius, mark_y + radius, radius, fill=1, stroke=0)

# ── Draw S and T letterforms ──────────────────────────────────────────────────
c.setStrokeColor(white)
c.setLineWidth(mark_size * (4.5 / 64))
c.setLineCap(1)  # round cap

scale = mark_size / 36.0
ox = mark_x
oy = mark_y + mark_size

def svg_to_pdf(sx, sy):
    return ox + sx * scale, oy - sy * scale

# S path
p = c.beginPath()
x0, y0 = svg_to_pdf(14, 8)
p.moveTo(x0, y0)
c1x, c1y = svg_to_pdf(14, 8)
c2x, c2y = svg_to_pdf(3, 8)
ex, ey   = svg_to_pdf(3, 14)
p.curveTo(c1x, c1y, c2x, c2y, ex, ey)
c1x, c1y = svg_to_pdf(3, 20)
c2x, c2y = svg_to_pdf(14, 20)
ex, ey   = svg_to_pdf(14, 24)
p.curveTo(c1x, c1y, c2x, c2y, ex, ey)
c1x, c1y = svg_to_pdf(14, 28)
c2x, c2y = svg_to_pdf(3, 28)
ex, ey   = svg_to_pdf(3, 28)
p.curveTo(c1x, c1y, c2x, c2y, ex, ey)
c.drawPath(p, fill=0, stroke=1)

# T crossbar
p2 = c.beginPath()
x1, y1 = svg_to_pdf(18, 8)
x2, y2 = svg_to_pdf(33, 8)
p2.moveTo(x1, y1)
p2.lineTo(x2, y2)
c.drawPath(p2, fill=0, stroke=1)

# T stem
p3 = c.beginPath()
x1, y1 = svg_to_pdf(25.5, 8)
x2, y2 = svg_to_pdf(25.5, 28)
p3.moveTo(x1, y1)
p3.lineTo(x2, y2)
c.drawPath(p3, fill=0, stroke=1)

c.save()
print(f"Icon saved to: {output_path}")
