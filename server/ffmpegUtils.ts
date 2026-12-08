import os from 'os';
import { spawn } from 'child_process';

export type HwH264Encoder = 'h264_nvenc' | 'h264_amf' | 'h264_qsv';

export const CPU_ENCODE_THREADS = Math.max(
  2,
  Math.min(8, Math.floor((os.cpus()?.length || 4) * 0.65) || 2)
);

// Serialize heavy video re-encodes across all download/localization jobs so concurrent
// renders never fight over 1 GPU/VCN or peg CPU at 99% and cause timeouts.
let ffmpegEncodeQueueTail: Promise<void> = Promise.resolve();

export function withFfmpegEncodeLock<T>(task: () => Promise<T>): Promise<T> {
  const prev = ffmpegEncodeQueueTail;
  let release!: () => void;
  ffmpegEncodeQueueTail = new Promise<void>((res) => {
    release = res;
  });
  return prev.then(task).finally(() => release());
}

export function getHwH264CodecArgs(encoder: HwH264Encoder): string[] {
  if (encoder === 'h264_amf') {
    return [
      '-c:v',
      'h264_amf',
      '-usage',
      'transcoding',
      '-quality',
      'balanced',
      '-rc',
      'cqp',
      '-qp_i',
      '19',
      '-qp_p',
      '21',
      '-bf',
      '0',
      '-pix_fmt',
      'yuv420p',
    ];
  }
  if (encoder === 'h264_nvenc') {
    return [
      '-c:v',
      'h264_nvenc',
      '-preset',
      'p4',
      '-rc',
      'vbr',
      '-cq',
      '20',
      '-b:v',
      '0',
      '-pix_fmt',
      'yuv420p',
    ];
  }
  // h264_qsv
  return ['-c:v', 'h264_qsv', '-preset', 'faster', '-global_quality', '20', '-pix_fmt', 'yuv420p'];
}

let detectedHwEncoderPromise: Promise<HwH264Encoder | null> | null = null;

export function detectAvailableHwH264Encoder(): Promise<HwH264Encoder | null> {
  if (detectedHwEncoderPromise) return detectedHwEncoderPromise;

  detectedHwEncoderPromise = (async () => {
    const candidates: HwH264Encoder[] = ['h264_nvenc', 'h264_amf', 'h264_qsv'];
    for (const enc of candidates) {
      const ok = await new Promise<boolean>((resolve) => {
        const proc = spawn(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            'color=c=black:s=256x256:d=0.1',
            '-frames:v',
            '1',
            ...getHwH264CodecArgs(enc),
            '-f',
            'null',
            '-',
          ],
          { stdio: ['ignore', 'ignore', 'ignore'] }
        );
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve(false);
        }, 6000);
        proc.on('close', (code) => {
          clearTimeout(timer);
          resolve(code === 0);
        });
        proc.on('error', () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      if (ok) {
        console.log(
          `[FFmpeg] Hardware acceleration enabled: ${enc} (CPU fallback threads=${CPU_ENCODE_THREADS})`
        );
        return enc;
      }
    }
    console.log(`[FFmpeg] No GPU encoder detected, using libx264 CPU (threads=${CPU_ENCODE_THREADS})`);
    return null;
  })();

  return detectedHwEncoderPromise;
}

export function parseFfmpegTimeSec(stderrChunk: string): number | null {
  const matches = stderrChunk.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g);
  if (!matches || matches.length === 0) return null;
  const last = matches[matches.length - 1];
  const m = last.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
