import { isPatrolTask, type WarTask } from "./store";

type Order = NonNullable<ScreepsMemoryConfig["warGarrisons"]>[string];
type State = NonNullable<ScreepsMemoryRuntime["warGarrisons"]>[string];

export function guardConfigName(home: string, target: string): string {
  return `${home}:warGuard:${target}:0`;
}

export function matchesGarrison(state: State, order: Order): boolean {
  return state.sourceRoom === order.sourceRoom && state.viaRoom === order.viaRoom && state.enemyUsername === order.enemyUsername &&
    state.warSourceRoom === order.warSourceRoom && state.warCreatedAt === order.warCreatedAt &&
    state.reinforceFromHome === order.reinforceFromHome;
}

// 接管旧监视器触发的补剿时核对房间、玩家、来源和触发时间。不得误关后来手动重开的战役。
export function isWatchedRebuild(task: WarTask, state: State): boolean {
  if (task.rebuildIgnoreStructureIds === undefined || task.reason !== "manual" || isPatrolTask(task)) return false;
  return Object.entries(Memory.cfg?.warRebuildWatch ?? {}).some(([id, watch]) =>
    watch.enemyUsername === state.enemyUsername && watch.targetRooms.includes(task.targetRoom) &&
    (task.sourceRoom === watch.sourceRoom || task.sourceRoom === state.sourceRoom) &&
    Memory.runtime?.warRebuildWatch?.[id]?.targets?.[task.targetRoom]?.lastTriggeredAt === task.createdAt);
}

/** 短暂出现的塔不应报废已付费的替补。只在母房等，出生后最多等 50 tick。 */
export function canWaitForTower(creep: Creep, home: string): boolean {
  return creep.room.name === home && (creep.spawning || (creep.ticksToLive ?? 0) > CREEP_LIFE_TIME - 50);
}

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

/** 驻军也会拆功能建筑的同格掩体。已在场的主力仍协助到掩体消失，空墙不延长战役。 */
export function hasCoveredBuilding(structures: Structure[]): boolean {
  const shields = new Set(structures.filter(s => s.structureType === STRUCTURE_RAMPART && s.pos)
    .map(s => s.pos.x * 50 + s.pos.y));
  return shields.size > 0 && structures.some(s => isGarrisonBlocker(s) && s.pos && shields.has(s.pos.x * 50 + s.pos.y));
}
