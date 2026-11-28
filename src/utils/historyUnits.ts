/**
 * A recorded frame (physics_get_history, physics_get_telemetry,
 * physics_run_headless's trajectory) as MCP gives it: positions and contact
 * distances in millimetres, as every length over MCP. Speeds, forces and
 * angles stay SI. A joint's position is a length only on a slide, and in the
 * first three entries of a free joint's.
 */
import type { BodyHistory, ContactHistory, HistoryFrame, JointHistory } from '../workers/physicsWorkerProtocol';
import { convertByTable, metresToMm, type UnitTable } from './unitTable';

const BODY: UnitTable<BodyHistory> = { pos: 'len', vel: 'velocity', angvel: 'velocity', xfrc_applied: 'newtons', quat: 'dir' };
const CONTACT: UnitTable<ContactHistory> = { geom1: 'text', geom2: 'text', dist: 'len', body1: 'refs', body2: 'refs' };

function jointToMcp(j: JointHistory, type: string | undefined): JointHistory {
  if (type === 'slide' && typeof j.pos === 'number') return { ...j, pos: metresToMm(j.pos) };
  if (type === 'free' && Array.isArray(j.pos)) return { ...j, pos: j.pos.map((v, i) => (i < 3 ? metresToMm(v) : v)) };
  return j;
}

export function frameToMcp<F extends Partial<HistoryFrame>>(frame: F, jointTypes: Record<string, string> = {}): F {
  if (!frame || typeof frame !== 'object') return frame;
  const out = { ...frame };
  if (frame.bodies) out.bodies = Object.fromEntries(Object.entries(frame.bodies).map(([k, b]) => [k, convertByTable(b, BODY, metresToMm)]));
  if (frame.joints) out.joints = Object.fromEntries(Object.entries(frame.joints).map(([k, j]) => [k, jointToMcp(j, jointTypes[k])]));
  if (frame.contacts) out.contacts = frame.contacts.map((c) => convertByTable(c, CONTACT, metresToMm));
  return out;
}
