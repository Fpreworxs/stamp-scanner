"""Generate PWA icons: a perforated stamp with a magnifier. Usage: python3 tools/make_icons.py"""
from PIL import Image, ImageDraw, ImageFilter
S = 1024  # supersampled canvas

def draw(scale, bleed):
    img = Image.new("RGB", (S, S), (14, 17, 22))
    d = ImageDraw.Draw(img)
    if bleed:  # full-bleed gradient-ish background (maskable)
        for y in range(S):
            c = int(22 + 26 * y / S); d.line([(0, y), (S, y)], fill=(12, c, c + 18))
    cx = cy = S / 2
    def T(v): return cx + (v - cx) * scale
    # stamp (warm cream paper, perforated)
    x0, y0, x1, y1 = T(210), T(150), T(700), T(780)
    d.rectangle((x0, y0, x1, y1), fill=(245, 236, 214))
    r = 17 * scale; pitch = 52 * scale
    x = x0 + pitch / 2
    while x < x1: 
        for y in (y0, y1): d.ellipse((x - r, y - r, x + r, y + r), fill=(14, 17, 22) if not bleed else (14, 40, 58))
        x += pitch
    y = y0 + pitch / 2
    while y < y1:
        for x in (x0, x1): d.ellipse((x - r, y - r, x + r, y + r), fill=(14, 17, 22) if not bleed else (14, 40, 58))
        y += pitch
    # design: red/orange frame, oval portrait, value bar
    m = 52 * scale
    d.rectangle((x0 + m, y0 + m, x1 - m, y1 - m), fill=(214, 64, 46))
    d.rectangle((x0 + m * 1.5, y0 + m * 1.5, x1 - m * 1.5, y1 - m * 1.5), fill=(245, 236, 214))
    d.ellipse((T(310), T(260), T(600), T(600)), fill=(214, 64, 46))
    d.ellipse((T(335), T(285), T(575), T(575)), fill=(250, 214, 120))
    d.rectangle((T(300), T(640), T(610), T(700)), fill=(214, 64, 46))
    # magnifier (cyan ring + handle) bottom right
    mx, my, mr = T(660), T(640), 190 * scale
    d.line([(mx + mr * .7, my + mr * .7), (T(930), T(910))], fill=(30, 60, 90), width=int(92 * scale))
    d.line([(mx + mr * .7, my + mr * .7), (T(930), T(910))], fill=(70, 200, 240), width=int(66 * scale))
    d.ellipse((mx - mr, my - mr, mx + mr, my + mr), fill=(30, 60, 90))
    glass = Image.new("RGBA", (S, S), (0, 0, 0, 0)); g = ImageDraw.Draw(glass)
    g.ellipse((mx - mr + 22 * scale, my - mr + 22 * scale, mx + mr - 22 * scale, my + mr - 22 * scale), fill=(150, 225, 250, 120), outline=(70, 200, 240, 255), width=int(34 * scale))
    img = Image.alpha_composite(img.convert("RGBA"), glass).convert("RGB")
    return img

for name, size, scale, bleed in (("icon-192.png", 192, 1.0, False), ("icon-512.png", 512, 1.0, False), ("icon-maskable-512.png", 512, 0.68, True)):
    draw(scale, bleed).resize((size, size), Image.LANCZOS).save(f"icons/{name}")
print("icons written")
