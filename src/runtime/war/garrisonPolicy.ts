import type { WarTask } from "./store";

export function hasGarrison(task: WarTask): boolean {
  const state = Memory.runtime?.warGarrisons?.[task.targetRoom];
  return !!state && state.warSourceRoom === task.sourceRoom &&
    (state.reliefCreatedAt ?? state.warCreatedAt) === task.createdAt && task.reason === "manual";
}

export function isGarrisonBlocker(s: Structure): boolean {
  return s.structureType !== STRUCTURE_CONTROLLER && s.structureType !== STRUCTURE_RAMPART &&
    s.structureType !== STRUCTURE_WALL;
}

export function isArmed(c: Creep): boolean {
  return !!(c.getActiveBodyparts(ATTACK) || c.getActiveBodyparts(RANGED_ATTACK) || c.getActiveBodyparts(HEAL));
}

// 残墙、空 rampart 和民用重建者交给驻军。
export function clearForGarrison(room: Room, structures: Structure[]): boolean {
  return !room.controller?.safeMode && !structures.some(isGarrisonBlocker) &&
    !room.find(FIND_HOSTILE_CREEPS).some(isArmed) && room.find(FIND_HOSTILE_POWER_CREEPS).length === 0;
}
