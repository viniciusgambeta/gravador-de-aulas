# Draws Honk!'s icon (a record button inside a viewfinder, on red) and writes
#   build/icon.png      1024 px: the window and the page (Windows)
#   build/icon.ico      the sizes Windows uses: installer, shortcuts, taskbar
#   build/icon-mac.png  1024 px with the margin and the rounder corners macOS icons have
#
#   python scripts/make-icon.py
#
# Drawn four times larger and reduced, so every edge comes out smooth.
import os
from PIL import Image, ImageDraw

SIZE = 1024
SS = 4  # supersampling
N = SIZE * SS
U = N / 240  # the drawing is laid out on a 240 x 240 grid

TOP = (254, 67, 65)
BOTTOM = (221, 4, 3)
INNER = (223, 27, 26)  # the darker red between the ring and the dot
WHITE = (255, 255, 255)


def px(v):
    return round(v * U)


def gradient():
    col = Image.new('RGB', (1, N))
    for y in range(N):
        k = y / (N - 1)
        col.putpixel((0, y), tuple(round(a + (b - a) * k) for a, b in zip(TOP, BOTTOM)))
    return col.resize((N, N))


def circle(draw, r, fill):
    draw.ellipse((px(120 - r), px(120 - r), px(120 + r), px(120 + r)), fill=fill)


def bracket():
    # the top-left corner of the viewfinder; the other three are its mirror images
    m = Image.new('L', (N, N), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle((px(33), px(33), px(64), px(64)), radius=px(7), fill=255, corners=(True, False, False, False))
    d.rectangle((px(40), px(40), px(65), px(65)), fill=0)
    return m


def render(radius):
    # the icon at full size, its corners rounded by `radius` (grid units)
    img = gradient().convert('RGBA')
    d = ImageDraw.Draw(img)
    circle(d, 64, WHITE)
    circle(d, 51, INNER)
    circle(d, 32, WHITE)
    tl = bracket()
    white = Image.new('RGBA', (N, N), WHITE + (255,))
    for m in (tl, tl.transpose(Image.FLIP_LEFT_RIGHT), tl.transpose(Image.FLIP_TOP_BOTTOM), tl.transpose(Image.ROTATE_180)):
        img.paste(white, (0, 0), m)
    shape = Image.new('L', (N, N), 0)
    ImageDraw.Draw(shape).rounded_rectangle((0, 0, N - 1, N - 1), radius=px(radius), fill=255)
    img.putalpha(shape)
    return img


def main():
    build = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'build')
    out = render(44).resize((SIZE, SIZE), Image.LANCZOS)
    out.save(os.path.join(build, 'icon.png'))
    out.save(os.path.join(build, 'icon.ico'), sizes=[(s, s) for s in (16, 20, 24, 32, 40, 48, 64, 128, 256)])
    # macOS: the shape takes 824 of the 1024 px, corners a little rounder
    body = render(54).resize((824, 824), Image.LANCZOS)
    mac = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    mac.paste(body, (100, 100), body)
    mac.save(os.path.join(build, 'icon-mac.png'))
    print('icons written:', out.size, 'and the macOS one')


if __name__ == '__main__':
    main()
