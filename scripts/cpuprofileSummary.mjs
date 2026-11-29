// Time spent in (and under) cloth's modelling, settling and stepping, from a --cpu-prof profile:
//   npx vitest run tests/<file> --execArgv=--cpu-prof --execArgv=--cpu-prof-dir=<dir>
//   node scripts/cpuprofileSummary.mjs <dir>/*.cpuprofile
// Inclusive time per named function (counted once per sample even under recursion).
import fs from 'node:fs';
const files = process.argv.slice(2);
const names = ['clothModel','garmentShell','paintlessShell','flattenPanel','bodyFormGeoms','finishBodyFormGeoms','buildClothWorld','settleNow','settleNowAsync','compileToMJCF','from_xml_string','ClothSim','run','advance','mj_step','clearance','strains','speedOver','crossings','clothRun','meshSdf','meshSdfWithin','sceneColliders','mujocoMeshColliders','meshShape','closeSdf','symmetricFlat','fullSides','collidePending'];
for (const f of files) {
  const p = JSON.parse(fs.readFileSync(f, 'utf8'));
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const dt = new Map(); // id -> total ms of samples where it's the leaf
  for (let i = 0; i < p.samples.length; i++) dt.set(p.samples[i], (dt.get(p.samples[i]) ?? 0) + (p.timeDeltas[i] ?? 0) / 1000);
  const incl = new Map(); let total = 0;
  for (const [leaf, ms] of dt) {
    total += ms;
    const seen = new Set();
    for (let id = leaf; id !== undefined; id = parent.get(id)) {
      const n = byId.get(id); const fn = n.callFrame.functionName || '(anon)';
      const k = fn === 'ClothSim' || names.includes(fn) ? fn : null;
      if (k && !seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) ?? 0) + ms); }
    }
  }
  console.log(f.split('/').pop(), 'total', (total/1000).toFixed(1), 's');
  for (const [k, v] of [...incl].sort((a, b) => b[1] - a[1])) console.log('  ', k.padEnd(22), (v / 1000).toFixed(1), 's');
}
