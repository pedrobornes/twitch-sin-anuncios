#!/usr/bin/env python3
"""PNG icons for the extension. No third-party libraries."""
import os
import struct
import zlib

ROOT = os.path.join(os.path.dirname(__file__), '..', 'twitch-sin-anuncios', 'icons')


def chunk(tag, data):
    return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)


def write_png(path, size, pixels):
    raw = b''
    for y in range(size):
        raw += b'\x00'
        for x in range(size):
            raw += bytes(pixels[y][x])
    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    with open(path, 'wb') as fh:
        fh.write(png)


def lerp(a, b, t):
    return int(a + (b - a) * t)


def draw(size):
    pixels = []
    radius = size * 0.22
    for y in range(size):
        row = []
        for x in range(size):
            # rounded square
            cx = min(x, size - 1 - x)
            cy = min(y, size - 1 - y)
            inside = True
            if cx < radius and cy < radius:
                dx = radius - cx
                dy = radius - cy
                inside = (dx * dx + dy * dy) <= radius * radius
            if not inside:
                row.append((0, 0, 0, 0))
                continue
            t = y / max(size - 1, 1)
            r = lerp(145, 90, t)
            g = lerp(70, 40, t)
            b = lerp(255, 180, t)
            # play triangle
            nx = x / size
            ny = y / size
            in_triangle = nx > 0.34 and nx < 0.72 and ny > 0.28 and ny < 0.72 and (nx - 0.34) < (0.38 - abs(ny - 0.50) * 0.85)
            if in_triangle:
                r, g, b = 255, 255, 255
            # slash
            dist = abs((nx - 0.18) - (ny - 0.18) * 0.15 - (ny * 0.78))
            # diagonal from top-right to bottom-left
            slash = abs((nx + ny) - 1.02) < (0.07 if size >= 48 else 0.11)
            if slash and 0.12 < nx < 0.88 and 0.12 < ny < 0.88:
                r, g, b = 255, 77, 77
            row.append((r, g, b, 255))
        pixels.append(row)
    return pixels


def main():
    os.makedirs(ROOT, exist_ok=True)
    for size in (16, 48, 128):
        write_png(os.path.join(ROOT, f'icon{size}.png'), size, draw(size))
        print('wrote', size)


if __name__ == '__main__':
    main()
