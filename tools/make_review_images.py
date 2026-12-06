"""Test assets for review mode. Usage: python3 tools/make_review_images.py
 - test-images/hires-sardinia-3072.jpg : album-real-sardinia.jpg upscaled 3x (3072x1956) = stand-in for a full-res ImageCapture still
 - test-images/exif-orientation6.jpg   : 600x400 stored pixels, EXIF Orientation=6 (display 400x600); the stored top-left is RED
                                         so the displayed top-RIGHT must be red when orientation is honoured."""
from PIL import Image, ImageDraw
im = Image.open("test-images/album-real-sardinia.jpg").convert("RGB")
im.resize((im.width * 3, im.height * 3), Image.LANCZOS).save("test-images/hires-sardinia-3072.jpg", quality=80)
t = Image.new("RGB", (600, 400), (30, 90, 200)); d = ImageDraw.Draw(t)
d.rectangle((0, 0, 120, 120), fill=(255, 0, 0))
exif = Image.Exif(); exif[0x0112] = 6
t.save("test-images/exif-orientation6.jpg", quality=92, exif=exif)
