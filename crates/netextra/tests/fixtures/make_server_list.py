"""Render a fake in-game "select server" list used by the OCR test.

Run: python3 crates/netextra/tests/fixtures/make_server_list.py
Writes server_list.png and server_list_low.png (pings under 20 ms) next to this file
(dark UI, labels left, ping right, like the game).
"""
import os
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
FONTS = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
]


def font(size):
    for f in FONTS:
        if os.path.exists(f):
            return ImageFont.truetype(f, size)
    return ImageFont.load_default()


ROWS = [
    ("Middle East", "52ms", (90, 220, 120)),
    ("Asia", "98ms", (90, 220, 120)),
    ("Europe", "148ms", (240, 190, 70)),
    ("KRJP", "183ms", (240, 190, 70)),
    ("North America", "262ms", (240, 90, 80)),
    ("South America", "331ms", (240, 90, 80)),
    ("Africa", "214ms", (240, 90, 80)),
]

LOW_ROWS = [
    ("Middle East", "8ms", (90, 220, 120)),
    ("Asia", "14 ms", (90, 220, 120)),
    ("Europe", "19ms", (90, 220, 120)),
    ("KRJP", "183ms", (240, 190, 70)),
]


def render(rows, name):
    img = Image.new("RGB", (1280, 720), (18, 22, 30))
    d = ImageDraw.Draw(img)
    d.rectangle([340, 60, 940, 680], fill=(28, 33, 44), outline=(70, 80, 100), width=2)
    d.text((380, 85), "Select Server", font=font(34), fill=(235, 235, 240))
    y = 160
    for label, ping, color in rows:
        d.rectangle([370, y - 10, 910, y + 52], fill=(36, 42, 56))
        d.text((395, y), label, font=font(30), fill=(225, 228, 235))
        for i in range(4):
            d.rectangle([700 + i * 14, y + 36 - i * 9, 709 + i * 14, y + 40], fill=color)
        d.text((780, y), ping, font=font(30), fill=color)
        y += 72
    img.save(os.path.join(HERE, name))
    print("wrote", os.path.join(HERE, name))


render(ROWS, "server_list.png")
render(LOW_ROWS, "server_list_low.png")
