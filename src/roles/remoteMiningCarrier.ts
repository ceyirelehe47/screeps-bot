import { remoteCivilianMustReturn } from "@/runtime/remoteMiningMissionPolicy";
import { retireCreep } from "@/runtime/retirement";
import { executeTreasuryFencedTerminalCargo } from "@/runtime/treasuryTerminalCargo";
import { clearMovementState, moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { measureCreepDecision, measureCreepIntent } from "@/runtime/cpuPhaseProfiler";
import { getMyUsername } from "@/runtime/remoteMining";
import { getTickContextService } from "@/runtime/runtimeServices";
import { getRemoteEntranceDeliveryLink } from "@/runtime/remoteEntranceLink";

import type { RoomTickContext } from "@/runtime/tickContext";
import type { RoleFactory } from "@/types/system";

// Per-tick safety result cache keyed by target room. Two carriers sharing one
// visible remote room in the same tick reuse this boolean instead of re-running
// the hostile/structure/keeper-lair scans. Resets each Game.time.
let safetyCacheTick = -1;
const safetyCache = new Map<string, boolean>();

/** Test-only reset of the per-tick safety result cache; not a runtime API. */
export function clearRemoteSafetyCacheForTest(): void {
  safetyCache.clear();
  safetyCacheTick = -1;
}

function getRoomContext(room: Room): RoomTickContext | null {
  return getTickContextService().getRoomContext(room);
}

function getHomeRoomName(creep: Creep): string {
  return creep.memory.configName?.split(":")[0] || creep.room.name;
}

// 远采任务只接受基本方向相邻房（CARDINAL_EXIT_DIRECTIONS 约束），去程/
// 回程路线由任务结构直接确定为两房序列，无需持久化或失效管理；传入错误
// 序列（未来若放宽相邻约束）时 routing 层会自然回退到动态路线，安全。
function getOutboundEncodedRoute(homeRoomName: string, targetRoom: string): string {
  return `${homeRoomName}|${targetRoom}`;
}

function getRetreatEncodedRoute(homeRoomName: string, targetRoom: string): string {
  return `${targetRoom}|${homeRoomName}`;
}

function isRemoteSuspendedOrDangerous(targetRoom: string): boolean {
  const tick = Game.time;
  if (safetyCacheTick !== tick) {
    safetyCache.clear();
    safetyCacheTick = tick;
  }
  const cached = safetyCache.get(targetRoom);
  if (cached !== undefined) {
    return cached;
  }
  const remoteTask = Memory.data?.remoteMining?.[targetRoom];
  // "defending" means an NPC Invader is present; carriers must avoid the room like "suspended".
  if (remoteTask && remoteCivilianMustReturn(remoteTask)) {
    safetyCache.set(targetRoom, true);
    return true;
  }
  const visibleRoom = Game.rooms[targetRoom];
  const dangerous = visibleRoom ? !isRemoteRoomVisibleSafe(visibleRoom, remoteTask?.status === "active") : false;
  safetyCache.set(targetRoom, dangerous);
  return dangerous;
}

function isRemoteRoomVisibleSafe(room: Room, activeMining: boolean): boolean {
  const controller = room.controller;
  if (controller?.owner && !controller.my) return false;
  if (controller?.reservation && controller.reservation.username !== getMyUsername() && controller.reservation.username !== "Invader") return false;

  // Use tick-context cached accessors so repeated safety checks for the same
  // visible room do not re-issue raw room.find() scans within one tick.
  const ctx = getRoomContext(room);

  const hostiles = ctx ? ctx.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
  if (hostiles.length > 0) {
    const dangerousParts: BodyPartConstant[] = [ATTACK, RANGED_ATTACK, HEAL];
    for (const creep of hostiles) {
      for (const part of dangerousParts) {
        if (typeof creep.getActiveBodyparts === "function") {
          if (creep.getActiveBodyparts(part) > 0) return false;
        } else if (creep.body && Array.isArray(creep.body)) {
          if (creep.body.some((bp: BodyPartDefinition) => bp.type === part && bp.hits > 0)) return false;
        }
      }
    }
  }

  const hostileStructures = ctx ? ctx.getHostileStructures() : room.find(FIND_HOSTILE_STRUCTURES);
  for (const structure of hostileStructures) {
    if (structure.structureType === STRUCTURE_CONTROLLER) continue;
    // 弃房遗留的采矿器仍会被列为敌方建筑。仅在运行中的无主外矿忽略明确停用的采矿器。
    if (activeMining && controller && !controller.owner &&
        structure.structureType === STRUCTURE_EXTRACTOR && structure.isActive?.() === false) continue;
    return false;
  }

  const structures = ctx ? ctx.getStructures() : room.find(FIND_STRUCTURES);
  if (structures.some((s) => s.structureType === STRUCTURE_KEEPER_LAIR)) return false;

  return true;
}

function getCarriedEnergy(creep: Creep): number {
  return creep.store.getUsedCapacity(RESOURCE_ENERGY);
}

function confirmHomeUnload(creep: Creep, home: string, targetRoom: string): void {
  const pending = creep.memory._rmcUnload;
  if (!pending || pending.tick === Game.time) return;
  delete creep.memory._rmcUnload;
  if (pending.tick !== Game.time - 1 || pending.targetRoom !== targetRoom || creep.room.name !== home ||
      getCarriedEnergy(creep) >= pending.energy) return;
  const task = Memory.data?.remoteMining?.[targetRoom];
  if (task?.sourceRoom === home && task.assignedAt <= pending.tick) task.lastHomeUnloadAt = pending.tick;
}

function getFreeCapacity(creep: Creep): number {
  return creep.store.getFreeCapacity(RESOURCE_ENERGY);
}

function isFull(creep: Creep): boolean {
  return getFreeCapacity(creep) <= 0;
}

function isEmpty(creep: Creep): boolean {
  return getCarriedEnergy(creep) === 0;
}

function getLowTtlRetireThreshold(targetRoom: string, sourceId?: string): number {
  const dist = sourceId ? Memory.data?.remoteMining?.[targetRoom]?.sourceDistances?.[sourceId] : undefined;
  if (typeof dist === "number" && Number.isFinite(dist) && dist > 0) {
    return Math.max(40, Math.min(150, dist * 2 + 15));
  }
  return 150;
}

function retireIfLowTtl(creep: Creep, targetRoom: string, sourceId?: string): void {
  if (typeof creep.ticksToLive === "number" && creep.ticksToLive < getLowTtlRetireThreshold(targetRoom, sourceId)) {
    if (typeof creep.suicide === "function") {
      retireCreep(creep, { owner: "remoteMining", mode: "suicide" });
    }
  }
}

function samePosition(left: RoomPosition, right: RoomPosition): boolean {
  return left.x === right.x && left.y === right.y && left.roomName === right.roomName;
}

function getRemoteSourceWorkPos(targetRoom: string, sourceId: string | undefined): RoomPosition | null {
  if (!sourceId) return null;
  const pos = Memory.data?.remoteMining?.[targetRoom]?.containerPositions?.[sourceId];
  if (!pos || pos.roomName !== targetRoom) return null;
  return new RoomPosition(pos.x, pos.y, pos.roomName);
}

function findSourceContainer(room: Room, sourcePos: RoomPosition, workPos?: RoomPosition | null): StructureContainer | null {
  const ctx = getRoomContext(room);
  const containers = ctx
    ? ctx.getContainers()
    : room.find(FIND_STRUCTURES, {
        filter: (s): s is StructureContainer => s.structureType === STRUCTURE_CONTAINER,
      });
  for (const container of containers) {
    if (workPos ? samePosition(container.pos, workPos) : sourcePos.getRangeTo(container.pos) <= 2) {
      return container;
    }
  }
  return null;
}

function findDroppedEnergyNear(room: Room, pos: RoomPosition, sourceId?: string): Resource | null {
  const ctx = getRoomContext(room);
  const resources = ctx
    ? ctx.getDroppedEnergyResources()
    : room.find(FIND_DROPPED_RESOURCES, {
        filter: (r): r is Resource => r.resourceType === RESOURCE_ENERGY,
      });
  const positions = Memory.data?.remoteMining?.[room.name]?.containerPositions;
  const workPos = sourceId && positions?.[sourceId];
  let best: Resource | null = null;
  for (const resource of resources) {
    if (resource.amount <= (best?.amount ?? 0)) continue;
    if (workPos && positions) {
      // 相邻矿源分别负责离自己工位最近的掉落。同距时固定归属。
      let owner: string | undefined;
      let distance = 2;
      for (const [id, p] of Object.entries(positions)) {
        const range = Math.max(Math.abs(resource.pos.x - p.x), Math.abs(resource.pos.y - p.y));
        if (p.roomName === room.name && range <= 1 && (range < distance || range === distance && owner !== undefined && id < owner)) {
          owner = id;
          distance = range;
        }
      }
      if (owner !== sourceId) continue;
    } else if (pos.getRangeTo(resource.pos) > 2) continue;
    best = resource;
  }
  return best;
}


interface SourceEnergyTarget {
  sourceId: string;
  sourcePos: RoomPosition;
  container: StructureContainer | null;
  dropped: Resource | null;
  energy: number;
  workPos: RoomPosition | null;
}

function selectBestSourceTarget(room: Room, targetRoom: string): {
  sourceId: string;
  sourcePos: RoomPosition;
  container: StructureContainer | null;
  dropped: Resource | null;
  workPos: RoomPosition | null;
} | null {
  const sourceIds: string[] = Memory.data?.remoteMining?.[targetRoom]?.sourceIds ?? [];
  if (sourceIds.length === 0) return null;

  const candidates: SourceEnergyTarget[] = [];
  for (const sourceId of sourceIds) {
    const source = Game.getObjectById(sourceId as Id<Source>);
    if (!source) continue;
    const workPos = getRemoteSourceWorkPos(targetRoom, sourceId);
    const container = findSourceContainer(room, source.pos, workPos);
    const dropped = findDroppedEnergyNear(room, workPos ?? source.pos, sourceId);
    const containerEnergy = container?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
    const droppedEnergy = dropped?.amount ?? 0;
    const totalEnergy = containerEnergy + droppedEnergy;
    candidates.push({ sourceId, sourcePos: source.pos, container, dropped, energy: totalEnergy, workPos });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.energy - a.energy);
  return candidates[0];
}

/** 成熟房沿用仓库和终端；开荒房把收入直接送给孵化设施。 */
function getDeliveryTarget(homeRoomName: string): AnyStoreStructure | null {
  const homeRoom = Game.rooms[homeRoomName];
  if (!homeRoom) {
    return null;
  }

  if (homeRoom.storage && homeRoom.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
    return homeRoom.storage;
  }

  if (homeRoom.terminal && homeRoom.terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
    return homeRoom.terminal;
  }

  if (!homeRoom.storage && !homeRoom.terminal && homeRoom.controller?.my) {
    const ctx = getRoomContext(homeRoom);
    const consumers = ctx?.getMyStructures() ?? homeRoom.find(FIND_MY_STRUCTURES);
    for (const structure of consumers) {
      if ((structure.structureType === STRUCTURE_SPAWN || structure.structureType === STRUCTURE_EXTENSION) &&
          (structure as StructureSpawn | StructureExtension).store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
          structure.isActive()) return structure as StructureSpawn | StructureExtension;
    }
  }
  return null;
}

export const remoteMiningCarrierRole: RoleFactory = (targetRoom: string, sourceId?: string) => {
  return {
    source: (creep): boolean => {
      const homeRoomName = getHomeRoomName(creep);
      confirmHomeUnload(creep, homeRoomName, targetRoom);

      if (isRemoteSuspendedOrDangerous(targetRoom)) {
        delete creep.memory._rmcSelectedSource;
        if (creep.room.name !== homeRoomName) {
          moveToTargetRoom(creep, homeRoomName, getRetreatEncodedRoute(homeRoomName, targetRoom), { plainCost: 2, swampCost: 10, profile: "travel", reusePath: 10 });
          return false;
        }
        clearMovementState(creep);
        // 回撤结束后先卸已有载荷；空车停车必须释放旧交通占位。
        return !isEmpty(creep);
      }

      if (isFull(creep)) {
        delete creep.memory._rmcSelectedSource;
        return true;
      }

      if (creep.room.name !== targetRoom) {
        moveToTargetRoom(creep, targetRoom, getOutboundEncodedRoute(homeRoomName, targetRoom), { plainCost: 2, swampCost: 10, profile: "travel", reusePath: 10 });
        return false;
      }

      let resolvedSourcePos: RoomPosition | null = null;
      let resolvedWorkPos: RoomPosition | null = null;
      let resolvedContainer: StructureContainer | null = null;
      let resolvedDropped: Resource | null = null;

      if (sourceId) {
        const source = Game.getObjectById(sourceId as Id<Source>);
        resolvedWorkPos = getRemoteSourceWorkPos(targetRoom, sourceId);
        resolvedSourcePos = source?.pos || resolvedWorkPos || creep.pos;
        resolvedContainer = source ? findSourceContainer(creep.room, source.pos, resolvedWorkPos) : null;
      } else {
        const best = selectBestSourceTarget(creep.room, targetRoom);
        if (best) {
          creep.memory._rmcSelectedSource = best.sourceId;
          resolvedSourcePos = best.sourcePos;
          resolvedWorkPos = best.workPos;
          resolvedContainer = best.container;
          resolvedDropped = best.dropped;
        } else {
          resolvedSourcePos = creep.pos;
        }
      }

      const sourcePos = resolvedSourcePos || creep.pos;
      const container = resolvedContainer;

      const dropped = resolvedDropped ?? findDroppedEnergyNear(creep.room, resolvedWorkPos ?? sourcePos, sourceId);
      // 优先收取会衰减的散落能量；小堆不能拖住一整箱可直接运走的能量。
      if (dropped && dropped.amount >= Math.min(getFreeCapacity(creep), container?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0)) {
        const code = measureCreepIntent(() => creep.pickup(dropped));
        if (code === ERR_NOT_IN_RANGE) moveToTarget(creep, dropped, 1);
        if (code === OK || code === ERR_NOT_IN_RANGE) return false;
      }

      if (container) {
        const containerEnergy = container.store.getUsedCapacity(RESOURCE_ENERGY);

        if (containerEnergy > 0) {
          const code = measureCreepIntent(() => creep.withdraw(container, RESOURCE_ENERGY));
          if (code === ERR_NOT_IN_RANGE) {
            moveToTarget(creep, container, 1);
            return false;
          }
          if (code === OK) {
            // withdraw 与 move 在同一 tick 不冲突；若本 tick 取满，直接起步返程省 1 tick 空等。
            if (containerEnergy >= getFreeCapacity(creep)) {
              moveToTargetRoom(creep, homeRoomName, getRetreatEncodedRoute(homeRoomName, targetRoom), {
                plainCost: 2,
                swampCost: 10,
                profile: "travel",
                reusePath: 10,
              });
            }
            return false; // withdraw 意图到下一 tick 才改变 Store，再按满载判定返程。
          }
        }
      }

      if (getCarriedEnergy(creep) > 0) {
        return true;
      }

      if (creep.pos.getRangeTo(sourcePos) > 3) {
        moveToTarget(creep, sourcePos, 3);
      } else {
        clearMovementState(creep);
      }

      return false;
    },

    target: (creep): boolean => {
      const homeRoomName = getHomeRoomName(creep);
      confirmHomeUnload(creep, homeRoomName, targetRoom);
      const suspended = isRemoteSuspendedOrDangerous(targetRoom);

      if (isEmpty(creep)) {
        if (suspended) {
          if (creep.room.name !== homeRoomName) {
            moveToTargetRoom(creep, homeRoomName, getRetreatEncodedRoute(homeRoomName, targetRoom), { plainCost: 2, swampCost: 10, profile: "travel", reusePath: 10 });
          } else {
            clearMovementState(creep);
          }
          return false;
        }
        if (creep.room.name === homeRoomName) {
          retireIfLowTtl(creep, targetRoom, sourceId);
        }
        return true;
      }

      if (suspended && creep.room.name !== homeRoomName) {
        moveToTargetRoom(creep, homeRoomName, getRetreatEncodedRoute(homeRoomName, targetRoom), { plainCost: 2, swampCost: 10, profile: "travel", reusePath: 10 });
        return false;
      }

      if (!suspended && creep.room.name !== homeRoomName) {
        moveToTargetRoom(creep, homeRoomName, getRetreatEncodedRoute(homeRoomName, targetRoom), { plainCost: 2, swampCost: 10, profile: "travel", reusePath: 10 });
        return false;
      }

      const target = measureCreepDecision(() => getRemoteEntranceDeliveryLink(creep, targetRoom) ?? getDeliveryTarget(homeRoomName));
      if (!target) {
        // 没有仓库且孵化设施已满时在母房卸货，worker 可以取用，运输兵也能继续下一趟。
        if (!creep.room.storage && !creep.room.terminal && creep.room.controller?.my) {
          const spawn = getTickContextService().getPrimarySpawnByRoom(homeRoomName);
          if (spawn) {
            if (!creep.pos.isNearTo(spawn)) {
              moveToTarget(creep, spawn, 1);
              return false;
            }
            if (measureCreepIntent(() => creep.drop(RESOURCE_ENERGY)) === OK) {
              creep.memory._rmcUnload = { targetRoom, tick: Game.time, energy: getCarriedEnergy(creep) };
              return true;
            }
          }
        }
        clearMovementState(creep);
        return false;
      }

      const code = measureCreepIntent(() => executeTreasuryFencedTerminalCargo(target, () => creep.transfer(target, RESOURCE_ENERGY)));
      if (code === ERR_NOT_IN_RANGE) {
        moveToTarget(creep, target, 1);
        return false;
      }
      if (code === OK) {
        const carried = getCarriedEnergy(creep);
        creep.memory._rmcUnload = { targetRoom, tick: Game.time, energy: carried };
        const targetFree = target.store?.getFreeCapacity(RESOURCE_ENERGY) ?? 0;
        const willBeEmpty = carried <= targetFree;
        if (
          willBeEmpty &&
          !suspended &&
          (creep.room.storage || creep.room.terminal) &&
          (typeof creep.ticksToLive !== "number" || creep.ticksToLive >= getLowTtlRetireThreshold(targetRoom, sourceId))
        ) {
          moveToTargetRoom(creep, targetRoom, getOutboundEncodedRoute(homeRoomName, targetRoom), {
            plainCost: 2,
            swampCost: 10,
            profile: "travel",
            reusePath: 10,
          });
          return false;
        }
      }
      clearMovementState(creep);

      if (isEmpty(creep)) {
        retireIfLowTtl(creep, targetRoom, sourceId);
      }

      return isEmpty(creep);
    },
  };
};
