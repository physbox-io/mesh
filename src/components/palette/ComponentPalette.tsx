import React from 'react';
import { FabricPalette } from './FabricPalette';
import type { SceneNode } from '../../types/scene';
import type { PhysicsState } from '../../store/useStore';
import type { HardwareCutKind, HardwarePartKind } from '../../types/scene';
import { createDShaftHubNode, createHingeNode } from '../../utils/hardwareComponents';
import { applyFlexureToNode } from '../../utils/flexure';
import { HARDWARE_KINDS } from '../../utils/hardwareCuts';
import { HARDWARE_PARTS } from '../../utils/hardwareParts';
import { PaletteTile, type TileColor, type TileSpin } from './PaletteTile';
import { ExtrusionTiles } from './ExtrusionTiles';
import {
  CubeIcon, SphereIcon, CylinderIcon, PoleIcon, GearIcon, WedgeIcon, PyramidIcon, ConeIcon, TorusIcon,
  TubeIcon, TrayIcon, EllipsoidIcon, RingIcon, SculptIcon, LatticeIcon, CurveIcon, PulleyIcon, RopeIcon, MeshIcon, ScadIcon, PuttyIcon,
} from './shapeIcons';
import { InsertBossIcon, NutTrapIcon, NutSlotIcon, CounterboreIcon, BearingPocketIcon, DShaftHubIcon, BearingIcon, CapScrewIcon, HexNutIcon, ShaftIcon, ORingGrooveIcon, RimSealIcon,
  ORingIcon, HeatSetInsertIcon, WasherIcon, MagnetPocketIcon, MagnetIcon, HingeIcon, StandoffIcon, ThreadedHoleIcon,
  LinearRailIcon, RodBushingIcon, DrawerRunnerIcon, RailSeatIcon, RodSocketIcon, BushingHousingIcon, SnapHookIcon, SnapCatchIcon,
  SpringIcon, StepperIcon } from './hardwareIcons';
import { Frame } from 'lucide-react';
import { addReferencePicture } from '../../utils/addReferencePicture';
import { useDialogs } from '../../store/dialogStore';
import { usePanels } from '../../store/panelsStore';

/** What the palette adds by click: every component but the lattice, which has its own handler. */
export type PaletteComponentType = Exclude<Parameters<PhysicsState['addComponent']>[0], 'lattice'>;

export interface ComponentPaletteProps {
  coarsePointer: boolean;
  selectedNodeName: string | null;
  onDragStart: (e: React.DragEvent, type: string) => void;
  onAddComponent: (type: PaletteComponentType) => void;
  onAddSculpt: () => void;
  onAddLattice: () => void;
  onAddHardwareNode: (node: SceneNode) => void;
  /**
   * The selected body that hardware would be cut into, by name, or null when
   * nothing solid is selected — a nut trap is a hole in a part, not a part.
   */
  hardwareTarget: string | null;
  onAddHardwareCut: (kind: HardwareCutKind) => void;
  /** Adds a bought part: into the selected body's cut for it when there is one. */
  onAddHardwarePart: (kind: HardwarePartKind) => void;
  onAddNoteCard: () => void;
  /** After a tile has put something in the scene by itself: the drawer closes. */
  onPlaced?: () => void;
}

interface PartTile {
  /** What a click or a drop adds. */
  type: PaletteComponentType | 'lattice';
  label: string;
  title: string;
  color: TileColor;
  spin: TileSpin;
  slow?: boolean;
  Icon: () => React.JSX.Element;
}

const PART_TILES: PartTile[] = [
  { type: 'box', label: 'Cube', title: 'Cube (Box geom)', color: 'rose', spin: 'group-hover:-rotate-3', Icon: CubeIcon },
  { type: 'sphere', label: 'Sphere', title: 'Sphere (Ball geom)', color: 'emerald', spin: 'group-hover:rotate-6', Icon: SphereIcon },
  { type: 'cylinder', label: 'Cylinder', title: 'Cylinder block', color: 'amber', spin: 'group-hover:-rotate-3', Icon: CylinderIcon },
  { type: 'capsule', label: 'Pole', title: 'Capsule rod (Pole)', color: 'indigo', spin: 'group-hover:rotate-6', Icon: PoleIcon },
  { type: 'wedge', label: 'Wedge', title: 'Wedge (Inclined plane)', color: 'amber', spin: 'group-hover:-rotate-3', Icon: WedgeIcon },
  { type: 'pyramid', label: 'Pyramid', title: 'Pyramid (Convex mesh)', color: 'rose', spin: 'group-hover:rotate-3', Icon: PyramidIcon },
  { type: 'cone', label: 'Cone', title: 'Cone (Convex mesh)', color: 'sky', spin: 'group-hover:-rotate-3', Icon: ConeIcon },
  { type: 'torus', label: 'Torus', title: 'Torus (Ring mesh)', color: 'violet', spin: 'group-hover:rotate-6', Icon: TorusIcon },
  { type: 'tube', label: 'Tube', title: 'Tube (Hollow cylinder)', color: 'emerald', spin: 'group-hover:-rotate-3', Icon: TubeIcon },
  { type: 'tray', label: 'Hollow Box', title: 'Hollow Box / Tray (open-top box container; resize outer box or inner cavity in Inspector)', color: 'cyan', spin: 'group-hover:rotate-3', Icon: TrayIcon },
  { type: 'ellipsoid', label: 'Ellipsoid', title: 'Ellipsoid primitive', color: 'amber', spin: 'group-hover:rotate-6', Icon: EllipsoidIcon },
  // A boolean body: an ellipsoid minus a piercing ellipsoid.
  { type: 'ring', label: 'Ring', title: 'Ring (an ellipsoid with a second ellipsoid subtracted; a boolean body you can reshape)', color: 'rose', spin: 'group-hover:-rotate-6', Icon: RingIcon },
  { type: 'pulley_wheel', label: 'Pulley', title: 'Pulley Stand system disk', color: 'cyan', spin: 'group-hover:rotate-45', slow: true, Icon: PulleyIcon },
  { type: 'pulley_rope', label: 'Rope', title: 'Coupler Rope (taut pulley tendon between two bodies)', color: 'emerald', spin: 'group-hover:-rotate-6', Icon: RopeIcon },
  { type: 'cable', label: 'Cable', title: 'Physical Cable / Rope (articulated chain of segments that sags and collides)', color: 'amber', spin: 'group-hover:rotate-6', Icon: RopeIcon },
  { type: 'blob', label: 'Putty', title: 'Joint (putty, glue or marshmallow): anything that reaches into it is stuck to it, as strongly as its material and size allow', color: 'sky', spin: 'group-hover:rotate-6', Icon: PuttyIcon },
];

/** The ways to make a shape of your own, rather than drop in a fixed one. */
const MODELLING_TILES: PartTile[] = [
  { type: 'sculpt', label: 'Sculpt', title: 'Sculpt (a ball of clay you push into shape by hand; detail is added as you brush)', color: 'sky', spin: 'group-hover:rotate-3', Icon: SculptIcon },
  { type: 'lattice', label: 'Lattice', title: 'Lattice (connect points on a 3D grid into faces, with exact dimensions and optional smoothing)', color: 'indigo', spin: 'group-hover:-rotate-3', Icon: LatticeIcon },
  { type: 'curve', label: 'Curve', title: 'Curve (rigid spline track that balls roll along)', color: 'orange', spin: 'group-hover:rotate-3', Icon: CurveIcon },
  { type: 'mesh', label: 'Mesh', title: 'Custom static Mesh', color: 'violet', spin: 'group-hover:rotate-6', Icon: MeshIcon },
  { type: 'openscad', label: 'SCAD', title: 'Procedural OpenSCAD shape', color: 'blue', spin: 'group-hover:-rotate-3', Icon: ScadIcon },
];

/** The hardware cut into a selected part. Sizes are picked afterwards, in its Cut panel. */
const CUT_TILES: { kind: HardwareCutKind; label: string; color: TileColor; spin: TileSpin; slow?: boolean; Icon: () => React.JSX.Element }[] = [
  { kind: 'insert_boss', label: 'Insert Boss', color: 'emerald', spin: 'group-hover:-rotate-3', Icon: InsertBossIcon },
  { kind: 'standoff', label: 'PCB Standoff', color: 'emerald', spin: 'group-hover:rotate-3', Icon: StandoffIcon },
  { kind: 'threaded_hole', label: 'Threaded Hole', color: 'cyan', spin: 'group-hover:rotate-6', Icon: ThreadedHoleIcon },
  { kind: 'nut_trap', label: 'Nut Trap', color: 'blue', spin: 'group-hover:rotate-6', Icon: NutTrapIcon },
  { kind: 'nut_slot', label: 'Nut Slot', color: 'blue', spin: 'group-hover:-rotate-6', Icon: NutSlotIcon },
  { kind: 'counterbore', label: 'Counterbore', color: 'cyan', spin: 'group-hover:-rotate-3', Icon: CounterboreIcon },
  { kind: 'bearing', label: 'Bearing Pocket', color: 'amber', spin: 'group-hover:rotate-45', slow: true, Icon: BearingPocketIcon },
  { kind: 'magnet_pocket', label: 'Magnet Pocket', color: 'rose', spin: 'group-hover:-rotate-3', Icon: MagnetPocketIcon },
  { kind: 'oring', label: 'O-ring Groove', color: 'rose', spin: 'group-hover:rotate-45', slow: true, Icon: ORingGrooveIcon },
  { kind: 'seal_cord', label: 'Rim Seal', color: 'rose', spin: 'group-hover:-rotate-3', Icon: RimSealIcon },
  { kind: 'rail_seat', label: 'Rail Seat', color: 'rose', spin: 'group-hover:rotate-3', Icon: RailSeatIcon },
  { kind: 'rod_clamp', label: 'Rod Socket', color: 'rose', spin: 'group-hover:-rotate-3', Icon: RodSocketIcon },
  { kind: 'lm_housing', label: 'Bushing Housing', color: 'rose', spin: 'group-hover:rotate-6', Icon: BushingHousingIcon },
  { kind: 'snap_hook', label: 'Snap Hook', color: 'violet', spin: 'group-hover:-rotate-6', Icon: SnapHookIcon },
  { kind: 'snap_catch', label: 'Snap Catch', color: 'violet', spin: 'group-hover:rotate-3', Icon: SnapCatchIcon },
];

/** Bought parts, which go into those cuts or stand on their own. */
const BOUGHT_TILES: { kind: HardwarePartKind; spin: TileSpin; Icon: () => React.JSX.Element }[] = [
  { kind: 'bearing', spin: 'group-hover:rotate-45', Icon: BearingIcon },
  { kind: 'screw', spin: 'group-hover:rotate-6', Icon: CapScrewIcon },
  { kind: 'nut', spin: 'group-hover:-rotate-6', Icon: HexNutIcon },
  { kind: 'washer', spin: 'group-hover:rotate-45', Icon: WasherIcon },
  { kind: 'insert', spin: 'group-hover:-rotate-3', Icon: HeatSetInsertIcon },
  { kind: 'oring', spin: 'group-hover:rotate-45', Icon: ORingIcon },
  { kind: 'magnet', spin: 'group-hover:rotate-6', Icon: MagnetIcon },
  { kind: 'shaft', spin: 'group-hover:rotate-3', Icon: ShaftIcon },
  { kind: 'mgn_rail', spin: 'group-hover:-rotate-3', Icon: LinearRailIcon },
  { kind: 'linear_rod', spin: 'group-hover:rotate-3', Icon: RodBushingIcon },
  { kind: 'drawer_runner', spin: 'group-hover:-rotate-3', Icon: DrawerRunnerIcon },
  { kind: 'spring', spin: 'group-hover:rotate-3', Icon: SpringIcon },
  { kind: 'stepper', spin: 'group-hover:rotate-6', Icon: StepperIcon },
];

export const ComponentPalette = React.memo<ComponentPaletteProps>(function ComponentPalette({
  coarsePointer,
  selectedNodeName,
  onDragStart,
  onAddComponent,
  onAddSculpt,
  onAddLattice,
  onAddHardwareNode,
  hardwareTarget,
  onAddHardwareCut,
  onAddHardwarePart,
  onAddNoteCard,
  onPlaced,
}) {
  const cutTile = (kind: HardwareCutKind) => ({
    onClick: () => onAddHardwareCut(kind),
    disabled: !hardwareTarget,
    title: hardwareTarget
      ? `${HARDWARE_KINDS[kind].hint} Cut into ${hardwareTarget} where you last clicked it; change its size in the Cut panel.`
      : `${HARDWARE_KINDS[kind].hint} Select a part first: this is cut into it.`,
  });
  const addPart = (type: PartTile['type']) => {
    if (type === 'lattice') onAddLattice();
    else if (type === 'sculpt') onAddSculpt();
    else onAddComponent(type);
  };
  const partTile = (t: PartTile) => (
    <PaletteTile
      key={t.type}
      label={t.label}
      title={t.title}
      color={t.color}
      spin={t.spin}
      slow={t.slow}
      icon={<t.Icon />}
      onClick={() => addPart(t.type)}
      dragType={t.type}
      onDragStart={onDragStart}
    />
  );
  return (
    <>
      <h2 className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider mb-1">
        Components
      </h2>

      {/* The palette is drag-and-drop with a mouse, which a finger cannot
          do onto a canvas it cannot see behind the drawer. Tapping already
          adds the part at the origin — it just needed saying. */}
      {coarsePointer && (
        <p className="text-[10px] text-slate-400 dark:text-slate-500 leading-tight mb-1.5">
          Tap a part to drop it into the scene.
        </p>
      )}

      <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-2.5 bg-slate-50 dark:bg-slate-950/40 px-2 py-1.5 rounded-lg border border-slate-200/50 dark:border-slate-800/50">
        Adding to:{' '}
        <span className="text-blue-600 dark:text-blue-400 font-semibold truncate block">
          {selectedNodeName ? selectedNodeName : '🌍 Worldbody'}
        </span>
      </div>

      <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
        <span>✏️ Modelling</span>
      </h3>
      <div className="grid grid-cols-2 gap-2">
        {MODELLING_TILES.map(partTile)}
      </div>

      <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800">
        <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
          <span>🧱 Parts</span>
        </h3>
        <div className="grid grid-cols-2 gap-2">
          {PART_TILES.map(partTile)}
          <PaletteTile
            button
            label="Gears & Drives"
            title="Printable involute gears, rack and pinion, GT2 belt drive, T8 leadscrew, cam and follower, or a 4-bar linkage, built to size and meshed"
            color="blue"
            spin="group-hover:rotate-45"
            slow
            icon={<GearIcon />}
            onClick={() => {
              usePanels.getState().setMechanismBuilderOpen(true);
              onPlaced?.();
            }}
          />
        </div>
      </div>

      {/* 3D-Printed Mechanical Hardware Primitives */}
      <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800">
        <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
          <span>🔩 Hardware</span>
        </h3>
        <p className="text-[10px] leading-snug text-slate-400 dark:text-slate-500 mb-2">
          {hardwareTarget
            ? <>Cut into <span className="font-semibold text-slate-600 dark:text-slate-300">{hardwareTarget}</span> where you last clicked it. Pick the size in its Cut panel.</>
            : 'Select a part, click where it goes, then pick one. Sizes M2 to M24 are in its Cut panel.'}
        </p>
        <div className="grid grid-cols-2 gap-2">
          {CUT_TILES.map((t) => (
            <PaletteTile
              key={t.kind}
              button
              label={t.label}
              color={t.color}
              spin={t.spin}
              slow={t.slow}
              icon={<t.Icon />}
              {...cutTile(t.kind)}
            />
          ))}
          <PaletteTile
            button
            label="D-Shaft Hub"
            title="5mm D-Shaft Motor Hub (NEMA17)"
            color="purple"
            spin="group-hover:-rotate-6"
            icon={<DShaftHubIcon />}
            onClick={() => onAddHardwareNode(createDShaftHubNode(5.0))}
          />
          <PaletteTile
            button
            label="Hinge"
            title="3D-printable print-in-place knuckle hinge with two articulated leaves on a real hinge joint"
            color="indigo"
            spin="group-hover:-rotate-3"
            icon={<HingeIcon />}
            onClick={() => onAddHardwareNode(createHingeNode())}
          />
          <PaletteTile
            button
            label="Flexure Spring"
            title="3D-printable monolithic PETG serpentine compliant spring (no metal hardware or pins; switch to blade, cross-pivot, or bistable in the Inspector)"
            color="emerald"
            spin="group-hover:rotate-3"
            icon={<SpringIcon />}
            onClick={() => {
              const id = `flexure_spring_${Math.random().toString(36).slice(2, 7)}`;
              const raw: SceneNode = {
                id,
                name: '3D-Printed Flexure Spring',
                type: 'body',
                pos: [0, 0, 0.04],
                joints: [{ name: `${id}_slide`, type: 'slide', axis: [0, 0, 1], pos: [0, 0, 0], limited: true, range: [-0.01, 0.01] }],
                geoms: [{ name: `${id}_head`, type: 'box', pos: [0, 0, 0], size: [0.014, 0.014, 0.004], rgba: [0.18, 0.72, 0.58, 1] }],
                children: [],
              };
              const applied = applyFlexureToNode(raw, { kind: 'serpentine', filament: 'petg', thicknessMm: 1.2, lengthMm: 22, widthMm: 8, folds: 3 });
              onAddHardwareNode(applied ? applied.node : raw);
            }}
          />
        </div>
        <p className="text-[10px] leading-snug text-slate-400 dark:text-slate-500 mt-3 mb-2">
          Bought parts. With a part selected, one goes into its cut for it; a shaft goes through a selected bearing; runners go on a selected drawer.
        </p>
        <div className="grid grid-cols-2 gap-2">
          {BOUGHT_TILES.map((t) => (
            <PaletteTile
              key={t.kind}
              button
              label={HARDWARE_PARTS[t.kind].label}
              title={HARDWARE_PARTS[t.kind].hint}
              color="slate"
              spin={t.spin}
              icon={<t.Icon />}
              onClick={() => onAddHardwarePart(t.kind)}
            />
          ))}
        </div>
        <ExtrusionTiles onDone={() => onPlaced?.()} />
      </div>

      {/* Cloth sheets and garments; folded until a dress form comes into the scene. */}
      <FabricPalette onPlaced={onPlaced} />

      {/* Others */}
      <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800">
        <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
          <span>🔧 Others</span>
        </h3>
        <div className="grid grid-cols-2 gap-2">
          {/* Note Card - spans 2 cols */}
          <div
            onClick={onAddNoteCard}
            className="col-span-2 p-2 border border-dashed border-violet-300 dark:border-violet-800 rounded-xl bg-gradient-to-r from-violet-50/40 via-white to-violet-50/40 dark:from-violet-950/20 dark:via-slate-900 dark:to-violet-950/20 flex items-center justify-center gap-2 cursor-pointer hover:-translate-y-0.5 hover:shadow-md hover:border-violet-400 dark:hover:border-violet-600 active:translate-y-0 active:scale-[0.98] transition-all duration-150 group select-none mt-1"
          >
            <svg viewBox="0 0 24 24" className="w-4 h-4 group-hover:scale-110 group-hover:-rotate-6 transition-transform duration-200" fill="none">
              <path
                d="M5 4 H15 L19 8 V20 H5 Z"
                className="fill-amber-100 dark:fill-amber-400/30 stroke-violet-600 dark:stroke-violet-400"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
              <path
                d="M15 4 V8 H19"
                className="fill-amber-300/80 dark:fill-amber-300/50 stroke-violet-600 dark:stroke-violet-400"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
              <path d="M8 12 H16 M8 15.5 H13.5" className="stroke-violet-600 dark:stroke-violet-300" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            <span className="text-[10px] font-bold text-slate-700 dark:text-slate-200 group-hover:text-violet-600 dark:group-hover:text-violet-400 transition-colors">
              Add Note Card
            </span>
          </div>

          {/* Reference picture - spans 2 cols; the same as the header's frame button */}
          <label
            title="Pin a photo or drawing in the viewport to model from"
            className="col-span-2 p-2 border border-dashed border-fuchsia-300 dark:border-fuchsia-800 rounded-xl bg-gradient-to-r from-fuchsia-50/40 via-white to-fuchsia-50/40 dark:from-fuchsia-950/20 dark:via-slate-900 dark:to-fuchsia-950/20 flex items-center justify-center gap-2 cursor-pointer hover:-translate-y-0.5 hover:shadow-md hover:border-fuchsia-400 dark:hover:border-fuchsia-600 active:translate-y-0 active:scale-[0.98] transition-all duration-150 group select-none"
          >
            <Frame className="w-4 h-4 text-fuchsia-600 dark:text-fuchsia-400 group-hover:scale-110 group-hover:-rotate-6 transition-transform duration-200" />
            <span className="text-[10px] font-bold text-slate-700 dark:text-slate-200 group-hover:text-fuchsia-600 dark:group-hover:text-fuchsia-400 transition-colors">
              Add Reference Picture
            </span>
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) {
                  addReferencePicture(file).catch((err) =>
                    useDialogs.getState().showNotice('Could not add the picture', String(err?.message ?? err), 'amber'));
                }
              }}
            />
          </label>
        </div>
      </div>
    </>
  );
});
