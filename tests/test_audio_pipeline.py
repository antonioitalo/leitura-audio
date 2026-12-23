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


if __name__ == "__main__":
    unittest.main()
