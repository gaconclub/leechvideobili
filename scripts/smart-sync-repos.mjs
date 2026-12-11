#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

function parseArgs(argv) {
  const opts = { source: '', target: '', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--source' && argv[i + 1]) {
      opts.source = path.resolve(argv[++i]);
    } else if (arg === '--target' && argv[i + 1]) {
      opts.target = path.resolve(argv[++i]);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    }
  }
  return opts;
}

function normalizeRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
}

function isExcludedPath(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return true;
  const blockedPrefixes = ['.git', '.github', 'node_modules', 'dist', '.update-backup'];
  return blockedPrefixes.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`));
}

function parseSemver(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/i);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

function compareSemver(a, b) {
  const pa = parseSemver(a) || [0, 0, 0];
  const pb = parseSemver(b) || [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function formatSemver(parts) {
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

function runGit(repoDir, args) {
  return execFileSync('git', ['-C', repoDir, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function getRepoFileTimestamps(repoDir) {
  const timestamps = new Map();
  let raw = '';
  try {
    raw = runGit(repoDir, [
      'log',
      '--diff-merges=first-parent',
      '--first-parent',
      '--no-renames',
      '-z',
      '--format=%x1e%ct%x1f%s%x1d',
      '--name-only',
    ]);
  } catch {
    try {
      raw = runGit(repoDir, [
        'log',
        '-m',
        '--first-parent',
        '--no-renames',
        '-z',
        '--format=%x1e%ct%x1f%s%x1d',
        '--name-only',
      ]);
    } catch {
      return timestamps;
    }
  }

  const records = raw.split('\x1e');
  for (const record of records) {
    if (!record) continue;
    const sepIdx = record.indexOf('\x1d');
    if (sepIdx === -1) continue;
    const header = record.slice(0, sepIdx);
    const body = record.slice(sepIdx + 1);
    const tsStr = header.split('\x1f')[0];
    const ts = Number(tsStr) || 0;
    if (ts <= 0 || !body) continue;

    const files = body.split('\0');
    for (const rawFile of files) {
      const clean = normalizeRelPath(rawFile.replace(/^[\r\n]+|[\r\n]+$/g, ''));
      if (!clean || isExcludedPath(clean)) continue;
      const prev = timestamps.get(clean) || 0;
      if (ts > prev) {
        timestamps.set(clean, ts);
      }
    }
  }
  return timestamps;
}

function getTrackedFiles(repoDir) {
  const files = new Set();
  try {
    const raw = runGit(repoDir, ['ls-files', '-z']);
    for (const rawPath of raw.split('\0')) {
      const norm = normalizeRelPath(rawPath);
      if (!norm || isExcludedPath(norm)) continue;
      if (fs.existsSync(path.join(repoDir, norm))) {
        files.add(norm);
      }
    }
  } catch {
    // ignore empty repo
  }
  return files;
}

function filesAreIdentical(pathA, pathB) {
  try {
    const bufA = fs.readFileSync(pathA);
    const bufB = fs.readFileSync(pathB);
    if (!bufA.equals(bufB)) return false;
    const execA = (fs.statSync(pathA).mode & 0o111) !== 0;
    const execB = (fs.statSync(pathB).mode & 0o111) !== 0;
    return execA === execB;
  } catch {
    return false;
  }
}

function copyFilePreservingExec(srcPath, dstPath) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.copyFileSync(srcPath, dstPath);
  const srcMode = fs.statSync(srcPath).mode;
  const dstMode = fs.statSync(dstPath).mode;
  const execBits = srcMode & 0o111;
  if ((dstMode & 0o111) !== execBits) {
    fs.chmodSync(dstPath, (dstMode & ~0o111) | execBits);
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readVersionFromTs(filePath) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const raw = fs.readFileSync(filePath, 'utf8');
    const m = raw.match(/(['"])(\d+\.\d+\.\d+)\1/);
    return m ? m[2] : '';
  } catch {
    return '';
  }
}

function entryRichnessScore(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const title = String(entry.title || '').trim();
  const changes = Array.isArray(entry.changes) ? entry.changes.filter(Boolean) : [];
  let score = changes.length * 10 + title.length;
  if (/^Update\s/i.test(title) || /^chore:/i.test(title)) {
    score -= 20;
  }
  return score;
}

function mergeChangelogFiles(sourceDir, targetDir, tsSourceChangelog, tsTargetChangelog, dryRun) {
  const srcPath = path.join(sourceDir, 'src', 'changelog.json');
  const dstPath = path.join(targetDir, 'src', 'changelog.json');
  const srcEntries = readJsonSafe(srcPath, []);
  const dstEntries = readJsonSafe(dstPath, []);

  if (!Array.isArray(srcEntries) && !Array.isArray(dstEntries)) return [];

  const merged = new Map();
  const putEntries = (entries, isSource) => {
    if (!Array.isArray(entries)) return;
    for (const item of entries) {
      if (!item || typeof item.version !== 'string') continue;
      const verParts = parseSemver(item.version);
      if (!verParts) continue;
      const verKey = formatSemver(verParts);
      const normalized = {
        version: verKey,
        date: String(item.date || '').trim(),
        title: String(item.title || '').trim() || `Cập nhật V${verKey}`,
        changes: Array.isArray(item.changes)
          ? item.changes.map((c) => String(c || '').trim()).filter(Boolean)
          : [],
        ...(typeof item.commit === 'string' && item.commit.trim()
          ? { commit: item.commit.trim() }
          : {}),
      };

      const existing = merged.get(verKey);
      if (!existing) {
        merged.set(verKey, { entry: normalized, fromSource: isSource });
      } else {
        let preferNew = false;
        if (isSource && !existing.fromSource) {
          if (tsSourceChangelog > tsTargetChangelog) {
            preferNew = true;
          } else if (tsSourceChangelog === tsTargetChangelog) {
            preferNew = entryRichnessScore(normalized) > entryRichnessScore(existing.entry);
          }
        }
        if (preferNew) {
          merged.set(verKey, { entry: normalized, fromSource: isSource });
        }
      }
    }
  };

  // Seed target entries first, then merge source entries according to latest timestamp
  putEntries(dstEntries, false);
  putEntries(srcEntries, true);

  const sorted = Array.from(merged.values())
    .map((x) => x.entry)
    .sort((a, b) => compareSemver(b.version, a.version))
    .slice(0, 20);

  const nextText = JSON.stringify(sorted, null, 2) + '\n';
  const prevText = fs.existsSync(dstPath) ? fs.readFileSync(dstPath, 'utf8') : '';
  if (nextText !== prevText && !dryRun) {
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.writeFileSync(dstPath, nextText, 'utf8');
  }
  return sorted;
}

function unifyTargetVersion(sourceDir, targetDir, mergedChangelog, dryRun) {
  const candidates = [];
  const collect = (v) => {
    const p = parseSemver(v);
    if (p) candidates.push(formatSemver(p));
  };

  collect(readJsonSafe(path.join(sourceDir, 'package.json'), {})?.version);
  collect(readJsonSafe(path.join(targetDir, 'package.json'), {})?.version);
  collect(readVersionFromTs(path.join(sourceDir, 'src', 'version.ts')));
  collect(readVersionFromTs(path.join(targetDir, 'src', 'version.ts')));
  if (Array.isArray(mergedChangelog) && mergedChangelog[0]?.version) {
    collect(mergedChangelog[0].version);
  }

  if (candidates.length === 0) return '';
  candidates.sort((a, b) => compareSemver(b, a));
  const highestVersion = candidates[0];

  if (!dryRun) {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = readJsonSafe(pkgPath, null);
      if (pkg && pkg.version !== highestVersion) {
        pkg.version = highestVersion;
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      }
    }

    const versionTsPath = path.join(targetDir, 'src', 'version.ts');
    if (fs.existsSync(versionTsPath)) {
      const raw = fs.readFileSync(versionTsPath, 'utf8');
      const updated = raw.replace(/(['"])\d+\.\d+\.\d+\1/, `'${highestVersion}'`);
      if (updated !== raw) {
        fs.writeFileSync(versionTsPath, updated, 'utf8');
      }
    }

    const indexHtmlPath = path.join(targetDir, 'index.html');
    if (fs.existsSync(indexHtmlPath)) {
      const raw = fs.readFileSync(indexHtmlPath, 'utf8');
      const updated = raw.replace(/GaConPro V\d+\.\d+\.\d+/g, `GaConPro V${highestVersion}`);
      if (updated !== raw) {
        fs.writeFileSync(indexHtmlPath, updated, 'utf8');
      }
    }
  }

  return highestVersion;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.source || !opts.target) {
    console.error('Usage: node scripts/smart-sync-repos.mjs --source <dir> --target <dir> [--dry-run]');
    process.exit(1);
  }
  if (!fs.existsSync(opts.source) || !fs.existsSync(opts.target)) {
    console.error('Source or target directory does not exist.');
    process.exit(1);
  }

  const srcTimestamps = getRepoFileTimestamps(opts.source);
  const dstTimestamps = getRepoFileTimestamps(opts.target);
  const srcFiles = getTrackedFiles(opts.source);
  const dstFiles = getTrackedFiles(opts.target);

  const allFiles = new Set([...srcFiles, ...dstFiles]);
  const SPECIAL_MERGE_FILES = new Set(['src/changelog.json']);

  const stats = {
    copiedNew: [],
    updatedFromSource: [],
    keptNewerTarget: [],
    keptTargetOnly: [],
    deletedInTarget: [],
    skippedDeletedInTarget: [],
    unchanged: 0,
  };

  for (const relPath of Array.from(allFiles).sort()) {
    if (SPECIAL_MERGE_FILES.has(relPath)) continue;

    const inSrc = srcFiles.has(relPath);
    const inDst = dstFiles.has(relPath);
    const srcAbs = path.join(opts.source, relPath);
    const dstAbs = path.join(opts.target, relPath);
    const tsSrc = srcTimestamps.get(relPath) || 0;
    const tsDst = dstTimestamps.get(relPath) || 0;

    if (inSrc && inDst) {
      if (filesAreIdentical(srcAbs, dstAbs)) {
        stats.unchanged++;
        continue;
      }
      if (tsSrc > tsDst) {
        if (!opts.dryRun) copyFilePreservingExec(srcAbs, dstAbs);
        stats.updatedFromSource.push(`${relPath} (src:${tsSrc} > dst:${tsDst})`);
      } else {
        stats.keptNewerTarget.push(`${relPath} (dst:${tsDst} >= src:${tsSrc})`);
      }
    } else if (inSrc && !inDst) {
      if (tsDst === 0 || tsSrc > tsDst) {
        if (!opts.dryRun) copyFilePreservingExec(srcAbs, dstAbs);
        stats.copiedNew.push(`${relPath} (src:${tsSrc}, dst:${tsDst})`);
      } else {
        stats.skippedDeletedInTarget.push(`${relPath} (deleted on dst at ${tsDst} >= src:${tsSrc})`);
      }
    } else if (!inSrc && inDst) {
      if (tsSrc > tsDst) {
        if (!opts.dryRun) {
          fs.rmSync(dstAbs, { force: true });
        }
        stats.deletedInTarget.push(`${relPath} (deleted on src at ${tsSrc} > dst:${tsDst})`);
      } else {
        stats.keptTargetOnly.push(`${relPath} (dst:${tsDst} >= src:${tsSrc})`);
      }
    }
  }

  const tsSrcChangelog = srcTimestamps.get('src/changelog.json') || 0;
  const tsDstChangelog = dstTimestamps.get('src/changelog.json') || 0;
  const mergedChangelog = mergeChangelogFiles(
    opts.source,
    opts.target,
    tsSrcChangelog,
    tsDstChangelog,
    opts.dryRun
  );
  const unifiedVersion = unifyTargetVersion(opts.source, opts.target, mergedChangelog, opts.dryRun);

  console.log(`[smart-sync] Unified version: V${unifiedVersion || 'unchanged'}${opts.dryRun ? ' (dry-run)' : ''}`);
  console.log(
    `[smart-sync] Copied new: ${stats.copiedNew.length}, Updated from source: ${stats.updatedFromSource.length}, Kept newer target: ${stats.keptNewerTarget.length}, Kept target-only: ${stats.keptTargetOnly.length}, Deleted in target: ${stats.deletedInTarget.length}, Unchanged: ${stats.unchanged}`
  );
  for (const line of stats.updatedFromSource) console.log(`  [UPDATED <- SRC] ${line}`);
  for (const line of stats.copiedNew) console.log(`  [ADDED <- SRC] ${line}`);
  for (const line of stats.keptNewerTarget) console.log(`  [KEPT NEWER DST] ${line}`);
  for (const line of stats.keptTargetOnly) console.log(`  [KEPT DST-ONLY] ${line}`);
  for (const line of stats.deletedInTarget) console.log(`  [DELETED IN DST] ${line}`);
  for (const line of stats.skippedDeletedInTarget) console.log(`  [SKIP DELETED] ${line}`);
}

main();
