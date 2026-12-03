import * as THREE from 'three';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel, clothModelAsync, prepareGarmentFlattenTasks } from '../src/utils/cloth/clothModel';
import { runFlattenTask } from '../src/utils/cloth/garmentFlatten';
import { detachOnNode } from '../src/utils/cloth/garmentDetachNode';
import {
  cutLayoutSvg,
  exportClothPatternUnfold,
  fabricLayouts,
  garmentPatternPieces,
  patternLayoutOptions,
  printWidth,
} from '../src/utils/cloth/patternExport';
import { layoutPattern, patternSvg } from '../src/utils/cloth/patternSvg';
import {
  cutLayoutSvgAsync,
  exportClothPatternUnfoldAsync,
  layoutPatternPreviewAsync,
  patternSvgAsync,
} from '../src/utils/cloth/patternWorkerClient';
import * as clothModelClient from '../src/utils/cloth/clothModelClient';

describe('cloth webworker offloads', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('clothModelAsync fans out independent panel flatten tasks identically to synchronous clothModel', async () => {
    const form = bodyFormNode('form', 'form', {});
    const shirt = garmentNode('shirt', 'shirt', { garment: 'tshirt' }, form);
    const scene = [form, shirt];
    const world = new THREE.Matrix4();

    const prep = prepareGarmentFlattenTasks(shirt, scene);
    expect(prep).not.toBeNull();
    expect(prep!.tasks.length).toBeGreaterThanOrEqual(2);

    const syncModel = clothModel(shirt, world, scene);
    let batchCalled = 0;
    const asyncModel = await clothModelAsync(shirt, world, scene, async (tasks) => {
      batchCalled += tasks.length;
      return Promise.all(tasks.map((t) => Promise.resolve(runFlattenTask(t))));
    });

    expect(batchCalled).toBe(prep!.tasks.length);
    expect(Array.from(asyncModel.x0)).toEqual(Array.from(syncModel.x0));
    expect(Array.from(asyncModel.tris)).toEqual(Array.from(syncModel.tris));
    expect(Array.from(asyncModel.edges)).toEqual(Array.from(syncModel.edges));
    expect(asyncModel.groups.map((g) => g.name)).toEqual(syncModel.groups.map((g) => g.name));
  });

  it('patternWorkerClient async helpers match synchronous patternExport / patternSvg outputs', async () => {
    const form = bodyFormNode('form', 'form', {});
    const tee = garmentNode('tee', 'tee', { garment: 'tshirt' }, form);
    const scene = [form, tee];

    const { pieces } = garmentPatternPieces([tee], scene, undefined);
    expect(pieces.length).toBeGreaterThan(0);

    const opts = patternLayoutOptions({ seamAllowanceMm: 10, hemAllowanceMm: 25, fold: true });
    const preview = await layoutPatternPreviewAsync(pieces, opts, 1500, false, 'a4');
    expect(preview.layout).toEqual(layoutPattern(pieces, opts));
    expect(preview.fabrics).toEqual(fabricLayouts(pieces, opts, 1500, false));
    expect(preview.pages).toBe(printWidth(pieces, opts, 'a4').pages);

    const svgAsync = await patternSvgAsync(pieces, 'tee', opts);
    expect(svgAsync).toBe(patternSvg(pieces, 'tee', opts));

    const cutAsync = await cutLayoutSvgAsync(pieces, preview.fabrics, 'tee', opts);
    expect(cutAsync).toEqual(cutLayoutSvg(pieces, preview.fabrics, 'tee', opts));

    const unfoldSync = exportClothPatternUnfold([tee], scene, undefined, { title: 'tee' });
    const unfoldAsync = await exportClothPatternUnfoldAsync([tee], scene, undefined, { title: 'tee' });
    expect(unfoldAsync).toEqual(unfoldSync);
  });

  it('detachOnNode delegates cache misses to modelClothAside when Worker is available', async () => {
    const form = bodyFormNode('form', 'form', {});
    const jacket = garmentNode('jacket', 'jacket', { garment: 'jacket', collar: { kind: 'shirt' } }, form);
    const scene = [form, jacket];
    const expectedModel = clothModel(jacket, new THREE.Matrix4(), scene);

    vi.stubGlobal('Worker', class {});
    const asideSpy = vi.spyOn(clothModelClient, 'modelClothAside').mockResolvedValue(expectedModel);

    const detached = await detachOnNode(jacket, scene, 'collar');
    expect(asideSpy).toHaveBeenCalledTimes(1);
    expect(detached.sources).toContain('collar');
    expect(detached.pieces.length).toBeGreaterThan(0);
  });
});
