"""Baixa e otimiza imagens de dominio publico / Creative Commons da Wikipedia e Wikimedia Commons.

Uso:
  python scripts/baixar_visual_wikipedia.py --article "Mount_Lebanon" --lang en --out "assets/visuals/cisne-negro/monte-libano.webp"
  python scripts/baixar_visual_wikipedia.py --url "https://..." --out "assets/visuals/cisne-negro/flaneur.webp"
"""

from __future__ import annotations

import argparse
import io
import json
import pathlib
import sys
import urllib.parse
import urllib.request
from PIL import Image, ImageOps

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

UA = "LeituraPersonalReader/1.0 (https://github.com/antonioitalo/leitura-audio)"


def fetch_bytes(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()


def resolve_wikipedia_image(article: str, lang: str = "en", target_width: int = 960) -> tuple[str, str]:
    api = f"https://{lang}.wikipedia.org/api/rest_v1/page/summary/{urllib.parse.quote(article)}"
    data = json.loads(fetch_bytes(api).decode("utf-8"))
    orig = (data.get("originalimage") or {}).get("source", "")
    thumb = (data.get("thumbnail") or {}).get("source", "")
    # Wikimedia accepts standard widths (330, 500, 960, 1280); always request 960px then resize locally
    if thumb and "/330px-" in thumb:
        src = thumb.replace("/330px-", "/960px-")
    else:
        src = orig or thumb
    if not src:
        raise RuntimeError(f"Nenhuma imagem encontrada para {lang}:{article}")
    credit = f"Wikimedia Commons · {data.get('title', article)}"
    return src, credit


def save_optimized_webp(raw: bytes, out_path: pathlib.Path, max_width: int = 880, aspect: tuple[int, int] | None = None) -> tuple[int, int, int]:
    img = Image.open(io.BytesIO(raw))
    img = ImageOps.exif_transpose(img)
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    if img.mode == "RGBA":
        bg = Image.new("RGB", img.size, (242, 240, 232))
        bg.paste(img, mask=img.split()[-1])
        img = bg

    if aspect:
        w, h = aspect
        img = ImageOps.fit(img, (w, h), method=Image.Resampling.LANCZOS, centering=(0.5, 0.22))
    elif img.width > max_width:
        ratio = max_width / img.width
        img = img.resize((max_width, int(img.height * ratio)), Image.Resampling.LANCZOS)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format="WEBP", quality=84, method=6)
    return img.width, img.height, out_path.stat().st_size


def main() -> int:
    parser = argparse.ArgumentParser(description="Baixa imagem editorial da Wikipedia/Wikimedia em WebP otimizado.")
    parser.add_argument("--article", help="Slug do artigo da Wikipedia (ex: Mount_Lebanon)")
    parser.add_argument("--lang", default="en", help="Idioma da Wikipedia (en, pt, fr)")
    parser.add_argument("--url", help="URL direta da imagem na Wikimedia")
    parser.add_argument("--out", required=True, help="Caminho de saida .webp")
    parser.add_argument("--max-width", type=int, default=880)
    args = parser.parse_args()

    if args.url:
        src = args.url
        credit = "Wikimedia Commons"
    elif args.article:
        src, credit = resolve_wikipedia_image(args.article, args.lang, target_width=args.max_width)
    else:
        raise SystemExit("Informe --article ou --url.")

    raw = fetch_bytes(src)
    w, h, size = save_optimized_webp(raw, pathlib.Path(args.out), max_width=args.max_width)
    print(f"OK {args.out} ({w}x{h}, {size // 1024} KB) | {credit}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
