"""Generate synthetic test album pages (light + black) from public-domain
Wikimedia Commons stamp scans (see test-images/CREDITS.md).
Usage: python3 tools/make_test_images.py <dir-with-downloads> <out-dir>"""
import sys, random, math
from PIL import Image, ImageDraw, ImageFilter
src, out = sys.argv[1], sys.argv[2]
random.seed(7)
page = Image.open(f"{src}/Hamburg_Museum_2011-3491-0.jpg").convert("RGB")
# approximate boxes of single stamps on the real album page (x0,y0,x1,y1)
boxes = [(16,164,130,298),(150,164,268,294),(302,164,424,302),(614,170,734,304),(758,176,880,310),(898,188,1010,308),
         (156,326,272,454),(302,324,416,450),(450,324,564,450),(608,330,730,470),(760,330,874,462),(886,328,1006,468),
         (148,484,266,622),(302,484,420,616),(448,482,566,616),(610,486,722,616),(756,490,876,622)]
tiles = [page.crop(b) for b in boxes]
for n in ("StampSardinia1853Michel6.jpg","StampSardinia1854Michel8.jpg"):
    im = Image.open(f"{src}/{n}").convert("RGB"); tiles.append(im.resize((im.width*2//5, im.height*2//5)))

def perforate(im, pitch=13, hole=4):
    """Add a paper margin and punch perforation holes along the 4 edges."""
    m = hole + 3
    w, h = im.width + 2*m, im.height + 2*m
    canvas = Image.new("RGB", (w, h), (236, 232, 222)); canvas.paste(im, (m, m))
    mask = Image.new("L", (w, h), 255); d = ImageDraw.Draw(mask)
    for x in range(pitch//2, w, pitch):
        for y in (0, h-1): d.ellipse((x-hole, y-hole, x+hole, y+hole), fill=0)
    for y in range(pitch//2, h, pitch):
        for x in (0, w-1): d.ellipse((x-hole, y-hole, x+hole, y+hole), fill=0)
    canvas.putalpha(mask); return canvas

def compose(bg_color, name, cols, rows, size=(1600, 1200), perf=True, scale=1.6):
    bg = Image.new("RGB", size, bg_color)
    # subtle noise so the background is not perfectly flat
    px = bg.load()
    for _ in range(40000):
        x, y = random.randrange(size[0]), random.randrange(size[1])
        v = random.randint(-6, 6); c = px[x, y]; px[x, y] = tuple(max(0, min(255, k+v)) for k in c)
    cw, ch = size[0]//cols, size[1]//rows
    k = 0
    for r in range(rows):
        for c in range(cols):
            t = tiles[k % len(tiles)]; k += 1
            t = t.resize((int(t.width*scale), int(t.height*scale)), Image.LANCZOS)
            s = perforate(t) if perf else t.convert("RGBA")
            s = s.rotate(random.uniform(-6, 6), expand=True, resample=Image.BICUBIC)
            sh = Image.new("RGBA", s.size, (0,0,0,0)); sh.putalpha(s.getchannel("A").point(lambda a: a//3))
            sh = sh.filter(ImageFilter.GaussianBlur(4))
            x = c*cw + (cw - s.width)//2 + random.randint(-12, 12)
            y = r*ch + (ch - s.height)//2 + random.randint(-12, 12)
            bg.paste(sh, (x+5, y+6), sh); bg.paste(s, (x, y), s)
    bg.save(f"{out}/{name}", quality=90)

compose((232, 226, 210), "album-light-perforated.jpg", 4, 3, perf=True)
compose((12, 12, 14), "album-black-perforated.jpg", 3, 3, size=(1400, 1300), perf=True, scale=2.0)
