import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  MAX_SOURCE_SEGMENT_DURATION,
  recalculateTimelinePositions,
  splitSceneIntoMaxEightSecIntervals,
  validateEdl,
  validateSourceSegmentInterval,
} from '../server/ciRe/edlValidator';
import {
  createCiReProject,
  deleteCiReProject,
  getCiReJob,
  getCiReProject,
  updateCiReProject,
} from '../server/ciRe/store';
import {
  detectScenesAndExtractThumbnails,
  probeSourceVideo,
} from '../server/ciRe/mediaService';
import { startCiReRenderJob } from '../server/ciRe/renderEngine';
import type { CiReEdl } from '../src/types/ciRe';

function test8sRuleMatrix() {
  console.log('1) Testing 8.0s hard policy matrix...');
  const passDurations = [1.0, 3.5, 7.9, 8.0];
  for (const d of passDurations) {
    const r = validateSourceSegmentInterval({
      sourceStartSeconds: 2.0,
      sourceEndSeconds: 2.0 + d,
      sourceDurationSeconds: 60,
    });
    assert.strictEqual(r.ok, true, `Expected ${d}s to PASS, got: ${r.message}`);
  }

  const failDurations = [8.01, 9.0, 15.0, 30.0];
  for (const d of failDurations) {
    const r = validateSourceSegmentInterval({
      sourceStartSeconds: 0,
      sourceEndSeconds: d,
      sourceDurationSeconds: 60,
    });
    assert.strictEqual(r.ok, false, `Expected ${d}s to FAIL`);
    assert.strictEqual(
      r.errorCode,
      'SOURCE_SEGMENT_EXCEEDS_8_SECONDS',
      `Expected SOURCE_SEGMENT_EXCEEDS_8_SECONDS for ${d}s, got ${r.errorCode}`
    );
  }

  // Edge cases
  assert.strictEqual(
    validateSourceSegmentInterval({ sourceStartSeconds: -1, sourceEndSeconds: 3, sourceDurationSeconds: 20 }).errorCode,
    'SOURCE_START_OUT_OF_RANGE'
  );
  assert.strictEqual(
    validateSourceSegmentInterval({ sourceStartSeconds: 5, sourceEndSeconds: 5, sourceDurationSeconds: 20 }).errorCode,
    'INVALID_SOURCE_INTERVAL'
  );
  assert.strictEqual(
    validateSourceSegmentInterval({ sourceStartSeconds: 5, sourceEndSeconds: 2, sourceDurationSeconds: 20 }).errorCode,
    'INVALID_SOURCE_INTERVAL'
  );
  assert.strictEqual(
    validateSourceSegmentInterval({ sourceStartSeconds: 18, sourceEndSeconds: 22, sourceDurationSeconds: 20 }).errorCode,
    'SOURCE_END_OUT_OF_RANGE'
  );
  console.log('   OK: 8.0s matrix & edge cases passed.');
}

function testSceneSplittingAndEdl() {
  console.log('2) Testing intelligent scene splitting <= 8.0s & EDL validation...');
  const chunks = splitSceneIntoMaxEightSecIntervals({
    startSec: 0,
    endSec: 25,
    naturalCutPoints: [5.4, 11.2, 18.0, 21.5],
  });
  assert(chunks.length >= 4, 'Expected 25s scene split into >= 4 chunks');
  for (const ch of chunks) {
    assert(ch.durationSec <= MAX_SOURCE_SEGMENT_DURATION + 0.001, `Chunk exceeded 8s: ${ch.durationSec}`);
  }
  assert.strictEqual(chunks[0].endSec, 5.4, 'Expected natural cut point 5.4s to be chosen');

  const badEdl: CiReEdl = {
    version: 1,
    projectId: 'p1',
    sourceVideoId: 's1',
    targetDurationSeconds: 15,
    actualDurationSeconds: 0,
    aspectRatio: '9:16',
    maxSourceSegmentDurationSeconds: 8.0,
    segments: [
      {
        segmentId: 'seg_1',
        sceneId: 'sc_1',
        label: 'Too long',
        sourceStartSeconds: 0,
        sourceEndSeconds: 9.5,
        timelineStartSeconds: 0,
        timelineEndSeconds: 9.5,
        durationSeconds: 9.5,
        order: 1,
        selected: true,
        reason: 'test',
        cropMode: 'smart_crop',
        audioMode: 'keep',
        transitionIn: 'cut',
        transitionOut: 'cut',
        transitionDurationSeconds: 0,
      },
    ],
    validationStatus: 'valid',
    validationErrors: [],
    updatedAt: new Date().toISOString(),
    updatedBy: 'user',
  };
  const badRes = validateEdl(badEdl, 30);
  assert.strictEqual(badRes.valid, false, 'Expected 9.5s EDL to be rejected');
  assert(badRes.errors.some((e) => e.code === 'SOURCE_SEGMENT_EXCEEDS_8_SECONDS'));

  // Duplicate ID & invalid aspect ratio
  const dupRes = validateEdl(
    {
      ...badEdl,
      aspectRatio: '4:5' as any,
      segments: [
        { ...badEdl.segments[0], segmentId: 'dup', sourceEndSeconds: 4 },
        { ...badEdl.segments[0], segmentId: 'dup', sourceStartSeconds: 5, sourceEndSeconds: 9 },
      ],
    },
    30
  );
  assert(dupRes.errors.some((e) => e.code === 'INVALID_ASPECT_RATIO'));
  assert(dupRes.errors.some((e) => e.code === 'DUPLICATE_SEGMENT_ID'));

  // Transition recalculation
  const recalc = recalculateTimelinePositions([
    { ...badEdl.segments[0], segmentId: 'a', sourceStartSeconds: 0, sourceEndSeconds: 4, transitionIn: 'cut' },
    { ...badEdl.segments[0], segmentId: 'b', sourceStartSeconds: 4, sourceEndSeconds: 8, transitionIn: 'dissolve', transitionDurationSeconds: 0.5 },
  ]);
  assert(recalc.totalDurationSeconds < 8.0 && recalc.totalDurationSeconds > 7.0, 'Expected dissolve overlap to shorten timeline');
  console.log('   OK: Scene splitting & EDL validation passed.');
}

async function testEndToEndFfmpegPipeline() {
  console.log('3) Testing real FFmpeg probe -> scenes -> 8s gate -> 9:16 render -> QC...');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cire-test-'));
  const sampleMp4 = path.join(tmpDir, 'sample_12s.mp4');
  let projectId = '';

  try {
    // Generate 12s test MP4 (3 distinct color blocks for real scene changes + tone audio)
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=640x360:d=4:r=24',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=640x360:d=4:r=24',
        '-f',
        'lavfi',
        '-i',
        'color=c=green:s=640x360:d=4:r=24',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=12',
        '-filter_complex',
        '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
        '-map',
        '[v]',
        '-map',
        '3:a',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        sampleMp4,
      ],
      { stdio: 'pipe' }
    );

    const meta = await probeSourceVideo(sampleMp4);
    assert.strictEqual(meta.readable, true, 'Sample MP4 should be readable');
    assert(meta.durationSec >= 11.5 && meta.durationSec <= 12.5, `Unexpected duration: ${meta.durationSec}`);
    assert.strictEqual(meta.audioMissing, false, 'Sample MP4 should have audio');

    const proj = createCiReProject({
      name: 'CI-RE Automated Test',
      outputConfig: { aspectRatio: '9:16', enableNarration: false, enableSubtitles: false },
    });
    projectId = proj.id;

    updateCiReProject(projectId, (p) => {
      p.sourceVideo = {
        id: 'src_test',
        origin: 'upload',
        fileName: 'sample_12s.mp4',
        filePath: sampleMp4,
        previewUrl: '',
        sizeBytes: meta.fileSizeBytes,
        metadata: meta,
        validated: true,
        addedAt: new Date().toISOString(),
      };
      p.audioMixConfig.sourceAudioMode = 'keep';
      p.audioMixConfig.normalizeAudio = false;
    });

    const detected = await detectScenesAndExtractThumbnails({
      projectId,
      sourceVideoId: 'src_test',
      sourcePath: sampleMp4,
      metadata: meta,
      silenceRanges: [],
      transcriptSegments: [],
    });
    assert(detected.scenes.length >= 2, `Expected >=2 detected scenes, got ${detected.scenes.length}`);
    for (const sc of detected.scenes) {
      for (const c of sc.candidates) {
        assert(c.durationSeconds <= 8.001, `Candidate exceeded 8.0s: ${c.durationSeconds}`);
      }
    }

    // Attempt to render illegal 9.0s EDL -> MUST throw
    updateCiReProject(projectId, (p) => {
      p.edl = {
        version: 1,
        projectId,
        sourceVideoId: 'src_test',
        targetDurationSeconds: 10,
        actualDurationSeconds: 9,
        aspectRatio: '9:16',
        maxSourceSegmentDurationSeconds: 8.0,
        segments: [
          {
            segmentId: 'illegal_seg',
            sceneId: detected.scenes[0].sceneId,
            label: 'Illegal 9s',
            sourceStartSeconds: 0,
            sourceEndSeconds: 9.0,
            timelineStartSeconds: 0,
            timelineEndSeconds: 9.0,
            durationSeconds: 9.0,
            order: 1,
            selected: true,
            reason: 'test',
            cropMode: 'smart_crop',
            audioMode: 'keep',
            transitionIn: 'cut',
            transitionOut: 'cut',
            transitionDurationSeconds: 0,
          },
        ],
        validationStatus: 'invalid',
        validationErrors: [],
        updatedAt: new Date().toISOString(),
        updatedBy: 'user',
      };
    });

    let threwOnIllegal = false;
    try {
      startCiReRenderJob(projectId);
    } catch (err: any) {
      threwOnIllegal = String(err?.message || '').includes('8.0s');
    }
    assert.strictEqual(threwOnIllegal, true, 'Render engine MUST reject 9.0s segment before FFmpeg!');

    // Save valid <= 8s EDL (4.0s + 3.5s = 7.5s) and render real 9:16 MP4
    updateCiReProject(projectId, (p) => {
      p.edl = {
        version: 2,
        projectId,
        sourceVideoId: 'src_test',
        targetDurationSeconds: 8,
        actualDurationSeconds: 7.5,
        aspectRatio: '9:16',
        maxSourceSegmentDurationSeconds: 8.0,
        segments: [
          {
            segmentId: 'seg_ok_1',
            sceneId: detected.scenes[0].sceneId,
            label: 'Ok 4s',
            sourceStartSeconds: 0,
            sourceEndSeconds: 4.0,
            timelineStartSeconds: 0,
            timelineEndSeconds: 4.0,
            durationSeconds: 4.0,
            order: 1,
            selected: true,
            reason: 'test',
            cropMode: 'blur_pad',
            audioMode: 'keep',
            transitionIn: 'cut',
            transitionOut: 'cut',
            transitionDurationSeconds: 0,
          },
          {
            segmentId: 'seg_ok_2',
            sceneId: detected.scenes[0].sceneId,
            label: 'Ok 3.5s',
            sourceStartSeconds: 5.0,
            sourceEndSeconds: 8.5,
            timelineStartSeconds: 4.0,
            timelineEndSeconds: 7.5,
            durationSeconds: 3.5,
            order: 2,
            selected: true,
            reason: 'test',
            cropMode: 'smart_crop',
            audioMode: 'keep',
            transitionIn: 'fade',
            transitionOut: 'cut',
            transitionDurationSeconds: 0.35,
          },
        ],
        validationStatus: 'valid',
        validationErrors: [],
        updatedAt: new Date().toISOString(),
        updatedBy: 'user',
      };
    });

    const job = startCiReRenderJob(projectId);
    let finalProj = getCiReProject(projectId);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const curJob = getCiReJob(job.jobId);
      finalProj = getCiReProject(projectId);
      if (curJob?.status === 'failed') {
        throw new Error(`Render job failed: ${curJob.errorMessage}`);
      }
      if (curJob?.status === 'completed' && finalProj?.qcReport) {
        break;
      }
    }

    assert(finalProj?.outputFile && fs.existsSync(finalProj.outputFile.filePath), 'Output MP4 must exist on disk');
    const outMeta = await probeSourceVideo(finalProj.outputFile.filePath);
    assert.strictEqual(outMeta.width, 1080, 'Expected 1080 width for 9:16');
    assert.strictEqual(outMeta.height, 1920, 'Expected 1920 height for 9:16');
    assert(outMeta.durationSec >= 7.0 && outMeta.durationSec <= 8.2, `Unexpected output duration: ${outMeta.durationSec}`);
    assert(finalProj.qcReport, 'QC report must be generated');
    assert.strictEqual(finalProj.qcReport.fileChecks.maxSegmentDurationFound, 4.0);
    console.log(
      `   OK: Rendered ${outMeta.width}x${outMeta.height} MP4 (${outMeta.durationSec.toFixed(2)}s), QC=${finalProj.qcReport.status}.`
    );
  } finally {
    if (projectId) deleteCiReProject(projectId);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  test8sRuleMatrix();
  testSceneSplittingAndEdl();
  await testEndToEndFfmpegPipeline();
  console.log('\nALL CI-RE AUTOMATED TESTS PASSED!');
}

main().catch((err) => {
  console.error('\nCI-RE TEST FAILED:', err);
  process.exit(1);
});
