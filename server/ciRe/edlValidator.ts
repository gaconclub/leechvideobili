import {
  CI_RE_MAX_SOURCE_SEGMENT_DURATION,
  type CiReEdl,
  type CiReEdlSegment,
  type CiReEdlValidationError,
} from '../../src/types/ciRe';

export const MAX_SOURCE_SEGMENT_DURATION = CI_RE_MAX_SOURCE_SEGMENT_DURATION; // 8.0 seconds hard policy

const EPSILON = 0.0005;

export function roundSec(val: number): number {
  return Math.round(val * 1000) / 1000;
}

export function validateSourceSegmentInterval(params: {
  sourceStartSeconds: number;
  sourceEndSeconds: number;
  sourceDurationSeconds?: number | null;
  maxDurationSeconds?: number;
}): { ok: boolean; durationSeconds: number; errorCode?: string; message?: string } {
  const start = Number(params.sourceStartSeconds);
  const end = Number(params.sourceEndSeconds);
  const maxDur =
    typeof params.maxDurationSeconds === 'number' && params.maxDurationSeconds > 0
      ? Math.min(params.maxDurationSeconds, MAX_SOURCE_SEGMENT_DURATION)
      : MAX_SOURCE_SEGMENT_DURATION;

  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return {
      ok: false,
      durationSeconds: 0,
      errorCode: 'INVALID_SOURCE_INTERVAL',
      message: 'Thời điểm bắt đầu hoặc kết thúc của đoạn nguồn không hợp lệ.',
    };
  }

  if (start < -EPSILON) {
    return {
      ok: false,
      durationSeconds: 0,
      errorCode: 'SOURCE_START_OUT_OF_RANGE',
      message: `Điểm bắt đầu (${start.toFixed(2)}s) nhỏ hơn 0s.`,
    };
  }

  const duration = roundSec(end - start);
  if (duration <= EPSILON) {
    return {
      ok: false,
      durationSeconds: duration,
      errorCode: 'INVALID_SOURCE_INTERVAL',
      message: `Điểm kết thúc (${end.toFixed(2)}s) phải lớn hơn điểm bắt đầu (${start.toFixed(2)}s).`,
    };
  }

  if (
    typeof params.sourceDurationSeconds === 'number' &&
    Number.isFinite(params.sourceDurationSeconds) &&
    params.sourceDurationSeconds > 0 &&
    end > params.sourceDurationSeconds + 0.05
  ) {
    return {
      ok: false,
      durationSeconds: duration,
      errorCode: 'SOURCE_END_OUT_OF_RANGE',
      message: `Điểm kết thúc (${end.toFixed(2)}s) vượt quá thời lượng video nguồn (${params.sourceDurationSeconds.toFixed(2)}s).`,
    };
  }

  if (duration > maxDur + EPSILON) {
    return {
      ok: false,
      durationSeconds: duration,
      errorCode: 'SOURCE_SEGMENT_EXCEEDS_8_SECONDS',
      message: `Đoạn video nguồn dài ${duration.toFixed(2)}s, vượt quá giới hạn tối đa ${maxDur.toFixed(1)}s/segment.`,
    };
  }

  return { ok: true, durationSeconds: duration };
}

export function recalculateTimelinePositions(segments: CiReEdlSegment[]): {
  segments: CiReEdlSegment[];
  totalDurationSeconds: number;
} {
  const ordered = [...segments]
    .filter((s) => s.selected !== false)
    .sort((a, b) => a.order - b.order);

  let cursor = 0;
  const updated: CiReEdlSegment[] = ordered.map((seg, idx) => {
    const dur = roundSec(Math.max(0, Number(seg.sourceEndSeconds) - Number(seg.sourceStartSeconds)));
    const rawTransDur =
      idx > 0 && (seg.transitionIn === 'fade' || seg.transitionIn === 'dissolve')
        ? Math.max(0, Math.min(Number(seg.transitionDurationSeconds || 0.35), Math.min(dur * 0.3, 0.8)))
        : 0;
    const overlap =
      idx > 0 && seg.transitionIn === 'dissolve'
        ? Math.min(rawTransDur, cursor * 0.4)
        : 0;

    const tlStart = roundSec(Math.max(0, cursor - overlap));
    const tlEnd = roundSec(tlStart + dur);
    cursor = tlEnd;

    return {
      ...seg,
      order: idx + 1,
      durationSeconds: dur,
      timelineStartSeconds: tlStart,
      timelineEndSeconds: tlEnd,
      transitionDurationSeconds: roundSec(rawTransDur),
    };
  });

  return {
    segments: updated,
    totalDurationSeconds: roundSec(cursor),
  };
}

export function validateEdl(
  edl: CiReEdl,
  sourceDurationSeconds?: number | null
): { valid: boolean; errors: CiReEdlValidationError[]; normalizedEdl: CiReEdl } {
  const errors: CiReEdlValidationError[] = [];

  if (!edl || typeof edl !== 'object') {
    return {
      valid: false,
      errors: [{ code: 'EDL_MISSING', message: 'Dữ liệu EDL không tồn tại.', severity: 'error' }],
      normalizedEdl: edl,
    };
  }

  if (!['9:16', '16:9', '1:1'].includes(edl.aspectRatio)) {
    errors.push({
      code: 'INVALID_ASPECT_RATIO',
      message: `Tỷ lệ khung hình "${edl.aspectRatio}" không được hỗ trợ (chỉ chấp nhận 9:16, 16:9, 1:1).`,
      severity: 'error',
    });
  }

  const rawSegments = Array.isArray(edl.segments) ? edl.segments : [];
  if (rawSegments.length === 0) {
    errors.push({
      code: 'EMPTY_SEGMENTS',
      message: 'EDL chưa có phân đoạn video nào được chọn.',
      severity: 'error',
    });
  }

  const seenIds = new Set<string>();
  const overlapCheck: Array<{ segmentId: string; start: number; end: number }> = [];

  for (const seg of rawSegments) {
    if (!seg.segmentId || !String(seg.segmentId).trim()) {
      errors.push({
        code: 'MISSING_SEGMENT_ID',
        message: 'Phát hiện segment thiếu mã segmentId.',
        severity: 'error',
      });
    } else if (seenIds.has(seg.segmentId)) {
      errors.push({
        code: 'DUPLICATE_SEGMENT_ID',
        segmentId: seg.segmentId,
        message: `Mã segment "${seg.segmentId}" bị trùng lặp.`,
        severity: 'error',
      });
    } else {
      seenIds.add(seg.segmentId);
    }

    if (!seg.selected) continue;

    const check = validateSourceSegmentInterval({
      sourceStartSeconds: seg.sourceStartSeconds,
      sourceEndSeconds: seg.sourceEndSeconds,
      sourceDurationSeconds,
      maxDurationSeconds: MAX_SOURCE_SEGMENT_DURATION,
    });

    if (!check.ok) {
      errors.push({
        code: check.errorCode || 'INVALID_SEGMENT',
        segmentId: seg.segmentId,
        message: `[${seg.segmentId || 'Segment'}] ${check.message}`,
        severity: 'error',
      });
    } else {
      // Check redundant overlap against previously selected segments
      const prevOverlap = overlapCheck.find(
        (prev) =>
          Math.min(prev.end, seg.sourceEndSeconds) - Math.max(prev.start, seg.sourceStartSeconds) > 0.75
      );
      if (prevOverlap && !seg.reusedReason) {
        errors.push({
          code: 'DUPLICATE_SOURCE_RANGE',
          segmentId: seg.segmentId,
          message: `[${seg.segmentId}] Đoạn nguồn (${seg.sourceStartSeconds.toFixed(1)}s–${seg.sourceEndSeconds.toFixed(1)}s) trùng lặp với ${prevOverlap.segmentId}.`,
          severity: 'warning',
        });
      }
      overlapCheck.push({
        segmentId: seg.segmentId,
        start: seg.sourceStartSeconds,
        end: seg.sourceEndSeconds,
      });
    }
  }

  const recalc = recalculateTimelinePositions(rawSegments);
  const actualDuration = recalc.totalDurationSeconds;
  const target = Number(edl.targetDurationSeconds || 0);
  if (target > 0 && actualDuration > 0) {
    const diffRatio = Math.abs(actualDuration - target) / target;
    if (actualDuration > target * 1.2 + 3) {
      errors.push({
        code: 'DURATION_EXCEEDS_TARGET',
        message: `Tổng thời lượng timeline (${actualDuration.toFixed(1)}s) vượt đáng kể mục tiêu ${target}s.`,
        severity: 'warning',
      });
    } else if (actualDuration < target * 0.6 && diffRatio > 0.4) {
      errors.push({
        code: 'DURATION_SHORTER_THAN_TARGET',
        message: `Tổng thời lượng timeline (${actualDuration.toFixed(1)}s) ngắn hơn mục tiêu ${target}s. Nguồn có thể chưa đủ cảnh chất lượng.`,
        severity: 'warning',
      });
    }
  }

  const hasHardError = errors.some((e) => e.severity === 'error');
  const normalizedEdl: CiReEdl = {
    ...edl,
    maxSourceSegmentDurationSeconds: MAX_SOURCE_SEGMENT_DURATION,
    actualDurationSeconds: actualDuration,
    segments: recalc.segments,
    validationStatus: hasHardError ? 'invalid' : 'valid',
    validationErrors: errors,
  };

  return {
    valid: !hasHardError,
    errors,
    normalizedEdl,
  };
}

/**
 * Splits a scene interval into natural sub-segments strictly <= maxDurationSeconds (8.0s).
 * Prefers natural cutPoints (audio pauses / micro motion drops) when provided instead of blind fixed slicing.
 */
export function splitSceneIntoMaxEightSecIntervals(params: {
  startSec: number;
  endSec: number;
  maxSegmentSec?: number;
  preferredDurationSec?: number;
  naturalCutPoints?: number[];
}): Array<{ startSec: number; endSec: number; durationSec: number }> {
  const start = Math.max(0, roundSec(params.startSec));
  const end = Math.max(start, roundSec(params.endSec));
  const total = roundSec(end - start);
  const maxSeg = Math.min(
    MAX_SOURCE_SEGMENT_DURATION,
    Math.max(1.0, Number(params.maxSegmentSec || MAX_SOURCE_SEGMENT_DURATION))
  );
  if (total <= 0.2) return [];
  if (total <= maxSeg) {
    return [{ startSec: start, endSec: end, durationSec: total }];
  }

  const cutPoints = Array.from(
    new Set(
      (params.naturalCutPoints || [])
        .map((t) => roundSec(t))
        .filter((t) => t > start + 1.0 && t < end - 1.0)
    )
  ).sort((a, b) => a - b);

  const preferred = Math.min(
    maxSeg,
    Math.max(2.5, Number(params.preferredDurationSec || Math.min(6.0, maxSeg - 0.5)))
  );

  const chunks: Array<{ startSec: number; endSec: number; durationSec: number }> = [];
  let cursor = start;

  while (cursor < end - 0.25) {
    const remaining = roundSec(end - cursor);
    if (remaining <= maxSeg) {
      chunks.push({ startSec: roundSec(cursor), endSec: end, durationSec: remaining });
      break;
    }

    const hardMaxEnd = roundSec(cursor + maxSeg);
    const minNext = roundSec(cursor + 2.0);
    const targetEnd = roundSec(cursor + preferred);

    // Choose a natural cut point inside [minNext, hardMaxEnd] closest to targetEnd
    const usable = cutPoints.filter((cp) => cp >= minNext && cp <= hardMaxEnd);
    let chosenEnd: number;
    if (usable.length > 0) {
      chosenEnd = usable.reduce((best, cp) =>
        Math.abs(cp - targetEnd) < Math.abs(best - targetEnd) ? cp : best
      );
    } else {
      // Balance the final two segments so we don't leave a tiny trailing sliver
      const numLeft = Math.ceil(remaining / maxSeg);
      const balanced = roundSec(remaining / numLeft);
      chosenEnd = roundSec(Math.min(hardMaxEnd, cursor + Math.max(2.0, balanced)));
    }

    const dur = roundSec(chosenEnd - cursor);
    if (dur <= 0.2) break;
    chunks.push({ startSec: roundSec(cursor), endSec: chosenEnd, durationSec: dur });
    cursor = chosenEnd;
  }

  return chunks;
}
