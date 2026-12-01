// The Texture tab's fabric editor: which fabric it shows and, for a built-in
// one, the numbers changed but not yet saved as a fabric of the scene's own.
// A store of its own (as panelsStore): none of it is part of the scene, and it
// outlives the card when the inspector changes tab.

import { create } from 'zustand';
import type { ClothMaterial, FabricLook } from '../types/cloth';

interface FabricEditorState {
  /** The fabric shown, by name; null for the selected cloth's own. */
  shown: string | null;
  /** Numbers changed from the shown built-in fabric's, not yet saved. */
  draft: Partial<ClothMaterial>;
  /** Look properties changed from the shown built-in fabric's, not yet saved. */
  draftLook: FabricLook;
  show: (name: string | null) => void;
  setDraft: (draft: Partial<ClothMaterial>) => void;
  setDraftLook: (draftLook: FabricLook) => void;
}

export const useFabricEditor = create<FabricEditorState>((set) => ({
  shown: null,
  draft: {},
  draftLook: {},
  show: (shown) => set({ shown, draft: {}, draftLook: {} }),
  setDraft: (draft) => set({ draft }),
  setDraftLook: (draftLook) => set({ draftLook }),
}));
