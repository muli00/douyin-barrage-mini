"""Rebuild desktop and tray icons using only the Python standard library."""
import math
import struct
import zlib
from pathlib import Path


ASSETS = Path(__file__).resolve().parents[1] / "desktop" / "assets"


def rounded_box(x, y, left, top, right, bottom, radius):
    dx = max(left + radius - x, x - right + radius, 0)
    dy = max(top + radius - y, y - bottom + radius, 0)
    return math.hypot(dx, dy) <= radius


def marks(x, y):
    for center, height in ((0.29, 0.20), (0.43, 0.38), (0.57, 0.51), (0.71, 0.27)):
        if rounded_box(x, y, center - 0.045, 0.5 - height / 2,
                       center + 0.045, 0.5 + height / 2, 0.045):
            return True
    return False


def pixel(x, y, style):
    if style == "template":
        return (0, 0, 0, 255 if marks(x, y) else 0)
    if not rounded_box(x, y, 0.05, 0.05, 0.95, 0.95, 0.22):
        return (0, 0, 0, 0)
    if marks(x, y):
        return (235, 248, 255, 255)
    if style == "tray":
        return (40, 65, 127, 255)
    return (int(28 + 48 * x), int(41 + 46 * x), int(87 + 99 * (1 - y)), 255)


def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))


def png(size, style="app"):
    rows = bytearray()
    samples = (0.25, 0.75) if size <= 64 else (0.5,)
    for y in range(size):
        rows.append(0)
        for x in range(size):
            points = [pixel((x + dx) / size, (y + dy) / size, style) for dx in samples for dy in samples]
            alpha = sum(point[3] for point in points)
            rows.extend(round(sum(point[channel] * point[3] for point in points) / alpha) if alpha else 0
                        for channel in range(3))
            rows.append(round(alpha / len(points)))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(bytes(rows), 9))
        + chunk(b"IEND", b"")
    )


def main():
    ASSETS.mkdir(parents=True, exist_ok=True)
    app = png(512)
    (ASSETS / "icon.png").write_bytes(app)

    ico_data = [png(size) for size in (16, 32, 48, 64, 128, 256)]
    offset = 6 + 16 * len(ico_data)
    ico_index = bytearray()
    for size, data in zip((16, 32, 48, 64, 128, 256), ico_data):
        ico_index.extend(struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(data), offset))
        offset += len(data)
    (ASSETS / "icon.ico").write_bytes(
        struct.pack("<HHH", 0, 1, len(ico_data)) + ico_index + b"".join(ico_data)
    )

    icns_blobs = [(b"icp4", ico_data[0]), (b"icp5", ico_data[1]), (b"icp6", ico_data[3]),
                  (b"ic07", ico_data[4]), (b"ic08", ico_data[5]), (b"ic09", app)]
    icns = b"".join(tag + struct.pack(">I", len(blob) + 8) + blob for tag, blob in icns_blobs)
    (ASSETS / "icon.icns").write_bytes(b"icns" + struct.pack(">I", len(icns) + 8) + icns)
    (ASSETS / "tray.png").write_bytes(png(16, "tray"))
    (ASSETS / "tray@2x.png").write_bytes(png(32, "tray"))
    (ASSETS / "trayTemplate.png").write_bytes(png(16, "template"))
    (ASSETS / "trayTemplate@2x.png").write_bytes(png(32, "template"))


if __name__ == "__main__":
    main()
