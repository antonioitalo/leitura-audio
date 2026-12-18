"""Extrai o texto completo de um livro (EPUB, PDF ou TXT/MD) em JSONs editoriais por capitulo.

Preserva italicos/negritos (spans), notas de rodape interativas vinculadas por ID (footnotes + fnRefs),
sinopse de abertura (synopsis) e listas estruturadas (list-item).

Uso:
  python scripts/extrair_texto_livro.py --book cisne-negro --source "C:\\caminho\\livro.epub"
  python scripts/extrair_texto_livro.py --book cisne-negro --source "C:\\caminho\\livro.pdf" --dry-run
"""

from __future__ import annotations

import argparse
import html
import json
import pathlib
import posixpath
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from html.parser import HTMLParser
from typing import Any

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIBRARY_PATH = ROOT / "data" / "library.json"
DEFAULT_WPM = 220

SUPERSCRIPT_MAP = str.maketrans("0123456789+-()", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁽⁾")


def normalize_key(text: str) -> str:
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = text.lower()
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def clean_inline_text(text: str) -> str:
    if not text:
        return ""
    text = html.unescape(text)
    text = text.replace("\u00ad", "").replace("\ufeff", "").replace("\u200b", "").replace("\u00a0", " ")
    text = re.sub(r"([A-Za-zÀ-ÿ])-\s*\n\s*([a-zà-ÿ])", r"\1\2", text)
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"\s+([,.;:!?])", r"\1", text)
    text = re.sub(r"^(\*+|[a-z]\.)\s+", r"\1 ", text)
    return text.strip()


def format_heading_case(text: str, toc_label: str | None = None) -> str:
    cleaned = clean_inline_text(text)
    if toc_label:
        toc_clean = clean_inline_text(toc_label)
        if toc_clean and normalize_key(toc_clean) == normalize_key(cleaned):
            cleaned = toc_clean
    if cleaned.isupper() and len(cleaned) > 4:
        m = re.match(r"^(FIGURA|TABELA)\s+(\d+)(?:\s*:\s*(.+))?$", cleaned)
        if m:
            kind = m.group(1).capitalize()
            num = m.group(2)
            rest = m.group(3)
            cleaned = f"{kind} {num}: {rest[0].upper() + rest[1:].lower()}" if rest else f"{kind} {num}"
    # Corrige unidades coladas em numeros (ex: "4kg depois" -> "4 kg depois")
    cleaned = re.sub(r"\b(\d+)(kg|km|cm|mm|mg|ml)\b", r"\1 \2", cleaned, flags=re.IGNORECASE)
    return cleaned


def is_decorative_divider(text: str) -> bool:
    compact = re.sub(r"\s+", "", text)
    if not compact:
        return True
    return bool(re.fullmatch(r"[_\-\*•·—–=.~]+", compact))


def count_words(blocks: list[dict[str, Any]]) -> int:
    total = 0
    for block in blocks:
        if block.get("type") == "synopsis":
            continue
        if block.get("type") == "table":
            parts = [block.get("caption", ""), block.get("note", "")]
            parts.extend(block.get("headers") or [])
            for row in (block.get("rows") or []):
                parts.extend(row)
            tokens = re.findall(r"[A-Za-zÀ-ÿ0-9]+(?:['’-][A-Za-zÀ-ÿ0-9]+)*", " ".join(parts))
            total += len(tokens)
            continue
        tokens = re.findall(r"[A-Za-zÀ-ÿ0-9]+(?:['’-][A-Za-zÀ-ÿ0-9]+)*", block.get("text", ""))
        total += len(tokens)
    return total


def estimate_reading_minutes(word_count: int, wpm: int = DEFAULT_WPM) -> int:
    if word_count <= 0:
        return 1
    return max(1, round(word_count / wpm))


def build_clean_rich_text(segments: list[tuple[Any, ...]]) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]]]:
    """Monta texto plano normalizado preservando offsets exatos de spans (italic/bold) e fnRefs."""
    chars: list[str] = []
    char_marks: list[str] = []  # "", "italic", "bold", "bold-italic"
    fn_positions: list[tuple[int, str, str]] = []  # (char_index, fn_id, raw_marker)

    def push_text(raw: str, mark: str) -> None:
        raw = html.unescape(raw)
        raw = raw.replace("\u00ad", "").replace("\ufeff", "").replace("\u200b", "").replace("\u00a0", " ")
        for ch in raw:
            if ch in ("\r", "\n", "\t"):
                ch = " "
            if ch == " ":
                if not chars or chars[-1] == " ":
                    continue
                chars.append(" ")
                char_marks.append("")
            else:
                if ch in ",.;:!?" and chars and chars[-1] == " ":
                    chars.pop()
                    char_marks.pop()
                chars.append(ch)
                char_marks.append(mark)

    for seg in segments:
        kind = seg[0]
        if kind == "text":
            _, raw, marks = seg
            if "bold" in marks and "italic" in marks:
                mark = "bold-italic"
            elif "italic" in marks:
                mark = "italic"
            elif "bold" in marks:
                mark = "bold"
            else:
                mark = ""
            push_text(raw, mark)
        elif kind == "fn":
            _, fn_id, raw_marker = seg
            pos = len(chars)
            while pos > 0 and chars[pos - 1] == " ":
                pos -= 1
            fn_positions.append((pos, fn_id, raw_marker))

    # Remove espacos no fim
    while chars and chars[-1] == " ":
        chars.pop()
        char_marks.pop()

    text = "".join(chars)
    text_len = len(text)

    # Constroi spans continuos
    spans: list[dict[str, Any]] = []
    i = 0
    while i < text_len:
        m = char_marks[i]
        if not m:
            i += 1
            continue
        start = i
        while i < text_len and (char_marks[i] == m or (chars[i] == " " and i + 1 < text_len and char_marks[i + 1] == m)):
            i += 1
        end = i
        while end > start and chars[end - 1] == " ":
            end -= 1
        if end > start:
            spans.append({"start": start, "end": end, "mark": m})

    fn_refs = [
        {"offset": min(pos, text_len), "id": fn_id, "marker": raw_marker}
        for pos, fn_id, raw_marker in fn_positions
    ]
    return text, spans, fn_refs


class EpubChapterHTMLParser(HTMLParser):
    """Converte um XHTML de capitulo (ou notas) EPUB em blocos editoriais estruturados."""

    HEADING_CLASSES = {
        "sub", "sub1", "sub2", "sub-2-sem-esps",
        "figura-titulo", "figura-titulo1", "tabela-titulo", "rodape-titulo",
    }
    SKIP_CLASSES = {
        "titulo", "titulo1", "titulo2", "titulo3", "suma-titulo",
        "parte", "parte1", "texto-1-fio", "imagem", "imagem1", "imagem2",
    }
    SYNOPSIS_CLASSES = {"texto"}
    LIST_CLASSES = {"miolo-letras", "miolo-letras-1-ent", "miolo-letras-1-esp-acima"}
    QUOTE_CLASSES = {
        "miolo-citacao", "miolo-citacao-2-esps", "miolo-citacao-2-ent-esp-abaixo",
        "miolo-assinat", "legenda", "legenda1", "legenda2", "legenda-tab",
    }
    ITALIC_CLASSES = {"miolo-italico", "rodape-italico", "legenda-1-italico-dif"}
    BOLD_CLASSES = {"gloss-texto-bold", "legenda-1-bold", "miolo-negrito"}
    BOLD_ITALIC_CLASSES = {"miolo-bold-italico"}
    SUPERSCRIPT_CLASSES = {"miolo-superescrito", "rodape-superescrito", "notas-texto-sobrescrito"}

    def __init__(self, file_href: str, toc_by_anchor: dict[str, str], is_footnotes: bool = False) -> None:
        super().__init__(convert_charrefs=True)
        self.file_href = file_href
        self.toc_by_anchor = toc_by_anchor
        self.is_footnotes = is_footnotes

        self.blocks: list[dict[str, Any]] = []
        self.footnotes: list[dict[str, Any]] = []

        self._in_body = False
        self._skip_depth = 0
        self._block_tag: str | None = None
        self._block_class: str = ""
        self._block_anchor_id: str | None = None
        self._segments: list[tuple[Any, ...]] = []
        self._mark_stack: list[tuple[str, set[str]]] = []
        self._sup_depth = 0
        self._in_blockquote = False

        # Captura de links de nota de rodape no corpo
        self._fn_link_id: str | None = None
        self._fn_link_buf: list[str] = []

        # Estado de tabela
        self._in_table = False
        self._table_rows: list[list[str]] = []
        self._current_row: list[str] | None = None
        self._in_cell = False
        self._cell_parts: list[str] = []

    def _get_attr(self, attrs: list[tuple[str, str | None]], name: str) -> str:
        for k, v in attrs:
            if k.lower() == name:
                return v or ""
        return ""

    def _active_marks(self) -> set[str]:
        out: set[str] = set()
        for _, m in self._mark_stack:
            out.update(m)
        return out

    def _is_footnote_href(self, href: str, epub_type: str) -> str | None:
        if not href:
            return None
        if "noteref" in epub_type.lower():
            _, _, frag = href.partition("#")
            return frag or href
        _, _, frag = href.partition("#")
        if frag and re.match(r"^(ast|nota|fn|note|endnote)\d*[a-z]?$", frag, flags=re.IGNORECASE):
            return frag
        return None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t == "body":
            self._in_body = True
            return
        if not self._in_body:
            return
        if t in ("script", "style", "svg", "head"):
            self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return

        cls = self._get_attr(attrs, "class").strip()
        cls_set = set(cls.split())
        el_id = self._get_attr(attrs, "id").strip()
        href = self._get_attr(attrs, "href").strip()
        epub_type = self._get_attr(attrs, "epub:type").strip()

        if t == "blockquote":
            self._in_blockquote = True
            return

        if t == "table":
            self._in_table = True
            self._table_rows = []
            return
        if self._in_table:
            if t == "tr":
                self._current_row = []
                return
            if t in ("td", "th"):
                self._in_cell = True
                self._cell_parts = []
                return
            if t == "br" and self._in_cell:
                self._cell_parts.append(" ")
                return
            if t == "sup" or (t == "span" and bool(cls_set & self.SUPERSCRIPT_CLASSES)):
                self._sup_depth += 1
            return

        if t in ("p", "h1", "h2", "h3", "h4", "h5", "h6", "li"):
            self._block_tag = t
            self._block_class = cls
            self._block_anchor_id = el_id or None
            self._segments = []
            self._mark_stack = []
            self._fn_link_id = None
            self._fn_link_buf = []
            return

        if self._block_tag is not None:
            if t == "a":
                if el_id and not self._block_anchor_id:
                    self._block_anchor_id = el_id
                if not self.is_footnotes:
                    fn_target = self._is_footnote_href(href, epub_type)
                    if fn_target:
                        self._fn_link_id = fn_target
                        self._fn_link_buf = []
                        return
            elif t == "br":
                self._segments.append(("text", " ", set()))
            elif t == "sup" or (t == "span" and bool(cls_set & self.SUPERSCRIPT_CLASSES)):
                self._sup_depth += 1

            marks: set[str] = set()
            if t in ("i", "em") or bool(cls_set & self.ITALIC_CLASSES):
                marks.add("italic")
            if t in ("b", "strong") or bool(cls_set & self.BOLD_CLASSES):
                marks.add("bold")
            if cls_set & self.BOLD_ITALIC_CLASSES:
                marks.update({"bold", "italic"})
            if marks:
                self._mark_stack.append((t, marks))

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "body":
            self._in_body = False
            return
        if not self._in_body:
            return
        if t in ("script", "style", "svg", "head"):
            if self._skip_depth > 0:
                self._skip_depth -= 1
            return
        if self._skip_depth > 0:
            return

        if t == "blockquote":
            self._in_blockquote = False
            return

        if self._in_table:
            if t in ("sup", "span") and self._sup_depth > 0:
                self._sup_depth -= 1
            elif t in ("td", "th") and self._in_cell:
                cell_text = clean_inline_text("".join(self._cell_parts))
                if self._current_row is not None:
                    self._current_row.append(cell_text)
                self._in_cell = False
                self._cell_parts = []
            elif t == "tr" and self._current_row is not None:
                if any(c for c in self._current_row):
                    self._table_rows.append(self._current_row)
                self._current_row = None
            elif t == "table":
                self._flush_table()
                self._in_table = False
            return

        if self._block_tag is not None:
            if t == "a" and self._fn_link_id is not None:
                raw_marker = clean_inline_text("".join(self._fn_link_buf))
                # Apenas trata como ref se o texto do link for um marcador curto (*..****** ou numero)
                if raw_marker and len(raw_marker) <= 10:
                    self._segments.append(("fn", self._fn_link_id, raw_marker))
                elif raw_marker:
                    self._segments.append(("text", raw_marker, self._active_marks()))
                self._fn_link_id = None
                self._fn_link_buf = []
                return

            if t in ("sup", "span") and self._sup_depth > 0:
                self._sup_depth -= 1

            for idx in range(len(self._mark_stack) - 1, -1, -1):
                if self._mark_stack[idx][0] == t:
                    self._mark_stack.pop(idx)
                    break

            if t == self._block_tag:
                self._flush_block()
                self._block_tag = None
                self._block_class = ""
                self._block_anchor_id = None
                self._segments = []
                self._mark_stack = []

    def handle_data(self, data: str) -> None:
        if not self._in_body or self._skip_depth > 0:
            return
        if self._fn_link_id is not None:
            self._fn_link_buf.append(data)
            return
        if self._sup_depth > 0 and not self.is_footnotes:
            stripped = data.strip()
            if stripped and re.fullmatch(r"[0-9]+", stripped):
                data = stripped.translate(SUPERSCRIPT_MAP)
        if self._in_table and self._in_cell:
            self._cell_parts.append(data)
        elif self._block_tag is not None:
            self._segments.append(("text", data, self._active_marks()))

    def _flush_table(self) -> None:
        if not self._table_rows:
            return
        cleaned_rows: list[list[str]] = []
        for row in self._table_rows:
            cells = [clean_inline_text(c) for c in row]
            if any(cells):
                cleaned_rows.append(cells)
        if not cleaned_rows:
            return
        caption = ""
        if self.blocks and self.blocks[-1].get("type") == "heading":
            prev_text = self.blocks[-1].get("text", "")
            if re.match(r"^(Tabela|Quadro|Table)\b", prev_text, flags=re.IGNORECASE):
                caption = prev_text
                self.blocks.pop()
        col_count = max(len(r) for r in cleaned_rows)
        norm_rows = [r + [""] * (col_count - len(r)) for r in cleaned_rows]
        headers = norm_rows[0] if len(norm_rows) > 1 else []
        rows = norm_rows[1:] if len(norm_rows) > 1 else norm_rows
        block: dict[str, Any] = {"type": "table", "headers": headers, "rows": rows}
        if caption:
            block["caption"] = caption
        self.blocks.append(block)

    def _flush_footnote_block(self, classes: set[str]) -> None:
        if "rodape-titulo" in classes:
            return
        text, spans, _ = build_clean_rich_text(self._segments)
        if not text or is_decorative_divider(text):
            return

        is_continuation = bool(classes & {"rodape-ent", "rodape-ent1"}) or (
            not self._block_anchor_id and self.footnotes and not re.match(r"^(\*+|\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+)\s", text)
        )
        if is_continuation and self.footnotes:
            para_obj: dict[str, Any] = {"text": text}
            if spans:
                para_obj["spans"] = spans
            self.footnotes[-1]["paragraphs"].append(para_obj)
            return

        # Extrai marcador inicial (*..****** ou numero) ajustando offsets dos spans
        marker = ""
        strip_len = 0
        m = re.match(r"^(\*+|\d+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+)\s*(.*)$", text)
        if m and m.group(2):
            marker = m.group(1)
            strip_len = len(text) - len(m.group(2))
            text = m.group(2)
            shifted_spans = []
            for sp in spans:
                ns = max(0, sp["start"] - strip_len)
                ne = max(0, sp["end"] - strip_len)
                if ne > ns:
                    shifted_spans.append({"start": ns, "end": ne, "mark": sp["mark"]})
            spans = shifted_spans

        fn_id = self._block_anchor_id or f"fn-{len(self.footnotes) + 1}"
        kind = "translator" if ("nota" in fn_id.lower() or re.search(r"N\.\s*do\s*T", text, re.I)) else "author"
        para_obj = {"text": text}
        if spans:
            para_obj["spans"] = spans
        self.footnotes.append({
            "id": fn_id,
            "rawMarker": marker,
            "kind": kind,
            "paragraphs": [para_obj],
        })

    def _flush_block(self) -> None:
        classes = set(self._block_class.split())
        if classes & self.SKIP_CLASSES:
            return
        if self.is_footnotes:
            self._flush_footnote_block(classes)
            return

        text, spans, fn_refs = build_clean_rich_text(self._segments)
        if not text or is_decorative_divider(text):
            return

        # Sinopse de abertura do capitulo (<p class="texto"> com topicos separados por travessao)
        if (classes & self.SYNOPSIS_CLASSES) and len(self.blocks) <= 1 and ("—" in text or "–" in text):
            items = [clean_inline_text(part) for part in re.split(r"\s*[—–]\s*", text) if clean_inline_text(part)]
            if len(items) >= 2:
                self.blocks.append({"type": "synopsis", "items": items, "text": text})
                return

        # Titulos e subtitulos
        is_heading = (self._block_tag in ("h1", "h2", "h3", "h4", "h5", "h6")) or bool(classes & self.HEADING_CLASSES)
        if is_heading:
            toc_label = self.toc_by_anchor.get(f"{self.file_href}#{self._block_anchor_id}") if self._block_anchor_id else None
            heading_text = format_heading_case(text, toc_label)
            if heading_text:
                self.blocks.append({"type": "heading", "text": heading_text})
            return

        # Itens de lista (a., b., c. ou <li>)
        if self._block_tag == "li" or bool(classes & self.LIST_CLASSES):
            block: dict[str, Any] = {"type": "list-item", "text": text}
            if spans:
                block["spans"] = spans
            if fn_refs:
                block["fnRefs"] = fn_refs
            self.blocks.append(block)
            return

        # Citacoes e epigrafes reais
        if self._in_blockquote or bool(classes & self.QUOTE_CLASSES):
            if "miolo-assinat" in classes and self.blocks and self.blocks[-1]["type"] == "quote":
                self.blocks[-1]["text"] = f"{self.blocks[-1]['text']} ({text})"
                return
            block = {"type": "quote", "text": text}
            if spans:
                block["spans"] = spans
            if fn_refs:
                block["fnRefs"] = fn_refs
            self.blocks.append(block)
            return

        block = {"type": "paragraph", "text": text}
        if spans:
            block["spans"] = spans
        if fn_refs:
            block["fnRefs"] = fn_refs
        self.blocks.append(block)


def resolve_epub_paths(zf: zipfile.ZipFile) -> tuple[str, list[str], dict[str, str], list[dict[str, Any]]]:
    opf_path = "content.opf"
    if "META-INF/container.xml" in zf.namelist():
        container = ET.fromstring(zf.read("META-INF/container.xml"))
        rootfile = container.find(".//{urn:oasis:names:tc:opendocument:xmlns:container}rootfile")
        if rootfile is not None and "full-path" in rootfile.attrib:
            opf_path = rootfile.attrib["full-path"]

    opf_dir = posixpath.dirname(opf_path)
    opf_root = ET.fromstring(zf.read(opf_path))
    ns_match = re.match(r"\{([^}]+)\}", opf_root.tag)
    opf_ns = {"o": ns_match.group(1)} if ns_match else {}
    prefix = "o:" if opf_ns else ""

    manifest: dict[str, tuple[str, str]] = {}
    ncx_href: str | None = None
    nav_href: str | None = None

    for item in opf_root.findall(f".//{prefix}manifest/{prefix}item", opf_ns):
        item_id = item.attrib.get("id", "")
        href = item.attrib.get("href", "")
        media_type = item.attrib.get("media-type", "")
        props = item.attrib.get("properties", "")
        full_href = posixpath.normpath(posixpath.join(opf_dir, href)) if opf_dir else href
        manifest[item_id] = (full_href, media_type)
        if media_type == "application/x-dtbncx+xml" or href.endswith(".ncx"):
            ncx_href = full_href
        if "nav" in props.split():
            nav_href = full_href

    spine: list[str] = []
    for itemref in opf_root.findall(f".//{prefix}spine/{prefix}itemref", opf_ns):
        idref = itemref.attrib.get("idref", "")
        if idref in manifest:
            spine.append(manifest[idref][0])

    toc_by_anchor: dict[str, str] = {}
    toc_entries: list[dict[str, Any]] = []

    if ncx_href and ncx_href in zf.namelist():
        ncx_dir = posixpath.dirname(ncx_href)
        ncx_root = ET.fromstring(zf.read(ncx_href))
        ncx_ns_m = re.match(r"\{([^}]+)\}", ncx_root.tag)
        ncx_ns = {"n": ncx_ns_m.group(1)} if ncx_ns_m else {}
        np_p = "n:" if ncx_ns else ""

        def walk_ncx(node: ET.Element, depth: int = 0) -> None:
            for np in node.findall(f"{np_p}navPoint", ncx_ns):
                lbl_el = np.find(f"{np_p}navLabel/{np_p}text", ncx_ns)
                cnt_el = np.find(f"{np_p}content", ncx_ns)
                if lbl_el is not None and cnt_el is not None:
                    label = clean_inline_text(lbl_el.text or "")
                    src = cnt_el.attrib.get("src", "")
                    file_part, _, frag = src.partition("#")
                    full_file = posixpath.normpath(posixpath.join(ncx_dir, file_part)) if ncx_dir else file_part
                    if frag:
                        toc_by_anchor[f"{full_file}#{frag}"] = label
                    toc_entries.append({"label": label, "file": full_file, "fragment": frag, "depth": depth})
                walk_ncx(np, depth + 1)

        nav_map = ncx_root.find(f"{np_p}navMap", ncx_ns)
        if nav_map is not None:
            walk_ncx(nav_map, 0)
    elif nav_href and nav_href in zf.namelist():
        nav_dir = posixpath.dirname(nav_href)
        nav_html = zf.read(nav_href).decode("utf-8", errors="replace")
        for m in re.finditer(r'<a[^>]+href="([^"]+)"[^>]*>(.*?)</a>', nav_html, flags=re.S | re.I):
            src = html.unescape(m.group(1))
            label = clean_inline_text(re.sub(r"<[^>]+>", "", m.group(2)))
            file_part, _, frag = src.partition("#")
            full_file = posixpath.normpath(posixpath.join(nav_dir, file_part)) if nav_dir else file_part
            if frag:
                toc_by_anchor[f"{full_file}#{frag}"] = label
            toc_entries.append({"label": label, "file": full_file, "fragment": frag, "depth": 0})

    return opf_path, spine, toc_by_anchor, toc_entries


def match_chapter_to_toc_file(chapter: dict[str, Any], toc_entries: list[dict[str, Any]]) -> str | None:
    code = chapter.get("code", "")
    number = chapter.get("number")
    title = chapter.get("title", "")
    title_norm = normalize_key(title)

    if code == "prologo":
        for entry in toc_entries:
            lbl_norm = normalize_key(entry["label"])
            if lbl_norm == "prologo" or lbl_norm.startswith("prologo "):
                return entry["file"]
    if code == "epilogo":
        for entry in toc_entries:
            lbl_norm = normalize_key(entry["label"])
            if lbl_norm == "epilogo" or lbl_norm.startswith("epilogo "):
                return entry["file"]

    if isinstance(number, int) and number > 0:
        cap_regex = re.compile(rf"^(?:capitulo|chapter|cap\.?)\s*{number}\b")
        for entry in toc_entries:
            lbl_norm = normalize_key(entry["label"])
            if cap_regex.match(lbl_norm):
                return entry["file"]

    for entry in toc_entries:
        lbl_norm = normalize_key(entry["label"])
        if title_norm and (title_norm == lbl_norm or title_norm in lbl_norm):
            return entry["file"]

    title_words = [w for w in title_norm.split() if len(w) > 2]
    if title_words:
        best_file = None
        best_score = 0.0
        for entry in toc_entries:
            lbl_words = set(normalize_key(entry["label"]).split())
            if not lbl_words:
                continue
            overlap = sum(1 for w in title_words if w in lbl_words) / len(title_words)
            if overlap > best_score and overlap >= 0.7:
                best_score = overlap
                best_file = entry["file"]
        if best_file:
            return best_file

    return None


def is_footnote_html(raw_html: str) -> bool:
    return 'class="rodape-titulo"' in raw_html or (
        'class="rodape"' in raw_html and 'class="miolo"' not in raw_html
    )


def renumber_chapter_footnotes(blocks: list[dict[str, Any]], raw_footnotes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Numera notas em ordem de aparicao no capitulo (1, 2, 3...) e vincula ao array footnotes."""
    fn_by_id = {f["id"]: f for f in raw_footnotes}
    ordered_ids: list[str] = []
    seen: set[str] = set()
    num_by_id: dict[str, str] = {}

    for block in blocks:
        refs = block.get("fnRefs")
        if not refs:
            continue
        clean_refs = []
        for r in refs:
            fid = r["id"]
            if fid not in fn_by_id:
                continue
            if fid not in seen:
                seen.add(fid)
                ordered_ids.append(fid)
                num_by_id[fid] = str(len(ordered_ids))
            clean_refs.append({"offset": r["offset"], "id": fid, "marker": num_by_id[fid]})
        if clean_refs:
            block["fnRefs"] = clean_refs
        else:
            block.pop("fnRefs", None)

    # Inclui eventuais notas nao referenciadas no final sem perder conteudo
    for f in raw_footnotes:
        if f["id"] not in seen:
            ordered_ids.append(f["id"])
            num_by_id[f["id"]] = str(len(ordered_ids))

    out: list[dict[str, Any]] = []
    for fid in ordered_ids:
        f = fn_by_id[fid]
        out.append({
            "id": fid,
            "marker": num_by_id[fid],
            "kind": f["kind"],
            "paragraphs": f["paragraphs"],
        })
    return out


def extract_chapters_from_epub(
    epub_path: pathlib.Path,
    chapters_meta: list[dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    results: dict[str, dict[str, Any]] = {}

    with zipfile.ZipFile(epub_path, "r") as zf:
        _, spine, toc_by_anchor, toc_entries = resolve_epub_paths(zf)
        spine_index = {href: idx for idx, href in enumerate(spine)}
        toc_top_files = {e["file"] for e in toc_entries if e["depth"] <= 1 and e["file"] in spine_index}

        for ch in chapters_meta:
            code = ch["code"]
            start_file = match_chapter_to_toc_file(ch, toc_entries)
            if not start_file or start_file not in spine_index:
                raise RuntimeError(f"Nao foi possivel localizar '{code}' ({ch.get('title')}) no sumario do EPUB.")

            start_idx = spine_index[start_file]
            chapter_files: list[tuple[str, bool]] = [(start_file, False)]
            cursor = start_idx + 1
            while cursor < len(spine):
                next_href = spine[cursor]
                if next_href in toc_top_files:
                    break
                raw_next = zf.read(next_href).decode("utf-8", errors="replace")
                if is_footnote_html(raw_next):
                    chapter_files.append((next_href, True))
                    cursor += 1
                    break
                chapter_files.append((next_href, False))
                cursor += 1

            blocks: list[dict[str, Any]] = []
            raw_footnotes: list[dict[str, Any]] = []
            for href, is_fn in chapter_files:
                raw_html = zf.read(href).decode("utf-8", errors="replace")
                parser = EpubChapterHTMLParser(href, toc_by_anchor, is_footnotes=is_fn)
                parser.feed(raw_html)
                parser.close()
                if is_fn:
                    raw_footnotes.extend(parser.footnotes)
                else:
                    blocks.extend(parser.blocks)

            footnotes = renumber_chapter_footnotes(blocks, raw_footnotes)
            results[code] = {"blocks": blocks, "footnotes": footnotes}

    return results


def extract_raw_text_from_pdf(pdf_path: pathlib.Path) -> str:
    try:
        import fitz  # type: ignore

        with fitz.open(str(pdf_path)) as doc:
            return "\n\n".join(page.get_text("text") for page in doc)
    except ImportError:
        pass

    try:
        from pypdf import PdfReader  # type: ignore

        reader = PdfReader(str(pdf_path))
        return "\n\n".join((p.extract_text() or "") for p in reader.pages)
    except ImportError as exc:
        raise RuntimeError("Instale 'pymupdf' ou 'pypdf' para extrair PDFs.") from exc


def extract_chapters_from_plaintext(raw_text: str, chapters_meta: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n").replace("\u00ad", "").replace("\ufeff", "")
    text = re.sub(r"([A-Za-zÀ-ÿ])-\s*\n\s*([a-zà-ÿ])", r"\1\2", text)
    lines = [ln for ln in text.split("\n") if not re.fullmatch(r"\s*\d{1,4}\s*", ln)]
    cleaned_full = "\n".join(lines)

    positions: list[tuple[str, int, int]] = []
    search_from = 0
    for ch in chapters_meta:
        code = ch["code"]
        num = ch.get("number")
        title = ch.get("title", "")
        patterns: list[str] = []
        if code == "prologo":
            patterns.append(r"(?im)^\s*pr[oó]logo\b.*$")
        elif code == "epilogo":
            patterns.append(r"(?im)^\s*ep[ií]logo\b.*$")
        elif isinstance(num, int) and num > 0:
            patterns.append(rf"(?im)^\s*cap[ií]tulo\s+{num}\b.*$")
        if title:
            patterns.append(rf"(?im)^\s*{re.escape(title)}\s*$")

        match_found = None
        for pat in patterns:
            m = re.search(pat, cleaned_full[search_from:])
            if m:
                match_found = (search_from + m.start(), search_from + m.end())
                break
        if not match_found:
            raise RuntimeError(f"Capitulo '{code}' ({title}) nao encontrado no texto bruto.")
        positions.append((code, match_found[0], match_found[1]))
        search_from = match_found[1]

    results: dict[str, dict[str, Any]] = {}
    for idx, (code, _start, body_start) in enumerate(positions):
        end = positions[idx + 1][1] if idx + 1 < len(positions) else len(cleaned_full)
        chunk = cleaned_full[body_start:end].strip()
        blocks: list[dict[str, Any]] = []
        for para in re.split(r"\n{2,}", chunk):
            p_clean = clean_inline_text(para)
            if not p_clean or is_decorative_divider(p_clean):
                continue
            if len(p_clean) <= 90 and not p_clean.endswith((".", "!", "?", ";", ":")):
                blocks.append({"type": "heading", "text": p_clean})
            elif p_clean.startswith(("“", '"', "«")) and p_clean.endswith(("”", '"', "»")):
                blocks.append({"type": "quote", "text": p_clean})
            else:
                blocks.append({"type": "paragraph", "text": p_clean})
        results[code] = {"blocks": blocks, "footnotes": []}

    return results


def load_library() -> dict[str, Any]:
    return json.loads(LIBRARY_PATH.read_text(encoding="utf-8"))


def save_library(library: dict[str, Any]) -> None:
    LIBRARY_PATH.write_text(json.dumps(library, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Extrai livro (EPUB/PDF/TXT) em JSONs editoriais por capitulo.")
    parser.add_argument("--book", required=True, help="Slug do livro em data/library.json")
    parser.add_argument("--source", required=True, help="Caminho para .epub, .pdf, .txt ou .md")
    parser.add_argument("--wpm", type=int, default=DEFAULT_WPM, help="Palavras por minuto")
    parser.add_argument("--dry-run", action="store_true", help="Nao grava arquivos")
    args = parser.parse_args()

    source_path = pathlib.Path(args.source).expanduser().resolve()
    if not source_path.exists():
        raise FileNotFoundError(f"Arquivo nao encontrado: {source_path}")

    library = load_library()
    book = next((b for b in library.get("books", []) if b.get("id") == args.book), None)
    if not book:
        raise ValueError(f"Livro '{args.book}' nao encontrado em {LIBRARY_PATH}")

    chapters_meta = book.get("chapters", [])
    ext = source_path.suffix.lower()

    if ext == ".epub":
        extracted = extract_chapters_from_epub(source_path, chapters_meta)
    elif ext == ".pdf":
        extracted = extract_chapters_from_plaintext(extract_raw_text_from_pdf(source_path), chapters_meta)
    elif ext in (".txt", ".md"):
        extracted = extract_chapters_from_plaintext(source_path.read_text(encoding="utf-8"), chapters_meta)
    else:
        raise ValueError(f"Formato nao suportado: {ext}")

    out_dir = ROOT / "chapters" / args.book / "text"
    if not args.dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)

    total_words = 0
    total_footnotes = 0
    total_spans = 0
    for ch in chapters_meta:
        code = ch["code"]
        entry = extracted.get(code) or {}
        blocks = entry.get("blocks", [])
        footnotes = entry.get("footnotes", [])
        if not blocks:
            raise RuntimeError(f"Capitulo '{code}' sem blocos.")

        word_count = count_words(blocks)
        reading_minutes = estimate_reading_minutes(word_count, wpm=args.wpm)
        span_count = sum(len(b.get("spans", [])) for b in blocks)
        total_words += word_count
        total_footnotes += len(footnotes)
        total_spans += span_count

        payload = {
            "bookId": args.book,
            "chapterCode": code,
            "number": ch["number"],
            "title": ch["title"],
            "part": ch.get("part", ""),
            "wordCount": word_count,
            "readingMinutes": reading_minutes,
            "blocks": blocks,
            "footnotes": footnotes,
        }

        if not args.dry_run:
            out_path = out_dir / f"{code}.json"
            out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            ch["textUrl"] = f"./chapters/{args.book}/text/{code}.json"
            ch["wordCount"] = word_count
            ch["readingMinutes"] = reading_minutes

        print(f"  {code:8s} | blocks={len(blocks):3d} | spans={span_count:3d} | fn={len(footnotes):2d} | words={word_count:5d}")

    if not args.dry_run:
        save_library(library)

    print(f"Total: {total_words} palavras | {total_spans} spans (italico/negrito) | {total_footnotes} notas de rodape vinculadas")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
