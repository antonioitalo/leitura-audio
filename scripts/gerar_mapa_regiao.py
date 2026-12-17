"""Gera mapas cartograficos reais sem rotulos (100% offline em WebP) com projecao Web Mercator exata.

Uso:
  python scripts/gerar_mapa_regiao.py --id levante --lat-min 30.5 --lat-max 37.5 --lon-min 29.0 --lon-max 40.5 --zoom 6
"""

from __future__ import annotations

import argparse
import io
import json
import math
import pathlib
import sys
import urllib.request
from PIL import Image, ImageEnhance

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
MAPS_DIR = ROOT / "assets" / "visuals" / "maps"
UA = "LeituraPersonalReader/1.0 (https://github.com/antonioitalo/leitura-audio)"

STYLES = {
    "relief": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Physical_Map/MapServer/tile/{z}/{y}/{x}",
    "shaded": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Shaded_Relief/MapServer/tile/{z}/{y}/{x}",
    "satellite": "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    "ocean": "https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/{z}/{y}/{x}",
}


def latlon_to_tile_float(lat: float, lon: float, zoom: int) -> tuple[float, float]:
    n = 2 ** zoom
    x = (lon + 180.0) / 360.0 * n
    lat_rad = math.radians(lat)
    y = (1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n
    return x, y


def generate_region_map(
    map_id: str,
    lat_min: float,
    lat_max: float,
    lon_min: float,
    lon_max: float,
    zoom: int = 6,
    style: str = "dark",
    out_width: int = 840,
) -> dict:
    x_min_f, y_min_f = latlon_to_tile_float(lat_max, lon_min, zoom)
    x_max_f, y_max_f = latlon_to_tile_float(lat_min, lon_max, zoom)

    tx0, tx1 = int(math.floor(x_min_f)), int(math.floor(x_max_f))
    ty0, ty1 = int(math.floor(y_min_f)), int(math.floor(y_max_f))

    url_tpl = STYLES[style]
    tile_size = 512 if "@2x" in url_tpl else 256
    cols = tx1 - tx0 + 1
    rows = ty1 - ty0 + 1
    canvas = Image.new("RGB", (cols * tile_size, rows * tile_size), (14, 18, 16))

    for tx in range(tx0, tx1 + 1):
        for ty in range(ty0, ty1 + 1):
            url = url_tpl.format(z=zoom, x=tx, y=ty)
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=20) as resp:
                tile = Image.open(io.BytesIO(resp.read())).convert("RGB")
            if tile.size != (tile_size, tile_size):
                tile = tile.resize((tile_size, tile_size), Image.Resampling.LANCZOS)
            canvas.paste(tile, ((tx - tx0) * tile_size, (ty - ty0) * tile_size))

    # Crop precisely to requested lat/lon bounding box
    left = int(round((x_min_f - tx0) * tile_size))
    top = int(round((y_min_f - ty0) * tile_size))
    right = int(round((x_max_f - tx0) * tile_size))
    bottom = int(round((y_max_f - ty0) * tile_size))
    cropped = canvas.crop((left, top, right, bottom))

    # Subtle contrast lift on dark tiles so coastlines & borders read sharply on AMOLED
    if style == "dark":
        cropped = ImageEnhance.Contrast(cropped).enhance(1.32)
        cropped = ImageEnhance.Brightness(cropped).enhance(1.18)

    if cropped.width > out_width:
        ratio = out_width / cropped.width
        cropped = cropped.resize((out_width, int(round(cropped.height * ratio))), Image.Resampling.LANCZOS)

    MAPS_DIR.mkdir(parents=True, exist_ok=True)
    out_file = MAPS_DIR / f"{map_id}.webp"
    cropped.save(out_file, format="WEBP", quality=88, method=6)

    meta = {
        "id": map_id,
        "src": f"./assets/visuals/maps/{map_id}.webp",
        "width": cropped.width,
        "height": cropped.height,
        "zoom": zoom,
        "style": style,
        "bounds": {
            "xMin": round(x_min_f, 6),
            "xMax": round(x_max_f, 6),
            "yMin": round(y_min_f, 6),
            "yMax": round(y_max_f, 6),
        },
        "credit": "Esri / Natural Earth (sem rótulos)",
    }
    print(f"OK {out_file} ({cropped.width}x{cropped.height}, {out_file.stat().st_size // 1024} KB)")
    return meta


def main() -> int:
    parser = argparse.ArgumentParser(description="Gera mapa regional sem rotulos em WebP com projecao Web Mercator.")
    parser.add_argument("--id", required=True)
    parser.add_argument("--lat-min", type=float, required=True)
    parser.add_argument("--lat-max", type=float, required=True)
    parser.add_argument("--lon-min", type=float, required=True)
    parser.add_argument("--lon-max", type=float, required=True)
    parser.add_argument("--zoom", type=int, default=6)
    parser.add_argument("--style", choices=list(STYLES.keys()), default="relief")
    args = parser.parse_args()

    meta = generate_region_map(args.id, args.lat_min, args.lat_max, args.lon_min, args.lon_max, args.zoom, args.style)
    print(json.dumps(meta, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
