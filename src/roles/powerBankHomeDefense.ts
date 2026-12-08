import { assistHomeDefense } from "@/roles/homeDefender";
import { moveToTarget } from "@/roles/shared";
import { measureCreepIntent } from "@/runtime/cpuPhaseProfiler";
import { isDefenseMode } from "@/runtime/defenseMode";
import { getSafeZone } from "@/runtime/safeZone";
import { createSafeZoneCostCallback, isInsideSafeZone } from "@/runtime/safeZoneHelpers";

type MemberMemory = CreepMemory & { taskId?: string; pairGeneration?: number };

export function isDefendingPowerBankSource(creep: Creep, task: PowerBankHarvestTask): boolean {
  if (creep.spawning || creep.room.name !== task.sourceRoom || !creep.room.controller?.my ||
      !["renewing", "boosting", "travelling"].includes(task.status)) return false;
  const mem = creep.memory as MemberMemory;
  return !mem._recycleToRoom && !mem._retireSuicideOwner && mem.taskId === task.id &&
    (mem.pairGeneration ?? 0) === (task.activeGeneration ?? 0) && isDefenseMode(task.sourceRoom);
}

/** 只接管本 tick 的动作。原任务、搭档、强化预约与到期时间保持不变。 */
export function assistPowerBankDefense(creep: Creep, task: PowerBankHarvestTask): boolean {
  if (!isDefendingPowerBankSource(creep, task)) return false;
  if (creep.memory.role === "powerBankAttacker") {
    if (creep.getActiveBodyparts(ATTACK) > 0) assistHomeDefense(creep);
    return true;
  }
  if (creep.getActiveBodyparts(HEAL) === 0) return true;
  const zone = getSafeZone(task.sourceRoom);
  const allies = creep.room.find(FIND_MY_CREEPS).filter(c =>
    !c.spawning && !c.memory._recycleToRoom && isInsideSafeZone(c.pos, zone));
  const partner = allies.find(c => {
    const m = c.memory as MemberMemory;
    return m.role === "powerBankAttacker" && m.taskId === task.id &&
      (m.pairGeneration ?? 0) === (task.activeGeneration ?? 0);
  });
  const wounded = allies.filter(c => c.hits < c.hitsMax && creep.pos.inRangeTo(c.pos, 3));
  const patient = wounded.reduce<Creep | undefined>((best, c) =>
    !best || c.hits / c.hitsMax < best.hits / best.hitsMax ? c : best, undefined);
  if (patient) {
    if (creep.pos.isNearTo(patient.pos)) measureCreepIntent(() => creep.heal(patient));
    else measureCreepIntent(() => creep.rangedHeal(patient));
  } else if (creep.hits < creep.hitsMax) {
    measureCreepIntent(() => creep.heal(creep));
  }
  const follow = partner ?? creep.pos.findClosestByRange(allies.filter(c => c.memory.role === "homeDefender"));
  if (follow && !creep.pos.isNearTo(follow.pos)) {
    moveToTarget(creep, follow, 1, {
      costCallback: createSafeZoneCostCallback(zone), cacheKey: `safezone:${task.sourceRoom}`, maxRooms: 1, reusePath: 2,
    });
  }
  return true;
}
