/**
 * Counting-sort spatial hash in WGSL for cloth triangles and edges (static or
 * swept AABBs). Reused by self contact, layer contact, and continuous
 * collision, with zero CPU readback.
 *
 * Uses a two-level Blelloch exclusive scan (256 threads/workgroup, 512 buckets
 * per block), supporting up to 262,144 buckets in 3 tiny dispatches.
 */

export const HASH_WORKGROUP = 64;
export const SCAN_WORKGROUP = 256;
export const SCAN_BLOCK = 512;

/** Shared WGSL snippet for spatial cell hashing (bit-identical to JS Math.imul hash). */
export const WGSL_HASH_CELL = /* wgsl */ `
fn hashCell(ix: i32, iy: i32, iz: i32, mask: u32) -> u32 {
  return ((bitcast<u32>(ix) * 73856093u) ^ (bitcast<u32>(iy) * 19349663u) ^ (bitcast<u32>(iz) * 83492791u)) & mask;
}
`;

export function hashBuildWgsl(): string {
  return /* wgsl */ `
struct HashParams {
  count: u32,
  vertsPer: u32,
  buckets: u32,
  mask: u32,
  maxEntries: u32,
  swept: u32,
  numBlocks: u32,
  pad: u32,
  margin: f32,
  invCell: f32,
  p0: f32,
  p1: f32,
}
@group(0) @binding(0) var<storage, read> pos0: array<vec4f>;
@group(0) @binding(1) var<storage, read> pos1: array<vec4f>;
@group(0) @binding(2) var<storage, read> prims: array<u32>;
@group(0) @binding(3) var<storage, read_write> boxes: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> cursor: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> entries: array<u32>;
@group(1) @binding(0) var<uniform> P: HashParams;

${WGSL_HASH_CELL}

const MAX_SPAN: i32 = 16;

@compute @workgroup_size(${HASH_WORKGROUP})
fn zeroCounts(@builtin(global_invocation_id) id: vec3u) {
  let b = id.x;
  if (b >= P.buckets) { return; }
  atomicStore(&counts[b], 0u);
}

@compute @workgroup_size(${HASH_WORKGROUP})
fn boxAndCount(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.count) { return; }
  let base = i * P.vertsPer;
  var lo = vec3f(1e30);
  var hi = vec3f(-1e30);
  for (var k = 0u; k < P.vertsPer; k++) {
    let v = prims[base + k];
    let p = pos0[v].xyz;
    lo = min(lo, p);
    hi = max(hi, p);
    if (P.swept != 0u) {
      let q = pos1[v].xyz;
      lo = min(lo, q);
      hi = max(hi, q);
    }
  }
  lo -= vec3f(P.margin);
  hi += vec3f(P.margin);
  boxes[2u * i] = vec4f(lo, 0.0);
  boxes[2u * i + 1u] = vec4f(hi, 0.0);
  let a = vec3i(floor(lo * P.invCell));
  let b = min(vec3i(floor(hi * P.invCell)), a + vec3i(MAX_SPAN));
  for (var ix = a.x; ix <= b.x; ix++) {
    for (var iy = a.y; iy <= b.y; iy++) {
      for (var iz = a.z; iz <= b.z; iz++) {
        atomicAdd(&counts[hashCell(ix, iy, iz, P.mask)], 1u);
      }
    }
  }
}

@compute @workgroup_size(${HASH_WORKGROUP})
fn fill(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.count) { return; }
  let lo = boxes[2u * i].xyz;
  let hi = boxes[2u * i + 1u].xyz;
  let a = vec3i(floor(lo * P.invCell));
  let b = min(vec3i(floor(hi * P.invCell)), a + vec3i(MAX_SPAN));
  for (var ix = a.x; ix <= b.x; ix++) {
    for (var iy = a.y; iy <= b.y; iy++) {
      for (var iz = a.z; iz <= b.z; iz++) {
        let slot = atomicAdd(&cursor[hashCell(ix, iy, iz, P.mask)], 1u);
        if (slot < P.maxEntries) { entries[slot] = i; }
      }
    }
  }
}
`;
}

export function hashScanWgsl(): string {
  return /* wgsl */ `
struct HashParams {
  count: u32,
  vertsPer: u32,
  buckets: u32,
  mask: u32,
  maxEntries: u32,
  swept: u32,
  numBlocks: u32,
  pad: u32,
  margin: f32,
  invCell: f32,
  p0: f32,
  p1: f32,
}
@group(0) @binding(0) var<storage, read> counts: array<u32>;
@group(0) @binding(1) var<storage, read_write> start: array<u32>;
@group(0) @binding(2) var<storage, read_write> cursor: array<u32>;
@group(0) @binding(3) var<storage, read_write> blockSums: array<u32>;
@group(1) @binding(0) var<uniform> P: HashParams;

var<workgroup> tmp: array<u32, ${SCAN_BLOCK}>;

@compute @workgroup_size(${SCAN_WORKGROUP})
fn scanBlocks(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  let tid = lid.x;
  let base = wid.x * ${SCAN_BLOCK}u;
  let i0 = base + tid;
  let i1 = base + tid + ${SCAN_WORKGROUP}u;
  tmp[tid] = select(0u, counts[i0], i0 < P.buckets);
  tmp[tid + ${SCAN_WORKGROUP}u] = select(0u, counts[i1], i1 < P.buckets);
  var offset = 1u;
  for (var d = ${SCAN_WORKGROUP}u; d > 0u; d >>= 1u) {
    workgroupBarrier();
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      tmp[bi] += tmp[ai];
    }
    offset <<= 1u;
  }
  workgroupBarrier();
  if (tid == 0u) {
    blockSums[wid.x] = tmp[${SCAN_BLOCK - 1}u];
    tmp[${SCAN_BLOCK - 1}u] = 0u;
  }
  for (var d = 1u; d < ${SCAN_BLOCK}u; d <<= 1u) {
    offset >>= 1u;
    workgroupBarrier();
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      let t = tmp[ai];
      tmp[ai] = tmp[bi];
      tmp[bi] += t;
    }
  }
  workgroupBarrier();
  if (i0 < P.buckets) { start[i0] = tmp[tid]; }
  if (i1 < P.buckets) { start[i1] = tmp[tid + ${SCAN_WORKGROUP}u]; }
}

@compute @workgroup_size(${SCAN_WORKGROUP})
fn scanBlockSums(@builtin(local_invocation_id) lid: vec3u) {
  let tid = lid.x;
  let i1 = tid + ${SCAN_WORKGROUP}u;
  tmp[tid] = select(0u, blockSums[tid], tid < P.numBlocks);
  tmp[i1] = select(0u, blockSums[i1], i1 < P.numBlocks);
  var offset = 1u;
  for (var d = ${SCAN_WORKGROUP}u; d > 0u; d >>= 1u) {
    workgroupBarrier();
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      tmp[bi] += tmp[ai];
    }
    offset <<= 1u;
  }
  workgroupBarrier();
  if (tid == 0u) {
    start[P.buckets] = tmp[${SCAN_BLOCK - 1}u];
    tmp[${SCAN_BLOCK - 1}u] = 0u;
  }
  for (var d = 1u; d < ${SCAN_BLOCK}u; d <<= 1u) {
    offset >>= 1u;
    workgroupBarrier();
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      let t = tmp[ai];
      tmp[ai] = tmp[bi];
      tmp[bi] += t;
    }
  }
  workgroupBarrier();
  if (tid < P.numBlocks) { blockSums[tid] = tmp[tid]; }
  if (i1 < P.numBlocks) { blockSums[i1] = tmp[i1]; }
}

@compute @workgroup_size(${SCAN_WORKGROUP})
fn addBlockOffsets(@builtin(local_invocation_id) lid: vec3u, @builtin(workgroup_id) wid: vec3u) {
  let tid = lid.x;
  let off = blockSums[wid.x];
  let base = wid.x * ${SCAN_BLOCK}u;
  let i0 = base + tid;
  let i1 = base + tid + ${SCAN_WORKGROUP}u;
  if (i0 < P.buckets) { let v = start[i0] + off; start[i0] = v; cursor[i0] = v; }
  if (i1 < P.buckets) { let v = start[i1] + off; start[i1] = v; cursor[i1] = v; }
}
`;
}
