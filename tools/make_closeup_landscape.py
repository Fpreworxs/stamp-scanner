"""Synthetic landscape close-up on a LIGHT page: one big perforated stamp (~60% of the image area, 1230x760 of
1800x1200 px at x=285,y=220) with neighbours ~10 px away, partly cut off at the edges. Generalisation test for
the closeup detection. Usage: python3 tools/make_closeup_landscape.py test-images/closeup-landscape-light.jpg"""
import sys, random
from PIL import Image, ImageDraw, ImageFilter
random.seed(5)
W, H = 1800, 1200
def perforate(im, pitch=26, hole=8, margin=16):
    m = margin; w, h = im.width + 2*m, im.height + 2*m
    c = Image.new("RGB", (w, h), (250, 248, 242)); c.paste(im, (m, m))
    mask = Image.new("L", (w, h), 255); d = ImageDraw.Draw(mask)
    for x in range(pitch//2, w, pitch):
        for y in (0, h-1): d.ellipse((x-hole, y-hole, x+hole, y+hole), fill=0)
    for y in range(pitch//2, h, pitch):
        for x in (0, w-1): d.ellipse((x-hole, y-hole, x+hole, y+hole), fill=0)
    c.putalpha(mask); return c
def art(w, h, col, inner):
    im = Image.new("RGB", (w, h), col); d = ImageDraw.Draw(im); b = max(20, w//12)
    d.rectangle((b, b, w-b, h-b), fill=inner); d.ellipse((w//2-w//6, h//2-h//5, w//2+w//6, h//2+h//5), fill=(225, 215, 190))
    return im
bg = Image.new("RGB", (W, H), (236, 233, 224)); px = bg.load()
for _ in range(150000):
    x, y = random.randrange(W), random.randrange(H); v = random.randint(-6, 6); c = px[x, y]
    px[x, y] = tuple(max(0, min(255, k+v)) for k in c)
def place(img, x, y):
    sh = Image.new("RGBA", img.size, (0, 0, 0, 0)); sh.putalpha(img.getchannel("A").point(lambda a: a//3)); sh = sh.filter(ImageFilter.GaussianBlur(5))
    bg.paste(sh, (x+4, y+6), sh); bg.paste(img, (x, y), img)
cols = [((60, 90, 160), (120, 150, 200)), ((170, 60, 50), (210, 130, 100)), ((60, 130, 80), (150, 190, 140)), ((190, 140, 50), (225, 195, 120))]
big = perforate(art(1200, 728, (30, 80, 150), (180, 40, 40)), pitch=34, hole=11, margin=15)
bx, by = 285, 220
place(big, bx, by)
gap = 10
def nb(i, w, h): return perforate(art(w, h, *cols[i % 4]))
for i, x in enumerate([-120, 330, 790, 1250]): place(nb(i, 420, 160), x, by - gap - 190)
for i, x in enumerate([-120, 330, 790, 1250]): place(nb(i + 1, 420, 200), x, by + big.height + gap)
place(nb(2, 200, 420), bx - gap - 230, by + 100); place(nb(3, 200, 420), bx + big.width + gap, by + 100)
bg.save(sys.argv[1], quality=90)
print("big stamp rect:", bx, by, big.width, big.height)
