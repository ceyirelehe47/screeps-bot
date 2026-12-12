import { crossSiegeEntry } from "@/runtime/war/siegeEntry";
import { prepareCombatBoost } from "./combatBoosts";
import { moveToTarget, moveToTargetRoom } from "./shared";
import { prepareWarCombatBoost } from "@/runtime/war/boostPreparation";
import type { RoleFactory } from "@/types/system";
import { runSiegeFormation, runSiegeRelief, siegeMusterPosition, siegeSlot } from "./siegeFormation";

const travel = { profile: "combat", routePurpose: "combat", reusePath: 4, ignoreCreeps: false } as const;

/** 仅派最近的一人处理确实有重建能力的工地。无人施工的空图纸不应把整队从清场目标拉走。 */
export function siegeSiteResponder(room: Room, site: ConstructionSite, taskId: string | undefined): Creep | undefined {
  if (!room.find(FIND_HOSTILE_CREEPS).some(c => c.getActiveBodyparts(WORK) > 0)) return;
  const activeSpawn = room.find(FIND_HOSTILE_SPAWNS).length > 0;
  return room.find(FIND_MY_CREEPS).filter(c =>
    c.memory.role === "siegeUnit" && c.memory.roleArgs?.[2] === taskId &&
    c.memory._siegeSlot !== undefined && !c.memory._warDetached && !c.memory._warQueued &&
    c.getActiveBodyparts(WORK) > 0 && (!activeSpawn || c.pos.isNearTo(site.pos)))
    .sort((a,b) => a.pos.getRangeTo(site.pos) - b.pos.getRangeTo(site.pos) || siegeSlot(a) - siegeSlot(b))[0];
}

function runSiegeUnit(creep: Creep, target: string, route: string): boolean {
  const task = Memory.data?.war?.[target];
  if (
    !task ||
    task.squad !== "siege" ||
    task.status === "failed" ||
    task.status === "done" ||
    creep.memory._warQueued ||
    creep.memory._warDetached
  )
    return false;
  if (creep.room.name === target) {
    if (creep.memory._siegeReliefSlot !== undefined) {
      runSiegeRelief(creep, task, creep.memory._siegeReliefSlot);
      return false;
    }
    runSiegeFormation(creep, task);
    // 有掩体的工地不能直接踩掉，医疗兵不离队追工地。
    const sites = creep.room.find(FIND_HOSTILE_CONSTRUCTION_SITES).filter(s => s.structureType === STRUCTURE_SPAWN &&
      !creep.room.lookForAt(LOOK_STRUCTURES, s.pos).some(p => p.structureType === STRUCTURE_RAMPART));
    if (sites.length && !creep.fatigue && creep.getActiveBodyparts(WORK)) {
      const site = creep.pos.findClosestByRange(sites);
      if (site && siegeSiteResponder(creep.room, site, creep.memory.roleArgs?.[2]) === creep) {
        if (creep.pos.isNearTo(site)) creep.move(creep.pos.getDirectionTo(site));
        else moveToTarget(creep, site, 0, { ...travel, maxRooms: 1 });
      }
    }
    return false;
  }
  const wing = Math.floor((creep.memory._siegeReliefSlot ?? siegeSlot(creep)) / 4);
  const staging = task.siegeStagingRoom ?? task.routeRooms?.[task.routeRooms.length - 2] ?? task.sourceRoom;
  const safeModeHold = !!Game.rooms[target]?.controller?.safeMode;
  const launched = !safeModeHold && (creep.memory._siegeSlot !== undefined || creep.memory._siegeReliefSlot !== undefined) && task.siegeWings?.[wing];
  if (creep.getActiveBodyparts(HEAL)) {
    const injured = creep.pos
      .findInRange(FIND_MY_CREEPS, 1)
      .filter((c) => c.hits < c.hitsMax)
      .sort((a, b) => b.hitsMax - b.hits - (a.hitsMax - a.hits))[0];
    if (injured) creep.heal(injured);
    else {
      const patient = creep.pos.findInRange(FIND_MY_CREEPS,3).filter(c => c.hits < c.hitsMax)
        .sort((a,b) => (b.hitsMax-b.hits) - (a.hitsMax-a.hits))[0];
      if (patient) creep.rangedHeal(patient);
      else creep.heal(creep);
    }
  }
  const enemy = creep.pos
    .findInRange(FIND_HOSTILE_CREEPS, 3)
    .filter((c) => c.owner.username !== "Source Keeper")
    .sort((a, b) => a.hits - b.hits)[0];
  if (enemy) creep.rangedAttack(enemy);
  const rooms = task.routeRooms?.length ? task.routeRooms : route.split("|");
  const waypoint = rooms.indexOf(staging);
  const next = waypoint >= 0 ? rooms[waypoint + 1] ?? target : target;
  if (launched && creep.room.name === staging && task.siegeEntry?.from === staging &&
      !(wing === 2 && task.siegeFlankRoute && task.siegeFlankRoute.length > 2)) {
    crossSiegeEntry(creep, task, wing, task.siegeEntry);
  } else if (!launched && creep.room.name === staging) moveToTarget(creep, siegeMusterPosition(creep.room, next), 1, travel);
  else {
    const flank = launched && wing === 2 && task.routeOrigin !== "manual" ? task.siegeFlankRoute : undefined;
    const itinerary = flank?.length ? flank.join("|") : !launched && waypoint >= 0 ? rooms.slice(0, waypoint + 1).join("|") : rooms.join("|");
    const preassembled = launched && staging !== rooms[rooms.length - 2];
    const avoided = Object.keys(task.siegeAvoidUntil ?? {}).filter(name => !preassembled || !rooms.includes(name));
    moveToTargetRoom(creep, launched ? target : staging, itinerary, avoided.length ? {...travel, avoidRooms: avoided} : travel);
  }
  return false;
}

export const siegeUnitRole: RoleFactory = (target, route, boostTask, compounds) => ({
  prepare: (creep) => {
    // 强化等待从出舱开始。50 节身体孵化需要 150 tick，不能用这段时间触发回收。
    if (creep.spawning) return false;
    const campaign = Memory.data?.war?.[target];
    const exhausted = campaign?.siegeExhausted;
    const available = exhausted?.length
      ? compounds?.split("|").filter((r) => !exhausted.includes(r as ResourceConstant)).join("|")
      : compounds;
    if (campaign?.squad === "siege" && campaign.siegeLaunched && campaign.oneShot === false) {
      if (creep.memory._warQueued || creep.memory._warDetached) return false;
      // 持续围城的接班兵先领取可用强化。确实等待超时后保住已经投入的身体，随队增援。
      return prepareCombatBoost(creep, boostTask, available) !== "waiting";
    }
    return prepareWarCombatBoost(creep, boostTask, available);
  },
  source: (creep) => runSiegeUnit(creep, target, route),
  target: (creep) => runSiegeUnit(creep, target, route),
});
