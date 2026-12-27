"""Draw the PP DATA widget icons with Pillow and store their alpha masks. Run from the source root."""
import gzip
import math
from pathlib import Path

from PIL import Image, ImageDraw

SCALE = 16          # drawn this much larger, then reduced for smooth edges
CELL = 56           # every icon is CELL x CELL alpha bytes


class Pen:
    """Shapes in CELL units. ink=0 cuts a hole."""

    def __init__(self):
        self.image = Image.new("L", (CELL * SCALE, CELL * SCALE))
        self.draw = ImageDraw.Draw(self.image)

    def poly(self, points, ink=255):
        self.draw.polygon([(x * SCALE, y * SCALE) for x, y in points], fill=ink)

    def box(self, x0, y0, x1, y1, r=0, ink=255):
        self.draw.rounded_rectangle([v * SCALE for v in (x0, y0, x1, y1)], r * SCALE, fill=ink)

    def dot(self, x, y, r, ink=255):
        self.draw.ellipse([v * SCALE for v in (x - r, y - r, x + r, y + r)], fill=ink)

    def line(self, points, width, ink=255):
        for (x0, y0), (x1, y1) in zip(points, points[1:]):
            length = math.hypot(x1 - x0, y1 - y0) or 1
            dx, dy = (y1 - y0) / length * width / 2, (x0 - x1) / length * width / 2
            self.poly([(x0 + dx, y0 + dy), (x1 + dx, y1 + dy), (x1 - dx, y1 - dy), (x0 - dx, y0 - dy)], ink)
        for x, y in points:
            self.dot(x, y, width / 2, ink)

    def turn(self, degrees):
        self.image = self.image.rotate(degrees, Image.Resampling.BICUBIC)
        self.draw = ImageDraw.Draw(self.image)

    def mask(self):
        return self.image.resize((CELL, CELL), Image.Resampling.LANCZOS)


def arc(x, y, r, start, end, steps=24):
    """Points on a circle, degrees clockwise from the right."""
    return [(x + r * math.cos(math.radians(start + (end - start) * i / steps)),
             y + r * math.sin(math.radians(start + (end - start) * i / steps))) for i in range(steps + 1)]


def turbo():
    """Compressor housing with a flanged outlet, on its foot."""
    pen = Pen()
    pen.dot(23, 29, 20)
    pen.box(23, 9, 49, 21)
    pen.box(48, 5.5, 53.5, 24.5, 1.2)
    pen.box(7, 47, 41, 52, 1)
    pen.poly([(14, 43), (34, 43), (37, 48), (11, 48)])
    pen.dot(23, 29, 13.4, 0)
    for i in range(6):
        a = i * 60
        pen.poly([(23, 29)] + arc(23, 29, 11.2, a, a + 30, 6))
    pen.dot(23, 29, 4.6)
    return pen


def fuel():
    """Pump with its hose on the left."""
    pen = Pen()
    pen.box(20, 3, 47, 49, 3)
    pen.box(16, 48, 51, 53.5, 1.5)
    pen.box(25, 9, 42, 24, 1.5, 0)
    pen.line([(20, 31), (15.5, 31), (14, 33), (14, 42), (11, 45), (7.5, 42), (7.5, 21), (13, 11)], 3.4)
    pen.poly([(4.5, 17), (13, 17), (10.5, 27), (4.5, 27)])
    return pen


def spark():
    pen = Pen()
    pen.box(25, -3, 31, 5, 1.5)
    pen.poly([(23, 6), (33, 6), (35.5, 23), (20.5, 23)])
    pen.box(15.5, 24.5, 40.5, 34, 1.5)
    for y in (36, 40.4, 44.8):
        pen.box(19.5, y, 36.5, y + 3, 0.8)
    pen.box(26.2, 48.5, 29.8, 52.5)
    pen.line([(35.2, 47), (35.2, 56), (27, 56)], 2.6)
    pen.turn(-42)
    return pen


def intercooler():
    """Front mount: finned core between two end tanks, hot pipe in low, cold pipe out high."""
    pen = Pen()
    pen.box(9.5, 13, 46.5, 44)
    for row in range(4):
        y = 16 + row * 6.9
        pen.box(12, y, 44, y + 4.4, 0, 0)
        for i in range(8):
            x = 12 + i * 4
            pen.line([(x + 0.4, y + 4.6), (x + 2, y - 0.2), (x + 3.6, y + 4.6)], 1.25)
    pen.poly([(1.5, 18), (10.5, 11), (10.5, 46), (1.5, 39)])
    pen.poly([(54.5, 18), (45.5, 11), (45.5, 46), (54.5, 39)])
    pen.box(2, 36, 10, 53, 1)
    pen.box(0.5, 50, 11.5, 54, 1)
    pen.box(46, 4, 54, 20, 1)
    pen.box(44.5, 3, 55.5, 7, 1)
    return pen


def drop(pen, x, y, r):
    pen.dot(x, y, r, 0)
    pen.poly([(x, y - r * 2.3), (x + r * 0.93, y - r * 0.38), (x - r * 0.93, y - r * 0.38)], 0)


def high_pump():
    """Cam-driven fuel pump: body and outlet, spring plunger, roller."""
    pen = Pen()
    pen.box(13, 3, 39, 25, 3)
    pen.box(8, 19, 44, 25, 1.5)
    pen.box(38, 8, 48, 16)
    pen.box(47, 5.5, 53, 18.5, 1.2)
    pen.box(1.5, 9, 14, 15, 1)
    drop(pen, 26, 17, 4.6)
    pen.box(24, 25, 28, 38)
    for y in (27.5, 31.5, 35.5):
        pen.line([(18.5, y + 1.4), (33.5, y - 0.4)], 2.3)
    pen.box(17, 38, 35, 41, 1)
    pen.dot(26, 49, 6.6)
    pen.poly([(26, 42), (32.4, 47.5), (19.6, 47.5)])
    pen.dot(26, 50, 2.3, 0)
    return pen


def low_pump():
    """In-tank fuel pump with its strainer at the bottom."""
    pen = Pen()
    pen.box(17, 0, 23, 10, 1)
    pen.box(15, 2.6, 25, 5, 0.8)
    pen.box(31, 3, 40, 10, 1)
    pen.box(13, 9, 43, 14, 1.5)
    pen.box(15, 15.5, 41, 41, 1)
    drop(pen, 28, 31.5, 6)
    pen.box(20, 42.5, 36, 46, 1)
    pen.box(5, 47.5, 51, 55, 3.4)
    for x in (12, 20, 28, 36, 44):
        pen.box(x - 0.9, 49.4, x + 0.9, 53.2, 0.4, 0)
    return pen


def exhaust():
    """Tilted muffler with a bent inlet pipe and gas leaving the tip."""
    pen = Pen()
    pen.line([(-6, 40), (3, 40), (9, 32), (17, 32)], 5)
    pen.box(14, 21.5, 39, 42.5, 7)
    pen.box(18, 25.5, 35, 28, 1, 0)
    pen.box(38, 29.5, 47, 34.5)
    pen.box(45.5, 27.5, 49, 36.5, 1)
    for y in (27, 32, 37):
        pen.line([(52, y), (59, y + (y - 32) * 0.5)], 2.2)
    pen.turn(24)
    return pen


def target():
    """Crosshair, drawn smaller than the other icons to sit beside a target value."""
    pen = Pen()
    pen.dot(28, 28, 16)
    pen.dot(28, 28, 11.4, 0)
    for x0, y0, x1, y1 in ((25.7, 8, 30.3, 22), (25.7, 34, 30.3, 48), (8, 25.7, 22, 30.3), (34, 25.7, 48, 30.3)):
        pen.box(x0, y0, x1, y1, 0.6)
    return pen


def wastegate():
    """External gate: dome cap, finned neck, side outlet."""
    pen = Pen()
    pen.poly(arc(25, 18, 16, 180, 360))
    pen.box(3, 17, 47, 23, 1.5)
    pen.box(12, 25, 38, 28.5, 0.8)
    pen.box(14, 30.3, 36, 33.7, 0.8)
    pen.box(11, 35.5, 39, 50, 1)
    pen.box(7, 50, 43, 55, 1.5)
    pen.box(38, 37, 50, 48)
    pen.box(49, 33.5, 54.5, 51.5, 1.5)
    pen.dot(25, 42.5, 4.6, 0)
    return pen


def oil():
    """Oil can pouring from its spout."""
    pen = Pen()
    pen.line([(10, 31), (3, 25), (3, 19), (12, 19)], 3)
    pen.poly([(9, 21), (33, 21), (38, 25), (51, 13), (54, 16), (36, 43), (13, 43), (9, 39)])
    pen.box(16, 16, 27, 19.5, 1)
    pen.box(19.5, 11, 23.5, 17)
    pen.box(16, 9, 27, 12.5, 1)
    drop(pen, 21, 35, 4.6)
    pen.dot(51.5, 30, 3.4)
    pen.poly([(51.5, 21.5), (54.6, 28.7), (48.4, 28.7)])
    return pen


def coolant():
    """Thermometer standing in two waves."""
    pen = Pen()
    for y, cut in ((41, True), (50, False)):
        wave = [(x, y + 2.6 * math.sin((x - 2) * math.pi / 8.6)) for x in range(2, 55)]
        pen.line(wave, 3.6)
        if cut:
            pen.dot(28, 36, 11.5, 0)
    pen.box(23.2, 1, 32.8, 34, 4.8)
    pen.dot(28, 36, 8.6)
    pen.box(26.6, 14, 29.4, 34, 1.4, 0)
    pen.dot(28, 36, 4, 0)
    for y in (5, 12, 19):
        pen.box(32, y, 40, y + 3, 1)
    return pen


def gearbox():
    """Gear wheel with a thermometer cut out of it."""
    pen = Pen()
    for i in range(10):
        a = math.radians(i * 36)
        across, out = (-math.sin(a), math.cos(a)), (math.cos(a), math.sin(a))
        pen.poly([(28 + out[0] * r + across[0] * w, 28 + out[1] * r + across[1] * w)
                  for r, w in ((19, -5), (26.6, -3.4), (26.6, 3.4), (19, 5))])
    pen.dot(28, 28, 21.4)
    pen.box(23.8, 11, 32.2, 34, 4.2, 0)
    pen.dot(28, 36, 7.4, 0)
    pen.box(26.4, 20, 29.6, 36, 1.4)
    pen.dot(28, 36, 4)
    return pen


def oil_pressure():
    """Pressure gauge on its threaded stem, with an oil drop on the dial."""
    pen = Pen()
    pen.dot(28, 23, 22)
    pen.dot(28, 23, 17.6, 0)
    for i in range(7):
        a = math.radians(150 + i * 40)
        x, y = math.cos(a), math.sin(a)
        pen.line([(28 + x * 13, 23 + y * 13), (28 + x * 17, 23 + y * 17)], 2.2)
    pen.dot(28, 27, 6.2)
    pen.poly([(28, 11), (33.7, 24.4), (22.3, 24.4)])
    pen.box(24, 44, 32, 48)
    pen.box(20, 47, 36, 51, 1)
    pen.box(23, 51, 33, 56, 0.6)
    return pen


def piston():
    """Ringed piston, wrist pin, rod and big end. Drawn left of center in a 42 wide column."""
    pen = Pen()
    pen.box(5, 1, 37, 25, 2)
    for y in (5.4, 10.2):
        pen.box(5, y, 37, y + 2, 0, 0)
    pen.poly([(12, 25.1), (30, 25.1), (27, 19), (15, 19)], 0)
    pen.poly([(17.6, 18), (24.4, 18), (27, 43), (15, 43)])
    pen.dot(21, 18.4, 5.6)
    pen.dot(21, 18.4, 2.3, 0)
    pen.dot(21, 45, 10)
    pen.dot(21, 45, 4.8, 0)
    return pen


def warning():
    pen = Pen()
    pen.line([(28, 7), (51, 47), (5, 47), (28, 7)], 7)
    pen.poly([(28, 7), (51, 47), (5, 47)])
    pen.poly([(25, 18), (31, 18), (29.8, 34), (26.2, 34)], 0)
    pen.dot(28, 40.5, 3, 0)
    return pen


def flag():
    """Waving checkered flag on a pole."""
    pen = Pen()
    pen.box(3, 2, 7, 55, 2)
    wave = lambda x: 3 * math.sin((x - 8) * math.pi / 22)
    for column in range(5):
        for row in range(4):
            if (column + row) % 2:
                continue
            x0, y0 = 8.5 + column * 9.2, 5 + row * 8
            across = [x0 + 9.2 * i / 6 for i in range(7)]
            pen.poly([(x, y0 + wave(x)) for x in across] + [(x, y0 + 8 + wave(x)) for x in reversed(across)])
    # A thin border keeps the empty squares part of the flag.
    edge = [8.5 + i for i in range(47)]
    for y in (5.7, 36.3):
        pen.line([(x, y + wave(x)) for x in edge], 1.5)
    pen.line([(54, 5.7 + wave(54)), (54, 36.3 + wave(54))], 1.5)
    return pen


# The renderer's ICONS list names these in the same order.
ICONS = [turbo, fuel, spark, intercooler, high_pump, low_pump, exhaust, target,
         wastegate, oil, coolant, gearbox, oil_pressure, piston, warning, flag]

if __name__ == "__main__":
    data = b"".join(icon().mask().tobytes() for icon in ICONS)
    Path("package/renderer/widget-icons.gz").write_bytes(gzip.compress(data, mtime=0))
