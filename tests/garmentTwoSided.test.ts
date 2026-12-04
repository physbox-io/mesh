// Two-sided fabric: a garment's face toward the body drawn as its own
// (GarmentDraft.inside, a piece's pieceFabrics[].inside), on the slab's
// inner face, and read back. Each piece used to be one material both sides.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { garmentPieceInside, liningSettings } from '../src/utils/cloth/garments';
import { CLOTH_MATERIALS } from '../src/utils/cloth/clothMesh';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { pieceDetails } from '../src/utils/cloth/garmentReadBack';
import { clothPieceHalfThickness, clothPieceLook, clothSlabGeometry } from '../src/components/scene/ClothLayer';
import type { FlexInfo } from '../src/workers/physicsWorkerProtocol';
import type { GarmentDraft } from '../src/types/cloth';

const form = bodyFormNode('form', 'form');
const RED = [0.8, 0.1, 0.1, 1], GOLD = [0.9, 0.7, 0.2, 1];
const draft: GarmentDraft = { garment: 'jacket', inside: { rgba: RED, material: 'velvet' }, pieceFabrics: [{ piece: 'sleeve', inside: { rgba: GOLD } }] };
const jacket = garmentNode('jacket', 'jacket', draft, form);
const model = clothModel(jacket, new THREE.Matrix4(), [form, jacket]);
let adr = 0;
const flexes: FlexInfo[] = model.groups.map((g) => {
  const f: FlexInfo = { name: g.name, vertadr: adr, vertnum: g.particles.length, elems: g.tris.slice(), rgba: g.rgba, ...(g.tint !== undefined ? { tint: g.tint } : {}), material: g.material, flat: g.flat };
  adr += g.particles.length;
  return f;
});
const flexOf = (piece: string) => flexes.find((f) => f.name === `jacket__${piece}`)!;

describe('two-sided fabric', () => {
  it('resolves each piece\'s inside: the garment\'s, a piece\'s own over it, none for a lining or facing', () => {
    expect(garmentPieceInside(draft, 'frontL')).toEqual({ rgba: RED, material: 'velvet' });
    expect(garmentPieceInside(draft, 'sleeveL')).toEqual({ rgba: GOLD, material: 'velvet' });
    expect(garmentPieceInside(draft, 'lining_frontL', 'lining')).toBeUndefined();
    expect(garmentPieceInside({ garment: 'jacket' }, 'frontL')).toBeUndefined();
  });

  it('reaches the renderer: the inner face its own colour and look, drawn as the slab\'s inner group', () => {
    const front = flexOf('frontL');
    const look = clothPieceLook(jacket, front, 'frontL');
    expect(look.inside?.material).toBe('velvet');
    expect(look.insideRgba.slice(0, 3)).toEqual(RED.slice(0, 3));
    expect(look.rgba.slice(0, 3)).not.toEqual(RED.slice(0, 3));
    expect(clothPieceLook(jacket, flexOf('sleeveL'), 'sleeveL').insideRgba.slice(0, 3)).toEqual(GOLD.slice(0, 3));
    // A garment with none: one material both sides.
    const plain = garmentNode('p', 'p', { garment: 'jacket' }, form);
    expect(clothPieceLook(plain, front, 'frontL').inside).toBeUndefined();
    // The inner group is the slab's bottom face: reversed-winding triangles on the per-corner slab.
    const g = clothSlabGeometry(front), nt = front.elems.length;
    const cornerVert = g.userData.clothSlab.cornerVert as Int32Array;
    expect(g.groups.map((q) => q.materialIndex)).toEqual([0, 1, 0]);
    expect(g.groups[1]).toMatchObject({ start: nt, count: nt });
    for (let t = 0; t < nt; t += 3) {
      expect(cornerVert[nt + t]).toBe(front.elems[t]);
      expect(cornerVert[nt + t + 1]).toBe(front.elems[t + 2]);
      expect(cornerVert[nt + t + 2]).toBe(front.elems[t + 1]);
    }
    g.dispose();
  });

  it('is checked at the door, crosses MCP in mm, and is read back per piece', () => {
    expect(clothSpecProblems({ garment: { garment: 'jacket', inside: { material: 'tweed' } } }).join(' ')).toMatch(/inside\.material/);
    expect(clothSpecProblems({ garment: { garment: 'jacket', pieceFabrics: [{ piece: 'back', inside: 'red' }] } }).join(' ')).toMatch(/inside must be an object/);
    const viaMcp = clothFromMcp({ garment: { garment: 'jacket', inside: { rgba: RED, pattern: { svg: '<svg/>', scale: 100 } } } });
    expect(viaMcp.garment!.inside!.pattern!.scale).toBeCloseTo(0.1);
    expect(viaMcp.garment!.inside!.rgba).toEqual(RED);
    expect(clothToMcp(viaMcp).garment!.inside!.pattern!.scale).toBeCloseTo(100);
    const details = pieceDetails(flexes, draft);
    expect(details.find((d) => d.name === 'back')!.inside).toEqual({ rgba: RED, material: 'velvet' });
    expect(details.find((d) => d.name === 'sleeveR')!.inside!.rgba).toEqual(GOLD);
  });

  it('falls back to liningSettings on unquilted lined garments, with explicit inside overriding on top', () => {
    const linedDraft: GarmentDraft = { garment: 'jacket', lining: { material: 'satin', rgba: RED } };
    expect(garmentPieceInside(linedDraft, 'frontL')).toEqual({ rgba: RED, material: 'satin' });
    expect(garmentPieceInside(linedDraft, 'lining_frontL', 'lining')).toBeUndefined();
    expect(garmentPieceInside(linedDraft, 'facing_frontL', 'facing')).toBeUndefined();
    // Explicit inside overrides lining properties on top.
    const overridden: GarmentDraft = { garment: 'jacket', lining: { material: 'satin', rgba: RED }, inside: { rgba: GOLD } };
    expect(garmentPieceInside(overridden, 'frontL')).toEqual({ rgba: GOLD, material: 'satin' });
    // Quilted puff keeps a physical inner lining mesh, so inside does not fall back to lining.
    const quilted: GarmentDraft = { garment: 'jacket', lining: true, quilting: { puff: 0.012 } };
    expect(garmentPieceInside(quilted, 'frontL')).toBeUndefined();
    // Lining defaults propagate to clothPieceLook and clothPieceHalfThickness.
    const defaultLined: GarmentDraft = { garment: 'jacket', lining: true };
    const linedNode = garmentNode('lined', 'lined', defaultLined, form);
    const front = flexOf('frontL');
    const look = clothPieceLook(linedNode, front, 'frontL');
    const lin = liningSettings(defaultLined)!;
    expect(look.inside).toEqual({ rgba: lin.rgba, material: lin.material });
    expect(clothPieceHalfThickness(front, linedNode)).toBeCloseTo((CLOTH_MATERIALS.woven.thickness + CLOTH_MATERIALS.taffeta.thickness) * 0.5, 6);
    const quiltedNode = garmentNode('q', 'q', quilted, form);
    expect(clothPieceHalfThickness(front, quiltedNode)).toBeCloseTo(CLOTH_MATERIALS.woven.thickness * 0.5, 6);
  });

  it('keeps self-fabric lapel facing on lined jackets with lapels while still lining back and sleeves', () => {
    const lapelLined: GarmentDraft = {
      garment: 'jacket',
      material: 'woven',
      lining: { material: 'satin', rgba: RED },
      lapels: { break: 0.24, width: 0.075, peak: 0.01 },
      collar: { stand: 0.03, fall: 0.045, separateStand: true },
    };
    // Fronts with lapels folded back use self-fabric facing (not shiny satin lining).
    expect(garmentPieceInside(lapelLined, 'frontL')).toBeUndefined();
    expect(garmentPieceInside(lapelLined, 'frontR')).toBeUndefined();
    // Unlined add-ons (collar, collarStand, pockets) also stay self-fabric.
    expect(garmentPieceInside(lapelLined, 'collar')).toBeUndefined();
    expect(garmentPieceInside(lapelLined, 'collarStand')).toBeUndefined();
    expect(garmentPieceInside(lapelLined, 'pocket_frontL')).toBeUndefined();
    // Body back and sleeves still render the satin lining on their inside face.
    expect(garmentPieceInside(lapelLined, 'back')).toEqual({ rgba: RED, material: 'satin' });
    expect(garmentPieceInside(lapelLined, 'sleeveL')).toEqual({ rgba: RED, material: 'satin' });
    expect(garmentPieceInside(lapelLined, 'sleeveR')).toEqual({ rgba: RED, material: 'satin' });
    // Explicit pieceFabrics inside override still applies if requested.
    const explicitFront: GarmentDraft = {
      ...lapelLined,
      pieceFabrics: [{ piece: 'front', inside: { rgba: GOLD } }],
    };
    expect(garmentPieceInside(explicitFront, 'frontL')).toEqual({ rgba: GOLD });
  });
});
