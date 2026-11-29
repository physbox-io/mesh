import { useStore } from '../../../store/useStore';
import { fabricOptions } from '../../../utils/cloth/clothFabrics';

/**
 * A fabric picker: the scene's own fabrics (SceneGraph.fabrics) first, then
 * the built-in ones in their families. `inherit` adds an empty first choice
 * under that label (a piece taking its garment's fabric).
 */
export function FabricSelect({ value, onChange, className, title, inherit }: {
  value: string;
  onChange: (name: string) => void;
  className?: string;
  title?: string;
  inherit?: string;
}) {
  const fabrics = useStore((s) => s.sceneGraph.fabrics);
  const groups = fabricOptions(fabrics);
  const known = groups.some((g) => g.options.some((o) => o.id === value));
  return (
    <select className={className} value={value} title={title} onChange={(e) => onChange(e.target.value)}>
      {inherit !== undefined && <option value="">{inherit}</option>}
      {/* A name the scene no longer defines: shown as it is, so the picker does not lie about it. */}
      {!known && value && <option value={value}>{value} (not defined)</option>}
      {groups.map((g) => (
        <optgroup key={g.group} label={g.group}>
          {g.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </optgroup>
      ))}
    </select>
  );
}
