"""Extrai o texto completo de um livro (EPUB, PDF ou TXT/MD) e gera JSONs limpos por capitulo.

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

SUPERSCRIPT_MAP = str.maketrans("0123456789*+-()", "⁰¹²³⁴⁵⁶⁷⁸⁹*⁺⁻⁽⁾")


def normalize_key(text: str) -> str:
    """Normaliza texto para comparacao flexivel de titulos de capitulos."""
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = text.lower()
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def clean_inline_text(text: str) -> str:
    """Limpa espacos, hifens quebrados, caracteres invisiveis e artefatos de paginacao."""
    if not text:
        return ""
    text = html.unescape(text)
    text = text.replace("\u00ad", "")  # soft hyphen
    text = text.replace("\ufeff", "")  # BOM
    text = text.replace("\u200b", "")  # zero-width space
    text = text.replace("\u00a0", " ")  # nbsp
    # Junta hifenizacao de quebra de linha em PDFs/EPUBs
    text = re.sub(r"([A-Za-zÀ-ÿ])-\s*\n\s*([a-zà-ÿ])", r"\1\2", text)
    # Normaliza quebras de linha e espacos multiplos
    text = re.sub(r"\s+", " ", text).strip()
    # Remove espacos antes de pontuacao basica
    text = re.sub(r"\s+([,.;:!?])", r"\1", text)
    # Normaliza espacamento apos marcadores de lista ou notas (*  texto -> * texto)
    text = re.sub(r"^(\*+|[a-z]\.)\s+", r"\1 ", text)
    return text.strip()


def format_heading_case(text: str, toc_label: str | None = None) -> str:
    """Usa o rotulo do sumario quando o cabecalho HTML esta todo em maiusculas."""
    cleaned = clean_inline_text(text)
    if toc_label:
        toc_clean = clean_inline_text(toc_label)
        if toc_clean and normalize_key(toc_clean) == normalize_key(cleaned):
            return toc_clean
    # Caso especial: titulos de figuras e tabelas em CAIXA ALTA ("FIGURA 1: MIL E UM DIAS")
    if cleaned.isupper() and len(cleaned) > 4:
        m = re.match(r"^(FIGURA|TABELA)\s+(\d+)(?:\s*:\s*(.+))?$", cleaned)
        if m:
            kind = m.group(1).capitalize()
            num = m.group(2)
            rest = m.group(3)
            if rest:
                return f"{kind} {num}: {rest[0].upper() + rest[1:].lower()}"
            return f"{kind} {num}"
    return cleaned


def is_decorative_divider(text: str) -> bool:
    """Identifica separadores puramente decorativos como '_____' ou '* * *'."""
    compact = re.sub(r"\s+", "", text)
    if not compact:
        return True
    return bool(re.fullmatch(r"[_\-\*•·—–=.~]+", compact))


def count_words(blocks: list[dict[str, str]]) -> int:
    total = 0
    for block in blocks:
        tokens = re.findall(r"[A-Za-zÀ-ÿ0-9]+(?:['’-][A-Za-zÀ-ÿ0-9]+)*", block.get("text", ""))
        total += len(tokens)
    return total


def estimate_reading_minutes(word_count: int, wpm: int = DEFAULT_WPM) -> int:
    if word_count <= 0:
        return 1
    return max(1, round(word_count / wpm))


class EpubChapterHTMLParser(HTMLParser):
    """Converte um XHTML de capitulo EPUB em blocos semanticos limpos."""

    HEADING_CLASSES = {
        "sub",
        "sub1",
        "sub2",
        "sub-2-sem-esps",
        "figura-titulo",
        "figura-titulo1",
        "tabela-titulo",
        "rodape-titulo",
    }
    SKIP_CLASSES = {
        "titulo",
        "titulo1",
        "suma-titulo",
        "parte",
        "parte1",
        "texto-1-fio",
        "imagem",
        "imagem1",
        "imagem2",
    }
    QUOTE_CLASSES = {
        "texto",
        "miolo-citacao",
        "miolo-citacao-2-esps",
        "miolo-citacao-2-ent-esp-abaixo",
        "miolo-assinat",
        "legenda",
        "legenda1",
        "legenda2",
        "legenda-tab",
    }
    SUPERSCRIPT_CLASSES = {
        "miolo-superescrito",
        "rodape-superescrito",
    }

    def __init__(self, file_href: str, toc_by_anchor: dict[str, str], is_footnotes: bool = False) -> None:
        super().__init__(convert_charrefs=True)
        self.file_href = file_href
        self.toc_by_anchor = toc_by_anchor
        self.is_footnotes = is_footnotes

        self.blocks: list[dict[str, str]] = []
        self._in_body = False
        self._skip_depth = 0

        # Estado de bloco atual (<p>, <h1>..<h6>, <blockquote>, <li>)
        self._block_tag: str | None = None
        self._block_class: str = ""
        self._block_anchor_id: str | None = None
        self._block_parts: list[str] = []
        self._sup_depth = 0
        self._in_blockquote = False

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
        el_id = self._get_attr(attrs, "id").strip()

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
            if t == "sup" or (t == "span" and any(c in self.SUPERSCRIPT_CLASSES for c in cls.split())):
                self._sup_depth += 1
            return

        if t in ("p", "h1", "h2", "h3", "h4", "h5", "h6", "li"):
            self._block_tag = t
            self._block_class = cls
            self._block_anchor_id = el_id or None
            self._block_parts = []
            return

        if self._block_tag is not None:
            if t == "a" and el_id and not self._block_anchor_id:
                self._block_anchor_id = el_id
            elif t == "br":
                self._block_parts.append("\n")
            elif t == "sup" or (t == "span" and any(c in self.SUPERSCRIPT_CLASSES for c in cls.split())):
                self._sup_depth += 1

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
            if t in ("sup", "span") and self._sup_depth > 0:
                self._sup_depth -= 1
            elif t == self._block_tag:
                self._flush_block()
                self._block_tag = None
                self._block_class = ""
                self._block_anchor_id = None
                self._block_parts = []

    def handle_data(self, data: str) -> None:
        if not self._in_body or self._skip_depth > 0:
            return
        if self._sup_depth > 0:
            stripped = data.strip()
            if stripped and re.fullmatch(r"[0-9]+", stripped):
                data = stripped.translate(SUPERSCRIPT_MAP)
        if self._in_table and self._in_cell:
            self._cell_parts.append(data)
        elif self._block_tag is not None:
            self._block_parts.append(data)

    def _flush_table(self) -> None:
        if not self._table_rows:
            return
        for idx, row in enumerate(self._table_rows):
            cells = [c for c in row if c]
            if not cells:
                continue
            line = " | ".join(cells)
            if idx == 0:
                self.blocks.append({"type": "quote", "text": line})
            else:
                self.blocks.append({"type": "paragraph", "text": line})

    def _flush_block(self) -> None:
        raw_text = "".join(self._block_parts)
        text = clean_inline_text(raw_text)
        if not text or is_decorative_divider(text):
            return

        classes = set(self._block_class.split())
        if classes & self.SKIP_CLASSES:
            return

        # Rodapes de capitulo (arquivo separado)
        if self.is_footnotes:
            if "rodape-titulo" in classes:
                self.blocks.append({"type": "heading", "text": "Notas do capítulo"})
                return
            # Garante espaco limpo apos marcadores sobrescritos (ex: "¹Texto" -> "¹ Texto")
            text = re.sub(r"^([⁰¹²³⁴⁵⁶⁷⁸⁹]+)\s*(\S)", r"\1 \2", text)
            # Remove pontuacao/espaco duplicado no inicio da nota (ex: "1  Texto" -> "1. Texto")
            m_num = re.match(r"^(\d+)\s+(.+)$", text)
            if m_num:
                text = f"{m_num.group(1)}. {m_num.group(2)}"
            self.blocks.append({"type": "paragraph", "text": text})
            return

        # Titulos e subtitulos de secao
        is_heading = (self._block_tag in ("h1", "h2", "h3", "h4", "h5", "h6")) or bool(
            classes & self.HEADING_CLASSES
        )
        if is_heading:
            toc_label = None
            if self._block_anchor_id:
                toc_label = self.toc_by_anchor.get(f"{self.file_href}#{self._block_anchor_id}")
            heading_text = format_heading_case(text, toc_label)
            if heading_text:
                self.blocks.append({"type": "heading", "text": heading_text})
            return

        # Citacoes, epigrafes, legendas e atribuicoes
        if self._in_blockquote or bool(classes & self.QUOTE_CLASSES):
            # Se for atribuicao (miolo-assinat) logo apos uma citacao, anexa com quebra limpa
            if "miolo-assinat" in classes and self.blocks and self.blocks[-1]["type"] == "quote":
                self.blocks[-1]["text"] = f"{self.blocks[-1]['text']} ({text})"
                return
            self.blocks.append({"type": "quote", "text": text})
            return

        self.blocks.append({"type": "paragraph", "text": text})


def resolve_epub_paths(zf: zipfile.ZipFile) -> tuple[str, list[str], dict[str, str], list[dict[str, Any]]]:
    """Le container.xml, content.opf e toc.ncx (ou nav.xhtml) do EPUB."""
    opf_path = "content.opf"
    if "META-INF/container.xml" in zf.namelist():
        container = ET.fromstring(zf.read("META-INF/container.xml"))
        rootfile = container.find(".//{urn:oasis:names:tc:opendocument:xmlns:container}rootfile")
        if rootfile is not None and "full-path" in rootfile.attrib:
            opf_path = rootfile.attrib["full-path"]

    opf_dir = posixpath.dirname(opf_path)
    opf_root = ET.fromstring(zf.read(opf_path))

    # Descobre namespace do OPF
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
                    toc_entries.append(
                        {
                            "label": label,
                            "file": full_file,
                            "fragment": frag,
                            "depth": depth,
                        }
                    )
                walk_ncx(np, depth + 1)

        nav_map = ncx_root.find(f"{np_p}navMap", ncx_ns)
        if nav_map is not None:
            walk_ncx(nav_map, 0)
    elif nav_href and nav_href in zf.namelist():
        # Fallback basico para EPUB3 nav.xhtml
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
    """Encontra o arquivo inicial do capitulo no sumario do EPUB."""
    code = chapter.get("code", "")
    number = chapter.get("number")
    title = chapter.get("title", "")
    title_norm = normalize_key(title)

    # 1. Match especifico para Prologo / Epilogo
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

    # 2. Match por numero de capitulo + titulo ("Capítulo N: ...")
    if isinstance(number, int) and number > 0:
        cap_regex = re.compile(rf"^(?:capitulo|chapter|cap\.?)\s*{number}\b")
        for entry in toc_entries:
            lbl_norm = normalize_key(entry["label"])
            if cap_regex.match(lbl_norm):
                return entry["file"]

    # 3. Match exato ou por contencao do titulo normalizado
    for entry in toc_entries:
        lbl_norm = normalize_key(entry["label"])
        if title_norm and (title_norm == lbl_norm or title_norm in lbl_norm):
            return entry["file"]

    # 4. Fallback: sobreposicao significativa de palavras do titulo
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


def extract_chapters_from_epub(
    epub_path: pathlib.Path,
    chapters_meta: list[dict[str, Any]],
) -> dict[str, list[dict[str, str]]]:
    """Extrai blocos semanticos para todos os capitulos a partir de um arquivo EPUB."""
    results: dict[str, list[dict[str, str]]] = {}

    with zipfile.ZipFile(epub_path, "r") as zf:
        _, spine, toc_by_anchor, toc_entries = resolve_epub_paths(zf)
        spine_index = {href: idx for idx, href in enumerate(spine)}

        # Mapeia todos os arquivos iniciais que correspondem a entradas de nivel capitulo/parte/anexo
        toc_top_files = {
            e["file"]
            for e in toc_entries
            if e["depth"] <= 1 and e["file"] in spine_index
        }

        for ch in chapters_meta:
            code = ch["code"]
            start_file = match_chapter_to_toc_file(ch, toc_entries)
            if not start_file or start_file not in spine_index:
                raise RuntimeError(
                    f"Nao foi possivel localizar o capitulo '{code}' ({ch.get('title')}) no sumario do EPUB."
                )

            start_idx = spine_index[start_file]
            chapter_files: list[tuple[str, bool]] = [(start_file, False)]

            # Anexa continuacoes imediatas do spine (_split_001, etc.) e arquivo de rodape pareado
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
                # Continuacao de split (ex: part0011_split_001.html apos part0011_split_000.html)
                chapter_files.append((next_href, False))
                cursor += 1

            blocks: list[dict[str, str]] = []
            for href, is_fn in chapter_files:
                raw_html = zf.read(href).decode("utf-8", errors="replace")
                parser = EpubChapterHTMLParser(href, toc_by_anchor, is_footnotes=is_fn)
                parser.feed(raw_html)
                parser.close()
                blocks.extend(parser.blocks)

            results[code] = blocks

    return results


def extract_raw_text_from_pdf(pdf_path: pathlib.Path) -> str:
    """Extrai texto bruto de um PDF usando pypdf ou PyMuPDF (fitz)."""
    try:
        import fitz  # type: ignore

        pages = []
        with fitz.open(str(pdf_path)) as doc:
            for page in doc:
                pages.append(page.get_text("text"))
        return "\n\n".join(pages)
    except ImportError:
        pass

    try:
        from pypdf import PdfReader  # type: ignore

        reader = PdfReader(str(pdf_path))
        return "\n\n".join((p.extract_text() or "") for p in reader.pages)
    except ImportError as exc:
        raise RuntimeError(
            "Para extrair de PDF, instale 'pymupdf' ou 'pypdf' (ou forneca o arquivo EPUB/TXT)."
        ) from exc


def extract_chapters_from_plaintext(
    raw_text: str,
    chapters_meta: list[dict[str, Any]],
) -> dict[str, list[dict[str, str]]]:
    """Limpa texto bruto (PDF/TXT/MD) e divide em blocos por capitulo usando os titulos do catalogo."""
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace("\u00ad", "").replace("\ufeff", "")
    # Junta palavras hifenizadas no fim da linha
    text = re.sub(r"([A-Za-zÀ-ÿ])-\s*\n\s*([a-zà-ÿ])", r"\1\2", text)
    # Remove linhas isoladas contendo apenas numeros de pagina
    lines = [ln for ln in text.split("\n") if not re.fullmatch(r"\s*\d{1,4}\s*", ln)]
    cleaned_full = "\n".join(lines)

    # Localiza posicoes de inicio de cada capitulo em ordem crescente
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
            esc = re.escape(title)
            patterns.append(rf"(?im)^\s*{esc}\s*$")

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

    results: dict[str, list[dict[str, str]]] = {}
    for idx, (code, _start, body_start) in enumerate(positions):
        end = positions[idx + 1][1] if idx + 1 < len(positions) else len(cleaned_full)
        chunk = cleaned_full[body_start:end].strip()
        raw_paras = re.split(r"\n{2,}", chunk)
        blocks: list[dict[str, str]] = []
        for para in raw_paras:
            p_clean = clean_inline_text(para)
            if not p_clean or is_decorative_divider(p_clean):
                continue
            if len(p_clean) <= 90 and not p_clean.endswith((".", "!", "?", ";", ":")):
                blocks.append({"type": "heading", "text": p_clean})
            elif p_clean.startswith(("“", '"', "«")) and p_clean.endswith(("”", '"', "»")):
                blocks.append({"type": "quote", "text": p_clean})
            else:
                blocks.append({"type": "paragraph", "text": p_clean})
        results[code] = blocks

    return results


def load_library() -> dict[str, Any]:
    return json.loads(LIBRARY_PATH.read_text(encoding="utf-8"))


def save_library(library: dict[str, Any]) -> None:
    LIBRARY_PATH.write_text(
        json.dumps(library, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extrai o texto de um livro (EPUB, PDF ou TXT) em arquivos JSON por capitulo."
    )
    parser.add_argument("--book", required=True, help="Slug do livro em data/library.json (ex: cisne-negro)")
    parser.add_argument("--source", required=True, help="Caminho para o arquivo .epub, .pdf, .txt ou .md")
    parser.add_argument("--wpm", type=int, default=DEFAULT_WPM, help="Palavras por minuto para readingMinutes")
    parser.add_argument("--dry-run", action="store_true", help="Nao escreve arquivos nem altera library.json")
    args = parser.parse_args()

    source_path = pathlib.Path(args.source).expanduser().resolve()
    if not source_path.exists():
        raise FileNotFoundError(f"Arquivo fonte nao encontrado: {source_path}")

    library = load_library()
    book = next((b for b in library.get("books", []) if b.get("id") == args.book), None)
    if not book:
        raise ValueError(f"Livro '{args.book}' nao encontrado em {LIBRARY_PATH}")

    chapters_meta = book.get("chapters", [])
    ext = source_path.suffix.lower()

    if ext == ".epub":
        extracted = extract_chapters_from_epub(source_path, chapters_meta)
    elif ext == ".pdf":
        raw_text = extract_raw_text_from_pdf(source_path)
        extracted = extract_chapters_from_plaintext(raw_text, chapters_meta)
    elif ext in (".txt", ".md"):
        raw_text = source_path.read_text(encoding="utf-8")
        extracted = extract_chapters_from_plaintext(raw_text, chapters_meta)
    else:
        raise ValueError(f"Formato nao suportado: {ext} (use .epub, .pdf, .txt ou .md)")

    out_dir = ROOT / "chapters" / args.book / "text"
    if not args.dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)

    summary_rows: list[dict[str, Any]] = []
    for ch in chapters_meta:
        code = ch["code"]
        blocks = extracted.get(code, [])
        if not blocks:
            raise RuntimeError(f"Capitulo '{code}' resultou sem blocos de texto.")

        word_count = count_words(blocks)
        reading_minutes = estimate_reading_minutes(word_count, wpm=args.wpm)
        rel_text_url = f"./chapters/{args.book}/text/{code}.json"
        out_path = out_dir / f"{code}.json"

        payload = {
            "bookId": args.book,
            "chapterCode": code,
            "number": ch["number"],
            "title": ch["title"],
            "part": ch.get("part", ""),
            "wordCount": word_count,
            "readingMinutes": reading_minutes,
            "blocks": blocks,
        }

        if not args.dry_run:
            out_path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            ch["textUrl"] = rel_text_url
            ch["wordCount"] = word_count
            ch["readingMinutes"] = reading_minutes

        first_para = next((b["text"] for b in blocks if b["type"] == "paragraph"), blocks[0]["text"])
        summary_rows.append(
            {
                "code": code,
                "path": str(out_path),
                "blocks": len(blocks),
                "wordCount": word_count,
                "readingMinutes": reading_minutes,
                "firstPara80": first_para[:80],
            }
        )

    if not args.dry_run:
        save_library(library)

    print(f"Extraidos {len(summary_rows)} capitulos de '{book['title']}' ({source_path.name}):")
    total_words = 0
    for row in summary_rows:
        total_words += row["wordCount"]
        print(
            f"  {row['code']:8s} | blocks={row['blocks']:3d} | words={row['wordCount']:5d} "
            f"| min={row['readingMinutes']:2d} | {row['firstPara80']}"
        )
    print(f"Total de palavras: {total_words} (~{estimate_reading_minutes(total_words, args.wpm)} min)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
