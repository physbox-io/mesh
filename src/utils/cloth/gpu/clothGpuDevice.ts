/**
 * Singleton WebGPU device for cloth simulation (browser / dedicated worker).
 * Lazily initialized once when the physics worker starts; returns null in Node
 * or when WebGPU is unavailable, so cloth falls back cleanly to the CPU solver.
 */

let device: GPUDevice | null = null;
let initPromise: Promise<GPUDevice | null> | null = null;

/** Synchronous access to the already-initialized WebGPU device (null if not ready or unavailable). */
export function getClothGpuDevice(): GPUDevice | null {
  return device;
}

/** Requests a high-performance WebGPU adapter and device once; safe to call multiple times. */
export function initClothGpuDevice(): Promise<GPUDevice | null> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { gpu?: GPU }) : null;
      const adapter = await nav?.gpu?.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) return null;
      const L = adapter.limits;
      const dev = await adapter.requestDevice({
        requiredLimits: {
          maxStorageBufferBindingSize: L.maxStorageBufferBindingSize,
          maxComputeInvocationsPerWorkgroup: L.maxComputeInvocationsPerWorkgroup,
          maxComputeWorkgroupSizeX: L.maxComputeWorkgroupSizeX,
        },
      });
      dev.lost.then(() => {
        if (device === dev) {
          device = null;
          initPromise = null;
        }
      });
      device = dev;
      return dev;
    } catch {
      return null;
    }
  })();
  return initPromise;
}
