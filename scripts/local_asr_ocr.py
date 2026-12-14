#!/usr/bin/env python3
"""
Local Offline ASR (faster-whisper int8) + Hardsub OCR (rapidocr_onnxruntime) worker.
Designed for 16GB RAM CPU machines (e.g., Ryzen 5 5500GT):
- Each task executes and exits cleanly so the OS immediately reclaims 100% RAM.
- Outputs structured JSON to --out (and prints compact JSON summary to stdout).
"""

import argparse
import glob
import inspect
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
            "min_silence_duration_ms": 280,
            "speech_pad_ms": 140,
            "threshold": 0.34,
        },
        "word_timestamps": True,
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
        raw_start = float(seg.start)
        raw_end = float(seg.end)
        words = [
            w for w in (getattr(seg, "words", None) or [])
            if getattr(w, "start", None) is not None and getattr(w, "end", None) is not None
        ]
        if words:
            w_start = float(words[0].start)
            w_end = float(words[-1].end)
            if w_end >= w_start:
                raw_start = max(raw_start, w_start)
                raw_end = min(raw_end, w_end + 0.08)
        start_sec = max(0.0, round(raw_start, 2))
        end_sec = max(start_sec + 0.3, round(raw_end, 2))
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


def _load_frame_bgr_gray_thumb(fpath: str, thumb_band: tuple[int, int] | None = None):
    """Load BGR + grayscale image once (Unicode-safe) plus compact 192x48 thumbnail for fast diff checks."""
    try:
        import cv2
        import numpy as np

        data = np.fromfile(fpath, dtype=np.uint8)
        bgr = cv2.imdecode(data, cv2.IMREAD_COLOR) if data.size > 0 else cv2.imread(fpath)
        if bgr is not None and bgr.size > 0:
            h, w = bgr.shape[:2]
            gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
            if thumb_band is not None:
                by1, by2 = thumb_band
                roi = gray[max(0, by1) : min(h, by2), :]
                src_for_thumb = roi if roi.size > 0 else gray
            else:
                src_for_thumb = gray
            thumb = cv2.resize(src_for_thumb, (192, 48), interpolation=cv2.INTER_AREA)
            return bgr, gray, thumb, int(w), int(h)
    except Exception:
        pass
    try:
        import numpy as np
        from PIL import Image

        with Image.open(fpath) as im:
            rgb = im.convert("RGB")
            arr_rgb = np.asarray(rgb, dtype=np.uint8)
            bgr = arr_rgb[:, :, ::-1].copy()
            gray = np.asarray(rgb.convert("L"), dtype=np.uint8)
            h, w = gray.shape[:2]
            if thumb_band is not None:
                by1, by2 = thumb_band
                roi = gray[max(0, by1) : min(h, by2), :]
                src_for_thumb = roi if roi.size > 0 else gray
            else:
                src_for_thumb = gray
            thumb_pil = Image.fromarray(src_for_thumb).resize((192, 48))
            thumb = np.asarray(thumb_pil, dtype=np.uint8)
            return bgr, gray, thumb, int(w), int(h)
    except Exception:
        pass
    return None, None, None, 0, 0


def _compute_strip_thumb(gray_img, thumb_band: tuple[int, int] | None = None):
    if gray_img is None:
        return None
    try:
        import cv2

        h = gray_img.shape[0]
        if thumb_band is not None:
            by1, by2 = thumb_band
            roi = gray_img[max(0, by1) : min(h, by2), :]
            src = roi if roi.size > 0 else gray_img
        else:
            src = gray_img
        return cv2.resize(src, (192, 48), interpolation=cv2.INTER_AREA)
    except Exception:
        return None


def _tighten_box_with_ink(gray_img, x1_px: float, y1_px: float, x2_px: float, y2_px: float) -> tuple[float, float, float, float]:
    """Trim RapidOCR DBNet unclip padding tightly around actual glyph strokes without clipping outlines."""
    if gray_img is None:
        return x1_px, y1_px, x2_px, y2_px
    try:
        import numpy as np
        img_h, img_w = gray_img.shape[:2]
        ix1 = max(0, min(img_w - 1, int(round(x1_px))))
        iy1 = max(0, min(img_h - 1, int(round(y1_px))))
        ix2 = max(ix1 + 1, min(img_w, int(round(x2_px))))
        iy2 = max(iy1 + 1, min(img_h, int(round(y2_px))))
        roi = gray_img[iy1:iy2, ix1:ix2]
        rh, rw = roi.shape[:2]
        if rh < 12 or rw < 16:
            return x1_px, y1_px, x2_px, y2_px

        roi_i16 = roi.astype(np.int16)
        gx = np.abs(np.diff(roi_i16, axis=1))
        gy = np.abs(np.diff(roi_i16, axis=0))

        # Per-row and per-column stroke energy (88th percentile ignores single-pixel JPEG speckle)
        row_gx = np.percentile(gx, 88, axis=1)
        row_gy = np.empty(rh, dtype=np.float32)
        row_gy[:-1] = np.percentile(gy, 88, axis=1)
        row_gy[-1] = row_gy[-2] if rh >= 2 else 0.0
        row_score = np.maximum(row_gx, row_gy)

        col_gy = np.percentile(gy, 88, axis=0)
        col_gx = np.empty(rw, dtype=np.float32)
        col_gx[:-1] = np.percentile(gx, 88, axis=0)
        col_gx[-1] = col_gx[-2] if rw >= 2 else 0.0
        col_score = np.maximum(col_gy, col_gx)

        peak_y = float(np.percentile(row_score, 90))
        peak_x = float(np.percentile(col_score, 90))
        if peak_y < 18.0 or peak_x < 18.0:
            return x1_px, y1_px, x2_px, y2_px

        thr_y = peak_y * 0.24
        thr_x = peak_x * 0.22
        max_v_trim = max(0, int(rh * 0.18))
        max_h_trim = max(0, int(rw * 0.08))

        top_idx = 0
        while top_idx < max_v_trim and row_score[top_idx] < thr_y:
            top_idx += 1
        bot_idx = rh - 1
        while (rh - 1 - bot_idx) < max_v_trim and row_score[bot_idx] < thr_y:
            bot_idx -= 1

        left_idx = 0
        while left_idx < max_h_trim and col_score[left_idx] < thr_x:
            left_idx += 1
        right_idx = rw - 1
        while (rw - 1 - right_idx) < max_h_trim and col_score[right_idx] < thr_x:
            right_idx -= 1

        # Keep small anti-alias / stroke outline safety halo (2px vertical, 3px horizontal)
        nx1 = ix1 + max(0, left_idx - 3)
        nx2 = ix1 + min(rw, right_idx + 4)
        ny1 = iy1 + max(0, top_idx - 2)
        ny2 = iy1 + min(rh, bot_idx + 3)

        if (nx2 - nx1) >= 8 and (ny2 - ny1) >= 6:
            return float(nx1), float(ny1), float(nx2), float(ny2)
    except Exception:
        pass
    return x1_px, y1_px, x2_px, y2_px


def _is_frame_visually_unchanged(prev_thumb, cur_thumb) -> bool:
    if prev_thumb is None or cur_thumb is None or prev_thumb.shape != cur_thumb.shape:
        return False
    try:
        import numpy as np
        diff = np.abs(cur_thumb.astype(np.int16) - prev_thumb.astype(np.int16))
        # High-contrast subtitle glyph flips change >0.25% of strip pixels; keep tight enough to detect cue changes
        changed_ratio = float(np.mean(diff >= 20))
        mean_diff = float(np.mean(diff))
        return changed_ratio < 0.0020 and mean_diff < 1.35
    except Exception:
        return False


def _create_rapidocr_engine(ocr_cls, cpu_threads: int):
    """Instantiate RapidOCR with angle classifier disabled and CPU thread cap when supported."""
    safe_threads = max(2, min(8, cpu_threads or max(2, (os.cpu_count() or 4) // 2)))
    os.environ.setdefault("OMP_NUM_THREADS", str(safe_threads))
    os.environ.setdefault("ORT_NUM_THREADS", str(safe_threads))
    try:
        sig = inspect.signature(ocr_cls.__init__)
        params = sig.parameters
        if "params" in params:
            try:
                return ocr_cls(params={
                    "Global.use_cls": False,
                    "Global.max_side_len": 640,
                    "Global.min_side_len": 24,
                    "EngineConfig.onnxruntime.intra_op_num_threads": safe_threads,
                    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
                })
            except Exception:
                pass
        kwargs = {}
        if "use_angle_cls" in params:
            kwargs["use_angle_cls"] = False
        if "use_cls" in params:
            kwargs["use_cls"] = False
        if "intra_op_num_threads" in params:
            kwargs["intra_op_num_threads"] = safe_threads
        if "inter_op_num_threads" in params:
            kwargs["inter_op_num_threads"] = 1
        if kwargs:
            try:
                return ocr_cls(**kwargs)
            except Exception:
                pass
    except Exception:
        pass
    return ocr_cls()


_ENGINE_SUPPORTS_CALL_FLAGS = True


def _run_ocr_frame(engine, img_or_path) -> list[tuple]:
    global _ENGINE_SUPPORTS_CALL_FLAGS
    if _ENGINE_SUPPORTS_CALL_FLAGS:
        try:
            raw = engine(img_or_path, use_det=True, use_cls=False, use_rec=True)
        except TypeError:
            _ENGINE_SUPPORTS_CALL_FLAGS = False
            raw = engine(img_or_path)
    else:
        raw = engine(img_or_path)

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


def _rects_nearly_equal(rects_a: list[dict], rects_b: list[dict], tol: float = 1.5) -> bool:
    if len(rects_a) != len(rects_b):
        return False
    for a, b in zip(rects_a, rects_b):
        if (
            abs(a["xPercent"] - b["xPercent"]) > tol
            or abs(a["yPercent"] - b["yPercent"]) > tol
            or abs(a["wPercent"] - b["wPercent"]) > tol
            or abs(a["hPercent"] - b["hPercent"]) > tol
        ):
            return False
    return True


def _probe_subtitle_band_px(engine, frame_entries: list[tuple[str, float]], h_ratio_pct: float) -> tuple[int, int] | None:
    """Quick 8-frame probe to lock vertical subtitle strip in pixels before scanning a tall crop."""
    if len(frame_entries) < 14 or h_ratio_pct < 24.0:
        return None
    step = max(1, len(frame_entries) // 8)
    sample_entries = [frame_entries[i] for i in range(0, len(frame_entries), step)][:8]

    ys_list: list[tuple[float, float]] = []
    img_h = 0
    for fpath, _ in sample_entries:
        bgr, _, _, _, fh = _load_frame_bgr_gray_thumb(fpath)
        if fh > 0:
            img_h = fh
        ocr_items = _run_ocr_frame(engine, bgr if bgr is not None else fpath)
        for pts, txt, score in ocr_items:
            if score < 0.50 or not txt or not pts:
                continue
            has_cjk = bool(re.search(r"[\u4e00-\u9fff]", txt))
            if not has_cjk and len(normalize_for_compare(txt)) < 2:
                continue
            try:
                ys = [float(p[1]) for p in pts]
                ys_list.append((min(ys), max(ys)))
            except Exception:
                pass

    if img_h <= 20 or len(ys_list) < 2:
        return None

    mids = sorted((y1 + y2) * 0.5 for y1, y2 in ys_list)
    med_mid = mids[len(mids) // 2]
    tol = max(24.0, img_h * 0.14)
    clustered = [(y1, y2) for y1, y2 in ys_list if abs(((y1 + y2) * 0.5) - med_mid) <= tol]
    if len(clustered) < 2:
        return None

    y1_min = min(y1 for y1, _ in clustered)
    y2_max = max(y2 for _, y2 in clustered)
    pad = max(18, int(round(img_h * 0.08)))
    by1 = max(0, int(y1_min) - pad)
    by2 = min(img_h, int(y2_max) + pad)
    # Only lock band if it cuts at least 35% of the height
    if (by2 - by1) >= 24 and (by2 - by1) < img_h * 0.65:
        return (by1, by2)
    return None


def task_ocr(
    frames_dir: str,
    fps: float,
    y_offset_pct: float,
    h_ratio_pct: float,
    out_path: str | None,
    probe_only: bool = False,
    cpu_threads: int = 0,
    max_skips: int = 4,
) -> None:
    if not os.path.isdir(frames_dir):
        emit_json({"ok": False, "error": f"Frames dir not found: {frames_dir}"}, out_path)
        sys.exit(1)

    ocr_cls, _ = _import_rapidocr()
    if ocr_cls is None:
        emit_json({"ok": False, "error": "Neither rapidocr nor rapidocr_onnxruntime is installed"}, out_path)
        sys.exit(1)

    engine = _create_rapidocr_engine(ocr_cls, cpu_threads)
    safe_fps = max(0.2, float(fps or 1.0))
    frame_step = 1.0 / safe_fps

    # Load explicit timestamp manifest when scanning targeted silent gaps, else sequential folder scan
    frame_entries: list[tuple[str, float]] = []
    manifest_path = os.path.join(frames_dir, "frames_manifest.json")
    if os.path.isfile(manifest_path):
        try:
            with open(manifest_path, "r", encoding="utf-8") as mf:
                m_data = json.load(mf)
            if isinstance(m_data, list):
                for item in m_data:
                    fp = str(item.get("file") or "")
                    if fp and os.path.isfile(fp):
                        frame_entries.append((fp, float(item.get("ts") or 0.0)))
        except Exception:
            frame_entries = []

    if not frame_entries:
        frame_paths = sorted(glob.glob(os.path.join(frames_dir, "*.jpg")))
        if not frame_paths:
            frame_paths = sorted(glob.glob(os.path.join(frames_dir, "*.png")))
        frame_entries = [(fp, round(i * frame_step, 2)) for i, fp in enumerate(frame_paths)]

    locked_band: tuple[int, int] | None = (
        None if probe_only else _probe_subtitle_band_px(engine, frame_entries, h_ratio_pct)
    )

    # Collect individual ink-tightened OCR boxes + per-frame timing records
    candidate_boxes: list[dict] = []
    frame_records: list[dict] = []

    raw_cues: list[dict] = []
    cached_w, cached_h = 0, 0
    prev_thumb = None
    prev_ts: float | None = None
    prev_had_text = False
    consecutive_skips = 0
    safe_max_skips = max(1, min(6, int(max_skips or 4)))

    for fpath, ts in frame_entries:
        cur_bgr, cur_gray, cur_thumb, fw, fh = _load_frame_bgr_gray_thumb(fpath, thumb_band=locked_band)
        if cached_w <= 0 or cached_h <= 0:
            if fw > 0 and fh > 0:
                cached_w, cached_h = fw, fh
            else:
                cached_w, cached_h = get_image_size(fpath)

        is_gap_jump = prev_ts is not None and (ts - prev_ts) > (frame_step * 1.65)
        if is_gap_jump:
            consecutive_skips = 0
            prev_thumb = None

        # Skip heavy ONNX OCR when consecutive subtitle strip pixels are virtually identical
        if (
            not probe_only
            and not is_gap_jump
            and prev_thumb is not None
            and consecutive_skips < safe_max_skips
            and _is_frame_visually_unchanged(prev_thumb, cur_thumb)
        ):
            consecutive_skips += 1
            prev_ts = ts
            if prev_had_text:
                if raw_cues:
                    raw_cues[-1]["endSec"] = round(ts + frame_step * 0.65, 2)
                if frame_records:
                    frame_records[-1]["endSec"] = round(ts + frame_step * 0.65, 2)
            continue

        consecutive_skips = 0
        prev_thumb = cur_thumb
        prev_ts = ts

        band_y_offset = 0
        if locked_band is not None and cur_bgr is not None and cur_gray is not None:
            by1, by2 = locked_band
            if by2 > by1 and by2 <= cur_bgr.shape[0]:
                ocr_input = cur_bgr[by1:by2, :]
                ink_gray = cur_gray[by1:by2, :]
                band_y_offset = by1
            else:
                ocr_input = cur_bgr
                ink_gray = cur_gray
        else:
            ocr_input = cur_bgr if cur_bgr is not None else fpath
            ink_gray = cur_gray

        ocr_items = _run_ocr_frame(engine, ocr_input)
        if not ocr_items:
            prev_had_text = False
            continue

        lines = []
        frame_boxes: list[dict] = []
        for pts, txt, score in ocr_items:
            if score < 0.48 or not txt:
                continue
            clean_cmp = normalize_for_compare(txt)
            has_cjk_char = bool(re.search(r"[\u4e00-\u9fff]", txt))
            if len(clean_cmp) < 1 or (not has_cjk_char and len(clean_cmp) < 2):
                continue
            lines.append((pts, txt, score))

            if cached_w > 0 and cached_h > 0 and pts:
                try:
                    xs = [float(p[0]) for p in pts]
                    ys = [float(p[1]) for p in pts]
                    raw_x1, raw_y1, raw_x2, raw_y2 = min(xs), min(ys), max(xs), max(ys)
                    tx1, ty1, tx2, ty2 = _tighten_box_with_ink(ink_gray, raw_x1, raw_y1, raw_x2, raw_y2)
                    ty1_full = ty1 + band_y_offset
                    ty2_full = ty2 + band_y_offset

                    bx1 = max(0.0, min(100.0, (tx1 / cached_w) * 100.0))
                    bx2 = max(0.0, min(100.0, (tx2 / cached_w) * 100.0))
                    by1_crop = max(0.0, min(100.0, (ty1_full / cached_h) * 100.0))
                    by2_crop = max(0.0, min(100.0, (ty2_full / cached_h) * 100.0))
                    by1_full = y_offset_pct + (by1_crop / 100.0) * h_ratio_pct
                    by2_full = y_offset_pct + (by2_crop / 100.0) * h_ratio_pct
                    cx = (bx1 + bx2) * 0.5
                    cy = (by1_full + by2_full) * 0.5
                    bh = max(0.5, by2_full - by1_full)
                    box_obj = {
                        "bx1": bx1,
                        "bx2": bx2,
                        "by1": by1_full,
                        "by2": by2_full,
                        "cx": cx,
                        "cy": cy,
                        "bh": bh,
                        "has_cjk": has_cjk_char,
                    }
                    candidate_boxes.append(box_obj)
                    frame_boxes.append(box_obj)
                except Exception:
                    pass

        if not lines:
            prev_had_text = False
            continue

        prev_had_text = True
        if frame_boxes:
            frame_records.append({
                "startSec": ts,
                "endSec": round(ts + frame_step, 2),
                "boxes": frame_boxes,
            })

        lines.sort(key=lambda it: float(it[0][0][1]) if it[0] else 0.0)
        joined_text = " ".join(it[1] for it in lines).strip()

        if raw_cues:
            prev = raw_cues[-1]
            if (ts - prev["endSec"]) <= (frame_step * 1.35) and is_similar_subtitle(prev["text"], joined_text):
                prev["endSec"] = round(ts + frame_step * 0.65, 2)
                if len(joined_text) > len(prev["text"]):
                    prev["text"] = joined_text
                continue

        raw_cues.append({
            "startSec": ts,
            "endSec": round(ts + max(0.55, frame_step * 0.75), 2),
            "text": joined_text,
        })

    # Compute tight hardsub band + per-cue timedBoxes:
    # 1. Prefer CJK boxes; ignore corner-only watermarks (<20% or >80% center unless centered across mid)
    # 2. Tight vertical tolerance + line-height consistency excludes upper title cards & side badges
    detected_box = None
    timed_boxes: list[dict] = []
    cjk_boxes = [b for b in candidate_boxes if b["has_cjk"]]
    pool = cjk_boxes if cjk_boxes else candidate_boxes
    centered_pool = [
        b for b in pool
        if (20.0 <= b["cx"] <= 80.0) or (b["bx1"] < 52.0 and b["bx2"] > 48.0)
    ]
    active_boxes = centered_pool if centered_pool else pool

    if active_boxes:
        sorted_cys = sorted(b["cy"] for b in active_boxes)
        sorted_lhs = sorted(b["bh"] for b in active_boxes)
        median_cy = sorted_cys[len(sorted_cys) // 2]
        median_lh = sorted_lhs[len(sorted_lhs) // 2]
        cy_tol = max(4.8, min(8.5, median_lh * 1.55))

        band_boxes = [
            b for b in active_boxes
            if abs(b["cy"] - median_cy) <= cy_tol
            and (median_lh * 0.50 <= b["bh"] <= median_lh * 2.05)
        ]
        if not band_boxes:
            band_boxes = [b for b in active_boxes if abs(b["cy"] - median_cy) <= cy_tol]
        if not band_boxes:
            band_boxes = active_boxes

        band_ids = {id(b) for b in band_boxes}
        pad_x = 0.45
        pad_y = 0.35

        if not probe_only:
            for rec in frame_records:
                f_boxes = [b for b in rec["boxes"] if id(b) in band_ids]
                if not f_boxes:
                    continue
                f_boxes.sort(key=lambda b: b["by1"])
                rects: list[dict] = []
                for b in f_boxes:
                    rx = max(1.0, min(94.0, b["bx1"] - pad_x))
                    ry = max(35.0, min(95.0, b["by1"] - pad_y))
                    rw = max(4.0, min(98.5 - rx, (b["bx2"] - b["bx1"]) + pad_x * 2.0))
                    rh = max(2.2, min(min(22.0, 98.5 - ry), (b["by2"] - b["by1"]) + pad_y * 2.0))
                    rect = {
                        "xPercent": round(rx, 2),
                        "yPercent": round(ry, 2),
                        "wPercent": round(rw, 2),
                        "hPercent": round(rh, 2),
                    }
                    # Merge same-line fragments or vertically adjacent lines ONLY if horizontal width matches closely
                    if rects:
                        prev_r = rects[-1]
                        same_line = abs(prev_r["yPercent"] - rect["yPercent"]) <= 1.6
                        same_width_span = (
                            abs(prev_r["xPercent"] - rect["xPercent"]) <= 3.0
                            and abs((prev_r["xPercent"] + prev_r["wPercent"]) - (rect["xPercent"] + rect["wPercent"])) <= 3.0
                            and rect["yPercent"] <= (prev_r["yPercent"] + prev_r["hPercent"] + 1.5)
                        )
                        if same_line or same_width_span:
                            nx1 = min(prev_r["xPercent"], rect["xPercent"])
                            ny1 = min(prev_r["yPercent"], rect["yPercent"])
                            nx2 = max(prev_r["xPercent"] + prev_r["wPercent"], rect["xPercent"] + rect["wPercent"])
                            ny2 = max(prev_r["yPercent"] + prev_r["hPercent"], rect["yPercent"] + rect["hPercent"])
                            prev_r["xPercent"] = round(nx1, 2)
                            prev_r["yPercent"] = round(ny1, 2)
                            prev_r["wPercent"] = round(nx2 - nx1, 2)
                            prev_r["hPercent"] = round(ny2 - ny1, 2)
                            continue
                    rects.append(rect)

                if not rects:
                    continue
                s_sec = max(0.0, round(rec["startSec"] - frame_step * 0.45, 2))
                e_sec = round(rec["endSec"] + frame_step * 0.15, 2)
                if timed_boxes and s_sec <= timed_boxes[-1]["endSec"] + 0.08 and _rects_nearly_equal(timed_boxes[-1]["rects"], rects):
                    timed_boxes[-1]["endSec"] = max(timed_boxes[-1]["endSec"], e_sec)
                else:
                    timed_boxes.append({
                        "startSec": s_sec,
                        "endSec": e_sec,
                        "rects": rects,
                    })

        xs1 = sorted(b["bx1"] for b in band_boxes)
        xs2 = sorted(b["bx2"] for b in band_boxes)
        ys1 = sorted(b["by1"] for b in band_boxes)
        ys2 = sorted(b["by2"] for b in band_boxes)

        # Reject rare single-frame / 5% edge outliers for the tight summary box
        trim = max(1, len(band_boxes) // 16) if len(band_boxes) >= 8 else (1 if len(band_boxes) >= 6 else 0)
        min_x_pct = xs1[trim]
        max_x_pct = xs2[-1 - trim]
        min_y_pct = ys1[trim]
        max_y_pct = ys2[-1 - trim]

        if max_x_pct > min_x_pct and max_y_pct > min_y_pct:
            x_p = max(1.0, min(46.0, min_x_pct - pad_x))
            y_p = max(35.0, min(94.0, min_y_pct - pad_y))
            w_p = max(4.0, min(98.5 - x_p, (max_x_pct - min_x_pct) + pad_x * 2.0))
            h_p = max(2.2, min(min(22.0, 98.5 - y_p), (max_y_pct - min_y_pct) + pad_y * 2.0))
            detected_box = {
                "hasHardsub": True,
                "xPercent": round(x_p, 1),
                "yPercent": round(y_p, 1),
                "wPercent": round(w_p, 1),
                "hPercent": round(h_p, 1),
            }
            if timed_boxes:
                detected_box["timedBoxes"] = timed_boxes

    emit_json({
        "ok": True,
        "framesScanned": len(frame_entries),
        "segments": raw_cues,
        "detectedBox": detected_box,
    }, out_path)


def _load_motion_grid_frame(fpath: str):
    """Load compact 120x120 grayscale float32 frame for fast 3x3 spatial motion & shot-cut analysis."""
    try:
        import cv2
        import numpy as np
        img = cv2.imread(fpath, cv2.IMREAD_GRAYSCALE)
        if img is not None and img.size > 0:
            small = cv2.resize(img, (120, 120), interpolation=cv2.INTER_AREA)
            return small.astype(np.float32)
    except Exception:
        pass
    try:
        import numpy as np
        from PIL import Image
        with Image.open(fpath) as im:
            small = im.convert("L").resize((120, 120))
            return np.asarray(small, dtype=np.float32)
    except Exception:
        return None


def task_motion(frames_dir: str, fps: float, out_path: str | None) -> None:
    if not os.path.isdir(frames_dir):
        emit_json({"ok": False, "error": f"Frames dir not found: {frames_dir}"}, out_path)
        sys.exit(1)

    frame_paths = sorted(glob.glob(os.path.join(frames_dir, "*.jpg")))
    if not frame_paths:
        frame_paths = sorted(glob.glob(os.path.join(frames_dir, "*.png")))

    if not frame_paths:
        emit_json({"ok": True, "framesScanned": 0, "frames": []}, out_path)
        return

    import numpy as np

    safe_fps = max(0.2, float(fps or 2.0))
    step_sec = 1.0 / safe_fps
    prev_arr = None
    prev_zone = ""
    frames_out: list[dict] = []

    h_labels = ["trái", "giữa", "phải"]
    v_labels = ["trên", "giữa", "dưới"]

    for idx, fpath in enumerate(frame_paths):
        arr = _load_motion_grid_frame(fpath)
        ts = round(idx * step_sec, 2)
        if arr is None:
            continue

        if prev_arr is None:
            prev_arr = arr
            frames_out.append({
                "sec": ts,
                "score": 0.0,
                "isCut": False,
                "isCameraPan": False,
                "activeZone": "khung hình mở đầu",
                "trajectory": "",
            })
            continue

        diff = np.abs(arr - prev_arr)
        mean_diff = float(np.mean(diff))
        active_ratio = float(np.mean(diff >= 14.0))

        # 3x3 spatial zone energy (each cell 40x40 of 120x120)
        zone_energies = np.zeros((3, 3), dtype=np.float32)
        for r in range(3):
            for c in range(3):
                cell = diff[r * 40 : (r + 1) * 40, c * 40 : (c + 1) * 40]
                zone_energies[r, c] = float(np.mean(cell))

        flat = zone_energies.reshape(-1)
        max_cell = float(np.max(flat))
        med_cell = float(np.median(flat))
        hot_cells = int(np.sum(flat >= max(8.0, mean_diff * 0.85)))

        is_cut = bool(mean_diff >= 26.0 and active_ratio >= 0.42)
        is_pan = bool(not is_cut and hot_cells >= 7 and mean_diff >= 6.5)

        best_idx = int(np.argmax(flat))
        br, bc = divmod(best_idx, 3)
        zone_name = f"{v_labels[br]}-{h_labels[bc]}"
        if is_cut:
            active_zone = "chuyển cảnh cắt góc mới"
            traj = ""
        elif mean_diff < 2.2:
            active_zone = "tĩnh / ít chuyển động"
            traj = ""
        elif is_pan:
            active_zone = "toàn khung hình (lia/rung máy)"
            traj = ""
        else:
            active_zone = f"vùng {zone_name}"
            traj = f"{prev_zone} -> {zone_name}" if prev_zone and prev_zone != zone_name and not prev_zone.startswith("chuyển") else ""
            if max_cell > med_cell * 1.45:
                prev_zone = zone_name

        if is_cut:
            prev_zone = ""

        frames_out.append({
            "sec": ts,
            "score": round(mean_diff, 2),
            "activeRatio": round(active_ratio, 3),
            "isCut": is_cut,
            "isCameraPan": is_pan,
            "activeZone": active_zone,
            "trajectory": traj,
        })
        prev_arr = arr

    emit_json({
        "ok": True,
        "framesScanned": len(frames_out),
        "frames": frames_out,
    }, out_path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Local Offline ASR, Hardsub OCR & Spatial Motion Worker")
    parser.add_argument("--task", required=True, choices=["check", "asr", "ocr", "motion"])
    parser.add_argument("--audio", default="")
    parser.add_argument("--model", default="small")
    parser.add_argument("--cpu-threads", type=int, default=6)
    parser.add_argument("--hint-language", default="auto")
    parser.add_argument("--frames-dir", default="")
    parser.add_argument("--fps", type=float, default=2.0)
    parser.add_argument("--y-offset-pct", type=float, default=65.0)
    parser.add_argument("--h-ratio-pct", type=float, default=35.0)
    parser.add_argument("--probe-only", action="store_true")
    parser.add_argument("--max-skips", type=int, default=4)
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    out_path = args.out or None
    try:
        if args.task == "check":
            task_check()
        elif args.task == "asr":
            task_asr(args.audio, args.model, out_path, args.cpu_threads, args.hint_language)
        elif args.task == "ocr":
            task_ocr(
                args.frames_dir,
                args.fps,
                args.y_offset_pct,
                args.h_ratio_pct,
                out_path,
                probe_only=bool(args.probe_only),
                cpu_threads=args.cpu_threads,
                max_skips=args.max_skips,
            )
        elif args.task == "motion":
            task_motion(args.frames_dir, args.fps, out_path)
    except Exception as exc:
        emit_json({"ok": False, "error": str(exc)}, out_path)
        sys.exit(1)


if __name__ == "__main__":
    main()
