import { useState, useEffect, useRef } from 'react';
import { X, Brain, Wand2, Loader2, AlertCircle, HelpCircle, Activity, Printer, Send, CheckCircle2, RefreshCw, Trash2 } from 'lucide-react';
import { useStore } from '../store/useStore';
import { compileBodyScad } from '../utils/openscad';
import { runProceduralMeshScript } from '../utils/proceduralMeshClient';
import { colliderCopyOf, denseFingerprintOf } from '../utils/denseMesh';
import { updateOrCreateNotecard } from '../utils/noteCards';
import { mergeAndNormalizeNodes, serializeNodesCompact, type RawNode } from '../utils/sceneNodes';
import { nodeFromMcp, nodeToMcp } from '../utils/sceneUnits';
import type { SceneGeom, SceneNode } from '../types/scene';
import {
  readMaxTokens,
  pushGlobalParameter,
  readStorageString,
  writeStorageString,
  GEMINI_KEY,
  ANTHROPIC_KEY,
  MODEL_KEY,
} from '../utils/llmSettings';
import SYSTEM_INSTRUCTIONS from './systemInstructions.txt?raw';
import { anthropicUrl, geminiUrl } from '../utils/llmEndpoints';
import { callLlm, keyFor, isClaudeModel, DEFAULT_MODEL, type LlmImage } from '../utils/llmCall';
import { llmImageThumb } from '../utils/llmImageInput';
import { CopilotAttachmentTray } from './copilot/CopilotAttachments';
import { useCopilotAttachments } from './copilot/useCopilotAttachments';
import { usePictureToPart } from './copilot/usePictureToPart';
import { formatLoopReport, DEFAULT_LOOP_ROUNDS } from '../utils/pictureToPart';
import { parseAIResponse, cleanLaTeXMath, type DiagnosticQuestion, type ProposedModification } from '../utils/copilotReply';
import { resolveLoadStrength } from '../utils/deformMaterials';
import { parseTuneTo, applyTuneTo, type PendingDeclarativeOps, type TuneToSpec } from '../hooks/mcp/bodyDefaults';
import { applyDeclarativePreCsgFeatures, applyDeclarativePostCsgFeatures } from '../hooks/mcp/bodyFeatures';

interface AICopilotPanelProps {
  onClose: () => void;
  messages?: ChatMessage[];
  setMessages?: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  mode?: 'explain' | 'generate' | 'mutate' | 'implement';
  content: string;
  /** Pictures with a message, as small data URLs (saved with the scene, so kept small). */
  images?: string[];
  /** A picture-to-part report: its retry is a new run, not "implement the modifications". */
  fromPictureLoop?: boolean;
  questions?: DiagnosticQuestion[];
  userAnswers?: Record<string, string>;
  userAnswersSubmitted?: boolean;
  proposedModifications?: ProposedModification[];
  nodes?: RawNode[] | null;
  isImplemented?: boolean;
  hasError?: boolean;
  errorMsg?: string;
  /** Retry metadata for failed generate/mutate/followup turns. */
  retryPrompt?: string;
  retryMode?: 'generate' | 'mutate' | 'followup' | 'implement';
  /**
   * When it was said. Absent on a message restored from a saved preset,
   * which keeps only id, role and content (see SavedCopilotMessage); nothing
   * reads it, and every message made here carries one.
   */
  timestamp?: number;
}

/** A body without its vertex arrays (the compact snapshot drops them anyway), so only what is shown is converted to mm. */
const VERTEX_ARRAYS = ['vertices', 'renderVertices', 'baseVertices', 'baseRenderVertices', 'baseColliderVertices', 'colliderVertices', 'colliderFaces', 'faces'] as const;
const withoutVertexArrays = (n: SceneNode): SceneNode => ({
  ...n,
  geoms: (n.geoms || []).map((g) => {
    const rest = { ...g };
    for (const k of VERTEX_ARRAYS) delete rest[k];
    return rest;
  }),
  children: (n.children || []).map(withoutVertexArrays),
});

const getTimestamp = () => Date.now();
let idCounter = 0;
const makeId = (prefix: string) => `${prefix}_${Date.now()}_${++idCounter}`;

const isAbortError = (e: unknown): boolean =>
  e instanceof DOMException
    ? e.name === 'AbortError'
    : typeof e === 'object' && e !== null && (e as { name?: string }).name === 'AbortError';

const hasScadNodes = (nodes: RawNode[]): boolean => {
  for (const node of nodes) {
    if (node.scad) return true;
    if (node.children && hasScadNodes(node.children)) return true;
  }
  return false;
};

const findStoreNodeRecursive = (nodes: SceneNode[], target: RawNode): SceneNode | undefined => {
  for (const sn of nodes) {
    if (
      (target.id && (sn.id === target.id || sn.name === target.id)) ||
      (target.name && (sn.name === target.name || sn.id === target.name))
    ) {
      return sn;
    }
    if (sn.children && sn.children.length > 0) {
      const found = findStoreNodeRecursive(sn.children, target);
      if (found) return found;
    }
  }
  return undefined;
};

/**
 * Normalizes declarative body fields (`loadStrength` string/boolean shorthands,
 * `tuneTo`, `cuts`, `roundEdges`, `patterns`, `paint`) on LLM-returned nodes so
 * in-app Copilot doesn't silently drop them. Returns cleaned nodes plus any
 * post-insert declarative ops to apply once the nodes are in the store.
 */
function prepareDeclarativeNodes(nodes: SceneNode[]): {
  nodes: SceneNode[];
  opsMap: Map<string, PendingDeclarativeOps>;
} {
  const opsMap = new Map<string, PendingDeclarativeOps>();
  const tuneSpecs = new Map<string, TuneToSpec>();

  const walkClean = (list: SceneNode[]): SceneNode[] =>
    list.map((node) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const copy: Record<string, any> = { ...node };

      if (typeof copy.loadStrength === 'string' || typeof copy.loadStrength === 'boolean') {
        const resolved = resolveLoadStrength(copy.loadStrength, copy.deformMaterial);
        if ('value' in resolved) {
          if (resolved.value === undefined) delete copy.loadStrength;
          else copy.loadStrength = resolved.value;
        }
      }

      if (copy.tuneTo !== undefined) {
        try {
          tuneSpecs.set(node.id, parseTuneTo(copy.tuneTo, copy.drillNodalHole));
        } catch (err) {
          console.warn(`Ignoring invalid tuneTo on '${node.name || node.id}':`, err);
        }
        delete copy.tuneTo;
        delete copy.drillNodalHole;
      }

      const rawCuts = Array.isArray(copy.cuts) ? copy.cuts : undefined;
      const rawRoundEdges = copy.roundEdges !== undefined ? copy.roundEdges : copy.roundings;
      const normRoundEdges = Array.isArray(rawRoundEdges)
        ? rawRoundEdges
        : rawRoundEdges && typeof rawRoundEdges === 'object'
          ? [rawRoundEdges]
          : undefined;
      const rawPatterns = Array.isArray(copy.patterns)
        ? copy.patterns
        : copy.pattern && typeof copy.pattern === 'object'
          ? [copy.pattern]
          : undefined;
      const rawPaint = Array.isArray(copy.paint)
        ? copy.paint
        : copy.paint && typeof copy.paint === 'object'
          ? [copy.paint]
          : undefined;

      if (rawCuts || normRoundEdges || rawPatterns || rawPaint) {
        opsMap.set(node.id, {
          ...(rawCuts ? { cuts: rawCuts } : {}),
          ...(normRoundEdges ? { roundEdges: normRoundEdges } : {}),
          ...(rawPatterns ? { patterns: rawPatterns } : {}),
          ...(rawPaint ? { paint: rawPaint } : {}),
        });
      }
      delete copy.cuts;
      delete copy.roundEdges;
      delete copy.roundings;
      delete copy.patterns;
      delete copy.pattern;
      delete copy.paint;

      if (Array.isArray(copy.children) && copy.children.length > 0) {
        copy.children = walkClean(copy.children as SceneNode[]);
      }

      return copy as SceneNode;
    });

  let cleaned = walkClean(nodes);

  if (tuneSpecs.size > 0) {
    const walkTune = (list: SceneNode[]): SceneNode[] =>
      list.map((n) => {
        const children = n.children?.length ? walkTune(n.children) : n.children;
        let next = children === n.children ? n : { ...n, children };
        const spec = tuneSpecs.get(n.id);
        if (spec) {
          try {
            next = applyTuneTo(next, spec, cleaned);
          } catch (err) {
            console.warn(`Failed to apply tuneTo on '${n.name || n.id}':`, err);
          }
        }
        return next;
      });
    cleaned = walkTune(cleaned);
  }

  return { nodes: cleaned, opsMap };
}

interface PhysicsWindow extends Window {
  _physics_setNoteCards?: (cards: unknown[]) => void;
  _physics_getNoteCards?: () => { markdown?: string; id?: string }[];
}

interface GeminiModelItem {
  name: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
}

interface ClaudeModelItem {
  id: string;
  name?: string;
  display_name?: string;
}

export default function AICopilotPanel({ onClose, messages: propsMessages, setMessages: propsSetMessages }: AICopilotPanelProps) {
  const att = useCopilotAttachments();
  // The chat box at the bottom has its own pictures, so a photo can go with any turn.
  const followAtt = useCopilotAttachments();
  const pictureLoop = usePictureToPart(SYSTEM_INSTRUCTIONS);
  /** Generate from a picture as a build / inspect / fix loop rather than one reply. */
  const [refineAgainstPicture, setRefineAgainstPicture] = useState(true);
  const updateScene = useStore(state => state.updateScene);

  const [geminiApiKey, setGeminiApiKey] = useState(() => readStorageString(GEMINI_KEY));
  const [claudeApiKey, setClaudeApiKey] = useState(() => readStorageString(ANTHROPIC_KEY));
  const [selectedModel, setSelectedModel] = useState<string>(() => readStorageString(MODEL_KEY, DEFAULT_MODEL) || DEFAULT_MODEL);
  const [availableModels, setAvailableModels] = useState<{ id: string; name: string }[]>([]);
  const [availableClaudeModels, setAvailableClaudeModels] = useState<{ id: string; name: string }[]>([]);

  // Local draft & open state for the API key setup drawer so typing doesn't
  // unmount the drawer mid-entry or fire un-debounced model fetches.
  const [showKeyDrawer, setShowKeyDrawer] = useState(() => !readStorageString(GEMINI_KEY) && !readStorageString(ANTHROPIC_KEY));
  const [draftGeminiKey, setDraftGeminiKey] = useState(() => readStorageString(GEMINI_KEY));
  const [draftClaudeKey, setDraftClaudeKey] = useState(() => readStorageString(ANTHROPIC_KEY));

  const activeAbortRef = useRef<AbortController | null>(null);
  const requestEpochRef = useRef(0);
  const inFlightRef = useRef(false);
  const lastFetchedGeminiKeyRef = useRef('');
  const lastFetchedClaudeKeyRef = useRef('');
  const pictureLoopStopRef = useRef(pictureLoop.stop);
  useEffect(() => {
    pictureLoopStopRef.current = pictureLoop.stop;
  }, [pictureLoop.stop]);

  const [prompt, setPrompt] = useState('');
  const [followupInput, setFollowupInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingStatus, setLoadingStatus] = useState('AI Copilot is processing...');
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'explain' | 'generate' | 'mutate'>('explain');
  const [localMessages, setLocalMessages] = useState<ChatMessage[]>([]);

  const messages = propsMessages !== undefined ? propsMessages : localMessages;
  const setMessages = propsSetMessages !== undefined ? propsSetMessages : setLocalMessages;

  const handleClearModeHistory = (targetMode: 'explain' | 'generate' | 'mutate') => {
    setMessages(prev => prev.filter(m => {
      if (targetMode === 'mutate') return m.mode !== 'mutate' && m.mode !== 'implement';
      if (targetMode === 'explain') return m.mode !== 'explain' && m.mode !== undefined;
      return m.mode !== targetMode;
    }));
  };

  const getModeHistoryStr = (targetMode: 'explain' | 'generate' | 'mutate') => {
    const modeMsgs = messages.filter(m => {
      if (targetMode === 'generate') return m.mode === 'generate';
      if (targetMode === 'mutate') return m.mode === 'mutate' || m.mode === 'implement';
      return m.mode === 'explain' || !m.mode;
    }).filter(m => !m.hasError && m.content);

    if (modeMsgs.length === 0) return '';
    return '\n\nPAST ' + targetMode.toUpperCase() + ' CHAT HISTORY:\n' + modeMsgs.map(m => `[${m.role.toUpperCase()}] ${m.content}`).slice(-6).join('\n');
  };

  const getExistingCardContextStr = () => {
    const getter = (window as unknown as PhysicsWindow)._physics_getNoteCards;
    const cards = getter ? getter() : [];
    if (cards.length > 0 && cards[0]?.markdown) {
      return `\n\nEXISTING NOTECARD IN SCENE:\n${cards[0].markdown}`;
    }
    return '\n\nEXISTING NOTECARD IN SCENE: None';
  };

  const handleNotecardUpdate = (modeType: 'explain' | 'generate' | 'mutate', promptText?: string, assistantText?: string, noteCardMd?: string | null, targetNodes?: RawNode[] | null) => {
    if (noteCardMd) {
      const getter = (window as unknown as PhysicsWindow)._physics_getNoteCards;
      const setter = (window as unknown as PhysicsWindow)._physics_setNoteCards;
      const currentCards = getter ? getter() : [];
      const existingCard = currentCards[0];
      const updatedCard = {
        id: existingCard?.id || makeId('note_card'),
        markdown: noteCardMd,
        minimized: false,
        x: 16,
        y: 16
      };
      if (setter) setter([updatedCard, ...currentCards.slice(1)]);
    } else {
      updateOrCreateNotecard({
        mode: modeType,
        userPrompt: promptText,
        assistantMarkdown: assistantText,
        nodes: targetNodes || undefined
      });
    }
  };

  const modeMessages = messages.filter(m => {
    if (mode === 'generate') return m.mode === 'generate';
    if (mode === 'mutate') return m.mode === 'mutate' || m.mode === 'implement';
    return m.mode === 'explain' || !m.mode;
  });

  const responseContainerRef = useRef<HTMLDivElement>(null);

  const cancelActiveRequest = () => {
    requestEpochRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    pictureLoopStopRef.current();
    inFlightRef.current = false;
    setLoading(false);
  };

  const beginRequest = (): { epoch: number; signal: AbortSignal } => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    requestEpochRef.current += 1;
    return { epoch: requestEpochRef.current, signal: controller.signal };
  };

  const isCurrentEpoch = (epoch: number) => requestEpochRef.current === epoch;

  useEffect(() => {
    return () => {
      requestEpochRef.current += 1;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      inFlightRef.current = false;
      pictureLoopStopRef.current();
    };
  }, []);

  const fetchAvailableModels = async (key: string, signal?: AbortSignal) => {
    if (!key.trim()) return null;
    try {
      const res = await fetch(geminiUrl('/v1beta/models'), {
        headers: { 'x-goog-api-key': key.trim() },
        signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data.models && Array.isArray(data.models)) {
        const validModels = (data.models as GeminiModelItem[])
          .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
          .map((m) => ({
            id: m.name.replace(/^models\//, ''),
            name: m.displayName || m.name.replace(/^models\//, '')
          }));

        if (validModels.length > 0) {
          if (!signal?.aborted) {
            setAvailableModels(validModels);
          }
          return validModels;
        }
      }
    } catch (e) {
      if (!isAbortError(e)) {
        console.warn("Failed to dynamically fetch Gemini models", e);
      }
    }
    return null;
  };

  const fetchAvailableClaudeModels = async (key: string, signal?: AbortSignal) => {
    if (!key.trim()) return null;
    const headers = {
      'x-api-key': key.trim(),
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    try {
      const res = await fetch(anthropicUrl('/v1/models'), { headers, signal });
      if (res.ok) {
        const data = await res.json();
        const rawModels = (data.data || data.models || []) as ClaudeModelItem[];
        if (Array.isArray(rawModels) && rawModels.length > 0) {
          const formatted = rawModels.map((m) => ({
            id: m.id,
            name: m.display_name || m.name || m.id
          }));
          if (!signal?.aborted) {
            setAvailableClaudeModels(formatted);
          }
          return formatted;
        }
      }
    } catch (e) {
      if (!isAbortError(e)) {
        console.warn("Failed to dynamically fetch Claude models", e);
      }
    }
    return null;
  };

  useEffect(() => {
    const handleStorageChange = () => {
      const storedGeminiKey = readStorageString(GEMINI_KEY);
      const storedClaudeKey = readStorageString(ANTHROPIC_KEY);
      const storedModel = readStorageString(MODEL_KEY, DEFAULT_MODEL) || DEFAULT_MODEL;
      setGeminiApiKey(storedGeminiKey);
      setClaudeApiKey(storedClaudeKey);
      setSelectedModel(storedModel);
      if (storedGeminiKey || storedClaudeKey) {
        setDraftGeminiKey(storedGeminiKey);
        setDraftClaudeKey(storedClaudeKey);
      }
    };
    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  useEffect(() => {
    const trimmed = geminiApiKey.trim();
    if (!trimmed) {
      lastFetchedGeminiKeyRef.current = '';
      return;
    }
    if (trimmed === lastFetchedGeminiKeyRef.current) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchAvailableModels(trimmed, controller.signal).then((live) => {
        if (!controller.signal.aborted && live && live.length > 0) {
          lastFetchedGeminiKeyRef.current = trimmed;
        }
      });
    }, 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [geminiApiKey]);

  useEffect(() => {
    const trimmed = claudeApiKey.trim();
    if (!trimmed) {
      lastFetchedClaudeKeyRef.current = '';
      return;
    }
    if (trimmed === lastFetchedClaudeKeyRef.current) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchAvailableClaudeModels(trimmed, controller.signal).then((live) => {
        if (!controller.signal.aborted && live && live.length > 0) {
          lastFetchedClaudeKeyRef.current = trimmed;
        }
      });
    }, 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [claudeApiKey]);

  useEffect(() => {
    const handlePresetLoaded = (e: Event) => {
      const detail = (e as CustomEvent<{ name?: string; prev?: string }>).detail;
      if (detail && typeof detail === 'object') {
        const { name, prev } = detail;
        if (name && name !== prev) {
          cancelActiveRequest();
          setMessages([]);
          setError('');
          setPrompt('');
          setFollowupInput('');
        }
      }
    };
    window.addEventListener('physics:preset-loaded', handlePresetLoaded);
    return () => window.removeEventListener('physics:preset-loaded', handlePresetLoaded);
  }, [setMessages]);

  useEffect(() => {
    if (responseContainerRef.current) {
      responseContainerRef.current.scrollTo({
        top: responseContainerRef.current.scrollHeight,
        behavior: 'smooth'
      });
    }
  }, [messages, loading]);

  const commitKeyDrawer = () => {
    const gKey = draftGeminiKey.trim();
    const cKey = draftClaudeKey.trim();
    setGeminiApiKey(gKey);
    writeStorageString(GEMINI_KEY, gKey);
    pushGlobalParameter(GEMINI_KEY, gKey);
    setClaudeApiKey(cKey);
    writeStorageString(ANTHROPIC_KEY, cKey);
    pushGlobalParameter(ANTHROPIC_KEY, cKey);
    if (cKey && !gKey && !selectedModel.startsWith('claude')) {
      saveSelectedModel('claude-opus-5');
    }
    window.dispatchEvent(new Event('storage'));
    if (gKey || cKey) {
      setShowKeyDrawer(false);
    }
  };

  const saveSelectedModel = (modelId: string) => {
    setSelectedModel(modelId);
    writeStorageString(MODEL_KEY, modelId);
    pushGlobalParameter(MODEL_KEY, modelId);
    window.dispatchEvent(new Event('storage'));
  };

  // A truncated reply is the single most common way a copilot request fails
  // without looking like a failure: the prose arrives intact and only the
  // trailing JSON is cut off, so the scene silently doesn't change. Callers
  // check `truncated` and refuse to report success.
  type LLMResult = { text: string; truncated: boolean };

  const callGemini = async (
    systemInstructions: string,
    userQuery: string,
    images?: LlmImage[],
    signal?: AbortSignal,
  ): Promise<LLMResult | null> => {
    const currentModel = selectedModel || readStorageString(MODEL_KEY, DEFAULT_MODEL) || DEFAULT_MODEL;
    const found = keyFor(currentModel, geminiApiKey, claudeApiKey);
    if ('missing' in found) {
      setError(found.missing);
      return null;
    }
    setError('');
    setLoading(true);
    try {
      return await callLlm({
        system: systemInstructions,
        user: userQuery,
        images,
        model: currentModel,
        geminiKey: geminiApiKey,
        claudeKey: claudeApiKey,
        signal,
      });
    } catch (e: unknown) {
      if (signal?.aborted || isAbortError(e)) {
        return null;
      }
      const message = e instanceof Error ? e.message : String(e);
      setError(`${isClaudeModel(currentModel) ? 'Claude' : 'Gemini'} API Error (${currentModel}): ${message}`);
      setLoading(false);
      return null;
    }
  };

  const describeScadFailure = (names: string[]): string =>
    `Applied, but the OpenSCAD source for ${names.join(', ')} failed to compile - ${names.length > 1 ? 'those bodies' : 'that body'} still shows its previous geometry.`;

  // Shared by every handler that expects a scene back. Turns "the model said it
  // worked but nothing happened" into a visible, retryable error.
  const describeApplyFailure = (truncated: boolean): string => truncated
    ? `The response hit the ${readMaxTokens().toLocaleString()}-token limit and was cut off before the scene JSON was complete, so nothing was applied. Raise "Copilot Max Response Tokens" in Global Settings, or ask for a smaller change.`
    : 'The response did not contain a usable scene graph, so nothing was applied.';

  // The copilot reads and writes millimetres, as every interface does (utils/sceneUnits.ts); the store keeps metres.
  const getSerializedNodesCompact = () => serializeNodesCompact(useStore.getState().sceneGraph.nodes.map((n) => nodeToMcp(withoutVertexArrays(n))));

  // Returns the names of any bodies whose SCAD failed to compile. Callers must
  // surface these: updateScene has already committed the new scad source by the
  // time this runs, so a failure here leaves the stored source and the rendered
  // mesh disagreeing - the body keeps its OLD geometry while the chat reports
  // the change as applied. This used to be a console.warn and nothing else.
  const triggerScadAutoCompile = async (nodesToProcess: RawNode[], epoch?: number): Promise<string[]> => {
    const scadNodes: RawNode[] = [];
    const meshScriptNodes: RawNode[] = [];
    const collectScad = (list: RawNode[]) => {
      if (!Array.isArray(list)) return;
      for (const node of list) {
        if (node.meshScript) meshScriptNodes.push(node);
        else if (node.scad) scadNodes.push(node);
        if (node.children) collectScad(node.children);
      }
    };
    collectScad(nodesToProcess);

    if (scadNodes.length === 0 && meshScriptNodes.length === 0) return [];

    const failedNodes: string[] = [];

    for (const node of meshScriptNodes) {
      if (epoch !== undefined && !isCurrentEpoch(epoch)) return failedNodes;
      try {
        const result = await runProceduralMeshScript(node.meshScript!);
        const collider = await colliderCopyOf(result.renderVertices, result.faces);
        if (epoch !== undefined && !isCurrentEpoch(epoch)) return failedNodes;
        const storeNodes = useStore.getState().sceneGraph.nodes;
        const targetStoreNode = findStoreNodeRecursive(storeNodes, node);
        if (targetStoreNode) {
          const patchNode = (list: typeof storeNodes): typeof storeNodes =>
            list.map((n) => {
              if (n.id === targetStoreNode.id) {
                const prevGeom = n.geoms?.[0];
                const isDynamic = prevGeom?.dynamic !== false && (n.joints?.length ?? 0) > 0;
                const nextGeom: SceneGeom = {
                  name: prevGeom?.name || `${n.id}_geom`,
                  type: 'mesh',
                  size: [1],
                  vertices: result.vertices,
                  renderVertices: result.renderVertices,
                  faces: result.faces,
                  ...(result.paint ? { paint: result.paint } : {}),
                  ...(prevGeom?.rgba ? { rgba: prevGeom.rgba } : {}),
                  ...(prevGeom?.mass !== undefined ? { mass: prevGeom.mass } : {}),
                  ...(collider ? { colliderVertices: collider.colliderVertices, colliderFaces: collider.colliderFaces } : {}),
                  dynamic: isDynamic,
                };
                if (collider) {
                  nextGeom.denseColliderOf = denseFingerprintOf(nextGeom) ?? collider.source;
                }
                return {
                  ...n,
                  meshScript: node.meshScript,
                  geoms: [nextGeom],
                };
              }
              return n.children?.length ? { ...n, children: patchNode(n.children) } : n;
            });
          const cur = useStore.getState().sceneGraph;
          useStore.getState().updateScene({ ...cur, nodes: patchNode(cur.nodes) }, true);
        }
      } catch (err) {
        console.warn(`Failed to compile meshScript for node ${node.id || node.name}:`, err);
        failedNodes.push(node.name || node.id || 'unnamed body');
      }
    }

    for (const node of scadNodes) {
      if (epoch !== undefined && !isCurrentEpoch(epoch)) return failedNodes;
      let compiled: { vertices: number[]; faces: number[]; renderVertices: number[] } | null = null;
      let lastErr: unknown = null;

      for (let attempt = 0; attempt < 3 && !compiled; attempt++) {
        if (epoch !== undefined && !isCurrentEpoch(epoch)) return failedNodes;
        if (attempt > 0) await new Promise(r => setTimeout(r, 120));
        try {
          // scadNodes only ever collects a node that has one.
          const result = await compileBodyScad(node.scad!, node.scadUnits);
          if (result && result.faces && result.faces.length > 0) {
            compiled = result;
          } else {
            lastErr = new Error('SCAD compile produced empty mesh (0 faces)');
          }
        } catch (err) {
          lastErr = err;
        }
      }

      if (epoch !== undefined && !isCurrentEpoch(epoch)) return failedNodes;

      if (compiled) {
        const storeNodes = useStore.getState().sceneGraph.nodes;
        const targetStoreNode = findStoreNodeRecursive(storeNodes, node);
        const targetId = targetStoreNode ? targetStoreNode.id : (node.id ?? '');

        // skipRecompile = true (single recompile at end), skipHistory = true (avoid duplicate undo entry)
        useStore.getState().updateNodeScad(targetId, node.scad!, compiled, true, true);
      } else {
        console.warn(`Failed to auto-compile SCAD for node ${node.id || node.name} after 3 attempts:`, lastErr);
        failedNodes.push(node.name || node.id || 'unnamed body');
      }
    }

    if (epoch === undefined || isCurrentEpoch(epoch)) {
      useStore.getState().recompile(useStore.getState().sceneGraph);
    }
    return failedNodes;
  };

  const applyDeclarativeOpsIfCurrent = async (
    merged: SceneNode[],
    opsMap: Map<string, PendingDeclarativeOps>,
    epoch: number,
  ): Promise<void> => {
    if (opsMap.size === 0 || !isCurrentEpoch(epoch)) return;
    try {
      await applyDeclarativePreCsgFeatures(merged, opsMap);
      if (!isCurrentEpoch(epoch)) return;
      await applyDeclarativePostCsgFeatures(merged, opsMap);
    } catch (err) {
      console.warn('Failed to apply declarative features from copilot nodes:', err);
    }
  };

  const handlePhysicsDiagnostics = async () => {
    if (inFlightRef.current || loading) return;
    if (!hasKey()) return;
    inFlightRef.current = true;
    const { epoch, signal } = beginRequest();
    try {
      setMode('explain');
      setLoadingStatus('Analyzing physics scene & asking clarifying questions...');
      const compactNodes = getSerializedNodesCompact();

      const userMsg: ChatMessage = {
        id: makeId('user'),
        role: 'user',
        mode: 'explain',
        content: '⚡ Perform Physics Diagnostics',
        timestamp: getTimestamp()
      };
      setMessages(prev => [...prev, userMsg]);

      const systemInstructions = `You are "PhysBox: Mesh Copilot", an expert systems engineer and 3D physics analyst.
Analyze the active visual physics scene graph schematic in Markdown.

Your report must include:
## 1. Scene Overview
## 2. Component & Joint Analysis
## 3. Diagnostics & Design Anti-Patterns

At the very end of your response, include a structured JSON block inside \`\`\`json \`\`\` code fences containing 1 to 3 clarifying questions about the functional intent, load expectations, or usage conditions of the object(s).
CRITICAL: Do NOT output "proposedModifications" or scene "nodes" yet. The user will answer clarifying questions first.

Current scene graph topology:
Nodes: ${JSON.stringify(compactNodes)}${getModeHistoryStr('explain')}${getExistingCardContextStr()}`;

      const response = await callGemini(systemInstructions, `Perform a full system diagnostic of the active physics scene.`, undefined, signal);
      if (!isCurrentEpoch(epoch)) return;
      if (response) {
        const { markdown, questions, noteCardMarkdown } = parseAIResponse(response.text);
        const assistantMsg: ChatMessage = {
          id: makeId('ast'),
          role: 'assistant',
          mode: 'explain',
          content: markdown,
          questions: questions.length > 0 ? questions : [
            { id: 'q1', question: 'What is the primary function or load expectation of this object?' }
          ],
          userAnswers: {},
          userAnswersSubmitted: false,
          proposedModifications: [],
          nodes: null,
          isImplemented: false,
          timestamp: getTimestamp()
        };
        setMessages(prev => [...prev, assistantMsg]);
        handleNotecardUpdate('explain', 'Physics Diagnostics', markdown, noteCardMarkdown);
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  const handle3DPrintDiagnostics = async () => {
    if (inFlightRef.current || loading) return;
    if (!hasKey()) return;
    inFlightRef.current = true;
    const { epoch, signal } = beginRequest();
    try {
      setMode('explain');
      setLoadingStatus('Analyzing 3D printability & asking clarifying questions...');
      const compactNodes = getSerializedNodesCompact();

      const userMsg: ChatMessage = {
        id: makeId('user'),
        role: 'user',
        mode: 'explain',
        content: '🖨️ Perform 3D Printing Diagnostics',
        timestamp: getTimestamp()
      };
      setMessages(prev => [...prev, userMsg]);

      const systemInstructions = `You are "PhysBox: 3D Printing Specialist", an expert in additive manufacturing and physical structural mechanics.
Analyze the active 3D scene graph topology for real-world 3D printing feasibility, physical weak points, and potential defects in Markdown.

Your report must analyze:
## 1. 🖨️ Printability & Orientation Analysis
## 2. 🔩 Structural Integrity & Weak Joints Analysis
## 3. 📐 Wall Thickness & Geometry Defects

At the end of your response, include a structured JSON block inside \`\`\`json \`\`\` code fences containing 1 to 3 clarifying questions regarding the intended printing material, functional load, or assembly constraints.
CRITICAL: Do NOT output "proposedModifications" or scene "nodes" yet. The user will answer clarifying questions first.

Current scene graph topology:
Nodes: ${JSON.stringify(compactNodes)}${getModeHistoryStr('explain')}${getExistingCardContextStr()}`;

      const response = await callGemini(systemInstructions, `Perform a full 3D printing physical defect diagnostic of the active scene graph topology.`, undefined, signal);
      if (!isCurrentEpoch(epoch)) return;
      if (response) {
        const { markdown, questions, noteCardMarkdown } = parseAIResponse(response.text);
        const assistantMsg: ChatMessage = {
          id: makeId('ast'),
          role: 'assistant',
          mode: 'explain',
          content: markdown,
          questions: questions.length > 0 ? questions : [
            { id: 'q1', question: 'What is the primary function of this 3D model?' }
          ],
          userAnswers: {},
          userAnswersSubmitted: false,
          proposedModifications: [],
          nodes: null,
          isImplemented: false,
          timestamp: getTimestamp()
        };
        setMessages(prev => [...prev, assistantMsg]);
        handleNotecardUpdate('explain', '3D Printing Diagnostics', markdown, noteCardMarkdown);
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  const handleSendQuestionAnswers = async (msgId: string) => {
    if (inFlightRef.current || loading) return;
    const targetMsg = messages.find(m => m.id === msgId);
    if (!targetMsg) return;
    if (!hasKey()) return;

    const targetMode: 'explain' | 'generate' | 'mutate' =
      targetMsg.mode === 'implement' ? 'mutate' : (targetMsg.mode ?? mode);

    inFlightRef.current = true;
    const { epoch, signal } = beginRequest();
    try {
      setError('');
      setLoadingStatus('Processing functional answers & generating proposed modifications...');

      const userAnswersSummary = targetMsg.userAnswers ? Object.entries(targetMsg.userAnswers)
        .map(([qId, ans]) => {
          const q = targetMsg.questions?.find(item => item.id === qId);
          return `- Question: "${q?.question}" -> User Answer: "${ans}"`;
        })
        .filter(line => !line.endsWith('""'))
        .join('\n') : '';

      const userMsg: ChatMessage = {
        id: makeId('user_ans'),
        role: 'user',
        mode: targetMode,
        content: `📝 Functional Intent Answers:\n${userAnswersSummary || 'General functional enhancement requested.'}`,
        timestamp: getTimestamp()
      };
      setMessages(prev => [...prev, userMsg]);

      const compactNodes = getSerializedNodesCompact();

      const promptWithContext = `The user has answered your clarifying questions regarding object function and loading intent.

USER FUNCTIONAL ANSWERS & CLARIFICATIONS:
${userAnswersSummary || 'General functional enhancement requested.'}

CURRENT SCENEGRAPH DEFINITION:
${JSON.stringify(compactNodes)}${getModeHistoryStr(targetMode)}${getExistingCardContextStr()}

Based on these functional clarifications and your physical analysis:
1. Provide a clear Markdown summary of recommended physical & structural modifications.
2. At the bottom, include a "proposedModifications" JSON block inside \`\`\`json \`\`\` code fences.`;

      const response = await callGemini(SYSTEM_INSTRUCTIONS, promptWithContext, undefined, signal);
      if (!isCurrentEpoch(epoch)) return;

      if (response) {
        const { markdown, proposedModifications, noteCardMarkdown } = parseAIResponse(response.text, {
          extractBulletModifications: true,
        });
        const assistantMsg: ChatMessage = {
          id: makeId('ast_props'),
          role: 'assistant',
          mode: targetMode,
          content: markdown || '### 🛠️ Proposed Physical Modifications\nSelect the proposed modifications you would like to apply to the active 3D schematic:',
          questions: [],
          userAnswersSubmitted: true,
          proposedModifications: proposedModifications.length > 0 ? proposedModifications : [
            { id: 'm1', text: 'Increase wall thickness to 3.0mm', selected: true },
            { id: 'm2', text: 'Add M3 heat-set insert pilot holes', selected: true }
          ],
          nodes: null,
          isImplemented: false,
          timestamp: getTimestamp()
        };
        setMessages(prev => [
          ...prev.map(m => m.id === msgId ? { ...m, userAnswersSubmitted: true } : m),
          assistantMsg,
        ]);
        handleNotecardUpdate(targetMode, 'Functional Intent Answers', markdown, noteCardMarkdown);
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  const handleGenerate = async (overridePrompt?: string) => {
    const isRetry = overridePrompt !== undefined;
    const rawPrompt = isRetry ? overridePrompt : prompt;
    const hasAttachedImages = !isRetry && att.images.length > 0;
    if (!rawPrompt.trim() && !hasAttachedImages) {
      setError('Please enter a description of the scene you want to generate, or attach a picture of it.');
      return;
    }
    if (inFlightRef.current || loading) return;
    if (!hasKey()) return;

    inFlightRef.current = true;
    const { epoch, signal } = beginRequest();
    try {
      const images = isRetry ? [] : att.take();
      const thumbs = await Promise.all(images.map((im) => llmImageThumb(im)));
      if (!isCurrentEpoch(epoch)) return;
      const currentPrompt = rawPrompt.trim() || 'Build the part shown in the picture.';
      if (!isRetry) setPrompt('');
      setMode('generate');
      setLoadingStatus('Generating 3D scene schematic...');

      const userMsg: ChatMessage = {
        id: makeId('user'),
        role: 'user',
        mode: 'generate',
        content: `🪄 Generate Scene: ${currentPrompt}`,
        ...(thumbs.length ? { images: thumbs } : {}),
        timestamp: getTimestamp()
      };
      setMessages(prev => [...prev, userMsg]);

      if (images.length && refineAgainstPicture) {
        await runPictureLoop(currentPrompt, images, thumbs[0], epoch);
        return;
      }

      const systemPromptWithQuestions = `${SYSTEM_INSTRUCTIONS}${getModeHistoryStr('generate')}${getExistingCardContextStr()}\n\nIn addition to the "nodes" JSON block, if there are optional design choices or follow-up options for the user, include a "questions" array JSON block at the bottom with 1-3 questions having 2-4 options each.`;

      const response = await callGemini(systemPromptWithQuestions, currentPrompt, images, signal);
      if (!isCurrentEpoch(epoch)) return;
      if (response) {
        const { markdown, questions, proposedModifications, nodes, noteCardMarkdown } = parseAIResponse(response.text);
        let applied = false;
        let scadFailures: string[] = [];
        let mergedNodes: RawNode[] | null = null;
        if (nodes && Array.isArray(nodes)) {
          const latestNodes = useStore.getState().sceneGraph.nodes;
          const rawMerged = mergeAndNormalizeNodes(nodes.map(nodeFromMcp), latestNodes, true);
          if (rawMerged.length > 0) {
            const { nodes: prepared, opsMap } = prepareDeclarativeNodes(rawMerged);
            const hasScad = hasScadNodes(prepared);
            // Full-scene generate writes a clean sceneGraph so stale castPrep / referenceImages don't leak.
            updateScene({ nodes: prepared }, hasScad);
            scadFailures = await triggerScadAutoCompile(prepared, epoch);
            if (!isCurrentEpoch(epoch)) return;
            await applyDeclarativeOpsIfCurrent(prepared, opsMap, epoch);
            if (!isCurrentEpoch(epoch)) return;
            applied = true;
            mergedNodes = prepared;
          }
        }

        const hasError = !applied || scadFailures.length > 0;
        const assistantMsg: ChatMessage = {
          id: makeId('ast'),
          role: 'assistant',
          mode: 'generate',
          // Only claim success when a scene actually reached the store. The
          // fallback used to assert 'Scene Generated Successfully!' regardless,
          // which is how a request that produced no usable nodes still read as a
          // win.
          content: markdown || (applied
            ? '### ✨ Scene Generated Successfully!\nI have created your 3D physics schematic.'
            : '### ⚠️ Nothing was applied\nThe response did not include a scene graph.'),
          questions,
          proposedModifications,
          userAnswers: {},
          nodes,
          isImplemented: applied,
          hasError,
          errorMsg: !applied
            ? describeApplyFailure(response.truncated)
            : (scadFailures.length > 0 ? describeScadFailure(scadFailures) : undefined),
          ...(hasError ? { retryPrompt: currentPrompt, retryMode: 'generate' as const } : {}),
          timestamp: getTimestamp()
        };
        setMessages(prev => [...prev, assistantMsg]);
        handleNotecardUpdate('generate', currentPrompt, markdown, noteCardMarkdown, mergedNodes || nodes || undefined);
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  /** The copilot needs its model's key before anything leaves the prompt box. */
  const hasKey = (): boolean => {
    const found = keyFor(selectedModel || readStorageString(MODEL_KEY, DEFAULT_MODEL) || DEFAULT_MODEL, geminiApiKey, claudeApiKey);
    if ('missing' in found) { setError(found.missing); return false; }
    return true;
  };

  const runPictureLoop = async (request: string, images: LlmImage[], photoThumb: string, epoch: number) => {
    setError('');
    setLoading(true);
    setLoadingStatus('Building from the picture…');
    try {
      const report = await pictureLoop.run(request, images);
      if (!isCurrentEpoch(epoch)) return;
      const kept = report.rounds.find((r) => r.round === report.bestRound && !r.rolledBack && !r.failed);
      const partThumb = kept?.render ? await llmImageThumb(kept.render, 384) : '';
      if (!isCurrentEpoch(epoch)) return;
      const built = report.bestRound > 0 || !!report.unchecked;
      setMessages(prev => [...prev, {
        id: makeId('ast'),
        role: 'assistant',
        mode: 'generate',
        content: formatLoopReport(report),
        images: [photoThumb, partThumb].filter(Boolean),
        fromPictureLoop: true,
        questions: report.questions,
        userAnswers: {},
        isImplemented: built,
        // A run that kept a part has not failed, whatever stopped it.
        hasError: !built,
        errorMsg: !built ? (report.error || 'Nothing was built.') : undefined,
        timestamp: getTimestamp(),
      }]);
      if (built) {
        handleNotecardUpdate('generate', request, report.builderNotes, report.noteCardMarkdown ?? null, useStore.getState().sceneGraph.nodes as RawNode[]);
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  const handleMutate = async (overridePrompt?: string) => {
    const isRetry = overridePrompt !== undefined;
    const rawPrompt = isRetry ? overridePrompt : prompt;
    const hasAttachedImages = !isRetry && att.images.length > 0;
    if (!rawPrompt.trim() && !hasAttachedImages) {
      setError('Please enter what changes you want to apply to the scene.');
      return;
    }
    if (inFlightRef.current || loading) return;
    if (!hasKey()) return;

    inFlightRef.current = true;
    const { epoch, signal } = beginRequest();
    try {
      const images = isRetry ? [] : att.take();
      const thumbs = await Promise.all(images.map((im) => llmImageThumb(im)));
      if (!isCurrentEpoch(epoch)) return;
      const currentPrompt = rawPrompt.trim() || 'Make the scene match the picture.';
      if (!isRetry) setPrompt('');
      setMode('mutate');
      setLoadingStatus('Mutating active 3D scene...');

      const userMsg: ChatMessage = {
        id: makeId('user'),
        role: 'user',
        mode: 'mutate',
        content: `🛠️ Mutate Scene: ${currentPrompt}`,
        ...(thumbs.length ? { images: thumbs } : {}),
        timestamp: getTimestamp()
      };
      setMessages(prev => [...prev, userMsg]);

      const compactNodes = getSerializedNodesCompact();
      const promptWithContext = `The user wants to modify the active physics scene graph.\n\nActive SceneGraph Nodes:\n${JSON.stringify(compactNodes)}${getModeHistoryStr('mutate')}${getExistingCardContextStr()}\n\nUser Request: ${currentPrompt}\n\nIf there are follow-up clarifying choices, append a "questions" JSON block at the bottom. Return the mutated "nodes" array in \`\`\`json \`\`\` code fences.`;

      const response = await callGemini(SYSTEM_INSTRUCTIONS, promptWithContext, images, signal);
      if (!isCurrentEpoch(epoch)) return;
      if (response) {
        const { markdown, questions, proposedModifications, nodes, noteCardMarkdown } = parseAIResponse(response.text);
        let applied = false;
        let scadFailures: string[] = [];
        let mergedNodes: RawNode[] | null = null;
        if (nodes && Array.isArray(nodes)) {
          const latestNodes = useStore.getState().sceneGraph.nodes;
          const rawMerged = mergeAndNormalizeNodes(nodes.map(nodeFromMcp), latestNodes, false);
          if (rawMerged.length > 0) {
            const { nodes: prepared, opsMap } = prepareDeclarativeNodes(rawMerged);
            const hasScad = hasScadNodes(prepared);
            updateScene({ ...useStore.getState().sceneGraph, nodes: prepared }, hasScad);
            scadFailures = await triggerScadAutoCompile(prepared, epoch);
            if (!isCurrentEpoch(epoch)) return;
            await applyDeclarativeOpsIfCurrent(prepared, opsMap, epoch);
            if (!isCurrentEpoch(epoch)) return;
            applied = true;
            mergedNodes = prepared;
          }
        }

        const hasError = !applied || scadFailures.length > 0;
        const assistantMsg: ChatMessage = {
          id: makeId('ast'),
          role: 'assistant',
          mode: 'mutate',
          content: markdown || (applied
            ? '### 🛠️ Scene Mutated Successfully!\nYour requested modifications have been merged into the active 3D physics schematic.'
            : '### ⚠️ Nothing was applied\nThe response did not include a mutated scene graph.'),
          questions,
          proposedModifications,
          userAnswers: {},
          nodes,
          isImplemented: applied,
          hasError,
          errorMsg: !applied
            ? describeApplyFailure(response.truncated)
            : (scadFailures.length > 0 ? describeScadFailure(scadFailures) : undefined),
          ...(hasError ? { retryPrompt: currentPrompt, retryMode: 'mutate' as const } : {}),
          timestamp: getTimestamp()
        };
        setMessages(prev => [...prev, assistantMsg]);
        handleNotecardUpdate('mutate', currentPrompt, markdown, noteCardMarkdown, mergedNodes || nodes || undefined);
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  const handleImplementMessage = async (msgId: string) => {
    if (inFlightRef.current || loading) return;
    const targetMsg = messages.find(m => m.id === msgId);
    if (!targetMsg) return;
    if (!hasKey()) return;

    inFlightRef.current = true;
    const { epoch, signal } = beginRequest();
    try {
      setError('');
      setLoadingStatus('Generating updated 3D scene from selected proposed modifications...');

      const userAnswersSummary = targetMsg.userAnswers ? Object.entries(targetMsg.userAnswers)
        .map(([qId, ans]) => {
          const q = targetMsg.questions?.find(item => item.id === qId);
          return `- Question: "${q?.question}" -> User Answer: "${ans}"`;
        })
        .filter(line => !line.endsWith('""'))
        .join('\n') : '';

      const selectedModsSummary = targetMsg.proposedModifications
        ? targetMsg.proposedModifications
            .filter(m => m.selected)
            .map(m => `- ${m.text}`)
            .join('\n')
        : '';

      const compactNodes = getSerializedNodesCompact();

      const promptWithContext = `You are an automated 3D scene graph mutator.
Apply the user's selected proposed physical modifications and functional answers directly into the active scene graph.

USER CLARIFICATIONS & FUNCTIONAL INTENT:
${userAnswersSummary || 'None specified.'}

SELECTED PROPOSED MODIFICATIONS TO APPLY:
${selectedModsSummary || 'Implement recommended structural, 3D printability, and parameter modifications.'}

CURRENT SCENEGRAPH DEFINITION:
${JSON.stringify(compactNodes)}${getModeHistoryStr('mutate')}${getExistingCardContextStr()}

CRITICAL INSTRUCTIONS:
1. Provide a brief 1-3 bullet point Markdown summary at the top detailing what was modified or added.
2. MANDATORY: Output ALL top-level scene nodes (preserving all existing objects such as enclosure_box and enclosure_lid) in the "nodes" array inside \`\`\`json \`\`\` code fences at the bottom.
3. For any node with OpenSCAD script, ensure the valid "scad" script string is included.`;

      const response = await callGemini(SYSTEM_INSTRUCTIONS, promptWithContext, undefined, signal);
      if (!isCurrentEpoch(epoch)) return;

      if (response) {
        const { markdown, questions, proposedModifications, nodes, noteCardMarkdown } = parseAIResponse(response.text);
        if (nodes && Array.isArray(nodes) && nodes.length > 0) {
          const latestNodes = useStore.getState().sceneGraph.nodes;
          const rawMerged = mergeAndNormalizeNodes(nodes.map(nodeFromMcp), latestNodes, false);
          if (rawMerged.length > 0) {
            const { nodes: prepared, opsMap } = prepareDeclarativeNodes(rawMerged);
            const hasScad = hasScadNodes(prepared);
            updateScene({ ...useStore.getState().sceneGraph, nodes: prepared }, hasScad);
            const scadFailures = await triggerScadAutoCompile(prepared, epoch);
            if (!isCurrentEpoch(epoch)) return;
            await applyDeclarativeOpsIfCurrent(prepared, opsMap, epoch);
            if (!isCurrentEpoch(epoch)) return;

            setMessages(prev => prev.map(m => m.id === msgId
              ? { ...m, isImplemented: true, hasError: scadFailures.length > 0, errorMsg: scadFailures.length > 0 ? describeScadFailure(scadFailures) : undefined }
              : m));

            const summaryHeader = '### ✨ Selected Improvements Applied Successfully!\n\n';
            const summaryContent = markdown
              ? `${summaryHeader}${markdown}`
              : `${summaryHeader}- Applied physical design modifications, 3D printability updates, and parameter changes to the active scene graph.`;

            const confirmationMsg: ChatMessage = {
              id: makeId('ast_conf'),
              role: 'assistant',
              mode: 'implement',
              content: summaryContent,
              questions,
              proposedModifications,
              nodes: prepared,
              isImplemented: true,
              hasError: scadFailures.length > 0,
              errorMsg: scadFailures.length > 0 ? describeScadFailure(scadFailures) : undefined,
              timestamp: getTimestamp()
            };
            setMessages(prev => [...prev, confirmationMsg]);
            handleNotecardUpdate('mutate', 'Implemented Improvements', markdown, noteCardMarkdown, prepared);
            return;
          }
        }
        setMessages(prev => prev.map(m => m.id === msgId ? { ...m, hasError: true, errorMsg: describeApplyFailure(response.truncated) } : m));
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  const handleSendFollowup = async (overrideInput?: string) => {
    const isRetry = overrideInput !== undefined;
    const rawInput = isRetry ? overrideInput : followupInput;
    const hasAttachedImages = !isRetry && followAtt.images.length > 0;
    if ((!rawInput.trim() && !hasAttachedImages) || inFlightRef.current || loading) return;
    if (!hasKey()) return;

    const activeMode = mode;
    inFlightRef.current = true;
    const { epoch, signal } = beginRequest();
    try {
      // A picture sent from this box in Generate, with checking on, is the same
      // request as one sent from the box above.
      if (activeMode === 'generate' && hasAttachedImages && refineAgainstPicture) {
        const loopImages = followAtt.take();
        const thumbs = await Promise.all(loopImages.map((im) => llmImageThumb(im)));
        if (!isCurrentEpoch(epoch)) return;
        const request = rawInput.trim() || 'Build the part shown in the picture.';
        setFollowupInput('');
        setMessages(prev => [...prev, { id: makeId('user'), role: 'user', mode: 'generate', content: `🪄 Generate Scene: ${request}`, images: thumbs, timestamp: getTimestamp() }]);
        await runPictureLoop(request, loopImages, thumbs[0], epoch);
        return;
      }
      const images = isRetry ? [] : followAtt.take();
      const thumbs = await Promise.all(images.map((im) => llmImageThumb(im)));
      if (!isCurrentEpoch(epoch)) return;
      const currentInput = rawInput.trim() || 'Here is a picture.';
      if (!isRetry) setFollowupInput('');
      setLoadingStatus('Processing follow-up request...');

      const userMsg: ChatMessage = {
        id: makeId('user'),
        role: 'user',
        mode: activeMode,
        content: currentInput,
        ...(thumbs.length ? { images: thumbs } : {}),
        timestamp: getTimestamp()
      };
      setMessages(prev => [...prev, userMsg]);

      const compactNodes = getSerializedNodesCompact();
      const promptWithContext = `The user is having an open-ended copilot conversation to modify or analyze the active 3D scene graph.

ACTIVE SCENEGRAPH NODES:
${JSON.stringify(compactNodes)}${getModeHistoryStr(activeMode)}${getExistingCardContextStr()}

USER FOLLOWUP REQUEST:
${currentInput}

If modifying the 3D scene graph, include the updated "nodes" array in \`\`\`json \`\`\` code fences. If proposing optional questions/choices, include a "questions" JSON block at the bottom.`;

      const response = await callGemini(SYSTEM_INSTRUCTIONS, promptWithContext, images, signal);
      if (!isCurrentEpoch(epoch)) return;

      if (response) {
        const { markdown, questions, proposedModifications, nodes, noteCardMarkdown } = parseAIResponse(response.text);
        let applied = false;
        let scadFailures: string[] = [];
        let mergedNodes: RawNode[] | null = null;
        if (nodes && Array.isArray(nodes)) {
          const latestNodes = useStore.getState().sceneGraph.nodes;
          const rawMerged = mergeAndNormalizeNodes(nodes.map(nodeFromMcp), latestNodes, false);
          if (rawMerged.length > 0) {
            const { nodes: prepared, opsMap } = prepareDeclarativeNodes(rawMerged);
            const hasScad = hasScadNodes(prepared);
            updateScene({ ...useStore.getState().sceneGraph, nodes: prepared }, hasScad);
            scadFailures = await triggerScadAutoCompile(prepared, epoch);
            if (!isCurrentEpoch(epoch)) return;
            await applyDeclarativeOpsIfCurrent(prepared, opsMap, epoch);
            if (!isCurrentEpoch(epoch)) return;
            applied = true;
            mergedNodes = prepared;
          }
        }

        const hasError = (!applied && (activeMode === 'generate' || activeMode === 'mutate')) || scadFailures.length > 0;
        const assistantMsg: ChatMessage = {
          id: makeId('ast'),
          role: 'assistant',
          mode: activeMode,
          content: markdown || (applied
            ? '### 🛠️ Scene Updated\nYour requested modifications have been applied to the active physics schematic.'
            : '### ⚠️ Nothing was applied\nThe response did not include an updated scene graph.'),
          questions,
          proposedModifications,
          userAnswers: {},
          nodes,
          isImplemented: applied,
          // A follow-up is often just conversation ("why is it wobbling?"), so an
          // absent scene graph is only an error when the model was asked to change
          // something - i.e. when this turn is running in generate/mutate mode.
          hasError,
          errorMsg: !applied
            ? describeApplyFailure(response.truncated)
            : (scadFailures.length > 0 ? describeScadFailure(scadFailures) : undefined),
          ...(hasError ? { retryPrompt: currentInput, retryMode: 'followup' as const } : {}),
          timestamp: getTimestamp()
        };
        setMessages(prev => [...prev, assistantMsg]);
        handleNotecardUpdate(activeMode || 'explain', currentInput, markdown, noteCardMarkdown, mergedNodes || undefined);
      }
    } finally {
      if (isCurrentEpoch(epoch)) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  };

  const handleRetryMessage = (msgId: string) => {
    const targetMsg = messages.find(m => m.id === msgId);
    if (!targetMsg) return;
    if (targetMsg.retryMode === 'generate' && targetMsg.retryPrompt) {
      void handleGenerate(targetMsg.retryPrompt);
    } else if (targetMsg.retryMode === 'mutate' && targetMsg.retryPrompt) {
      void handleMutate(targetMsg.retryPrompt);
    } else if (targetMsg.retryMode === 'followup' && targetMsg.retryPrompt) {
      void handleSendFollowup(targetMsg.retryPrompt);
    } else {
      void handleImplementMessage(msgId);
    }
  };

  const parseBoldAndCode = (str: string) => {
    const regex = /(\*\*.*?\*\*|`.*?`)/g;
    const tokens = str.split(regex);
    return tokens.map((token, i) => {
      if (token.startsWith('**') && token.endsWith('**')) {
        return <strong key={i} className="font-extrabold text-slate-800 dark:text-slate-100">{token.slice(2, -2)}</strong>;
      }
      if (token.startsWith('`') && token.endsWith('`')) {
        return <code key={i} className="bg-slate-100 dark:bg-slate-800 px-1 py-0.5 rounded font-mono text-[10px] text-blue-600 dark:text-blue-400 font-bold">{token.slice(1, -1)}</code>;
      }
      return token;
    });
  };

  const renderMarkdown = (text: string) => {
    if (!text) return null;
    const cleanedText = cleanLaTeXMath(text);
    const lines = cleanedText.split('\n');
    return lines.map((line, idx) => {
      if (line.startsWith('# ')) {
        return <h1 key={idx} className="text-sm font-extrabold text-slate-800 dark:text-slate-100 border-b border-slate-150 dark:border-slate-800 pb-1 mt-3 mb-2 tracking-tight">{line.substring(2)}</h1>;
      }
      if (line.startsWith('## ')) {
        return <h2 key={idx} className="text-xs font-bold text-slate-800 dark:text-slate-200 mt-3 mb-1 tracking-tight">{line.substring(3)}</h2>;
      }
      if (line.startsWith('### ')) {
        return <h3 key={idx} className="text-xs font-semibold text-slate-700 dark:text-slate-300 mt-2 mb-1">{line.substring(4)}</h3>;
      }
      if (line.startsWith('* ') || line.startsWith('- ')) {
        return <li key={idx} className="ml-4 list-disc text-slate-600 dark:text-slate-300 my-0.5 leading-relaxed">{parseBoldAndCode(line.substring(2))}</li>;
      }
      if (!line.trim()) {
        return <div key={idx} className="h-1.5" />;
      }
      return <p key={idx} className="my-1.5 text-slate-600 dark:text-slate-300 leading-relaxed font-sans">{parseBoldAndCode(line)}</p>;
    });
  };

  return (
    /* `max-lg:z-[110]`: below `lg` this is an overlay like the properties
       drawer, and the two share the right-hand edge — whichever was asked for
       last has to be the one on top, not whichever happens to render later. */
    <aside className="w-full sm:w-96 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-l border-slate-200 dark:border-slate-800 flex flex-col h-full shrink-0 shadow-2xl z-40 max-lg:z-[110] absolute right-0 inset-y-0 sm:relative animate-in slide-in-from-right-8 duration-300">
      {/* Header */}
      <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/80 dark:bg-slate-950/20 shrink-0">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-lg bg-blue-100 dark:bg-blue-950/50 flex items-center justify-center text-blue-600 dark:text-blue-400 shadow-sm animate-pulse">
            <Brain className="w-4.5 h-4.5" />
          </div>
          <div className="flex flex-col">
            <h2 className="font-extrabold text-slate-800 dark:text-slate-100 text-sm">AI Copilot Expert</h2>
            <div className="flex items-center gap-1 mt-0.5">
              <select
                value={selectedModel}
                onChange={(e) => saveSelectedModel(e.target.value)}
                className="text-[10px] font-semibold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 rounded px-1.5 py-0.5 focus:outline-none cursor-pointer"
                title="Select Copilot Model"
              >
                <optgroup label="Google Gemini">
                  {availableModels.length > 0 ? (
                    availableModels.map(m => (
                      <option key={m.id} value={m.id}>{m.name}</option>
                    ))
                  ) : (
                    <>
                      <option value="gemini-3.6-flash">Gemini 3.6 Flash</option>
                      <option value="gemini-3.5-flash">Gemini 3.5 Flash</option>
                      <option value="gemini-2.5-flash">Gemini 2.5 Flash</option>
                    </>
                  )}
                </optgroup>
                <optgroup label="Anthropic Claude">
                  {availableClaudeModels.length > 0 ? (
                    availableClaudeModels.map(m => (
                      <option key={m.id} value={m.id}>{m.name}</option>
                    ))
                  ) : (
                    <>
                      <option value="claude-opus-5">Claude Opus 5</option>
                      <option value="claude-sonnet-5">Claude Sonnet 5</option>
                      <option value="claude-fable-5">Claude Fable 5</option>
                      <option value="claude-3-7-sonnet-20250219">Claude 3.7 Sonnet</option>
                      <option value="claude-3-5-sonnet-20241022">Claude 3.5 Sonnet</option>
                    </>
                  )}
                </optgroup>
              </select>
            </div>
          </div>
        </div>
        <button aria-label="Close" title="Close" onClick={onClose} className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-md transition-colors cursor-pointer"><X className="w-5 h-5" /></button>
      </div>

      {/* Main Panel Content */}
      <div className="flex-1 flex flex-col overflow-hidden p-4 gap-4">
        
        {/* Navigation Modes */}
        <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 dark:bg-slate-955/40 rounded-xl select-none shrink-0">
          <button
            onClick={() => setMode('explain')}
            className={`py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${mode === 'explain' ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-sm' : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'}`}
          >
            🔍 Explain
          </button>
          <button
            onClick={() => setMode('generate')}
            className={`py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${mode === 'generate' ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-sm' : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'}`}
          >
            🪄 Generate
          </button>
          <button
            onClick={() => setMode('mutate')}
            className={`py-1.5 text-xs font-bold rounded-lg transition-all cursor-pointer ${mode === 'mutate' ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-sm' : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'}`}
          >
            🛠️ Mutate
          </button>
        </div>

        <div className="flex items-center justify-between px-1 select-none">
          <span className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider">{mode} Panel</span>
          <button
            onClick={() => handleClearModeHistory(mode)}
            className="text-[10px] text-slate-400 hover:text-red-500 dark:text-slate-500 dark:hover:text-red-400 flex items-center gap-1 font-semibold transition-colors cursor-pointer"
            title={`Clear ${mode} chat history`}
          >
            <Trash2 className="w-3 h-3" /> Clear {mode} history
          </button>
        </div>

        {/* Action Controls */}
        {mode !== 'explain' ? (
          <div className="flex flex-col gap-2 shrink-0">
            <textarea
              placeholder={mode === 'generate' ? "Describe the scene or part you want, or paste a photo or a sketch with its dimensions. e.g. A stack of 3 cubes falling on top of each other, or a wall bracket like the one in this picture..." : "Describe the modifications you want to apply. e.g. Add a sphere body with free joint at position [0, 0, 4], or increase joint damping..."}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onPaste={att.onPaste}
              {...att.dropProps}
              // Ctrl/Cmd+Enter sends, as it does in most prompt boxes; a plain
              // Enter stays a new line, since a scene description runs long.
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || loading) return;
                e.preventDefault();
                if (mode === 'generate') handleGenerate();
                else handleMutate();
              }}
              title="Ctrl+Enter to send. Paste or drop a picture to send it too."
              className="w-full px-3 py-2 border border-slate-200 dark:border-slate-800 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-xs shadow-inner bg-white dark:bg-slate-955 text-slate-800 dark:text-slate-200 min-h-[75px] leading-normal placeholder-slate-400 dark:placeholder-slate-500"
            />
            <CopilotAttachmentTray att={att} disabled={loading} />
            {mode === 'generate' && att.images.length > 0 && (
              <label className="flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400 select-none cursor-pointer"
                title={`Build, look at the part from the photo's direction, have a second model list what differs, fix it, and keep only rounds that match better. Up to ${DEFAULT_LOOP_ROUNDS} rounds, a few requests each.`}>
                <input type="checkbox" checked={refineAgainstPicture} onChange={(e) => setRefineAgainstPicture(e.target.checked)} className="accent-blue-600" />
                Check against the picture and refine (up to {DEFAULT_LOOP_ROUNDS} rounds)
              </label>
            )}
            <button
              onClick={() => (mode === 'generate' ? handleGenerate() : handleMutate())}
              disabled={loading}
              className="py-2.5 px-4 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-md flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />}
              {mode === 'generate' ? 'Generate Scene' : 'Mutate Scene'}
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-2 shrink-0 select-none">
            <button
              onClick={handlePhysicsDiagnostics}
              disabled={loading}
              className="py-2.5 px-4 bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white rounded-xl text-xs font-bold shadow-md flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
            >
              <Activity className="w-3.5 h-3.5" />
              Physics Diagnostics
            </button>
            <button
              onClick={handle3DPrintDiagnostics}
              disabled={loading}
              className="py-2.5 px-4 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white rounded-xl text-xs font-bold shadow-md flex items-center justify-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
            >
              <Printer className="w-3.5 h-3.5" />
              3D Printing Diagnostics
            </button>
          </div>
        )}

        {/* API key & Model drawer */}
        {(showKeyDrawer || (!geminiApiKey && !claudeApiKey)) && (
          <div className="bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/60 p-3.5 rounded-xl shrink-0 flex flex-col gap-2.5 shadow-inner">
            <div className="flex gap-2 items-start">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div className="flex flex-col">
                <span className="text-xs font-bold text-amber-800 dark:text-amber-300 leading-normal">API Key Required</span>
                <p className="text-[10px] text-amber-600 dark:text-amber-400 leading-normal">Configure your Gemini or Claude API key below:</p>
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold text-amber-900 dark:text-amber-300">🔑 Gemini API Key:</label>
                <input
                  type="password"
                  placeholder="Paste AIzaSy... key here"
                  value={draftGeminiKey}
                  onChange={(e) => setDraftGeminiKey(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs border border-amber-200 dark:border-amber-900/40 rounded-lg shadow-sm focus:outline-none focus:ring-1 focus:ring-amber-500 font-mono bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-bold text-amber-900 dark:text-amber-300">🔑 Claude API Key:</label>
                <input
                  type="password"
                  placeholder="Paste sk-ant-... key here"
                  value={draftClaudeKey}
                  onChange={(e) => setDraftClaudeKey(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs border border-amber-200 dark:border-amber-900/40 rounded-lg shadow-sm focus:outline-none focus:ring-1 focus:ring-amber-500 font-mono bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200"
                />
              </div>
              <div className="flex items-center justify-between gap-2 mt-1">
                <label className="text-[10px] font-bold text-amber-800 dark:text-amber-300">Model:</label>
                <select
                  value={selectedModel}
                  onChange={(e) => saveSelectedModel(e.target.value)}
                  className="flex-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-900/40 rounded-lg px-2 py-1 focus:outline-none cursor-pointer"
                >
                  <optgroup label="Google Gemini">
                    {availableModels.length > 0 ? (
                      availableModels.map(m => (
                        <option key={m.id} value={m.id}>{m.name}</option>
                      ))
                    ) : (
                      <>
                        <option value="gemini-3.6-flash">Gemini 3.6 Flash</option>
                        <option value="gemini-3.5-flash">Gemini 3.5 Flash</option>
                        <option value="gemini-2.5-flash">Gemini 2.5 Flash</option>
                      </>
                    )}
                  </optgroup>
                  <optgroup label="Anthropic Claude">
                    {availableClaudeModels.length > 0 ? (
                      availableClaudeModels.map(m => (
                        <option key={m.id} value={m.id}>{m.name}</option>
                      ))
                    ) : (
                      <>
                        <option value="claude-opus-5">Claude Opus 5</option>
                        <option value="claude-sonnet-5">Claude Sonnet 5</option>
                        <option value="claude-fable-5">Claude Fable 5</option>
                        <option value="claude-3-7-sonnet-20250219">Claude 3.7 Sonnet</option>
                        <option value="claude-3-5-sonnet-20241022">Claude 3.5 Sonnet</option>
                      </>
                    )}
                  </optgroup>
                </select>
              </div>
              <button
                type="button"
                onClick={commitKeyDrawer}
                disabled={!draftGeminiKey.trim() && !draftClaudeKey.trim()}
                className="mt-1 py-1.5 px-3 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-sm transition-colors cursor-pointer"
              >
                Save Keys
              </button>
            </div>
          </div>
        )}

        {/* Error Block */}
        {error && (
          <div className="bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/60 p-3 rounded-xl shrink-0 flex items-start gap-2 shadow-inner">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span className="text-[10px] text-red-700 dark:text-red-400 font-semibold leading-normal break-all">{error}</span>
          </div>
        )}

        {/* Chat Stream Timeline */}
        <div ref={responseContainerRef} className="flex-1 border border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 p-3 rounded-xl overflow-y-auto leading-relaxed text-xs text-slate-700 dark:text-slate-300 shadow-inner flex flex-col gap-4 min-h-[150px]">
          {modeMessages.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full gap-2 text-slate-400 dark:text-slate-500 select-none py-8 text-center">
              <HelpCircle className="w-8 h-8 text-slate-400 dark:text-slate-700" />
              <p className="text-[11px] leading-normal px-4">
                {(geminiApiKey || claudeApiKey)
                  ? `No history in ${mode} mode. Ask a question or submit a request to start.`
                  : 'Configure your Gemini or Claude API key below to get started.'}
              </p>
            </div>
          ) : (
            modeMessages.map((msg) => (
              <div key={msg.id} className="flex flex-col gap-2">
                {msg.role === 'user' ? (
                  <div className="self-end bg-blue-600 text-white px-3 py-2 rounded-2xl rounded-tr-xs text-xs font-semibold max-w-[85%] shadow-sm">
                    {msg.images && msg.images.length > 0 && (
                      <div className="flex gap-1 mb-1.5 flex-wrap">
                        {msg.images.map((src, i) => <img key={i} src={src} alt={`Sent picture ${i + 1}`} className="w-16 h-16 object-cover rounded-md" />)}
                      </div>
                    )}
                    {msg.content}
                  </div>
                ) : (
                  <div className="bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 p-3 rounded-2xl rounded-tl-xs shadow-sm flex flex-col gap-3">
                    {msg.images && msg.images.length > 0 && (
                      <div className="grid grid-cols-2 gap-1.5">
                        {msg.images.map((src, i) => (
                          <figure key={i} className="flex flex-col gap-0.5">
                            <img src={src} alt={i === 0 ? 'The photo' : 'The part'} className="w-full rounded-md border border-slate-200 dark:border-slate-700" />
                            <figcaption className="text-[10px] text-slate-400 text-center">{i === 0 ? 'Photo' : 'Part, same view'}</figcaption>
                          </figure>
                        ))}
                      </div>
                    )}
                    <div className="prose prose-slate dark:prose-invert max-w-none text-xs font-normal">
                      {renderMarkdown(msg.content)}
                    </div>

                    {/* Phase 1: Clarifying Questions (Rendered FIRST, before proposed modifications) */}
                    {msg.questions && msg.questions.length > 0 && !msg.userAnswersSubmitted && (
                      <div className="mt-2 pt-3 border-t border-slate-150 dark:border-slate-800 flex flex-col gap-3">
                        <div className="bg-slate-100/80 dark:bg-slate-955/80 p-3 rounded-xl border border-slate-200/80 dark:border-slate-800 flex flex-col gap-3">
                          <span className="font-bold text-xs text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                            <HelpCircle className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                            Clarifying Questions
                          </span>
                          <div className="flex flex-col gap-3 select-none">
                            {msg.questions.map((q) => {
                              const currentAnswer = msg.userAnswers?.[q.id] || '';
                              const hasOptions = Array.isArray(q.options) && q.options.length > 0;
                              return (
                                <div key={q.id} className="flex flex-col gap-2 bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-200/80 dark:border-slate-800 shadow-xs">
                                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 leading-snug">
                                    {q.question}
                                  </span>
                                  {hasOptions ? (
                                    <div className="flex flex-col gap-1.5 mt-1">
                                      {q.options!.map((opt) => {
                                        const isSelected = currentAnswer === opt;
                                        return (
                                          <button
                                            key={opt}
                                            onClick={() => {
                                              setMessages(prev => prev.map(m => m.id === msg.id ? {
                                                ...m,
                                                userAnswers: { ...m.userAnswers, [q.id]: opt }
                                              } : m));
                                            }}
                                            className={`w-full p-2 text-xs font-medium rounded-lg transition-all cursor-pointer text-left flex items-center justify-between gap-2 leading-snug whitespace-normal break-words ${
                                              isSelected
                                                ? 'bg-blue-600 text-white font-bold shadow-sm border border-blue-500'
                                                : 'bg-slate-50 dark:bg-slate-955 text-slate-700 dark:text-slate-300 border border-slate-200/80 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800/80'
                                            }`}
                                          >
                                            <span className="flex-1">{opt}</span>
                                            {isSelected ? (
                                              <span className="w-4 h-4 rounded-full bg-white/20 text-white flex items-center justify-center text-[10px] shrink-0 font-bold">✓</span>
                                            ) : (
                                              <span className="w-4 h-4 rounded-full border border-slate-300 dark:border-slate-700 shrink-0" />
                                            )}
                                          </button>
                                        );
                                      })}
                                      <input
                                        type="text"
                                        placeholder="Or enter custom freeform answer..."
                                        value={!q.options!.includes(currentAnswer) ? currentAnswer : ''}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setMessages(prev => prev.map(m => m.id === msg.id ? {
                                            ...m,
                                            userAnswers: { ...m.userAnswers, [q.id]: val }
                                          } : m));
                                        }}
                                        className="w-full mt-1 px-2.5 py-1.5 text-xs border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-50 dark:bg-slate-955 text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                      />
                                    </div>
                                  ) : (
                                    <textarea
                                      placeholder="Type your freeform answer here..."
                                      value={currentAnswer}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setMessages(prev => prev.map(m => m.id === msg.id ? {
                                          ...m,
                                          userAnswers: { ...m.userAnswers, [q.id]: val }
                                        } : m));
                                      }}
                                      className="w-full mt-1 px-2.5 py-2 text-xs border border-slate-200 dark:border-slate-800 rounded-lg bg-slate-50 dark:bg-slate-955 text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-blue-500 min-h-[60px] leading-normal"
                                    />
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        {/* Phase 1 Action Button: Submit Answers to get proposed modifications */}
                        <button
                          onClick={() => handleSendQuestionAnswers(msg.id)}
                          disabled={loading}
                          className="w-full py-2.5 px-4 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-xl text-xs font-extrabold shadow-md flex items-center justify-center gap-2 transition-all cursor-pointer transform active:scale-[0.99] disabled:opacity-50"
                        >
                          <Send className="w-4 h-4" />
                          Submit Answers & Get Proposed Improvements
                        </button>
                      </div>
                    )}

                    {/* Phase 2: Proposed Modifications Checklist (Rendered SECOND, only after questions are submitted or if no questions exist) */}
                    {msg.proposedModifications && msg.proposedModifications.length > 0 && !msg.isImplemented && (msg.userAnswersSubmitted || !msg.questions || msg.questions.length === 0) && (
                      <div className="mt-2 pt-3 border-t border-slate-150 dark:border-slate-800 flex flex-col gap-2.5">
                        <div className="bg-slate-100/80 dark:bg-slate-955/80 p-3 rounded-xl border border-slate-200/80 dark:border-slate-800 flex flex-col gap-2.5">
                          <div className="flex items-center justify-between">
                            <span className="font-bold text-xs text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                              <Wand2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                              Proposed Modifications
                            </span>
                            <span className="text-[10px] text-slate-500 font-medium">Select items to apply</span>
                          </div>
                          <div className="flex flex-col gap-2 select-none">
                            {msg.proposedModifications.map((mod) => (
                              <label
                                key={mod.id}
                                className={`flex items-start gap-2.5 p-2.5 rounded-lg border text-xs cursor-pointer transition-all ${
                                  mod.selected
                                    ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800/60 text-slate-800 dark:text-slate-100 font-medium shadow-xs'
                                    : 'bg-white dark:bg-slate-900 border-slate-200/80 dark:border-slate-800 text-slate-500 dark:text-slate-400 opacity-60'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={mod.selected}
                                  onChange={() => {
                                    setMessages(prev => prev.map(m => m.id === msg.id ? {
                                      ...m,
                                      proposedModifications: m.proposedModifications?.map(item => item.id === mod.id ? { ...item, selected: !item.selected } : item)
                                    } : m));
                                  }}
                                  className="mt-0.5 w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500 border-slate-300 dark:border-slate-700 cursor-pointer shrink-0"
                                />
                                <span className="flex-1 leading-snug">{mod.text}</span>
                              </label>
                            ))}
                          </div>
                        </div>

                        {/* Phase 3 Action Button: Apply Selected Improvements */}
                        <button
                          onClick={() => handleImplementMessage(msg.id)}
                          disabled={loading}
                          className="w-full mt-2 py-2.5 px-4 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white rounded-xl text-xs font-extrabold shadow-md flex items-center justify-center gap-2 transition-all cursor-pointer transform active:scale-[0.99] disabled:opacity-50"
                        >
                          <Wand2 className="w-4 h-4" />
                          Apply Selected Improvements
                        </button>
                      </div>
                    )}

                    {/* Implemented Badge */}
                    {msg.isImplemented && (
                      <div className="mt-1 flex items-center gap-1.5 text-[11px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 p-2 rounded-lg border border-emerald-200/60 dark:border-emerald-900/40 shrink-0">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Implemented into active 3D viewport</span>
                      </div>
                    )}

                    {/* Error Retry Card */}
                    {msg.hasError && msg.fromPictureLoop && (
                      <div className="mt-2 p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-xl flex items-center gap-1.5 text-xs font-semibold text-red-700 dark:text-red-300">
                        <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                        <span>{msg.errorMsg} Attach the picture again to retry.</span>
                      </div>
                    )}
                    {msg.hasError && !msg.fromPictureLoop && (
                      <div className="mt-2 p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 rounded-xl flex items-center justify-between gap-2 text-red-700 dark:text-red-300">
                        <div className="flex items-center gap-1.5 text-xs font-semibold">
                          <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                          <span>{msg.errorMsg || 'Failed to parse updated 3D scene nodes.'}</span>
                        </div>
                        <button
                          onClick={() => handleRetryMessage(msg.id)}
                          disabled={loading}
                          className="py-1.5 px-3 bg-red-600 hover:bg-red-700 active:bg-red-800 text-white text-xs font-bold rounded-lg transition-all cursor-pointer flex items-center gap-1 shrink-0 shadow-sm"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          Try Again
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))
          )}

          {/* Loading Indicator */}
          {loading && (
            <div className="flex items-center gap-2.5 p-3 bg-blue-50/80 dark:bg-slate-900/80 rounded-xl border border-blue-100 dark:border-slate-800 text-blue-600 dark:text-blue-400 select-none">
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              <span className="text-xs font-semibold flex-1">
                {pictureLoop.progress
                  ? `Round ${pictureLoop.progress.round} of ${pictureLoop.progress.maxRounds}: ${pictureLoop.progress.stage}${
                      pictureLoop.progress.rounds.length
                        ? ` · best ${Math.round(Math.max(...pictureLoop.progress.rounds.filter((r) => !r.rolledBack).map((r) => r.score), 0) * 100)}%`
                        : ''}`
                  : loadingStatus}
              </span>
              <button
                type="button"
                onClick={cancelActiveRequest}
                className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-white dark:bg-slate-800 border border-blue-200 dark:border-slate-700 hover:bg-red-50 hover:text-red-600 cursor-pointer"
              >
                {pictureLoop.progress ? 'Stop' : 'Cancel'}
              </button>
            </div>
          )}

          {/* Open-ended Persistent Conversation Input Box */}
          <div className="mt-2 pt-3 border-t border-slate-200 dark:border-slate-800 flex flex-col gap-2 shrink-0">
            <div className="flex items-center gap-2">
              <textarea
                placeholder="Type an open-ended follow-up request or scene edit..."
                value={followupInput}
                onChange={(e) => setFollowupInput(e.target.value)}
                onPaste={followAtt.onPaste}
                {...followAtt.dropProps}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendFollowup();
                  }
                }}
                className="flex-1 px-3 py-2 border border-slate-200 dark:border-slate-800 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white dark:bg-slate-955 text-slate-800 dark:text-slate-200 resize-none min-h-[44px] placeholder-slate-400 dark:placeholder-slate-500"
              />
              <button
                onClick={() => void handleSendFollowup()}
                disabled={loading || (!followupInput.trim() && !followAtt.images.length)}
                className="p-2.5 bg-blue-600 hover:bg-blue-700 active:bg-blue-800 disabled:opacity-50 text-white rounded-xl transition-all cursor-pointer flex items-center justify-center shrink-0 shadow-sm"
                title="Send Request"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
            <CopilotAttachmentTray att={followAtt} disabled={loading} />
            {mode === 'generate' && followAtt.images.length > 0 && (
              <label className="flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400 select-none cursor-pointer"
                title={`Build, look at the part from the photo's direction, have a second model list what differs, fix it, and keep only rounds that match better. Up to ${DEFAULT_LOOP_ROUNDS} rounds, a few requests each.`}>
                <input type="checkbox" checked={refineAgainstPicture} onChange={(e) => setRefineAgainstPicture(e.target.checked)} className="accent-blue-600" />
                Check against the picture and refine (up to {DEFAULT_LOOP_ROUNDS} rounds)
              </label>
            )}
            {mode === 'explain' && followAtt.images.length > 0 && (
              <button type="button" onClick={() => setMode('generate')}
                className="self-start text-[10px] font-semibold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer">
                To build the part in the picture, switch to Generate
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
