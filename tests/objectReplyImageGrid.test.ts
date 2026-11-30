import { describe, it, expect } from 'vitest';
import { objectReply, stateNode, stripMeshArrays } from '../src/utils/objectReply';
import type { SceneGeom, SceneNode } from '../src/types/scene';

function makeBodyWithTextures(
  textures: NonNullable<SceneGeom['textures']>,
  children: SceneNode[] = [],
): SceneNode {
  return {
    id: 'emblem_plate',
    name: 'Emblem Plate',
    type: 'body',
    pos: [0, 0, 0.02],
    joints: [],
    geoms: [
      {
        name: 'plate_box',
        type: 'box',
        size: [0.05, 0.05, 0.005],
        rgba: [0.8, 0.7, 0.5, 1],
        textures,
      } as SceneGeom,
    ],
    children,
  };
}

describe('objectReply / stripMeshArrays texture blob stripping', () => {
  it('strips large imageGrid from custom_svg textures without mutating source geom', () => {
    const bigGrid = 'A'.repeat(1_400_000);
    const svg = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="white"/></svg>';
    const node = makeBodyWithTextures([
      {
        pattern: 'custom_svg',
        depthM: 0.0012,
        color: [0.9, 0.8, 0.2],
        seedAt: [0, 0, 0.005],
        seedNormal: [0, 0, 1],
        options: {
          svg,
          imageGrid: bigGrid,
          imageW: 1024,
          imageH: 1024,
          mapping: 'white-high',
          fit: 'contain',
          widthMm: 40,
        },
      },
    ]);

    const reply = objectReply(node) as {
      geoms: Array<{
        textures?: Array<{
          pattern: string;
          depthMm: number;
          color?: number[];
          seedAt: number[];
          seedNormal?: number[];
          options?: Record<string, unknown>;
        }>;
      }>;
    };

    const json = JSON.stringify(reply);
    expect(json.length).toBeLessThan(5_000);
    expect(json).not.toContain('AAAAAAAAAA');

    const tex = reply.geoms[0].textures![0];
    expect(tex.pattern).toBe('custom_svg');
    expect(tex.depthMm).toBeCloseTo(1.2, 6);
    expect(tex.color).toEqual([0.9, 0.8, 0.2]);
    expect(tex.seedAt).toEqual([0, 0, 5]);
    expect(tex.seedNormal).toEqual([0, 0, 1]);

    expect(tex.options?.imageGrid).toBeUndefined();
    expect(tex.options?.hasImageGrid).toBe(true);
    expect(tex.options?.imageGridBytes).toBe(bigGrid.length);
    expect(tex.options?.svg).toBe(svg);
    expect(tex.options?.mapping).toBe('white-high');
    expect(tex.options?.fit).toBe('contain');
    expect(tex.options?.imageW).toBe(1024);
    expect(tex.options?.imageH).toBe(1024);
    expect(tex.options?.widthMm).toBe(40);

    // Source scene graph node must remain completely untouched.
    expect(node.geoms[0].textures![0].options?.imageGrid).toBe(bigGrid);
    expect((node.geoms[0].textures![0].options as Record<string, unknown>).hasImageGrid).toBeUndefined();
  });

  it('strips imageGrid in full objectReply, stateNode, and nested children', () => {
    const bigGrid = 'B'.repeat(200_000);
    const child = makeBodyWithTextures([
      {
        pattern: 'image',
        depthM: -0.0005,
        seedAt: [0, 0, 0.005],
        options: {
          image: '',
          imageName: 'crest.png',
          imageGrid: bigGrid,
          imageW: 512,
          imageH: 512,
          mapping: 'white-low',
          fit: 'stretch',
        },
      },
    ]);
    child.id = 'child_badge';
    const parent = makeBodyWithTextures([], [child]);

    const fullReply = objectReply(parent, { full: true }) as {
      children: Array<{ geoms: Array<{ textures?: Array<{ options?: Record<string, unknown> }> }> }>;
    };
    const state = stateNode(parent) as unknown as {
      children: Array<{ geoms: Array<{ textures?: Array<{ options?: Record<string, unknown> }> }> }>;
    };

    for (const out of [fullReply, state]) {
      expect(JSON.stringify(out).length).toBeLessThan(5_000);
      const opts = out.children[0].geoms[0].textures![0].options!;
      expect(opts.imageGrid).toBeUndefined();
      expect(opts.hasImageGrid).toBe(true);
      expect(opts.imageGridBytes).toBe(bigGrid.length);
      expect(opts.imageName).toBe('crest.png');
      expect(opts.mapping).toBe('white-low');
    }

    expect(child.geoms[0].textures![0].options?.imageGrid).toBe(bigGrid);
  });

  it('strips imageData, dataUrl, large image data URLs, and text outlines while keeping small metadata', () => {
    const rawImageData = 'C'.repeat(4096);
    const rawDataUrl = `data:image/png;base64,${'D'.repeat(4096)}`;
    const rawLargeImage = `data:image/png;base64,${'E'.repeat(1024)}`;
    const node = makeBodyWithTextures([
      {
        pattern: 'image',
        depthM: 0.001,
        seedAt: [0, 0, 0.005],
        options: {
          imageGrid: '',
          imageData: rawImageData,
          dataUrl: rawDataUrl,
          image: rawLargeImage,
          mapping: 'white-high',
        },
      },
      {
        pattern: 'text',
        depthM: -0.0008,
        seedAt: [0, 0, 0.005],
        options: {
          text: 'HELLO',
          font: 'sans',
          outline: '0,0 1,0 1,1 0,1;'.repeat(500),
          outlineSig: 'HELLO|sans|12',
        },
      },
    ]);

    const stripped = stripMeshArrays(node);
    const imgOpts = stripped.geoms[0].textures![0].options as Record<string, unknown>;
    expect(imgOpts.imageGrid).toBeUndefined();
    expect(imgOpts.hasImageGrid).toBeUndefined();
    expect(imgOpts.imageData).toBeUndefined();
    expect(imgOpts.hasImageData).toBe(true);
    expect(imgOpts.imageDataBytes).toBe(rawImageData.length);
    expect(imgOpts.dataUrl).toBeUndefined();
    expect(imgOpts.hasDataUrl).toBe(true);
    expect(imgOpts.dataUrlBytes).toBe(rawDataUrl.length);
    expect(imgOpts.image).toBeUndefined();
    expect(imgOpts.hasImage).toBe(true);
    expect(imgOpts.imageBytes).toBe(rawLargeImage.length);
    expect(imgOpts.mapping).toBe('white-high');

    const textOpts = stripped.geoms[0].textures![1].options as Record<string, unknown>;
    expect(textOpts.outline).toBeUndefined();
    expect(textOpts.outlineSig).toBeUndefined();
    expect(textOpts.text).toBe('HELLO');
    expect(textOpts.font).toBe('sans');

    // Source remains intact.
    expect(node.geoms[0].textures![0].options?.imageData).toBe(rawImageData);
    expect(node.geoms[0].textures![1].options?.outline).toBeDefined();
  });
});
