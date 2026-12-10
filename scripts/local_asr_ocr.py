#!/usr/bin/env python3
"""
Local Offline ASR (faster-whisper int8) + Hardsub OCR (rapidocr_onnxruntime) worker.
Designed for 16GB RAM CPU machines (e.g., Ryzen 5 5500GT):
- Each task executes and exits cleanly so the OS immediately reclaims 100% RAM.
- Outputs structured JSON to --out (and prints compact JSON summary to stdout).
"""

import argparse
import glob
import json
import os
import re
import sys
from difflib import SequenceMatcher


def emit_json(payload: dict, out_path: str | None = None) -> None:
    if out_path:
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
    print(json.dumps(payload, ensure_ascii=False))


def _import_rapidocr():
    try:
        from rapidocr import RapidOCR  # type: ignore
        return RapidOCR, "rapidocr"
    except Exception:
        pass
    try:
        from rapidocr_onnxruntime import RapidOCR  # type: ignore
        return RapidOCR, "rapidocr_onnxruntime"
    except Exception:
        return None, ""


def task_check() -> None:
    faster_whisper_ok = False
    rapid_ocr_ok = False
    try:
        import faster_whisper  # noqa: F401
        faster_whisper_ok = True
    except Exception:
        pass
    ocr_cls, _ = _import_rapidocr()
    rapid_ocr_ok = ocr_cls is not None

    emit_json({
        "ok": True,
        "pythonVersion": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "fasterWhisper": faster_whisper_ok,
        "rapidOcr": rapid_ocr_ok,
    })


def load_audio_float32_16k(audio_path: str):
    """
    Decode audio directly to 16kHz mono float32 numpy array without relying on PyAV's
    av.open(..., metadata_errors="ignore"), which fails on PyAV < 11.
    """
    import subprocess
    import wave
    import numpy as np

    # Fast path: standard 16-bit PCM WAV (produced by FFmpeg in localAi.ts)
    try:
        with wave.open(audio_path, "rb") as wf:
            channels = wf.getnchannels()
            sampwidth = wf.getsampwidth()
            framerate = wf.getframerate()
            if sampwidth == 2 and framerate > 0:
                raw = wf.readframes(wf.getnframes())
                pcm = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                if channels > 1 and pcm.size > 0:
                    pcm = pcm.reshape(-1, channels).mean(axis=1)
                if framerate != 16000 and pcm.size > 1:
                    target_len = max(1, int(round(pcm.size * (16000.0 / float(framerate)))))
                    x_old = np.linspace(0.0, 1.0, num=pcm.size, endpoint=False)
                    x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
                    pcm = np.interp(x_new, x_old, pcm).astype(np.float32)
                return np.ascontiguousarray(pcm, dtype=np.float32)
    except Exception:
        pass

    # Fallback 1: decode any format/sample-rate via ffmpeg pipe to 16kHz mono s16le
    ffmpeg_bin = os.environ.get("FFMPEG_PATH") or "ffmpeg"
    try:
        proc = subprocess.run(
            [
                ffmpeg_bin,
                "-nostdin",
                "-v",
                "error",
                "-i",
                audio_path,
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "s16le",
                "-acodec",
                "pcm_s16le",
                "-",
            ],
            capture_output=True,
            check=True,
            timeout=120,
        )
        pcm = np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0
        return np.ascontiguousarray(pcm, dtype=np.float32)
    except Exception:
        pass

    # Fallback 2: PyAV without the PyAV>=11-only metadata_errors argument
    try:
        import av  # type: ignore

        resampler = av.audio.resampler.AudioResampler(format="s16", layout="mono", rate=16000)
        chunks = []
        with av.open(audio_path, mode="r") as container:
            for frame in container.decode(audio=0):
                for out_frame in resampler.resample(frame):
                    chunks.append(out_frame.to_ndarray().reshape(-1))
        if chunks:
            pcm = np.concatenate(chunks).astype(np.float32) / 32768.0
            return np.ascontiguousarray(pcm, dtype=np.float32)
        return np.zeros(0, dtype=np.float32)
    except Exception:
        return audio_path


_WHISPER_HALLUCINATION_RE = re.compile(
    r"(字幕由|请不吝点赞|订阅|感谢观看|歡迎訂閱|点赞投币|Thanks for watching|Subtitles by|Amara\.org|MBC뉴스)",
    re.IGNORECASE,
)


def task_asr(
    audio_path: str,
    model_name: str,
    out_path: str | None,
    cpu_threads: int,
    hint_language: str = "auto",
) -> None:
    if not os.path.exists(audio_path):
        emit_json({"ok": False, "error": f"Audio file not found: {audio_path}"}, out_path)
        sys.exit(1)

    from faster_whisper import WhisperModel

    safe_model = model_name if model_name in ("tiny", "base", "small", "medium") else "small"
    threads = max(1, min(8, cpu_threads or max(2, (os.cpu_count() or 4) // 2)))

    audio_input = load_audio_float32_16k(audio_path)
    if hasattr(audio_input, "size") and int(audio_input.size) == 0:
        emit_json({
            "ok": True,
            "model": safe_model,
            "language": "auto",
            "languageProbability": 0.0,
            "duration": 0.0,
            "segments": [],
        }, out_path)
        return

    model = WhisperModel(
        safe_model,
        device="cpu",
        compute_type="int8",
        cpu_threads=threads,
        num_workers=1,
    )

    transcribe_kwargs: dict = {
        "vad_filter": True,
        "vad_parameters": {
            "min_silence_duration_ms": 200,
            "speech_pad_ms": 240,
            "threshold": 0.28,
        },
        "beam_size": 2,
        "best_of": 2,
        "temperature": 0.0,
        "condition_on_previous_text": False,
        "repetition_penalty": 1.10,
        "no_speech_threshold": 0.68,
        "log_prob_threshold": -1.35,
        "compression_ratio_threshold": 2.35,
    }

    if hint_language == "zh":
        # Lock Chinese directly on first pass so noisy BGM never triggers a slow 2nd full-audio pass
        transcribe_kwargs["language"] = "zh"
        transcribe_kwargs["initial_prompt"] = "以下是普通话视频对话，请准确转录为简体中文并加上标点。"

    segments_gen, info = model.transcribe(audio_input, **transcribe_kwargs)
    raw_segs = list(segments_gen)
    detected_lang = getattr(info, "language", "") or ("zh" if hint_language == "zh" else "auto")
    lang_prob = float(getattr(info, "language_probability", 0.0) or 0.0)

    segments = []
    for seg in raw_segs:
        text = re.sub(r"\s+", " ", (seg.text or "")).strip()
        if not text:
            continue
        if _WHISPER_HALLUCINATION_RE.search(text):
            continue
        start_sec = max(0.0, round(float(seg.start), 2))
        end_sec = max(start_sec + 0.3, round(float(seg.end), 2))
        segments.append({
            "startSec": start_sec,
            "endSec": end_sec,
            "text": text,
        })

    emit_json({
        "ok": True,
        "model": safe_model,
        "language": detected_lang,
        "languageProbability": round(lang_prob, 3),
        "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
        "segments": segments,
    }, out_path)


def normalize_for_compare(text: str) -> str:
    return re.sub(r"[\s\W_]+", "", text.lower(), flags=re.UNICODE)


def is_similar_subtitle(a: str, b: str) -> bool:
    na = normalize_for_compare(a)
    nb = normalize_for_compare(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    if na in nb or nb in na:
        shorter = min(len(na), len(nb))
        longer = max(len(na), len(nb))
        if shorter / max(1, longer) >= 0.65:
            return True
    return SequenceMatcher(None, na, nb).ratio() >= 0.72


def get_image_size(img_path: str) -> tuple[int, int]:
    try:
        import cv2
        img = cv2.imread(img_path)
        if img is not None:
            h, w = img.shape[:2]
            return int(w), int(h)
    except Exception:
        pass
    try:
        from PIL import Image
        with Image.open(img_path) as im:
            return int(im.width), int(im.height)
    except Exception:
        pass
    return 0, 0


def _load_gray_thumb(fpath: str):
    """Load compact grayscale thumbnail of the cropped subtitle strip for ultra-fast change detection."""
    try:
        import cv2
        img = cv2.imread(fpath, cv2.IMREAD_GRAYSCALE)
        if img is not None and img.size > 0:
            return cv2.resize(img, (240, 80), interpolation=cv2.INTER_AREA)
    except Exception:
        pass
    try:
        import numpy as np
        from PIL import Image
        with Image.open(fpath) as im:
            g = im.convert("L").resize((240, 80))
            return np.asarray(g, dtype=np.uint8)
    except Exception:
        pass
    return None


def _is_frame_visually_unchanged(prev_thumb, cur_thumb) -> bool:
    if prev_thumb is None or cur_thumb is None:
        return False
    try:
        import numpy as np
        diff = np.abs(cur_thumb.astype(np.int16) - prev_thumb.astype(np.int16))
        # High-contrast subtitle glyph flips change >0.4% of pixels by >=24 brightness levels
        changed_ratio = float(np.mean(diff >= 24))
        mean_diff = float(np.mean(diff))
        return changed_ratio < 0.0035 and mean_diff < 2.2
    except Exception:
        return False


def _run_ocr_frame(engine, fpath: str) -> list[tuple]:
    raw = engine(fpath)
    items: list[tuple] = []

    # Legacy rapidocr_onnxruntime returns (result_list, elapse)
    if isinstance(raw, tuple):
        res_list = raw[0]
        if res_list:
            for item in res_list:
                if item and len(item) >= 3:
                    items.append((item[0], str(item[1] or "").strip(), float(item[2] or 0.0)))
        return items

    # Modern rapidocr v2/v3 returns RapidOCROutput with .boxes, .txts, .scores
    boxes = getattr(raw, "boxes", None)
    txts = getattr(raw, "txts", None)
    scores = getattr(raw, "scores", None)
    if boxes is not None and txts is not None:
        scores_list = list(scores) if scores is not None else [1.0] * len(txts)
        for idx, txt in enumerate(txts):
            pts = boxes[idx] if idx < len(boxes) else None
            sc = float(scores_list[idx]) if idx < len(scores_list) else 1.0
            pts_list = pts.tolist() if hasattr(pts, "tolist") else pts
            items.append((pts_list, str(txt or "").strip(), sc))
        return items

    if isinstance(raw, list):
        for item in raw:
            if item and len(item) >= 3:
                items.append((item[0], str(item[1] or "").strip(), float(item[2] or 0.0)))
    return items


def task_ocr(
    frames_dir: str,
    fps: float,
    y_offset_pct: float,
    h_ratio_pct: float,
    out_path: str | None,
) -> None:
    if not os.path.isdir(frames_dir):
        emit_json({"ok": False, "error": f"Frames dir not found: {frames_dir}"}, out_path)
        sys.exit(1)

    ocr_cls, _ = _import_rapidocr()
    if ocr_cls is None:
        emit_json({"ok": False, "error": "Neither rapidocr nor rapidocr_onnxruntime is installed"}, out_path)
        sys.exit(1)

    engine = ocr_cls()
    frame_paths = sorted(glob.glob(os.path.join(frames_dir, "*.jpg")))
    if not frame_paths:
        frame_paths = sorted(glob.glob(os.path.join(frames_dir, "*.png")))

    safe_fps = max(0.2, float(fps or 1.0))
    frame_step = 1.0 / safe_fps

    # Collect individual OCR boxes so we can filter out corner watermarks / edge signs
    # and compute a TIGHT bounding box around actual centered Chinese subtitle lines.
    candidate_boxes: list[dict] = []

    raw_cues: list[dict] = []
    cached_w, cached_h = 0, 0
    prev_thumb = None
    prev_had_text = False
    consecutive_skips = 0

    for idx, fpath in enumerate(frame_paths):
        if cached_w <= 0 or cached_h <= 0:
            cached_w, cached_h = get_image_size(fpath)

        ts = round(idx * frame_step, 2)
        cur_thumb = _load_gray_thumb(fpath)
        # Skip heavy ONNX OCR if subtitle band pixels barely changed (re-verify at least once every 4 frames)
        if prev_thumb is not None and consecutive_skips < 4 and _is_frame_visually_unchanged(prev_thumb, cur_thumb):
            consecutive_skips += 1
            if prev_had_text and raw_cues:
                raw_cues[-1]["endSec"] = round(ts + frame_step, 2)
            continue

        consecutive_skips = 0
        prev_thumb = cur_thumb

        ocr_items = _run_ocr_frame(engine, fpath)
        if not ocr_items:
            prev_had_text = False
            continue

        lines = []
        for pts, txt, score in ocr_items:
            if score < 0.48 or not txt:
                continue
            # Filter tiny single-symbol noise / watermarks (keep valid 1-char CJK exclamations/words if high confidence)
            clean_cmp = normalize_for_compare(txt)
            has_cjk_char = bool(re.search(r"[\u4e00-\u9fff]", txt))
            if len(clean_cmp) < 1 or (not has_cjk_char and len(clean_cmp) < 2):
                continue
            lines.append((pts, txt, score))

            if cached_w > 0 and cached_h > 0 and pts:
                try:
                    xs = [float(p[0]) for p in pts]
                    ys = [float(p[1]) for p in pts]
                    bx1 = max(0.0, min(100.0, (min(xs) / cached_w) * 100.0))
                    bx2 = max(0.0, min(100.0, (max(xs) / cached_w) * 100.0))
                    by1_crop = max(0.0, min(100.0, (min(ys) / cached_h) * 100.0))
                    by2_crop = max(0.0, min(100.0, (max(ys) / cached_h) * 100.0))
                    # Project cropped Y back to full video frame percent
                    by1_full = y_offset_pct + (by1_crop / 100.0) * h_ratio_pct
                    by2_full = y_offset_pct + (by2_crop / 100.0) * h_ratio_pct
                    cx = (bx1 + bx2) * 0.5
                    cy = (by1_full + by2_full) * 0.5
                    has_cjk = bool(re.search(r"[\u4e00-\u9fff]", txt))
                    candidate_boxes.append({
                        "bx1": bx1,
                        "bx2": bx2,
                        "by1": by1_full,
                        "by2": by2_full,
                        "cx": cx,
                        "cy": cy,
                        "has_cjk": has_cjk,
                    })
                except Exception:
                    pass

        if not lines:
            prev_had_text = False
            continue

        prev_had_text = True
        # Sort lines top-to-bottom by box Y
        lines.sort(key=lambda it: float(it[0][0][1]) if it[0] else 0.0)
        joined_text = " ".join(it[1] for it in lines).strip()

        if raw_cues:
            prev = raw_cues[-1]
            if (ts - prev["endSec"]) <= (frame_step * 2.2) and is_similar_subtitle(prev["text"], joined_text):
                prev["endSec"] = round(ts + frame_step, 2)
                # Keep the cleaner/longer OCR read
                if len(joined_text) > len(prev["text"]):
                    prev["text"] = joined_text
                continue

        raw_cues.append({
            "startSec": ts,
            "endSec": round(ts + max(0.8, frame_step * 1.5), 2),
            "text": joined_text,
        })

    # Compute tight hardsub box:
    # 1. Prefer boxes containing CJK characters if any exist (ignores English/ID watermarks & handles)
    # 2. Ignore extreme corner-only boxes (e.g. channel logo strictly on far left <22% or far right >78%)
    # 3. Cluster around the median subtitle Y-band so upper UI cards don't stretch height/width
    detected_box = None
    cjk_boxes = [b for b in candidate_boxes if b["has_cjk"]]
    pool = cjk_boxes if cjk_boxes else candidate_boxes
    centered_pool = [
        b for b in pool
        if (24.0 <= b["cx"] <= 76.0) or (b["bx1"] < 52.0 and b["bx2"] > 48.0)
    ]
    active_boxes = centered_pool if centered_pool else pool

    if active_boxes:
        sorted_cys = sorted(b["cy"] for b in active_boxes)
        median_cy = sorted_cys[len(sorted_cys) // 2]
        band_boxes = [b for b in active_boxes if abs(b["cy"] - median_cy) <= 12.0]
        if not band_boxes:
            band_boxes = active_boxes

        xs1 = sorted(b["bx1"] for b in band_boxes)
        xs2 = sorted(b["bx2"] for b in band_boxes)
        ys1 = sorted(b["by1"] for b in band_boxes)
        ys2 = sorted(b["by2"] for b in band_boxes)

        # Reject single-frame edge outliers when we have enough samples
        trim = 1 if len(band_boxes) >= 6 else 0
        min_x_pct = xs1[trim]
        max_x_pct = xs2[-1 - trim]
        min_y_pct = ys1[trim]
        max_y_pct = ys2[-1 - trim]

        if max_x_pct > min_x_pct and max_y_pct > min_y_pct:
            pad_x = 1.2
            pad_y = 1.0
            x_p = max(1.0, min(45.0, min_x_pct - pad_x))
            y_p = max(40.0, min(92.0, min_y_pct - pad_y))
            w_p = max(16.0, min(98.0 - x_p, (max_x_pct - min_x_pct) + pad_x * 2.0))
            h_p = max(4.0, min(min(28.0, 98.0 - y_p), (max_y_pct - min_y_pct) + pad_y * 2.0))
            detected_box = {
                "hasHardsub": True,
                "xPercent": round(x_p, 1),
                "yPercent": round(y_p, 1),
                "wPercent": round(w_p, 1),
                "hPercent": round(h_p, 1),
            }

    emit_json({
        "ok": True,
        "framesScanned": len(frame_paths),
        "segments": raw_cues,
        "detectedBox": detected_box,
    }, out_path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Local Offline ASR & Hardsub OCR Worker")
    parser.add_argument("--task", required=True, choices=["check", "asr", "ocr"])
    parser.add_argument("--audio", default="")
    parser.add_argument("--model", default="small")
    parser.add_argument("--cpu-threads", type=int, default=6)
    parser.add_argument("--hint-language", default="auto")
    parser.add_argument("--frames-dir", default="")
    parser.add_argument("--fps", type=float, default=2.0)
    parser.add_argument("--y-offset-pct", type=float, default=65.0)
    parser.add_argument("--h-ratio-pct", type=float, default=35.0)
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    out_path = args.out or None
    try:
        if args.task == "check":
            task_check()
        elif args.task == "asr":
            task_asr(args.audio, args.model, out_path, args.cpu_threads, args.hint_language)
        elif args.task == "ocr":
            task_ocr(args.frames_dir, args.fps, args.y_offset_pct, args.h_ratio_pct, out_path)
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)}, out_path)
        sys.exit(1)


if __name__ == "__main__":
    main()
