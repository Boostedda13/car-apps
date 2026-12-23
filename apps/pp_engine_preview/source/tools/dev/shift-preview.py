"""Build the standalone Shift Encouragement demo from the stationary, zero-RPM Simulate fixture."""

import argparse
import base64
import io
import json
import os
from pathlib import Path
from string import Template
import subprocess
from tempfile import TemporaryDirectory

from PIL import Image, ImageChops


SOURCE = Path(__file__).resolve().parents[2]
FRAME_MS = 500


def image_uri(image):
    encoded = io.BytesIO()
    image.save(encoded, format="WEBP", lossless=True, method=4)
    return "data:image/webp;base64," + base64.b64encode(encoded.getvalue()).decode("ascii")


def load_image(path, mode):
    with Image.open(path) as image:
        return image.convert(mode)


def write_html(output, dashboard, frames, order):
    # Embed the dashboard once. Crop the pictures to the actual changed region.
    rgb_frames = [frame.convert("RGB") for frame in frames]
    boxes = [ImageChops.difference(dashboard, frame).getbbox() for frame in rgb_frames]
    if any(box is None for box in boxes):
        raise ValueError("A playback frame contains no visible artwork")
    left = min(box[0] for box in boxes)
    top = min(box[1] for box in boxes)
    right = max(box[2] for box in boxes)
    bottom = max(box[3] for box in boxes)
    area = (left, top, right, bottom)
    template = Template(Path(__file__).with_suffix(".html").read_text(encoding="utf-8"))
    html = template.substitute(
        dashboard=image_uri(dashboard),
        pictures=json.dumps([image_uri(frame.crop(area)) for frame in rgb_frames]),
        left=100 * left / dashboard.width,
        top=100 * top / dashboard.height,
        width=100 * (right - left) / dashboard.width,
        height=100 * (bottom - top) / dashboard.height,
        order=json.dumps(order),
        duration=FRAME_MS,
    )
    output.write_text(html, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="directory for the HTML and animated WebP")
    out = parser.parse_args().out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=out) as work:
        work = Path(work)
        subprocess.run(
            ["node", "--test", "tests/shift-point-preview.cjs"],
            cwd=SOURCE,
            env={**os.environ, "PP_SHIFT_PREVIEW_DIR": str(work)},
            check=True,
        )
        dashboard = load_image(work / "engine-simulate-parked-mhd.png", "RGB")
        frame_files = sorted(work.glob("engine-simulate-frame-*-mhd.png"),
                             key=lambda file: int(file.name.split("-")[3]))
        frames = [load_image(file, "RGBA") for file in frame_files]
        order = [*range(len(frames)), *range(len(frames) - 2, 0, -1)]
        html = work / "shift-encouragement.html"
        webp = work / "shift-encouragement-loop.webp"
        write_html(html, dashboard, frames, order)
        frames[order[0]].save(
            webp, format="WEBP", save_all=True, append_images=[frames[i] for i in order[1:]],
            duration=FRAME_MS, loop=0, lossless=True, quality=65, method=3, kmin=16, kmax=24,
        )
        for artifact in (html, webp):
            print(artifact.replace(out / artifact.name))


if __name__ == "__main__":
    main()
