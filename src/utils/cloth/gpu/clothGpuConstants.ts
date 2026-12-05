/**
 * Shared WebGPU numeric flag constants (spec values; DOM types lack global namespaces in workers).
 */
export const GPU_USAGE = {
  MAP_READ: 0x1,
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  UNIFORM: 0x40,
  STORAGE: 0x80,
} as const;

export const GPU_COMPUTE = 0x4;
export const GPU_MAP_READ = 0x1;
