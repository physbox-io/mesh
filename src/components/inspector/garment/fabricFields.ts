import type { ClothMaterial } from '../../../types/cloth';
import { FABRIC_LIMITS } from '../../../utils/cloth/clothFabrics';

type NumberKey = keyof typeof FABRIC_LIMITS;

/**
 * A fabric's numbers as the fabric editor shows them, each a materialOverrides
 * field (as MCP writes it) in the units fabric is talked about in: weight in
 * g/m², thickness in mm, stretch and ease in %. `scale` takes the stored value
 * to the shown one.
 */
export const FABRIC_FIELDS: { key: NumberKey; label: string; unit: string; scale: number; decimals: number; tip: string }[] = [
  { key: 'arealDensity', label: 'Weight', unit: 'g/m²', scale: 1000, decimals: 0, tip: 'Areal density: what a square metre of it weighs' },
  { key: 'thickness', label: 'Thickness', unit: 'mm', scale: 1000, decimals: 2, tip: 'How thick it is; with the modulus, sets how hard it is to stretch and bend' },
  { key: 'young', label: 'Stretch modulus', unit: 'MPa', scale: 1e-6, decimals: 2, tip: "Young's modulus: times the thickness, how hard it is to stretch (N/m)" },
  { key: 'weftScale', label: 'Weft stiffness', unit: '×', scale: 1, decimals: 2, tip: 'Cross-grain (weft) stretch stiffness relative to warp (1 = isotropic, <1 = stretchier across)' },
  { key: 'biasScale', label: 'Bias stiffness', unit: '×', scale: 1, decimals: 2, tip: '45° bias stretch stiffness relative to warp (1 = isotropic, <1 = gives on the bias)' },
  { key: 'bendFactor', label: 'Bend factor', unit: '×', scale: 1, decimals: 3, tip: 'Bending stiffness over a solid sheet of the same modulus and thickness: yarns slide when cloth bends, so well under 1' },
  { key: 'poisson', label: 'Poisson ratio', unit: '', scale: 1, decimals: 2, tip: 'How much it narrows across as it is stretched along' },
  { key: 'give', label: 'Give', unit: '%', scale: 100, decimals: 1, tip: 'How far it stretches to take a shape it was not cut to: a knit goes over a bust or an elbow as it is; under 6% the garment is darted there' },
  { key: 'easeIn', label: 'Ease-in', unit: '%', scale: 100, decimals: 1, tip: "How much longer than its seam an edge of it can be eased in (a sleeve's cap); what it cannot, a dart takes up" },
  { key: 'friction', label: 'Friction', unit: '', scale: 1, decimals: 2, tip: 'Against itself, other cloth and bodies: silks low, napped cloth high' },
  { key: 'windCd', label: 'Air drag', unit: '', scale: 1, decimals: 2, tip: 'Drag coefficient square on to the wind: about 1.2 closed, less for a sheer or a net' },
  { key: 'damping', label: 'Damping', unit: '%', scale: 100, decimals: 0, tip: 'How quickly it stops swinging' },
];

/** A number as the field shows it. */
export const shownValue = (m: ClothMaterial, key: NumberKey) =>
  key === 'biasScale' ? (m.biasScale ?? 0.5 * (1 + (m.weftScale ?? 1))) : (m[key] ?? 1);
