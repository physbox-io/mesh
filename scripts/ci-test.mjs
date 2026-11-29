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
import { readdirSync } from 'node:fs';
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

function runVitest(args) {
  const bin = join(process.cwd(), 'node_modules', '.bin', 'vitest');
  const res = spawnSync(bin, ['run', ...args], { stdio: 'inherit' });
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
if (process.env.CI_FULL_TESTS === '1') {
  console.log('[ci-test] CI_FULL_TESTS=1 — running full test suite');
  if (!dryRun) runVitest([]);
  process.exit(0);
}

const baseRef = process.env.CI_BASE_REF || 'origin/deploy';
const changed = getChangedFiles(baseRef);
if (!changed || changed.length === 0) {
  console.log(`[ci-test] Could not diff against ${baseRef} (or no changes) — running full test suite`);
  if (!dryRun) runVitest([]);
  process.exit(0);
}

if (changed.some((f) => GLOBAL_TRIGGERS.some((re) => re.test(f)))) {
  console.log(`[ci-test] Global/config file changed (${changed.length} files) — running full test suite`);
  if (!dryRun) runVitest([]);
  process.exit(0);
}

const activeDomains = new Set();
for (const d of DOMAINS) {
  if (changed.some((f) => d.srcRe.some((re) => re.test(f)))) activeDomains.add(d.name);
}
const skippedDomains = DOMAINS.filter((d) => !activeDomains.has(d.name)).map((d) => d.name);

const changedSet = new Set(changed);
const allTests = readdirSync('tests')
  .filter((f) => f.endsWith('.test.ts'))
  .map((f) => `tests/${f}`)
  .sort();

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

if (!dryRun) runVitest(selected);
