import React, { useCallback } from 'react';
import { X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../store/useStore';
import { usePanels } from '../../store/panelsStore';
import { useDialogs } from '../../store/dialogStore';
import { HARDWARE_KINDS } from '../../utils/hardwareCuts';
import { useCoarsePointer } from '../../hooks/useCoarsePointer';
import { findNodeById, getNodeWorldPos } from '../../utils/sceneTree';
import { viewCentre } from '../../utils/liveCamera';
import { sourcePositiveBounds } from '../../utils/csg';
import type { HardwareCutKind, HardwarePartKind, SceneNode } from '../../types/scene';
import { HierarchyTree } from '../HierarchyTree';
import ColoringSection from '../ColoringSection';
import { ComponentPalette, type PaletteComponentType } from './ComponentPalette';

const handleDragStart = (e: React.DragEvent, type: string) => {
  e.dataTransfer.setData('type', type);
};

/**
 * The left column: the hierarchy, the parts palette and colouring. A
 * permanent column from `md` up; below that, a drawer over the workspace that
 * gets out of the way once something has been picked from it.
 *
 * The collapse effect in App finds this panel by `aside.glass-panel` and each
 * section by its `div > h3`, so the root stays that aside and the palette's
 * section headings stay direct children of their own divs.
 */
export const LeftSidebar = React.memo(function LeftSidebar({ onAddNoteCard }: { onAddNoteCard: () => void }) {
  const isOpen = usePanels((s) => s.isLeftSidebarOpen);
  const setOpen = usePanels((s) => s.setLeftSidebarOpen);
  const coarsePointer = useCoarsePointer();
  // Select only primitive strings so editing pos/color/size on the selected
  // body never re-renders LeftSidebar or its 50+ ComponentPalette SVG tiles.
  const { selectedNodeName, hardwareTarget } = useStore(useShallow((s) => {
    const node = s.selectedNodeId ? findNodeById(s.sceneGraph.nodes, s.selectedNodeId) : null;
    if (!node) return { selectedNodeName: null, hardwareTarget: null };
    return {
      selectedNodeName: node.name,
      hardwareTarget: sourcePositiveBounds(node) ? node.name : null,
    };
  }));
  const addComponent = useStore((s) => s.addComponent);
  const addHardwareComponentNode = useStore((s) => s.addHardwareComponentNode);
  const close = useCallback(() => setOpen(false), [setOpen]);

  // A clicked part goes under the selected body, beside it (or below it, for
  // the things that hang); with nothing selected, on the floor in the middle
  // of the view. The store works out the distances from the part's size.
  const handleAddComponentClick = useCallback((type: PaletteComponentType) => {
    const { selectedNodeId, sceneGraph } = useStore.getState();
    if (selectedNodeId && findNodeById(sceneGraph.nodes, selectedNodeId)) {
      addComponent(type, [0, 0, 0], selectedNodeId);
    } else {
      addComponent(type, viewCentre());
    }
    close();
  }, [addComponent, close]);

  /**
   * Adds a box on the grid and opens the lattice tools on it.
   *
   * Nobody adds a lattice body in order to look at a cube, and leaving them to
   * go and find the tools afterwards makes two steps out of one intent.
   */
  const handleAddLatticeClick = useCallback(() => {
    // At the origin, so the empty grid it opens on is centred there.
    const id = addComponent('lattice', [0, 0, 0], useStore.getState().selectedNodeId, { exact: true });
    close();
    useStore.getState().setLatticeNodeId(id);
  }, [addComponent, close]);

  /** Adds a ball of clay and opens the sculpt tools on it, for the same reason. */
  const handleAddSculptClick = useCallback(() => {
    const id = addComponent('sculpt', viewCentre(), useStore.getState().selectedNodeId);
    close();
    useStore.getState().setSculptNodeId(id);
  }, [addComponent, close]);

  const handleAddHardwareNode = useCallback((node: SceneNode) => {
    addHardwareComponentNode(node);
    close();
  }, [addHardwareComponentNode, close]);

  const handleAddHardwareCut = useCallback((kind: HardwareCutKind) => {
    const { selectedNodeId } = useStore.getState();
    if (!selectedNodeId) return;
    if (!useStore.getState().addHardwareCut(selectedNodeId, kind)) {
      // An O-ring groove with no room where it was asked for says why.
      const why = useStore.getState().hardwareCutProblemAt(selectedNodeId, kind);
      if (why) useDialogs.getState().showNotice(`No room for the ${HARDWARE_KINDS[kind].label.toLowerCase()} here`, why);
    }
    close();
  }, [close]);

  const handleAddHardwarePart = useCallback((kind: HardwarePartKind) => {
    const { selectedNodeId, sceneGraph } = useStore.getState();
    // Runners go on a drawer, a pair at a time, sized to it.
    if (kind === 'drawer_runner' && selectedNodeId && !findNodeById(sceneGraph.nodes, selectedNodeId)?.hardwarePart) {
      const fitted = useStore.getState().addDrawerRunners(selectedNodeId);
      if (typeof fitted === 'string') useDialogs.getState().showNotice('No runners for that', fitted);
      close();
      return;
    }
    const at = selectedNodeId ? getNodeWorldPos(sceneGraph.nodes, selectedNodeId) : null;
    // Beside what is selected when it does not go into it, else just above the floor in the middle of the view.
    const c = viewCentre();
    useStore.getState().addHardwarePart(kind, at ? [at[0] + 0.05, at[1], at[2]] : [c[0], c[1], 0.03], selectedNodeId);
    close();
  }, [close]);

  const handleAddNoteCard = useCallback(() => {
    onAddNoteCard();
    close();
  }, [onAddNoteCard, close]);

  return (
    <>
      {/* Mobile Sidebar Backdrop Scrim. Covers the workspace, not the whole
          page: the header above it stays live, so the hamburger that opened
          the drawer is still the thing that closes it. */}
      {isOpen && (
        <div
          onClick={close}
          className="absolute inset-0 bg-slate-900/20 backdrop-blur-xs z-[115] md:hidden"
        />
      )}

      {/* Left Sidebar.
          `absolute inset-y-0` against the workspace, not `fixed inset-y-14`:
          below `lg` the header wraps onto as many rows as its contents need,
          so its height is not knowable here and anything pinned 3.5rem from
          the top of the page tucks under a two-row navbar. */}
      <aside data-tour="left-palette" className={`w-64 md:w-56 max-w-[85vw] shrink-0 glass-panel border-r border-slate-200 dark:border-slate-800 flex flex-col p-4 bg-white/90 dark:bg-slate-900/90 overflow-y-auto transition-transform duration-200 ease-in-out absolute md:relative inset-y-0 md:inset-auto left-0 z-20 max-md:z-[120] shadow-xl md:shadow-none ${
        isOpen ? 'flex translate-x-0' : 'hidden md:flex -translate-x-full md:translate-x-0'
      }`}>
        <div className="flex items-center justify-between mb-2.5">
          <h2 className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider">Hierarchy</h2>
          {/* As an overlay the drawer covers the model, so it carries its own
              way out rather than relying on the hamburger it came from. */}
          <button
            onClick={close}
            className="md:hidden p-1 -m-1 rounded text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            title="Close the hierarchy panel"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <HierarchyTree />

        <ComponentPalette
          coarsePointer={coarsePointer}
          selectedNodeName={selectedNodeName}
          onDragStart={handleDragStart}
          onAddComponent={handleAddComponentClick}
          onAddSculpt={handleAddSculptClick}
          onAddLattice={handleAddLatticeClick}
          onAddHardwareNode={handleAddHardwareNode}
          hardwareTarget={hardwareTarget}
          onAddHardwareCut={handleAddHardwareCut}
          onAddHardwarePart={handleAddHardwarePart}
          onPlaced={close}
          onAddNoteCard={handleAddNoteCard}
        />

        {/* Colour, which is looks only — see ColoringSection. */}
        <ColoringSection onArmed={close} />
      </aside>
    </>
  );
});
