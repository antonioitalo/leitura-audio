"""Testes unitarios da pipeline de audio (direcao, masterizacao e alinhamento DP)."""

from __future__ import annotations

import pathlib
import sys
import unittest

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

from alinhar_audio_texto import align_segments_to_blocks  # noqa: E402
from audio_diretor import build_scene_prompt, build_show_spec, choose_scene_arc, segment_blocks_into_scenes  # noqa: E402
from masterizar_audio import parse_ebur128_summary, sculpt_pauses_array  # noqa: E402


class TestAudioDirector(unittest.TestCase):
    def test_scene_segmentation_covers_all_blocks_and_respects_headings(self):
        blocks = [
            {"type": "heading", "text": "Secao Um"},
            {"type": "paragraph", "text": " ".join(["palavra"] * 300)},
            {"type": "paragraph", "text": " ".join(["contexto"] * 280)},
            {"type": "heading", "text": "Secao Dois"},
            {"type": "paragraph", "text": " ".join(["argumento"] * 400)},
            {"type": "paragraph", "text": " ".join(["conclusao"] * 320)},
        ]
        scenes = segment_blocks_into_scenes(blocks, target_words=750, min_words=420, max_words=980)
        self.assertGreaterEqual(len(scenes), 2)
        covered = [idx for sc in scenes for idx, _ in sc["blocks"]]
        self.assertEqual(covered, list(range(len(blocks))))
        # Secao Dois deve iniciar uma nova cena
        self.assertEqual(scenes[1]["blockStart"], 3)

    def test_scene_prompt_has_no_dashes_and_contrasts_arcs(self):
        book = {"title": "Livro Teste", "author": "Autor", "genres": ["Filosofia"]}
        chapter = {"number": 1, "code": "cap-01", "title": "Abertura"}
        show = build_show_spec(book, "nao-ficcao-fiel")
        arc1 = choose_scene_arc(0, 3, "texto inicial", "", "nao-ficcao-fiel")
        arc2 = choose_scene_arc(1, 3, "texto do meio", arc1[0], "nao-ficcao-fiel")
        arc3 = choose_scene_arc(2, 3, "texto final", arc2[0], "nao-ficcao-fiel")
        self.assertNotEqual(arc1[0], arc2[0])
        self.assertNotEqual(arc2[0], arc3[0])
        scene = {
            "sceneNumber": 1,
            "blockStart": 0,
            "blockEnd": 1,
            "wordCount": 120,
            "blocks": [(0, {"type": "paragraph", "text": "Exemplo concreto com cisne negro."})],
        }
        prompt = build_scene_prompt(book, chapter, scene, 3, "nao-ficcao-fiel", arc1, [], show)
        self.assertNotIn("\u2014", prompt)
        self.assertNotIn("\u2013", prompt)
        self.assertIn("[BLOCO 01]", prompt)
        self.assertIn("Use ONLY facts", prompt)


class TestMasteringDSP(unittest.TestCase):
    def test_pause_sculpting_preserves_short_breath_and_trims_long_silence(self):
        sr = 16000
        t_tone = np.linspace(0, 0.5, int(sr * 0.5), endpoint=False, dtype=np.float32)
        tone = 0.25 * np.sin(2 * np.pi * 220 * t_tone)
        short_breath = np.zeros(int(sr * 0.25), dtype=np.float32)
        long_gap = np.zeros(int(sr * 2.40), dtype=np.float32)
        audio = np.concatenate([tone, short_breath, tone, long_gap, tone])

        out, stats = sculpt_pauses_array(audio, sr, keep_s=0.42, slope=0.45, mid_max_s=1.20, cap_s=0.85, fade_ms=25.0)
        orig_dur = len(audio) / sr
        new_dur = len(out) / sr
        self.assertEqual(stats["silences_trimmed"], 1)
        self.assertGreater(stats["seconds_saved"], 1.3)
        self.assertLess(new_dur, orig_dur - 1.3)
        # Sem NaN/Inf e sem clipping
        self.assertTrue(np.isfinite(out).all())
        self.assertLessEqual(float(np.max(np.abs(out))), 1.0)

    def test_ebur128_summary_parser_reads_final_summary(self):
        sample = """
[Parsed_ebur128_0] t: 10.0  TARGET:-23 LUFS  I: -19.5 LUFS  LRA: 2.0 LU
[Parsed_ebur128_0] Summary:

  Integrated loudness:
    I:         -16.1 LUFS
    Threshold: -26.5 LUFS

  Loudness range:
    LRA:         5.4 LU

  True peak:
    Peak:       -1.5 dBFS
"""
        parsed = parse_ebur128_summary(sample)
        self.assertAlmostEqual(parsed["integrated_lufs"], -16.1)
        self.assertAlmostEqual(parsed["lra_lu"], 5.4)
        self.assertAlmostEqual(parsed["true_peak_dbfs"], -1.5)


class TestAlignmentDP(unittest.TestCase):
    def test_alignment_tracks_paraphrase_and_marks_commentary(self):
        blocks = [
            {"index": 0, "type": "paragraph", "text": "Na sala do tribunal em Sao Petersburgo, os juizes liam o jornal sobre o falecimento de Ivan Ilitch."},
            {"index": 1, "type": "paragraph", "text": "Piotr Ivanovitch pensou logo na promocao e na transferencia do cunhado para a capital."},
            {"index": 2, "type": "paragraph", "text": "Schwarz piscou discretamente e lembrou a partida de uiste marcada para a noite."},
            {"index": 3, "type": "paragraph", "text": "Todos lamentavam a perda formalmente, mas cada um calculava seu proprio interesse imediato."},
        ]
        raw_segs = [
            {"start": 0.0, "end": 10.0, "text": "Na sala do tribunal em Sao Petersburgo os juizes leram no jornal que Ivan Ilitch faleceu."},
            {"start": 10.2, "end": 22.0, "text": "Agora vamos observar rapidamente como o narrador satiriza a hipocrisia social da burocracia moderna com humor sutil."},
            {"start": 22.2, "end": 32.0, "text": "Logo Piotr Ivanovitch pensou na promocao e na transferencia do cunhado para a capital."},
            {"start": 32.3, "end": 42.0, "text": "Schwarz piscou e lembrou da partida de uiste marcada para aquela noite."},
            {"start": 42.2, "end": 52.0, "text": "Formalmente lamentavam a perda mas cada colega calculava seu proprio interesse."},
        ]
        res = align_segments_to_blocks(blocks, raw_segs, duration_s=52.0)
        text_blocks = [s["blockIndex"] for s in res["segments"] if s["kind"] == "text"]
        self.assertEqual(text_blocks, [0, 1, 2, 3])
        comm_segs = [s for s in res["segments"] if s["kind"] == "commentary"]
        self.assertGreaterEqual(len(comm_segs), 1)
        self.assertGreaterEqual(res["stats"]["confidence"], 0.45)


from cinema_diretor import (  # noqa: E402
    INLINE_PROSODY_TAGS,
    INLINE_SFX_TAGS,
    SENTENCE_EMOTION_TAGS,
    SENTENCE_PROSODY_TAGS,
    SENTENCE_STYLE_TAGS,
    build_default_cast,
    build_screenplay,
    validate_higgs_tags,
    validate_screenplay,
)
from mixar_audiobook import build_exact_sync_payload, compute_duck_envelope  # noqa: E402
from preparar_voz_ref import build_ref_ffmpeg_cmd  # noqa: E402
from sintetizar_audiobook import build_higgs_api_payload, build_higgs_cpp_cmd, turn_cache_key  # noqa: E402


class TestCinemaSonoroV2(unittest.TestCase):
    def test_official_43_tag_catalog_and_sfx_spacing_rule(self):
        all_tags = (
            SENTENCE_EMOTION_TAGS
            | SENTENCE_STYLE_TAGS
            | SENTENCE_PROSODY_TAGS
            | INLINE_PROSODY_TAGS
            | INLINE_SFX_TAGS
        )
        self.assertEqual(len(all_tags), 43)

        self.assertEqual(validate_higgs_tags("<|emotion:contemplation|><|prosody:expressive_high|>Ola.<|sfx:laughter|>Haha!"), [])
        bad_tag_errs = validate_higgs_tags("<|emotion:inexistente|>Ola")
        self.assertTrue(any("inexistente" in err or "invalida" in err for err in bad_tag_errs))
        sfx_space_errs = validate_higgs_tags("<|sfx:laughter|> ha")
        self.assertGreaterEqual(len(sfx_space_errs), 1)

    def test_build_screenplay_preserves_literal_block_indices(self):
        book = {"id": "livro-teste", "title": "Teste", "language": "pt"}
        cast = build_default_cast(book, mode="drama")
        chapter_data = {
            "chapterCode": "cap-01",
            "title": "Abertura",
            "blocks": [
                {"type": "heading", "text": "Capitulo I"},
                {"type": "paragraph", "text": "Meus senhores, morreu Ivan Ilitch!"},
                {"type": "figure", "src": "./img.webp"},
                {"type": "paragraph", "text": '"Quando isso aconteceu?" perguntou Piotr.'},
            ],
        }
        sp = build_screenplay(book, chapter_data, cast, style="drama")
        ok, errs = validate_screenplay(sp, cast)
        self.assertTrue(ok, errs)
        block_indices = [t["blockIndex"] for t in sp["turns"]]
        self.assertEqual(block_indices, [0, 1, 3])
        for t in sp["turns"]:
            self.assertEqual(validate_higgs_tags(t["taggedText"]), [])

    def test_preparar_voz_ref_command(self):
        cmd = build_ref_ffmpeg_cmd(
            "ffmpeg",
            pathlib.Path("in.m4a"),
            pathlib.Path("out.wav"),
            start_s=2.5,
            duration_s=8.0,
            sample_rate=24000,
            target_lufs=-18.0,
        )
        joined = " ".join(cmd)
        self.assertIn("-ar 24000", joined)
        self.assertIn("-ac 1", joined)
        self.assertIn("pcm_s16le", joined)
        self.assertIn("loudnorm=I=-18.0", joined)
        self.assertIn("-ss 2.500", joined)
        self.assertIn("-t 8.000", joined)

    def test_sintetizar_payload_cmd_and_cache_key(self):
        char = {"refWav": "/tmp/ref.wav", "refText": "Texto ref.", "temperature": 0.75}
        payload = build_higgs_api_payload("<|emotion:warmth|>Ola", char)
        self.assertEqual(payload["input"], "<|emotion:warmth|>Ola")
        self.assertEqual(payload["temperature"], 0.75)
        self.assertEqual(payload["references"][0]["audio_path"], "/tmp/ref.wav")
        self.assertEqual(payload["references"][0]["text"], "Texto ref.")

        cmd = build_higgs_cpp_cmd(
            "/bin/higgs_cli",
            "/models/higgs.gguf",
            "Ola",
            "/tmp/ref.wav",
            pathlib.Path("/tmp/out.wav"),
            ref_text="Texto ref.",
            temperature=0.75,
            seed=7,
        )
        self.assertIn("--model", cmd)
        self.assertIn("--ref-text", cmd)
        self.assertIn("--seed", cmd)
        self.assertIn("7", cmd)

        turn = {"speaker": "narrador", "taggedText": "<|emotion:calm|>Teste"}
        k1 = turn_cache_key(turn, char, "higgs-cpp", 42)
        k2 = turn_cache_key(turn, char, "higgs-cpp", 42)
        k3 = turn_cache_key(turn, char, "higgs-cpp", 99)
        self.assertEqual(k1, k2)
        self.assertNotEqual(k1, k3)

    def test_mixar_duck_envelope_and_exact_sync(self):
        sr = 16000
        silence = np.zeros(sr, dtype=np.float32)
        t = np.linspace(0, 1.0, sr, endpoint=False, dtype=np.float32)
        speech = 0.4 * np.sin(2 * np.pi * 240 * t)
        voice = np.concatenate([silence, speech, silence])
        env = compute_duck_envelope(voice, sr, base_db=-28.0, duck_db=-8.0)
        self.assertEqual(len(env), len(voice))
        gain_sil = float(np.mean(env[: int(sr * 0.5)]))
        gain_sp = float(np.mean(env[int(sr * 1.2) : int(sr * 1.8)]))
        self.assertLess(gain_sp, gain_sil)

        sync = build_exact_sync_payload(
            [
                {"blockIndex": 0, "start": 0.0, "end": 3.2, "speaker": "narrador"},
                {"blockIndex": 1, "start": 3.55, "end": 8.1, "speaker": "personagem_1"},
            ],
            duration_s=8.5,
            book_id="ivan-ilitch",
            chapter_code="cap-01",
            audio_rel="./audio/ivan-ilitch/cap-01.m4a",
        )
        self.assertEqual(sync["stats"]["coverage"], 1.0)
        self.assertEqual(sync["stats"]["confidence"], 1.0)
        self.assertEqual(sync["stats"]["commentaryPct"], 0.0)
        self.assertEqual(sync["blockStart"], {"0": 0.0, "1": 3.55})
        self.assertLess(sync["segments"][0]["start"], sync["segments"][1]["start"])


if __name__ == "__main__":
    unittest.main()

