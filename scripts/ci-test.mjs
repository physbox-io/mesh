#!/usr/bin/env node
/**
 * Selective CI test runner: gates heavy domain test suites (cloth/garments,
 * casting/molds, machining/CNC, acoustics, timber/brick, sheet/unfold,
 * sculpt/lattice) so they only run when relevant files are modified.
 *
 * Core/unclassified tests always run, directly modified test files always run,
 * and config/dependency/workflow_dispatch runs execute the full suite.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const GLOBAL_TRIGGERS = [
  /^package(-lock)?\.json$/,
  /^vitest\.config\./,
  /^tsconfig.*\.json$/,
  /^scripts\/ci-test\.mjs$/,
  /^\.github\/workflows\/test\.yml$/,
  /^src\/types\/scene\.ts$/,
];

const DOMAINS = [
  {
    name: 'cloth',
    testRe: /(cloth|garment|bodyForm)/i,
    srcRe: [
      /^src\/utils\/cloth\//,
      /^src\/types\/cloth\.ts$/,
      /^src\/components\/scene\/ClothLayer\.tsx$/,
      /^src\/components\/inspector\/garment\//,
      /^src\/workers\/clothHelperWorker\.ts$/,
      /^src\/workers\/physicsWorker\.ts$/,
      /^tests\/.*(cloth|garment|bodyForm).*\.test\.ts$/i,
    ],
  },
  {
    name: 'casting',
    testRe: /(cast|mold|silicone|slipCast|pourBox|addDraft|cavity|trappedAir)/i,
    srcRe: [
      /^src\/utils\/.*(cast|mold|silicone|slipCast|pourBox|addDraft|cavity|trappedAir)/i,
      /^src\/types\/.*(cast|mold)/i,
      /^src\/components\/.*(cast|mold)/i,
      /^tests\/.*(cast|mold|silicone|slipCast|pourBox|addDraft|cavity|trappedAir).*\.test\.ts$/i,
    ],
  },
  {
    name: 'machining',
    testRe: /(machin|gcode|toolpath|cnc|mill|adaptiveClearing|relief|californiaRelief|setup|stock|spindle|autoTooling|climbMilling|throughCut|throughFirstWall|timeEstimate|toolChange|toolRack|workEnvelope|teknoBox)/i,
    srcRe: [
      /^src\/utils\/.*(machin|gcode|toolpath|cnc|mill|adaptive|relief|setup|stock|spindle|cutSim)/i,
      /^src\/workers\/.*(machin|cnc|toolpath)/i,
      /^src\/components\/.*(machin|cnc|toolpath)/i,
      /^tests\/.*(machin|gcode|toolpath|cnc|mill|adaptiveClearing|relief|californiaRelief|setup|stock|spindle|autoTooling|climbMilling|throughCut|throughFirstWall|timeEstimate|toolChange|toolRack|workEnvelope|teknoBox).*\.test\.ts$/i,
    ],
  },
  {
    name: 'acoustics',
    testRe: /(acoustic|singingBowl|vibraphone|windDrag|aero|solidsMembranes|stringsSympathy)/i,
    srcRe: [
      /^src\/utils\/.*(acoustic|aero|wind)/i,
      /^src\/audio\//,
      /^src\/workers\/.*acoustic/i,
      /^tests\/.*(acoustic|singingBowl|vibraphone|windDrag|aero|solidsMembranes|stringsSympathy).*\.test\.ts$/i,
    ],
  },
  {
    name: 'timber_brick',
    testRe: /(timber|brick)/i,
    srcRe: [
      /^src\/utils\/.*(timber|brick)/i,
      /^src\/components\/.*(timber|brick)/i,
      /^tests\/.*(timber|brick).*\.test\.ts$/i,
    ],
  },
  {
    name: 'sheet_unfold',
    testRe: /(sheet|unfold|papercraft|tubeAndWire|tubeSimulation)/i,
    srcRe: [
      /^src\/utils\/.*(sheet|unfold|papercraft|tube)/i,
      /^tests\/.*(sheet|unfold|papercraft|tubeAndWire|tubeSimulation).*\.test\.ts$/i,
    ],
  },
  {
    name: 'sculpt_lattice',
    testRe: /(sculpt|lattice|vertexPaint|surfacePattern|surfaceTexture|sectionPaint|dentMesh)/i,
    srcRe: [
      /^src\/utils\/.*(sculpt|lattice|paint|dentMesh|surfacePattern|surfaceTexture)/i,
      /^src\/components\/.*(sculpt|lattice)/i,
      /^tests\/.*(sculpt|lattice|vertexPaint|surfacePattern|surfaceTexture|sectionPaint|dentMesh).*\.test\.ts$/i,
    ],
  },
];

function estimateFileCost(file) {
  let score = 10_000;
  try {
    const src = readFileSync(file, 'utf8');
    score = src.length;
    const hasLoop = /\bit\.each\b|\bfor\s*\(\s*const\b/.test(src);
    let timeoutSum = 0;
    for (const m of src.matchAll(/\},\s*([\d_]+)\s*\)/g)) {
      const ms = Number(m[1].replaceAll('_', ''));
      if (Number.isFinite(ms) && ms >= 15_000) timeoutSum += ms;
    }
    score += timeoutSum * (hasLoop ? 1.0 : 0.35);
    if (src.includes('clothSimHarness')) {
      const runCalls = (src.match(/\.run\(/g) ?? []).length;
      score += (hasLoop ? 300_000 : 90_000) + runCalls * (hasLoop ? 250_000 : 120_000);
      if (/\b(CLOTH_PRESETS|Object\.(entries|keys|values)\(PRESETS\))\b/.test(src)) score += 5_500_000;
    }
    if (src.includes('reliefCarveExporter') || src.includes('solidMachining') || src.includes('cutSimulation')) score += 70_000;
    if (src.includes('moldLiner') || src.includes('slipCast') || src.includes('pourBox')) score += 60_000;
    if (src.includes('utils/cloth/garment')) score += 50_000;
    if (src.includes('@mujoco/mujoco') || src.includes('manifold-3d') || src.includes('vhacd')) score += 20_000;
  } catch {
    // fallback default score
  }
  return score;
}

/**
 * Longest-processing-time-first (LPT) shard assignment: distributes heavy
 * cloth/garment/MuJoCo test files evenly across N CI shards instead of
 * clustering them alphabetically onto 1-2 shards.
 */
function pickShard(files, shardArg) {
  if (!shardArg) return files;
  const m = /^(\d+)\/(\d+)$/.exec(shardArg);
  if (!m) throw new Error(`Invalid --shard=${shardArg}; expected k/N (1-indexed)`);
  const index = Number(m[1]), total = Number(m[2]);
  if (index < 1 || index > total) throw new Error(`Shard index ${index} out of range 1..${total}`);
  const weighted = files.map((file) => ({ file, cost: estimateFileCost(file) }))
    .sort((a, b) => b.cost - a.cost || (a.file < b.file ? -1 : 1));
  const loads = new Array(total).fill(0);
  const buckets = Array.from({ length: total }, () => []);
  for (const item of weighted) {
    let best = 0;
    for (let i = 1; i < total; i++) if (loads[i] < loads[best]) best = i;
    buckets[best].push(item.file);
    loads[best] += item.cost;
  }
  console.log(`[ci-test] Shard ${index}/${total}: ${buckets[index - 1].length} / ${files.length} files (est. load ${Math.round(loads[index - 1] / 1000)}k)`);
  return buckets[index - 1];
}

function runVitest(files, shardArg) {
  const chosen = pickShard(files, shardArg);
  if (chosen.length === 0) {
    console.log('[ci-test] No test files assigned to this shard — exiting 0');
    process.exit(0);
  }
  const bin = join(process.cwd(), 'node_modules', '.bin', 'vitest');
  const res = spawnSync(bin, ['run', ...chosen], { stdio: 'inherit' });
  process.exit(res.status ?? 1);
}

function getChangedFiles(baseRef) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], { encoding: 'utf8' });
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    try {
      const out = execFileSync('git', ['diff', '--name-only', `${baseRef}..HEAD`], { encoding: 'utf8' });
      return out.split('\n').map((s) => s.trim()).filter(Boolean);
    } catch {
      return null;
    }
  }
}

const dryRun = process.argv.includes('--dry-run');
const shardFlag = process.argv.find((a) => a.startsWith('--shard='));
const shardArg = shardFlag ? shardFlag.slice('--shard='.length) : process.env.CI_SHARD || '';

const allTests = readdirSync('tests')
  .filter((f) => /\.test\.tsx?$/.test(f))
  .map((f) => `tests/${f}`)
  .sort();

if (process.env.CI_FULL_TESTS === '1') {
  console.log(`[ci-test] CI_FULL_TESTS=1 — running full test suite (${allTests.length} files)`);
  if (dryRun) { pickShard(allTests, shardArg); process.exit(0); }
  runVitest(allTests, shardArg);
}

const baseRef = process.env.CI_BASE_REF || 'origin/deploy';
const changed = getChangedFiles(baseRef);
if (!changed || changed.length === 0) {
  console.log(`[ci-test] Could not diff against ${baseRef} (or no changes) — running full test suite (${allTests.length} files)`);
  if (dryRun) { pickShard(allTests, shardArg); process.exit(0); }
  runVitest(allTests, shardArg);
}

if (changed.some((f) => GLOBAL_TRIGGERS.some((re) => re.test(f)))) {
  console.log(`[ci-test] Global/config file changed (${changed.length} files) — running full test suite (${allTests.length} files)`);
  if (dryRun) { pickShard(allTests, shardArg); process.exit(0); }
  runVitest(allTests, shardArg);
}

const activeDomains = new Set();
for (const d of DOMAINS) {
  if (changed.some((f) => d.srcRe.some((re) => re.test(f)))) activeDomains.add(d.name);
}
const skippedDomains = DOMAINS.filter((d) => !activeDomains.has(d.name)).map((d) => d.name);

const changedSet = new Set(changed);
const selected = allTests.filter((file) => {
  if (changedSet.has(file)) return true;
  const matched = DOMAINS.filter((d) => d.testRe.test(file));
  if (matched.length === 0) return true; // core / unclassified test: always run
  return matched.some((d) => activeDomains.has(d.name));
});

console.log(`[ci-test] Base: ${baseRef} | Changed files: ${changed.length}`);
console.log(`[ci-test] Active domains: ${activeDomains.size ? [...activeDomains].join(', ') : '(core only)'}`);
console.log(`[ci-test] Skipped domains: ${skippedDomains.length ? skippedDomains.join(', ') : '(none)'}`);
console.log(`[ci-test] Running ${selected.length} / ${allTests.length} test files`);

if (dryRun) { pickShard(selected, shardArg); process.exit(0); }
runVitest(selected, shardArg);
