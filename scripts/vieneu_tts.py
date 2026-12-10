#!/usr/bin/env python3
"""
VieNeu-TTS offline helper for GaConPro / BiliBatch Studio.
Supports preset listing, warmup download, single WAV synthesis,
fast batch synthesis, and persistent --worker JSON-lines mode.
"""
import argparse
import json
import os
import sys
from pathlib import Path

os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


def _configure_stdio_utf8() -> None:
    for stream_name in ("stdin", "stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _apply_thread_env(threads: int) -> None:
    if threads and threads > 0:
        t = str(threads)
        os.environ["OMP_NUM_THREADS"] = t
        os.environ["OPENBLAS_NUM_THREADS"] = t
        os.environ["MKL_NUM_THREADS"] = t
        os.environ["VECLIB_MAXIMUM_THREADS"] = t
        os.environ["NUMEXPR_NUM_THREADS"] = t


_VOICE_CACHE: dict[str, str | None] = {}


def _select_voice(tts, voices, requested_voice: str | None) -> str | None:
    cache_key = (requested_voice or "").strip()
    if cache_key in _VOICE_CACHE:
        return _VOICE_CACHE[cache_key]

    if not voices:
        _VOICE_CACHE[cache_key] = None
        return None

    ids = [v[1] for v in voices if len(v) >= 2]
    if not ids:
        _VOICE_CACHE[cache_key] = None
        return None

    resolved: str | None = None
    if cache_key:
        req = cache_key
        if req in ids:
            resolved = req
        else:
            req_lower = req.lower()
            for vid in ids:
                if vid.lower() == req_lower:
                    resolved = vid
                    break
            if not resolved:
                for desc, vid in voices:
                    if req_lower in vid.lower() or req_lower in str(desc).lower():
                        resolved = vid
                        break

        if not resolved:
            female_hints = (
                "kore", "zephyr", "aoede", "leda", "callirrhoe", "autonoe", "despina",
                "erinome", "laomedeia", "achernar", "gacrux", "pulcherrima", "vindemiatrix",
                "sadachbia", "sulafat", "nữ", "nu", "female", "chị", "cô",
            )
            male_hints = (
                "puck", "charon", "fenrir", "orus", "enceladus", "iapetus", "umbriel",
                "algieba", "algenib", "rasalgethi", "alnilam", "schedar", "achird",
                "zubenelgenubi", "sadaltager", "nam", "male", "anh", "chú", "bác",
            )
            want_female = any(h in req_lower for h in female_hints)
            want_male = any(h in req_lower for h in male_hints)

            def is_northern(meta_text: str) -> bool:
                return any(k in meta_text for k in ("bắc", "bac", "hanoi", "hà nội", "ha noi", "north"))

            if want_female or want_male:
                for prefer_north in (True, False):
                    for desc, vid in voices:
                        meta = f"{vid} {desc}".lower()
                        if prefer_north and not is_northern(meta):
                            continue
                        if want_female and ("nữ" in meta or "female" in meta or "nu " in meta):
                            resolved = vid
                            break
                        if want_male and ("nam" in meta or "male" in meta):
                            resolved = vid
                            break
                    if resolved:
                        break

            if not resolved and any(k in req_lower for k in ("bắc", "bac", "hanoi", "hà nội", "north")):
                for desc, vid in voices:
                    if is_northern(f"{vid} {desc}".lower()):
                        resolved = vid
                        break

    if not resolved:
        default_v = getattr(tts, "_default_voice", None)
        if default_v and default_v in ids:
            resolved = default_v
        else:
            resolved = ids[0]

    _VOICE_CACHE[cache_key] = resolved
    return resolved


def _init_tts(mode: str, precision: str = "fp32"):
    from vieneu import Vieneu

    chosen = mode.strip().lower() if mode else "v3turbo"
    if chosen in ("auto", "standard", "default", "turbo"):
        chosen = "v3turbo"

    if chosen == "v3turbo":
        try:
            return Vieneu(mode="v3turbo", backend="auto", precision=precision), "v3turbo"
        except Exception:
            return Vieneu(mode="v3turbo", backend="onnx", precision=precision), "v3turbo"
    return Vieneu(mode="v3nano"), "v3nano"


def _emit_json(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def _synthesize_one(tts, voices, text: str, out_path: str, req_voice: str | None):
    resolved_voice = _select_voice(tts, voices, req_voice)
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    wav = tts.infer(text=text, voice=resolved_voice, apply_watermark=False)
    tts.save(wav, out_path)
    ok = Path(out_path).exists() and Path(out_path).stat().st_size > 1000
    return ok, resolved_voice


def main():
    _configure_stdio_utf8()

    parser = argparse.ArgumentParser(description="VieNeu-TTS offline runner")
    parser.add_argument("--mode", default="v3turbo", help="v3turbo (23+ voices, 48kHz) | v3nano | auto")
    parser.add_argument("--precision", default="fp32", help="fp32 | int8 (for v3turbo ONNX)")
    parser.add_argument("--threads", type=int, default=0, help="CPU intra-op threads per worker (0=auto)")
    parser.add_argument("--list-voices", action="store_true", help="List available preset voices as JSON")
    parser.add_argument("--warmup", action="store_true", help="Pre-download and warm up offline model")
    parser.add_argument("--worker", action="store_true", help="Run persistent stdin/stdout JSON-lines TTS worker")
    parser.add_argument("--text-file", help="UTF-8 text file to synthesize")
    parser.add_argument("--out", help="Output .wav path")
    parser.add_argument("--voice", default="", help="Preset voice ID or hint")
    parser.add_argument("--batch-json", help="JSON file of [{text, out, voice}] items")
    args = parser.parse_args()

    _apply_thread_env(args.threads)

    try:
        tts, active_mode = _init_tts(args.mode, args.precision)
    except Exception as exc:
        fallback_mode = "v3nano" if args.mode in ("v3turbo", "auto", "standard", "default") else "v3turbo"
        try:
            tts, active_mode = _init_tts(fallback_mode, args.precision)
        except Exception as exc2:
            _emit_json({"ok": False, "error": f"Không khởi tạo được VieNeu-TTS: {exc} | {exc2}"})
            sys.exit(1)

    voices = tts.list_preset_voices() or []

    if args.list_voices:
        _emit_json({
            "ok": True,
            "mode": active_mode,
            "sampleRate": getattr(tts, "sample_rate", 24000),
            "voices": [{"description": str(desc), "id": str(vid)} for desc, vid in voices],
        })
        return

    if args.warmup:
        _emit_json({
            "ok": True,
            "mode": active_mode,
            "sampleRate": getattr(tts, "sample_rate", 24000),
            "voicesCount": len(voices),
        })
        return

    if args.worker:
        _emit_json({
            "ready": True,
            "mode": active_mode,
            "sampleRate": getattr(tts, "sample_rate", 24000),
            "voicesCount": len(voices),
        })
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get("id")
                op = req.get("op")
                if op == "ping":
                    _emit_json({"id": req_id, "ok": True, "pong": True})
                    continue
                if op == "quit":
                    _emit_json({"id": req_id, "ok": True, "bye": True})
                    break

                text = str(req.get("text") or "").strip()
                out_path = str(req.get("out") or "").strip()
                req_voice = str(req.get("voice") or args.voice or "").strip() or None
                if not text or not out_path:
                    _emit_json({"id": req_id, "ok": False, "error": "empty text or out"})
                    continue

                ok, resolved_voice = _synthesize_one(tts, voices, text, out_path, req_voice)
                _emit_json({"id": req_id, "ok": ok, "out": out_path, "voice": resolved_voice})
            except Exception as exc:
                _emit_json({"id": req_id, "ok": False, "error": str(exc)})
        return

    if args.batch_json:
        items = json.loads(Path(args.batch_json).read_text(encoding="utf-8"))
        results = []
        for idx, item in enumerate(items):
            text = str(item.get("text") or "").strip()
            out_path = str(item.get("out") or "").strip()
            req_voice = str(item.get("voice") or args.voice or "").strip() or None
            if not text or not out_path:
                entry = {"index": idx, "ok": False, "error": "empty text or out"}
                results.append(entry)
                _emit_json({"progress": True, **entry})
                continue
            try:
                ok, resolved_voice = _synthesize_one(tts, voices, text, out_path, req_voice)
                entry = {"index": idx, "ok": ok, "out": out_path, "voice": resolved_voice}
            except Exception as exc:
                entry = {"index": idx, "ok": False, "error": str(exc)}
            results.append(entry)
            _emit_json({"progress": True, **entry})

        _emit_json({"ok": True, "mode": active_mode, "results": results})
        return

    if args.text_file and args.out:
        text = Path(args.text_file).read_text(encoding="utf-8").strip()
        if not text:
            _emit_json({"ok": False, "error": "Nội dung đọc trống."})
            sys.exit(1)
        ok, resolved_voice = _synthesize_one(tts, voices, text, args.out, args.voice or None)
        _emit_json({
            "ok": ok,
            "mode": active_mode,
            "voice": resolved_voice,
            "out": args.out,
        })
        if not ok:
            sys.exit(1)
        return

    parser.print_help()
    sys.exit(1)


if __name__ == "__main__":
    main()
