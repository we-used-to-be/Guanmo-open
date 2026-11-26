"""Create visual checks from the original art and the exported RGBA PNGs."""
from argparse import ArgumentParser
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent
ORIGINAL = ROOT / "original.png"
LABELS = ("原版", "结构修复", "A · 克制", "B · 均衡", "C · 增强")
VARIANTS = ("original", "base", "A", "B", "C")
SIZES = (16, 32, 48, 64, 128, 256)
PAPER = "#f4f0eb"
TILE = "#e7dfd6"
INK = "#392d24"
SECONDARY = "#67574b"


def place(canvas, art, x, y):
    canvas.paste(art, (x, y), art)


def fonts(directory):
    return {
        "title": ImageFont.truetype(str(directory / "msyhbd.ttc"), 38),
        "label": ImageFont.truetype(str(directory / "msyhbd.ttc"), 22),
        "note": ImageFont.truetype(str(directory / "msyh.ttc"), 17),
    }


def comparison(icons, out, typefaces):
    canvas = Image.new("RGB", (1536, 852), PAPER)
    draw = ImageDraw.Draw(canvas)
    draw.text((38, 26), "观墨图标", font=typefaces["title"], fill=INK)
    draw.text((40, 83), "原版与新版 · 同尺寸对比", font=typefaces["note"], fill=SECONDARY)
    for col, (label, icon) in enumerate(zip(LABELS, icons)):
        x = 38 + 294 * col
        draw.rounded_rectangle((x, 125, x + 283, 432), radius=13, fill=TILE)
        place(canvas, icon.resize((267, 267), Image.Resampling.LANCZOS), x + 8, 146)
        draw.text((x + 141, 468), label, anchor="mm", font=typefaces["label"], fill=INK)

    draw.line((38, 506, 1497, 506), fill="#cdbfb1")
    for y, name, crop in (
        (524, "折角 · 局部放大", (665, 167, 838, 343)),
        (680, "书脊与书签 · 局部放大", (418, 655, 603, 833)),
    ):
        draw.text((40, y), name, font=typefaces["note"], fill=SECONDARY)
        for col, icon in enumerate(icons):
            center = 38 + 294 * col + 141
            # Coordinates are expressed on the editable 1024 pt canvas.
            box = tuple(round(v * icon.width / 1024) for v in crop)
            detail = icon.crop(box)
            detail.thumbnail((123, 116), Image.Resampling.LANCZOS)
            place(canvas, detail, center - detail.width // 2, y + 29)
    canvas.save(out / "comparison.png", optimize=True)


def size_preview(icons, out, typefaces):
    canvas = Image.new("RGB", (1496, 865), PAPER)
    draw = ImageDraw.Draw(canvas)
    draw.text((36, 25), "实际尺寸预览", font=typefaces["title"], fill=INK)
    draw.text((38, 82), "原图像素显示 · 以 100% 缩放查看", font=typefaces["note"], fill=SECONDARY)
    for col, label in enumerate(LABELS):
        center = 228 + 272 * col
        draw.text((center, 132), label, anchor="mm", font=typefaces["label"], fill=INK)
    y = 155
    for size in SIZES:
        row_height = size + 24
        draw.rectangle((30, y, 1464, y + row_height - 3), fill=TILE)
        draw.text((42, y + row_height // 2), f"{size} px", anchor="lm", font=typefaces["note"], fill=INK)
        for col, (variant, icon) in enumerate(zip(VARIANTS, icons)):
            center = 228 + 272 * col
            thumbnail = icon.resize((size, size), Image.Resampling.LANCZOS)
            place(canvas, thumbnail, center - size // 2, y + (row_height - size) // 2)
            path = out / "sizes" / variant / f"{size}.png"
            path.parent.mkdir(parents=True, exist_ok=True)
            thumbnail.save(path, optimize=True)
        y += row_height
    canvas.save(out / "sizes.png", optimize=True)


if __name__ == "__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--png", type=Path, default=ROOT / "png")
    parser.add_argument("--out", type=Path, default=ROOT / "previews")
    parser.add_argument("--size", type=int, default=2048)
    parser.add_argument("--fonts", type=Path, default=Path("C:/Windows/Fonts"))
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    typefaces = fonts(args.fonts)
    sources = [ORIGINAL, *(args.png / f"guanmo-{variant}-{args.size}.png" for variant in VARIANTS[1:])]
    icons = [Image.open(source).convert("RGBA") for source in sources]
    comparison(icons, args.out, typefaces)
    size_preview(icons, args.out, typefaces)
