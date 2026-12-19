import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  detectOfflineTtsEngine,
  listVieNeuVoices,
  synthesizeGeminiVoicePreview,
  synthesizeOfflineVoicePreview,
} from '../derivative';
import { getGeminiPoolSummary } from '../geminiPool';
import {
  CI_RE_GEMINI_VOICES,
  type CiReNarrationSegment,
  type CiReProject,
  type CiReSubtitleCue,
  type CiReSubtitleStyle,
  type CiReSystemCapabilities,
} from '../../src/types/ciRe';
import { roundSec } from './edlValidator';
import { generateNarrationScriptWithAi, translateSubtitlesWithAi } from './aiAdapter';
import { probeSourceVideo } from './mediaService';
import {
  appendCiReLog,
  ensureCiReProjectDirs,
  generateCiReId,
  getCiReProject,
  getCiReProjectDir,
  updateCiReProject,
} from './store';

export async function getCiReTtsReadiness(): Promise<CiReSystemCapabilities['ttsProviders']> {
  const geminiSummary = getGeminiPoolSummary();
  const hasGemini = geminiSummary.healthy > 0 || Boolean(process.env.GEMINI_API_KEY);
  let vieneuInfo = { configured: false, voicesCount: 0, message: 'Chưa phát hiện VieNeu-TTS offline' };
  try {
    const engine = await detectOfflineTtsEngine();
    if (engine.available) {
      const voices = await listVieNeuVoices(false).catch(() => ({ voices: [] as any[] }));
      vieneuInfo = {
        configured: true,
        voicesCount: Array.isArray(voices.voices) ? voices.voices.length : 0,
        message: `Sẵn sàng (${engine.engine || 'VieNeu-TTS'})`,
      };
    } else if (engine.engine) {
      vieneuInfo.message = engine.engine;
    }
  } catch {
    // keep default
  }

  return {
    gemini: {
      configured: hasGemini,
      message: hasGemini
        ? `Sẵn sàng (${geminiSummary.healthy} key Gemini khả dụng)`
        : 'Chưa cấu hình GEMINI_API_KEY / Gemini Pool',
    },
    vieneu: vieneuInfo,
  };
}

const GEMINI_VOICE_ID_SET = new Set(CI_RE_GEMINI_VOICES.map((v) => v.id));

function resolveGeminiVoiceForGender(gender: string, explicitVoice?: string): string {
  const cleaned = String(explicitVoice || '').trim();
  if (cleaned && GEMINI_VOICE_ID_SET.has(cleaned)) return cleaned;
  if (gender === 'female') return 'Kore';
  return 'Charon';
}

function resolveVieNeuVoiceId(explicitVoice?: string): string | undefined {
  const cleaned = String(explicitVoice || '').trim();
  if (!cleaned || GEMINI_VOICE_ID_SET.has(cleaned)) return undefined;
  return cleaned;
}

function buildAtempoChain(speed: number): string {
  let remaining = Math.max(0.5, Math.min(2.0, speed));
  const parts: string[] = [];
  while (remaining > 2.0) {
    parts.push('atempo=2.0');
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    parts.push('atempo=0.5');
    remaining /= 0.5;
  }
  parts.push(`atempo=${remaining.toFixed(3)}`);
  return parts.join(',');
}

async function fitWavToDuration(
  wavPath: string,
  actualDurSec: number,
  maxDurSec: number
): Promise<{ fitted: boolean; durationSec: number }> {
  const safeMax = Math.max(0.8, maxDurSec - 0.12);
  if (actualDurSec <= safeMax + 0.15) {
    return { fitted: false, durationSec: roundSec(actualDurSec) };
  }
  const requiredRatio = actualDurSec / safeMax;
  // Cap speedup at 1.38x so voice stays natural like a smooth movie recap narrator
  const clampedRatio = Math.min(1.38, Math.max(1.03, requiredRatio));
  const tmpPath = `${wavPath}.fit.wav`;
  const filter = `${buildAtempoChain(clampedRatio)}`;

  const ok = await new Promise<boolean>((resolve) => {
    const proc = spawn(
      'ffmpeg',
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, '-filter:a', filter, '-ar', '48000', '-ac', '2', tmpPath],
      { stdio: ['ignore', 'ignore', 'ignore'] }
    );
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve(false);
    }, 25000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 200);
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });

  if (!ok) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    return { fitted: false, durationSec: roundSec(actualDurSec) };
  }

  try {
    fs.renameSync(tmpPath, wavPath);
  } catch {
    return { fitted: false, durationSec: roundSec(actualDurSec) };
  }

  const reProbe = await probeSourceVideo(wavPath).catch(() => null);
  const newDur = reProbe?.durationSec && reProbe.durationSec > 0 ? roundSec(reProbe.durationSec) : roundSec(actualDurSec / clampedRatio);
  return { fitted: true, durationSec: newDur };
}

export async function generateProjectNarrationScript(projectId: string): Promise<CiReProject> {
  const project = getCiReProject(projectId);
  if (!project) throw new Error('Không tìm thấy dự án CI-RE.');
  if (!project.edl || project.edl.segments.length === 0) {
    throw new Error('Chưa có timeline/EDL để tạo lời bình.');
  }
  const lang =
    project.outputConfig.narrationLanguage === 'Other'
      ? project.outputConfig.customLanguage || 'Vietnamese'
      : project.outputConfig.narrationLanguage;
  if (lang === 'None') {
    throw new Error('Dự án đang chọn chế độ "Không lồng tiếng". Hãy chọn ngôn ngữ lời bình trước.');
  }

  const sceneMap = new Map(project.scenes.map((s) => [s.sceneId, s]));
  const sectionBySegmentId = new Map<string, string>();
  for (const st of project.creativePlan?.structure || []) {
    for (const sid of st.segmentIds || []) {
      sectionBySegmentId.set(sid, st.sectionName);
    }
  }

  const aiRes = await generateNarrationScriptWithAi({
    language: lang,
    voiceStyle: project.outputConfig.voiceStyle,
    voiceGender: project.outputConfig.voiceGender,
    summary: project.analysisResult?.summary || '',
    mainTopic: project.analysisResult?.mainTopic || '',
    narrativeArc: project.analysisResult?.narrativeArc || '',
    creativeObjective: project.creativePlan?.objective || '',
    contentSummary: project.creativePlan?.contentSummary || '',
    editMode: project.creativePlan?.editMode || project.editingPolicy?.editMode || 'story_recap',
    totalDurationSec: project.edl.actualDurationSeconds,
    segments: project.edl.segments.map((seg) => ({
      segmentId: seg.segmentId,
      sceneId: seg.sceneId,
      durationSeconds: seg.durationSeconds,
      description: sceneMap.get(seg.sceneId)?.description || seg.reason,
      dialogueText: sceneMap.get(seg.sceneId)?.dialogueText || '',
      narrationHint: seg.narrationHint,
      sectionRole: sectionBySegmentId.get(seg.segmentId),
    })),
  });

  const textMap = new Map((aiRes.data?.items || []).map((it) => [it.segmentId, String(it.text || '').trim()]));
  const narrationSegments: CiReNarrationSegment[] = project.edl.segments.map((seg) => ({
    voiceSegmentId: generateCiReId('nar'),
    segmentId: seg.segmentId,
    sceneId: seg.sceneId,
    text: textMap.get(seg.segmentId) || seg.narrationHint || sceneMap.get(seg.sceneId)?.description || '',
    language: lang,
    voiceId:
      project.outputConfig.ttsProvider === 'vieneu'
        ? resolveVieNeuVoiceId(project.outputConfig.voiceId) || ''
        : project.outputConfig.voiceId && !GEMINI_VOICE_ID_SET.has(project.outputConfig.voiceId)
          ? project.outputConfig.voiceId.trim()
          : resolveGeminiVoiceForGender(project.outputConfig.voiceGender, project.outputConfig.voiceId),
    voiceProvider: project.outputConfig.ttsProvider || 'auto',
    startSec: seg.timelineStartSeconds,
    endSec: seg.timelineEndSeconds,
    targetDurationSec: seg.durationSeconds,
    actualAudioDurationSec: null,
    audioFileName: '',
    audioUrl: '',
    status: 'draft',
  }));

  const fullScriptPreview = String(aiRes.data?.fullScript || '').trim().replace(/\s+/g, ' ');
  appendCiReLog(
    projectId,
    'info',
    'narration',
    `Đã tạo kịch bản lời bình liền mạch (${narrationSegments.length} câu, ${aiRes.providerUsed})${
      fullScriptPreview ? ` — Tóm tắt cốt truyện: ${fullScriptPreview.slice(0, 180)}${fullScriptPreview.length > 180 ? '...' : ''}` : ''
    }`
  );
  const updated = updateCiReProject(projectId, (p) => {
    p.narrationSegments = narrationSegments;
    p.progressMessage = `Đã tạo kịch bản lời bình liền mạch (${narrationSegments.length} đoạn).`;
  });
  if (!updated) throw new Error('Không thể lưu kịch bản lời bình.');
  return updated;
}

export async function synthesizeProjectNarrationTts(projectId: string): Promise<CiReProject> {
  const project = getCiReProject(projectId);
  if (!project) throw new Error('Không tìm thấy dự án CI-RE.');
  if (!project.narrationSegments || project.narrationSegments.length === 0) {
    throw new Error('Chưa có kịch bản lời bình. Hãy tạo hoặc nhập lời bình trước khi tạo giọng đọc.');
  }

  ensureCiReProjectDirs(projectId);
  const audioDir = getCiReProjectDir(projectId, 'audio');
  const preferredProvider = project.outputConfig.ttsProvider || 'auto';
  const ttsReady = await getCiReTtsReadiness();

  const useProvider = (() => {
    if (preferredProvider === 'gemini') return 'gemini';
    if (preferredProvider === 'vieneu') return 'vieneu';
    if (ttsReady.gemini.configured) return 'gemini';
    if (ttsReady.vieneu.configured) return 'vieneu';
    return 'none';
  })();

  if (useProvider === 'none') {
    throw new Error(
      'Chưa có nhà cung cấp TTS nào sẵn sàng (Gemini TTS chưa có key & VieNeu-TTS offline chưa cài). Hãy cấu hình key hoặc cài VieNeu-TTS.'
    );
  }

  const nextSegments: CiReNarrationSegment[] = [];
  let okCount = 0;
  let failCount = 0;
  let fittedCount = 0;
  const totalSegs = project.narrationSegments.length;

  for (let i = 0; i < totalSegs; i++) {
    const seg = { ...project.narrationSegments[i] };
    const cleanText = String(seg.text || '').trim();
    if (!cleanText) {
      seg.status = 'draft';
      nextSegments.push(seg);
      continue;
    }

    seg.status = 'generating';
    try {
      let buf: Buffer;
      let usedProv = useProvider;
      const isFirst = i === 0;
      const isLast = i === totalSegs - 1;
      const arcTone = isFirst
        ? 'engaging opening'
        : isLast
          ? 'conclusive closing'
          : 'smooth continuous storytelling flow';

      if (useProvider === 'gemini') {
        try {
          buf = await synthesizeGeminiVoicePreview({
            text: cleanText,
            voice: resolveGeminiVoiceForGender(project.outputConfig.voiceGender, project.outputConfig.voiceId || seg.voiceId),
            voiceStyle: `Seamless movie recap narration (${project.outputConfig.voiceStyle}, consistent calm pacing, ${arcTone}, part ${i + 1} of ${totalSegs}) in ${seg.language}`,
          });
        } catch (gemErr) {
          if (preferredProvider === 'auto' && ttsReady.vieneu.configured) {
            usedProv = 'vieneu';
            buf = await synthesizeOfflineVoicePreview(cleanText, resolveVieNeuVoiceId(project.outputConfig.voiceId || seg.voiceId));
          } else {
            throw gemErr;
          }
        }
      } else {
        buf = await synthesizeOfflineVoicePreview(cleanText, resolveVieNeuVoiceId(project.outputConfig.voiceId || seg.voiceId));
      }

      const fileName = `${seg.segmentId}_tts.wav`;
      const outPath = path.join(audioDir, fileName);
      fs.writeFileSync(outPath, buf);

      let measuredDur: number | null = null;
      const meta = await probeSourceVideo(outPath).catch(() => null);
      if (meta?.durationSec && meta.durationSec > 0) {
        measuredDur = roundSec(meta.durationSec);
        if (seg.targetDurationSec > 0.8 && measuredDur > seg.targetDurationSec + 0.03) {
          const fitRes = await fitWavToDuration(outPath, measuredDur, seg.targetDurationSec);
          measuredDur = fitRes.durationSec;
          if (fitRes.fitted) fittedCount += 1;
        }
      }

      seg.audioFileName = fileName;
      seg.audioUrl = `/api/ci-re/projects/${projectId}/audio/${encodeURIComponent(fileName)}`;
      seg.voiceProvider = usedProv;
      seg.actualAudioDurationSec = measuredDur;
      seg.status = 'ready';
      seg.error = undefined;
      okCount += 1;
    } catch (err: any) {
      seg.status = 'failed';
      seg.error = String(err?.message || err).slice(0, 220);
      failCount += 1;
    }
    nextSegments.push(seg);
  }

  appendCiReLog(
    projectId,
    failCount > 0 && okCount === 0 ? 'error' : failCount > 0 ? 'warn' : 'info',
    'tts',
    `Tổng hợp giọng đọc hoàn tất: ${okCount} thành công, ${failCount} lỗi${fittedCount > 0 ? ` (tự căn tốc độ ${fittedCount} đoạn khớp cảnh)` : ''}.`
  );

  const updated = updateCiReProject(projectId, (p) => {
    p.narrationSegments = nextSegments;
    p.progressMessage = `Đã tạo giọng đọc: ${okCount}/${nextSegments.length} đoạn${fittedCount > 0 ? ` · căn khớp ${fittedCount} câu` : ''}.`;
  });
  if (!updated) throw new Error('Không thể cập nhật trạng thái TTS.');
  return updated;
}

function formatSrtTime(sec: number): string {
  const s = Math.max(0, sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(Math.min(999, ms)).padStart(3, '0')}`;
}

function formatAssTime(sec: number): string {
  const s = Math.max(0, sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60);
  const cs = Math.round((s - Math.floor(s)) * 100);
  return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(Math.min(99, cs)).padStart(2, '0')}`;
}

function hexToAssBgr(hex: string): string {
  const clean = String(hex || '#FFFFFF').replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '&H00FFFFFF';
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

export function buildSrtContent(cues: CiReSubtitleCue[]): string {
  return cues
    .filter((c) => c.text && c.text.trim())
    .sort((a, b) => a.startSec - b.startSec)
    .map((c, idx) => {
      const clean = c.text.trim();
      return `${idx + 1}\n${formatSrtTime(c.startSec)} --> ${formatSrtTime(c.endSec)}\n${clean}\n`;
    })
    .join('\n');
}

export function buildAssContent(
  cues: CiReSubtitleCue[],
  style: CiReSubtitleStyle,
  playResX: number,
  playResY: number
): string {
  const alignment = style.position === 'top' ? 8 : style.position === 'center' ? 5 : 2;
  const primary = hexToAssBgr(style.primaryColor);
  const outline = hexToAssBgr(style.outlineColor);

  const header = `[Script Info]
Title: CI-RE Subtitles
ScriptType: v4.00+
PlayResX: ${playResX}
PlayResY: ${playResY}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${style.fontName || 'Arial'},${Math.round(style.fontSize || 42)},${primary},&H000000FF,${outline},&H64000000,-1,0,0,0,100,100,0,0,1,${Number(style.outlineWidth || 3)},${Number(style.shadowDepth || 1)},${alignment},40,40,${Math.round(style.marginV || 120)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines = cues
    .filter((c) => c.text && c.text.trim())
    .sort((a, b) => a.startSec - b.startSec)
    .map((c) => {
      const text = c.text.trim().replace(/\r?\n/g, '\\N');
      return `Dialogue: 0,${formatAssTime(c.startSec)},${formatAssTime(c.endSec)},Default,,0,0,0,,${text}`;
    })
    .join('\n');

  return `${header}${lines}\n`;
}

export function writeSubtitleFiles(
  projectId: string,
  cues: CiReSubtitleCue[],
  style: CiReSubtitleStyle,
  resolutionLabel: string
): { srtPath: string; assPath: string; active: { format: 'srt' | 'ass'; fileName: string; path: string } } {
  ensureCiReProjectDirs(projectId);
  const subDir = getCiReProjectDir(projectId, 'subtitles');
  const [wStr, hStr] = String(resolutionLabel || '1080x1920').split('x');
  const playResX = Number(wStr) || 1080;
  const playResY = Number(hStr) || 1920;

  const srtPath = path.join(subDir, 'subtitles.srt');
  const assPath = path.join(subDir, 'subtitles.ass');
  fs.writeFileSync(srtPath, buildSrtContent(cues), 'utf8');
  fs.writeFileSync(assPath, buildAssContent(cues, style, playResX, playResY), 'utf8');

  const active =
    style.format === 'srt'
      ? { format: 'srt' as const, fileName: 'subtitles.srt', path: srtPath }
      : { format: 'ass' as const, fileName: 'subtitles.ass', path: assPath };

  return { srtPath, assPath, active };
}

export async function generateProjectSubtitles(
  projectId: string,
  sourceType: 'narration' | 'transcript' | 'manual',
  translateTo?: string
): Promise<CiReProject> {
  const project = getCiReProject(projectId);
  if (!project) throw new Error('Không tìm thấy dự án CI-RE.');

  const lang = translateTo || project.outputConfig.subtitleLanguage || project.outputConfig.narrationLanguage || 'Vietnamese';
  let cues: CiReSubtitleCue[] = [];

  if (sourceType === 'narration') {
    for (const nar of project.narrationSegments || []) {
      const txt = String(nar.text || '').trim();
      if (!txt) continue;
      const dur = nar.actualAudioDurationSec && nar.actualAudioDurationSec > 0 ? nar.actualAudioDurationSec : nar.targetDurationSec;
      cues.push({
        id: generateCiReId('sub'),
        text: txt,
        startSec: roundSec(nar.startSec),
        endSec: roundSec(nar.startSec + Math.max(0.8, Math.min(dur, nar.targetDurationSec + 0.5))),
        language: nar.language || lang,
        source: 'narration',
      });
    }
  } else if (sourceType === 'transcript' && project.edl && project.analysisResult?.transcriptSegments?.length) {
    for (const seg of project.edl.segments) {
      const matched = project.analysisResult.transcriptSegments.filter(
        (t) => t.endSec > seg.sourceStartSeconds && t.startSec < seg.sourceEndSeconds
      );
      for (const t of matched) {
        const relStart = Math.max(0, t.startSec - seg.sourceStartSeconds);
        const relEnd = Math.min(seg.durationSeconds, t.endSec - seg.sourceStartSeconds);
        if (relEnd - relStart <= 0.25) continue;
        cues.push({
          id: generateCiReId('sub'),
          text: t.text.trim(),
          startSec: roundSec(seg.timelineStartSeconds + relStart),
          endSec: roundSec(seg.timelineStartSeconds + relEnd),
          language: lang,
          source: 'transcript',
        });
      }
    }
  } else {
    cues = [...(project.subtitleCues || [])];
  }

  if (translateTo && cues.length > 0) {
    try {
      const tr = await translateSubtitlesWithAi({
        targetLanguage: translateTo,
        cues: cues.map((c) => ({ id: c.id, text: c.text })),
      });
      const map = new Map((tr.data?.items || []).map((i) => [i.id, String(i.text || '').trim()]));
      cues = cues.map((c) => ({ ...c, text: map.get(c.id) || c.text, language: translateTo }));
    } catch (err: any) {
      appendCiReLog(projectId, 'warn', 'subtitles', `Không dịch được phụ đề qua AI: ${String(err?.message || err).slice(0, 140)}`);
    }
  }

  const written = writeSubtitleFiles(projectId, cues, project.subtitleStyle, project.outputConfig.resolution);
  appendCiReLog(projectId, 'info', 'subtitles', `Đã xuất ${cues.length} dòng phụ đề (${written.active.fileName}).`);

  const updated = updateCiReProject(projectId, (p) => {
    p.subtitleCues = cues;
    p.activeSubtitleFile = written.active;
  });
  if (!updated) throw new Error('Không thể lưu phụ đề dự án.');
  return updated;
}
