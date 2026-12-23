"""Pipeline automatizado de geracao de audiobooks dirigidos, masterizados e alinhados.

Uso:
  python scripts/gerar_capitulo.py                                    # Buffer inteligente de 1 capitulo
  python scripts/gerar_capitulo.py --force                            # Proximo pendente ignorando buffer
  python scripts/gerar_capitulo.py --book cisne-negro --chapter cap-08 --strategy chunked --force
  python scripts/gerar_capitulo.py --dry-run
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS_DIR = ROOT / "scripts"
LIBRARY_PATH = ROOT / "data" / "library.json"
LOG_PATH = ROOT / "logs" / "automacao.log"
WIN_NLM_FALLBACK = pathlib.Path(r"C:\Users\Antonio\.local\bin\nlm.exe")
REMNOTE_MCP_URL = "http://127.0.0.1:7788/mcp"


def resolve_nlm_bin() -> str:
    found = shutil.which("nlm")
    if found:
        return found
    if os.name == "nt" and WIN_NLM_FALLBACK.exists():
        return str(WIN_NLM_FALLBACK)
    linux_local = pathlib.Path.home() / ".local" / "bin" / "nlm"
    if linux_local.exists():
        return str(linux_local)
    return str(WIN_NLM_FALLBACK) if os.name == "nt" else "nlm"


def log(msg: str) -> None:
    ts = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line, flush=True)
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOG_PATH.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def clean_dashes(text: str) -> str:
    return re.sub(r"\s*[—–]\s*", ", ", str(text or "")).strip()


def run_cmd(args: list[str], cwd: pathlib.Path | None = None, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["NOTEBOOKLM_HL"] = "pt-BR"
    return subprocess.run(
        args,
        cwd=str(cwd or ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
    )


def load_library() -> dict:
    return json.loads(LIBRARY_PATH.read_text(encoding="utf-8"))


def save_library(data: dict) -> None:
    data["updatedAt"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    LIBRARY_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def fetch_gist_progress(gist_id: str, gist_file: str) -> dict:
    empty = {"books": {}, "positions": {}, "fsrs": {}, "highlights": {}}
    if not gist_id:
        return empty
    proc = run_cmd(["gh", "api", f"gists/{gist_id}"], timeout=30)
    if proc.returncode != 0:
        log(f"Aviso: nao foi possivel ler Gist {gist_id}: {proc.stderr.strip()}")
        return empty
    gist = json.loads(proc.stdout)
    files = gist.get("files") or {}
    file_obj = files.get(gist_file) or next(iter(files.values()), None)
    if not file_obj or not file_obj.get("content"):
        return empty
    try:
        return json.loads(file_obj["content"].lstrip("\ufeff"))
    except json.JSONDecodeError:
        return empty


def verify_nlm_auth(nlm_bin: str) -> bool:
    proc = run_cmd([nlm_bin, "login", "--check"], timeout=30)
    if proc.returncode == 0:
        return True
    log("ERRO: autenticacao do NotebookLM expirada. Execute 'nlm login' no terminal.")
    return False


def extract_json_object(raw: str) -> dict:
    text = raw.strip()
    fence = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.DOTALL)
    if fence:
        text = fence.group(1)
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            text = text[start : end + 1]
    return json.loads(text)


def load_chapter_text(book: dict, chapter: dict) -> dict | None:
    rel = chapter.get("textUrl", "")
    if not rel:
        return None
    path = ROOT / rel.lstrip("./")
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def detect_book_preset(book: dict) -> str:
    genres = " ".join(book.get("genres", [])).lower()
    if any(k in genres for k in ("ficcao", "ficção", "romance", "literatura", "conto", "drama")):
        return "drama"
    return "estudo"


def poll_artifact(nlm_bin: str, notebook_id: str, artifact_id: str, timeout_sec: int = 1800, interval_sec: int = 30) -> dict:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        proc = run_cmd(
            [nlm_bin, "studio", "status", notebook_id, "--artifact-id", artifact_id, "--full", "--json"],
            timeout=60,
        )
        if proc.returncode == 0:
            try:
                data = json.loads(proc.stdout)
                items = data if isinstance(data, list) else data.get("artifacts", [data])
                item = items[0] if items else None
                if item:
                    status = item.get("status")
                    if status == "completed":
                        return item
                    if status in ("failed", "error"):
                        raise RuntimeError(f"Artefato {artifact_id} falhou: {item.get('error_reason')}")
                    log(f"Aguardando artefato {artifact_id} (status: {status})...")
            except json.JSONDecodeError:
                pass
        time.sleep(interval_sec)
    raise TimeoutError(f"Timeout aguardando artefato {artifact_id}")


def upload_scene_source(nlm_bin: str, notebook_id: str, md_path: pathlib.Path, title: str) -> str:
    proc = run_cmd(
        [nlm_bin, "source", "add", notebook_id, "--file", str(md_path), "--title", title, "--wait", "--json"],
        timeout=180,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Falha ao enviar fonte {md_path.name}: {proc.stderr.strip() or proc.stdout.strip()}")
    data = extract_json_object(proc.stdout)
    sid = data.get("source_id") or data.get("id") or (data.get("source") or {}).get("id")
    if not sid:
        raise RuntimeError(f"source_id ausente ao subir {md_path.name}: {proc.stdout[:200]}")
    return sid


def create_and_download_scene(
    nlm_bin: str,
    notebook_id: str,
    book: dict,
    chapter: dict,
    scene: dict,
    show_spec_path: pathlib.Path,
    out_file: pathlib.Path,
    source_id: str | None = None,
) -> tuple[str, dict]:
    cmd = [
        nlm_bin, "audio", "create", notebook_id,
        "--format", "immersive",
        "--minutes", str(scene["recommendedMinutes"]),
        "--language", book.get("language", "pt-BR"),
        "--focus", scene["focusPrompt"],
        "--confirm", "--json",
    ]
    if show_spec_path.exists():
        cmd += ["--show-json", f"@{show_spec_path}"]
    if source_id:
        cmd += ["--source-ids", source_id]

    audio_proc = run_cmd(cmd, timeout=120)
    if audio_proc.returncode != 0:
        raise RuntimeError(f"Falha ao criar cena {scene['sceneNumber']}: {audio_proc.stderr.strip() or audio_proc.stdout.strip()}")
    audio_id = extract_json_object(audio_proc.stdout)["artifact_id"]
    log(f"Cena {scene['sceneNumber']:02d} enfileirada: {audio_id} ({scene['recommendedMinutes']} min)")

    meta = poll_artifact(nlm_bin, notebook_id, audio_id, timeout_sec=1800, interval_sec=25)
    ch_tag = f"Cap {chapter['number']:02d}" if chapter["code"].startswith("cap-") else chapter["code"].capitalize()
    run_cmd([nlm_bin, "studio", "rename", audio_id, f"{ch_tag} C{scene['sceneNumber']:02d} - {chapter['title']}"], timeout=30)

    dl = run_cmd(
        [nlm_bin, "download", "audio", notebook_id, "--id", audio_id, "--output", str(out_file), "--no-progress"],
        timeout=300,
    )
    if dl.returncode != 0:
        raise RuntimeError(f"Falha no download da cena {scene['sceneNumber']}: {dl.stderr.strip()}")
    return audio_id, meta


def probe_duration_sec(audio_file: pathlib.Path) -> int:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return 0
    proc = subprocess.run(
        [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(audio_file)],
        capture_output=True, text=True,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        try:
            return int(round(float(proc.stdout.strip())))
        except ValueError:
            return 0
    return 0


def select_target(library: dict, gist_state: dict, book_id: str | None, chapter_code: str | None, force: bool):
    books = library.get("books", [])
    if book_id:
        books = [b for b in books if b["id"] == book_id]
    if not books:
        raise ValueError("Nenhum livro encontrado no catalogo.")

    for book in books:
        completed = set(gist_state.get("books", {}).get(book["id"], {}).get("completedChapters", []))
        chapters = book.get("chapters", [])
        if chapter_code:
            ch = next((c for c in chapters if c["code"] == chapter_code), None)
            if not ch:
                raise ValueError(f"Capitulo '{chapter_code}' nao encontrado em {book['id']}.")
            return book, ch

        ready_uncompleted = [c for c in chapters if c.get("status") == "ready" and c["code"] not in completed]
        if ready_uncompleted and not force:
            codes = ", ".join(c["code"] for c in ready_uncompleted)
            log(f"Buffer ativo em {book['title']}: capitulo(s) aguardando conclusao ({codes}). Nada a gerar hoje.")
            return None, None

        next_pending = next((c for c in chapters if c.get("status") == "pending"), None)
        if next_pending:
            return book, next_pending

    log("Todos os capitulos cadastrados ja foram gerados.")
    return None, None


def git_publish(book: dict, chapter: dict) -> None:
    msg = f"feat({book['id']}): adiciona audio masterizado e sync de {chapter['code']}"
    for cmd in (["git", "add", "-A"], ["git", "commit", "-m", msg], ["git", "push", "origin", "main"]):
        proc = run_cmd(cmd, timeout=180)
        if proc.returncode != 0:
            raise RuntimeError(f"Erro em {' '.join(cmd)}: {proc.stderr.strip() or proc.stdout.strip()}")
    log("Publicado no GitHub Pages com sucesso.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Gerador dirigido de capitulos (direcao + NotebookLM + auditoria + masterizacao + alinhamento).")
    parser.add_argument("--book", help="Slug do livro em data/library.json")
    parser.add_argument("--chapter", help="Codigo especifico do capitulo (ex: cap-08)")
    parser.add_argument("--strategy", choices=["auto", "chunked", "single"], default="auto", help="Estrategia: auto/chunked usa todas as cenas de audio_diretor.py.")
    parser.add_argument("--preset", choices=["estudo", "drama", "claro"], default=None, help="Preset de masterizacao.")
    parser.add_argument("--max-retries", type=int, default=1, help="Tentativas extras se cena for reprovada na auditoria.")
    parser.add_argument("--skip-align", action="store_true", help="Nao roda alinhamento Whisper local.")
    parser.add_argument("--force", action="store_true", help="Ignora a trava de buffer de 1 capitulo.")
    parser.add_argument("--dry-run", action="store_true", help="Simula a selecao e gera apenas o roteiro dirigido.")
    parser.add_argument("--no-push", action="store_true", help="Nao faz commit/push automatico.")
    args = parser.parse_args()

    library = load_library()
    gist_state = fetch_gist_progress(library.get("gistId", ""), library.get("gistFile", "leitura-progress.json"))
    book, chapter = select_target(library, gist_state, args.book, args.chapter, args.force)
    if not book or not chapter:
        return 0

    preset = args.preset or detect_book_preset(book)
    word_count = int(chapter.get("wordCount") or 0)
    strategy = args.strategy
    if strategy == "auto":
        strategy = "chunked"

    log(f"Capitulo selecionado: {book['title']} -> {chapter['code']} ({chapter['title']}) | strategy={strategy} | words={word_count} | preset={preset}")

    # 1. Prepara roteiro dirigido e fontes por cena via audio_diretor.py
    prep = run_cmd([sys.executable, str(SCRIPTS_DIR / "audio_diretor.py"), "prepare", "--book", book["id"], "--chapter", chapter["code"]], timeout=120)
    if prep.returncode != 0:
        raise RuntimeError(f"Falha em audio_diretor.py prepare: {prep.stderr.strip()}")
    log(prep.stdout.strip())

    plan_path = ROOT / "chapters" / book["id"] / "audio-script" / f"{chapter['code']}.json"
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    show_spec_path = ROOT / plan["showSpec"]

    if args.dry_run:
        log("Dry-run encerrado com roteiro dirigido pronto (sem acionar NotebookLM).")
        return 0

    nlm_bin = resolve_nlm_bin()
    if not verify_nlm_auth(nlm_bin):
        return 2

    notebook_id = book["notebookId"]
    audio_dir = ROOT / "audio" / book["id"]
    audio_dir.mkdir(parents=True, exist_ok=True)
    final_audio = audio_dir / f"{chapter['code']}.m4a"
    scenes = plan["scenes"] if strategy == "chunked" else [plan["scenes"][0]]
    artifact_ids: list[str] = []

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = pathlib.Path(tmpdir)
        scene_files: list[pathlib.Path] = []
        for sc in scenes:
            md_path = ROOT / sc["file"]
            # Sobe sempre a cena isolada (evita ler o caderno inteiro em capitulos curtos)
            sid = upload_scene_source(nlm_bin, notebook_id, md_path, f"{chapter['code']} Cena {sc['sceneNumber']:02d}")
            out_scene = tmp / f"cena-{sc['sceneNumber']:02d}.m4a"
            attempts = 0
            while True:
                attempts += 1
                aid, _meta = create_and_download_scene(
                    nlm_bin, notebook_id, book, chapter, sc, show_spec_path, out_scene, source_id=sid
                )
                audit_script = SCRIPTS_DIR / "auditar_audio.py"
                if audit_script.exists():
                    aud = run_cmd([sys.executable, str(audit_script), str(out_scene), "--json-out", str(tmp / f"audit-{sc['sceneNumber']:02d}.json")], timeout=120)
                    if aud.returncode == 0 and (tmp / f"audit-{sc['sceneNumber']:02d}.json").exists():
                        rep = json.loads((tmp / f"audit-{sc['sceneNumber']:02d}.json").read_text(encoding="utf-8"))
                        verdict = rep.get("verdict", "APROVADO")
                        log(f"Auditoria cena {sc['sceneNumber']:02d}: score={rep.get('score')} veredito={verdict}")
                        if verdict == "REGENERAR_CENA" and attempts <= args.max_retries:
                            log(f"Regenerando cena {sc['sceneNumber']:02d} (tentativa {attempts + 1})...")
                            continue
                artifact_ids.append(aid)
                scene_files.append(out_scene)
                break

        # 2. Concatena cenas e masteriza em padrao de estudio (56 kbps AAC / 44.1 kHz)
        stitch_cmd = [
            sys.executable, str(SCRIPTS_DIR / "audio_diretor.py"), "stitch",
            "--inputs", *[str(f) for f in scene_files],
            "--output", str(final_audio),
            "--gap", "0.65",
            "--master", "--preset", preset,
        ]
        st = run_cmd(stitch_cmd, timeout=600)
        if st.returncode != 0:
            raise RuntimeError(f"Falha em stitch/master: {st.stderr.strip()}")
        log(st.stdout.strip())

    # 3. Alinhamento local texto-audio via faster-whisper
    sync_url = None
    if not args.skip_align and chapter.get("textUrl"):
        align_cmd = [
            sys.executable, str(SCRIPTS_DIR / "alinhar_audio_texto.py"),
            "--book", book["id"], "--chapter", chapter["code"], "--audio", str(final_audio),
        ]
        al = run_cmd(align_cmd, timeout=900)
        if al.returncode == 0:
            log(al.stdout.strip())
            sync_url = f"./chapters/{book['id']}/sync/{chapter['code']}.json"
        else:
            log(f"Aviso: alinhamento falhou ({al.stderr.strip()[-200:]})")

    # 4. Atualiza library.json
    duration_sec = probe_duration_sec(final_audio) or int(chapter.get("duration") or 0)
    update_fields = {
        "status": "ready",
        "duration": duration_sec,
        "audioUrl": f"./audio/{book['id']}/{chapter['code']}.m4a",
        "audioArtifactId": artifact_ids[0] if artifact_ids else chapter.get("audioArtifactId"),
    }
    if sync_url:
        update_fields["syncUrl"] = sync_url
    chapter.update(update_fields)
    save_library(library)
    log(f"Catalogo atualizado com {chapter['code']} ({duration_sec}s).")

    if not args.no_push:
        git_publish(book, chapter)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        log(f"ERRO FATAL: {exc}")
        raise
