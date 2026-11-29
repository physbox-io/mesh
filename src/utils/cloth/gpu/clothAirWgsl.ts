/**
 * Wind and still-air aerodynamic drag in WGSL (clothKernels.ts airRange line
 * for line in f32): per-triangle Hoerner/Rayleigh normal + skin-friction drag,
 * Kaimal + spatial-eddy turbulence, and slender-cylinder vortex wakes.
 *
 * Reads live `simTime = clock[0]` directly on the GPU so multi-substep batches
 * advance turbulence and wake phases without host uniform updates.
 */

export const AIR_WORKGROUP = 64;
export const AIR_ACCEL_SCALE = 1e4;

export function airComputeWgsl(): string {
  return /* wgsl */ `
struct AirParams {
  nt: u32,
  nParticles: u32,
  nWake: u32,
  flags: u32,       // bit 0: hasMeanWind, bit 1: doTurbulence
  wind: vec4f,      // xyz = wind, w = meanSpeed
  dir: vec4f,       // x = uxWind, y = uyWind, z = airDensity, w = maxAccelPerSpeed
}
struct Wake {
  a: vec4f,         // xyz = ax,ay,az, w = diam
  b: vec4f,         // xyz = bx,by,bz, w = active (1 or 0)
}
@group(0) @binding(0) var<storage, read> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read> vel: array<vec4f>;
@group(0) @binding(2) var<storage, read> tris: array<u32>;
// triAir[t] = vec2f(triCd, chordRef)
@group(0) @binding(3) var<storage, read> triAir: array<vec2f>;
@group(0) @binding(4) var<storage, read> wakes: array<Wake>;
@group(0) @binding(5) var<storage, read> clock: array<f32>;
@group(0) @binding(6) var<storage, read_write> extAccum: array<atomic<i32>>;
@group(1) @binding(0) var<uniform> P: AirParams;

const SCALE: f32 = ${AIR_ACCEL_SCALE}.0;
const SKIN_FRICTION: f32 = 0.02;
const TWO_PI: f32 = 6.283185307179586;

fn addExt(v: u32, a: vec3f) {
  let c = clamp(a * SCALE, vec3f(-1e8), vec3f(1e8));
  atomicAdd(&extAccum[3u * v], i32(round(c.x)));
  atomicAdd(&extAccum[3u * v + 1u], i32(round(c.y)));
  atomicAdd(&extAccum[3u * v + 2u], i32(round(c.z)));
}

@compute @workgroup_size(${AIR_WORKGROUP})
fn airCompute(@builtin(global_invocation_id) id: vec3u) {
  let t = id.x;
  if (t >= P.nt || P.dir.z <= 0.0) { return; }
  let i0 = tris[3u * t];
  let i1 = tris[3u * t + 1u];
  let i2 = tris[3u * t + 2u];
  let vt = (vel[i0].xyz + vel[i1].xyz + vel[i2].xyz) * (1.0 / 3.0);
  let hasMeanWind = (P.flags & 1u) != 0u;
  if (!hasMeanWind && dot(vt, vt) < 1e-8) { return; }

  let p0 = pos[i0]; let p1 = pos[i1]; let p2 = pos[i2];
  var n = cross(p1.xyz - p0.xyz, p2.xyz - p0.xyz);
  let nl = length(n);
  if (nl < 1e-12) { return; }
  let area = 0.5 * nl;
  n /= nl;

  let doTurb = (P.flags & 2u) != 0u;
  var w = P.wind.xyz;
  let meanSpeed = P.wind.w;
  let uxWind = P.dir.x;
  let uyWind = P.dir.y;
  let simTime = clock[0];
  let c = (p0.xyz + p1.xyz + p2.xyz) * (1.0 / 3.0);

  if (doTurb) {
    let kaimal = 1.0
      + 0.14 * sin(TWO_PI * 0.33 * simTime + 0.4)
      + 0.08 * sin(TWO_PI * 0.79 * simTime + 1.9);
    let sAdv = c.x * uxWind + c.y * uyWind - 0.72 * meanSpeed * simTime;
    let sLat = -c.x * uyWind + c.y * uxWind;
    let eddy1 = sin(4.7 * sAdv + 6.1 * c.z + 1.9 * simTime);
    let eddy2 = cos(8.3 * sAdv - 5.3 * sLat + 3.7 * simTime);
    let longScale = kaimal * (1.0 + 0.075 * eddy1 + 0.03 * eddy2);
    let latScale = meanSpeed * (0.065 * eddy2 + 0.035 * sin(11.9 * c.z + 7.1 * sLat - 4.3 * simTime));
    w = vec3f(
      P.wind.x * longScale - uyWind * latScale,
      P.wind.y * longScale + uxWind * latScale,
      P.wind.z * kaimal + meanSpeed * 0.03 * sin(6.4 * sAdv + 2.8 * simTime)
    );
  }

  let ta = triAir[t];
  if (doTurb && P.nWake > 0u) {
    let chordRef = ta.y;
    for (var wi = 0u; wi < P.nWake; wi++) {
      let wk = wakes[wi];
      if (wk.b.w == 0.0) { continue; }
      let ab = wk.b.xyz - wk.a.xyz;
      let ab2 = dot(ab, ab);
      if (ab2 < 1e-10) { continue; }
      let tSeg = clamp(dot(c - wk.a.xyz, ab) / ab2, 0.0, 1.0);
      let d = c - (wk.a.xyz + ab * tSeg);
      let D = wk.a.w;
      let abLen = sqrt(ab2);
      if (abs(d.z) > 2.5 * D + 0.04 && abs(ab.z) > 0.5 * abLen) { continue; }
      let sStream = d.x * uxWind + d.y * uyWind;
      if (sStream <= 0.0 || sStream >= 16.0 * D) { continue; }
      let sCross = -d.x * uyWind + d.y * uxWind;
      if (abs(sCross) >= 3.2 * D) { continue; }
      let axU = ab / abLen;
      var pv = vec3f(uyWind * axU.z, -uxWind * axU.z, uxWind * axU.y - uyWind * axU.x);
      let pvLen = length(pv);
      if (pvLen > 1e-6) { pv /= pvLen; } else { pv = vec3f(-uyWind, uxWind, 0.0); }
      let dEff = max(D, min(0.28 * chordRef, 3.2 * D));
      let fWake = clamp((0.20 * meanSpeed) / dEff, 2.5, 14.0);
      let envStream = exp(-sStream / (14.0 * D));
      let ratioCross = sCross / (2.2 * D);
      let envCross = exp(-ratioCross * ratioCross);
      let phase = TWO_PI * fWake * (simTime - sStream / (0.72 * meanSpeed)) + 0.8 * c.z;
      let uWake = 0.36 * meanSpeed * envStream * envCross * sin(phase);
      w += pv * uWake;
    }
  }

  let r = w - vt;
  let s2 = dot(r, r);
  if (s2 < 1e-8) { return; }
  let s = sqrt(s2);
  let vn = dot(r, n);
  let sinAlpha = min(1.0, abs(vn) / s);
  let qa = (0.5 * P.dir.z * s2 * area) * (1.0 / 3.0);
  let cn = ta.x * ((2.2 * sinAlpha) / (1.0 + 1.2 * sinAlpha));
  let pn = select(-1.0, 1.0, vn >= 0.0) * qa * cn;
  let tang = r - vn * n;
  let pt = (qa * SKIN_FRICTION) / s;
  let f = pn * n + pt * tang;
  let fMag = length(f);
  let maxAccel = P.dir.w * s;

  if (p0.w > 0.0) {
    let aMag = p0.w * fMag;
    let sc = select(1.0, maxAccel / aMag, aMag > maxAccel);
    addExt(i0, (p0.w * sc) * f);
  }
  if (p1.w > 0.0) {
    let aMag = p1.w * fMag;
    let sc = select(1.0, maxAccel / aMag, aMag > maxAccel);
    addExt(i1, (p1.w * sc) * f);
  }
  if (p2.w > 0.0) {
    let aMag = p2.w * fMag;
    let sc = select(1.0, maxAccel / aMag, aMag > maxAccel);
    addExt(i2, (p2.w * sc) * f);
  }
}
`;
}

export function airApplyWgsl(): string {
  return /* wgsl */ `
struct AirParams {
  nt: u32,
  nParticles: u32,
  nWake: u32,
  flags: u32,
  wind: vec4f,
  dir: vec4f,
}
@group(0) @binding(0) var<storage, read_write> ext: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> extAccum: array<atomic<i32>>;
@group(1) @binding(0) var<uniform> P: AirParams;

const INV_SCALE: f32 = ${1 / AIR_ACCEL_SCALE};

@compute @workgroup_size(${AIR_WORKGROUP})
fn airApply(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.nParticles) { return; }
  let ax = f32(atomicExchange(&extAccum[3u * i], 0)) * INV_SCALE;
  let ay = f32(atomicExchange(&extAccum[3u * i + 1u], 0)) * INV_SCALE;
  let az = f32(atomicExchange(&extAccum[3u * i + 2u], 0)) * INV_SCALE;
  ext[i] = vec4f(ax, ay, az, 0.0);
}
`;
}
