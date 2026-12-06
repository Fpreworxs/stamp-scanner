"""Synthetic phone close-up: one big perforated stamp (green with red frame) almost touching
neighbours, dark stock page, translucent glassine strip with glare across the top third and
neighbour stamps cut off at the image edges. Mimics a real failing user photo.
Usage: python3 tools/make_closeup_image.py test-images/album-real-sardinia.jpg test-images/closeup-stockbook-portrait.jpg"""
import sys, random
from PIL import Image, ImageDraw, ImageFilter, ImageFont
random.seed(11)
src, out = sys.argv[1], sys.argv[2]
W, H = 1080, 2000
page = Image.open(src).convert("RGB")
# neighbour tiles: crops of real Sardinia stamps from the album scan (approx. coordinates in the 1031px-wide scan)
boxes = [(16,164,130,298),(150,164,268,294),(302,164,424,302),(614,170,734,304),(758,176,880,310),
         (156,326,272,454),(448,324,564,450),(608,330,730,470),(886,328,1006,468),(148,484,266,622)]
tiles = [page.crop(b) for b in boxes]

def perforate(im, pitch=22, hole=7, margin=14):
    m = margin; w, h = im.width + 2*m, im.height + 2*m
    c = Image.new("RGB", (w, h), (240, 238, 232)); c.paste(im, (m, m))
    mask = Image.new("L", (w, h), 255); d = ImageDraw.Draw(mask)
    for x in range(pitch//2, w, pitch):
        for y in (0, h-1): d.ellipse((x-hole, y-hole, x+hole, y+hole), fill=0)
    for y in range(pitch//2, h, pitch):
        for x in (0, w-1): d.ellipse((x-hole, y-hole, x+hole, y+hole), fill=0)
    c.putalpha(mask); return c

def big_stamp(w=840, h=1090):
    im = Image.new("RGB", (w, h), (176, 28, 36)); d = ImageDraw.Draw(im)   # red frame
    b = 70; d.rectangle((b, b, w-b, h-b), fill=(30, 110, 52))              # green centre
    d.rectangle((b+16, b+16, w-b-16, h-b-16), outline=(235, 225, 190), width=6)
    d.ellipse((w//2-230, h//2-300, w//2+230, h//2+160), fill=(200, 190, 150))  # portrait medallion
    d.ellipse((w//2-190, h//2-260, w//2+190, h//2+120), fill=(70, 70, 60))
    try: f = ImageFont.truetype("DejaVuSans-Bold.ttf", 120)
    except Exception: f = ImageFont.load_default()
    d.text((w//2-130, h//2+230), "10/-", fill=(240, 230, 200), font=f)
    d.text((w//2-260, 20), "LEEWARD ISLANDS", fill=(240, 230, 200), font=ImageFont.truetype("DejaVuSans-Bold.ttf", 44) if f else None)
    return im

bg = Image.new("RGB", (W, H), (22, 23, 25)); px = bg.load()
for _ in range(120000):
    x, y = random.randrange(W), random.randrange(H); v = random.randint(-7, 7); c = px[x, y]
    px[x, y] = tuple(max(0, min(255, k+v)) for k in c)
# stock-page ruled lines
d = ImageDraw.Draw(bg)
for y in (200, 1560): d.line((0, y, W, y), fill=(60, 62, 64), width=3)

def place(img, x, y, rot=0):
    s = img.convert("RGBA") if img.mode != "RGBA" else img
    s = s.rotate(rot, expand=True, resample=Image.BICUBIC)
    sh = Image.new("RGBA", s.size, (0,0,0,0)); sh.putalpha(s.getchannel("A").point(lambda a: a//2)); sh = sh.filter(ImageFilter.GaussianBlur(5))
    bg.paste(sh, (x+4, y+6), sh); bg.paste(s, (x, y), s)

# big stamp, centred, ~80% width; neighbours start ~12px away from its perforations
bs = perforate(big_stamp(), pitch=30, hole=10, margin=18)
bx, by = (W - bs.width)//2, 440
place(bs, bx, by)
gap = 14
def nb(i, w, h): return perforate(tiles[i % len(tiles)].resize((w, h), Image.LANCZOS))
# row above (cut off at left/right/top edges), directly above the big stamp
for i, (x, w) in enumerate([(-70, 330), (bx + 10, 330), (bx + 360, 330), (bx + 710, 330)]):
    place(nb(i, w, 250), x, by - gap - 282)
place(nb(5, 330, 250), -90, by - gap - 282 - 282)
place(nb(6, 330, 250), 300, by - gap - 282 - 282)
# row below (cut off at bottom/left/right)
y2 = by + bs.height + gap
for i, (x, w) in enumerate([(-100, 400), (bx + 330, 360), (bx + 720, 400)]):
    place(nb(i + 3, w, 330), x, y2)
place(nb(8, 400, 330), 60, y2 + 360)

# glassine strip across the top third: milky translucent band with specular glare and an edge
ov = Image.new("RGBA", (W, H), (0, 0, 0, 0)); od = ImageDraw.Draw(ov)
od.rectangle((0, 0, W, 700), fill=(210, 215, 220, 38))
for i in range(120):                       # soft vertical-ish glare gradient
    a = int(120 * (1 - abs(i-60)/60)); od.line((250+i*3, 0, 120+i*3, 690), fill=(255, 255, 255, a//3), width=3)
od.rectangle((0, 696, W, 706), fill=(235, 240, 245, 110))      # strip edge highlight
ov = ov.filter(ImageFilter.GaussianBlur(6))
bg = Image.alpha_composite(bg.convert("RGBA"), ov).convert("RGB")
bg.save(out, quality=90)
