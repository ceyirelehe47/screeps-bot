import type { WarTask } from "./store";

/** 只允许相邻房或显式指定的一站中转，禁止自动扩展派遣范围。 */
export function garrisonRoute(home: string, target: string, via?: string): string[] | undefined {
  const route = via === undefined ? [home, target] : [home, via, target];
  if (new Set(route).size !== route.length || route.some(n => !/^[WE]\d+[NS]\d+$/.test(n))) return;
  for (let i = 1; i < route.length; i++) {
    if (!Object.values(Game.map.describeExits(route[i - 1]) ?? {}).includes(route[i])) return;
  }
  return route;
}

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

// 只有实体 Spawn、塔和武装单位阻止普通驻军接管，民用建筑和非武装 creep 可交给驻军。
export function clearForGarrison(room: Room, structures: Structure[]): boolean {
  return !room.controller?.safeMode && !structures.some(s => s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_TOWER) &&
    !room.find(FIND_HOSTILE_CREEPS).some(isArmed) && room.find(FIND_HOSTILE_POWER_CREEPS).length === 0;
}

/** 驻军不能主动打 rampart。主力若已在拆有掩体的功能建筑，保留到掩体消失。 */
export function hasCoveredBuilding(structures: Structure[]): boolean {
  const shields = new Set(structures.filter(s => s.structureType === STRUCTURE_RAMPART && s.pos)
    .map(s => s.pos.x * 50 + s.pos.y));
  return shields.size > 0 && structures.some(s => isGarrisonBlocker(s) && s.pos && shields.has(s.pos.x * 50 + s.pos.y));
}
