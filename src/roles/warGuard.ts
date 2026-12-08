import { searchRoomPath } from "@/movement/roomPath";
import { isExitTile } from "@/movement/common";
import { searchMovementPath } from "@/movement/pathSearch";
import { applyMovementCreepObstacles, getRoomStaticMatrix } from "@/movement/pathing";
import { blockRoomExits } from "@/movement/matrixLayers";
import { issueMove, moveOffExit } from "@/movement/traffic";
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { rangedPursuitRange } from "@/roles/rangedPursuit";
import { canWaitForTower, isArmed, isGarrisonBlocker } from "@/runtime/war/garrisonPolicy";
import { retireCreep } from "@/runtime/retirement";
import type { RoleFactory } from "@/types/system";

// 外墙可能只打通了一个入口。从最后一间中转房到控制器验证可达性。
const openings = new Map<string, { exit: RoomPosition; until: number }>();
function approach(creep: Creep, home: string, target: string, controller?: StructureController): void {
  if (creep.room.name === home) {
    const key = home + ":" + target;
    let gate = openings.get(key);
    if (!gate || gate.until < Game.time) {
      if (!controller) return;
      // 限制实际房间集合，避免起点在边缘时母房占用最后一段的搜索名额。
      const route = searchRoomPath(creep.pos, controller.pos, {
        range: 3, maxRooms: 2, maxOps: 5000, restrictToEndpoints: true,
      }, "execution");
      if (route.incomplete) return;
      const next = route.path.findIndex(p => p.roomName === target);
      if (next < 0) return;
      const exit = next === 0 ? creep.pos : route.path[next - 1];
      if (exit.roomName !== home || !(exit.x === 0 || exit.y === 0 || exit.x === 49 || exit.y === 49)) return;
      gate = { exit, until: Game.time + 50 };
      if (openings.size >= 32) openings.clear();
      openings.set(key, gate);
    }
    if (!creep.pos.isEqualTo(gate.exit)) {
      if (moveToTarget(creep, gate.exit, 0, { reusePath: 10, avoidExitTiles: true }) === ERR_NO_PATH) openings.delete(key);
      return;
    }
  }
  moveToTargetRoom(creep, target, undefined, { routePurpose: "combat", reusePath: 10 });
}

const tile = (o: { pos: RoomPosition }) => o.pos.x * 50 + o.pos.y;

/** 只为能实际施工的工人处理塔和出生点工地。两格均有掩体时从较薄的一侧打开。 */
function interruptRebuild(creep: Creep, enemy: string, hostiles: Creep[], shields: Map<number, StructureRampart>):
  { attack?: Creep | StructureRampart; step?: ConstructionSite } | undefined {
  const workers = hostiles.filter(c => c.getActiveBodyparts(WORK) > 0);
  if (!workers.length) return;
  const sites = creep.room.find(FIND_HOSTILE_CONSTRUCTION_SITES).filter(s =>
    s.owner.username === enemy && (s.structureType === STRUCTURE_TOWER || s.structureType === STRUCTURE_SPAWN));
  sites.sort((a, b) => Number(b.structureType === STRUCTURE_TOWER) - Number(a.structureType === STRUCTURE_TOWER)
    || creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b));
  for (const site of sites) {
    const cover = shields.get(tile(site));
    if (cover && cover.owner?.username !== enemy) continue;
    let workerCover: StructureRampart | undefined;
    for (const worker of workers) {
      if (!worker.pos.inRangeTo(site.pos, 3)) continue;
      const shield = shields.get(tile(worker));
      if (!shield) return { attack: worker };
      if (shield.owner?.username === enemy && (!workerCover || shield.hits < workerCover.hits)) workerCover = shield;
    }
    if (!workerCover) continue;
    if (!cover) return { step: site };
    return { attack: workerCover.hits < cover.hits ? workerCover : cover };
  }
}

/** 普通驻军没有强化或装甲。受到超过自疗的集火时，边射击边在房内拉开距离。 */
function avoidFocusFire(creep: Creep, hostiles: Creep[]): boolean {
  const heal = creep.getActiveBodyparts(HEAL) * HEAL_POWER;
  let incoming = 0;
  let nearby = 0;
  const goals: { pos: RoomPosition; range: number }[] = [];
  // 掩体内的对手仍能输出。只统计有效部件，单个可扛住的目标不打断跟进。
  for (const foe of hostiles) {
    const distance = creep.pos.getRangeTo(foe.pos);
    if (distance > 5) continue;
    let melee = 0, ranged = 0;
    for (const part of foe.body ?? []) {
      if (part.hits <= 0) continue;
      const boost = part.boost ? (BOOSTS[part.type] as Record<string, { attack?: number; rangedAttack?: number }>)[part.boost] : undefined;
      if (part.type === ATTACK) melee += ATTACK_POWER * (boost?.attack ?? 1);
      if (part.type === RANGED_ATTACK) ranged += RANGED_ATTACK_POWER * (boost?.rangedAttack ?? 1);
    }
    if (!melee && !ranged) continue;
    incoming += (distance <= 1 ? melee : 0) + (distance <= 3 ? ranged : 0);
    nearby += (distance <= 2 ? melee : 0) + (distance <= 4 ? ranged : 0);
    goals.push({ pos: foe.pos, range: ranged ? 4 : 2 });
  }
  // 离开射程后先恢复，防止下一帧又送回原地。
  if (incoming <= heal) return nearby > heal && creep.hits < creep.hitsMax * 0.95;
  if (creep.fatigue) return true;
  const next = searchMovementPath(creep.pos, goals, {
    flee: true, maxRooms: 1, maxOps: 350, plainCost: 1, swampCost: 5,
    roomCallback: name => {
      if (name !== creep.room.name) return false;
      const matrix = applyMovementCreepObstacles(getRoomStaticMatrix(name), creep, name);
      blockRoomExits(matrix);
      return matrix;
    },
  }).path[0];
  if (next && next.roomName === creep.room.name && !isExitTile(next)) issueMove(creep, creep.pos.getDirectionTo(next));
  return true;
}

/** 普通驻军只在指定房间拦截指定对手，不沿途追击或调用强化。 */
export const warGuardRole: RoleFactory = (target, home, enemy) => ({
  target(creep) {
    const state = Memory.runtime?.warGarrisons?.[target];
    const order = Memory.cfg?.warGarrisons?.[target];
    const room = Game.rooms[target];
    const owner = room?.controller?.owner?.username ?? room?.controller?.reservation?.username;
    if (!order || order.sourceRoom !== home || order.enemyUsername !== enemy ||
        state?.activatedAt === undefined || state.warCreatedAt !== order.warCreatedAt ||
        state.sourceRoom !== home || state.enemyUsername !== enemy || state.warSourceRoom !== order.warSourceRoom ||
        state.viaRoom !== order.viaRoom || state.blocker === "invalid_route" ||
        state.blocker === "safe_mode" || room?.controller?.safeMode ||
        !Game.rooms[home]?.controller?.my || (state.blocker === "tower_rebuilt" && !canWaitForTower(creep, home)) ||
        room && (!room.controller || room.controller.my || owner && owner !== enemy)) {
      retireCreep(creep, { owner: "war", mode: "recycle", roomName: home });
      return false;
    }
    if (state.blocker === "tower_rebuilt") return false;
    if (creep.room.name !== target) {
      if (creep.hits < creep.hitsMax) creep.heal(creep);
      const ingress = state.viaRoom ?? home;
      if (state.viaRoom && creep.room.name !== ingress) {
        moveToTargetRoom(creep, ingress, undefined, { routePurpose: "combat", reusePath: 10 });
      } else if (state.viaRoom && isExitTile(creep.pos) && !onTargetExit(creep.pos, target)) {
        // 新到中转房先离开来路，目标已有视野也不能在来路等待寻路。
        moveOffExit(creep);
      } else {
        approach(creep, ingress, target, room?.controller);
      }
      return false;
    }

    const structures = creep.room.find(FIND_HOSTILE_STRUCTURES);
    const shields = new Map<number, StructureRampart>();
    for (const s of structures) {
      if (s.structureType === STRUCTURE_RAMPART && s.hits > 0) shields.set(tile(s), s as StructureRampart);
    }
    const exposed = (o: { pos: RoomPosition }) => !shields.has(tile(o));
    const hostiles = creep.room.find(FIND_HOSTILE_CREEPS).filter(c => c.owner.username === enemy);
    const rebuild = interruptRebuild(creep, enemy, hostiles, shields);
    const intruders = hostiles.filter(exposed);
    const armed = intruders.filter(isArmed);
    const builders = intruders.filter(c => c.getActiveBodyparts(WORK) || c.getActiveBodyparts(CLAIM));
    const power = creep.room.find(FIND_HOSTILE_POWER_CREEPS).filter(c => c.owner.username === enemy && exposed(c));
    // 先按底层建筑选择目标，实际攻击同格掩体。下一 tick 重新查找，掩体消失即转打建筑。
    const buildings = structures.filter(s => isGarrisonBlocker(s) && s.hits > 0 &&
      (s as OwnedStructure).owner?.username === enemy && (exposed(s) || shields.get(tile(s))?.owner?.username === enemy));
    const surface = (s: Structure | null) => s && (shields.get(tile(s)) ?? s);
    const nearest = <T extends { pos: RoomPosition }>(items: T[]) => items.length ? creep.pos.findClosestByRange(items) : null;
    const danger = nearest(armed);
    const targets = [danger, rebuild?.attack, nearest(builders), nearest(power), nearest(intruders),
      surface(nearest(buildings.filter(s => s.structureType === STRUCTURE_SPAWN))), surface(nearest(buildings))];
    const objective = targets.find(x => !!x);
    const shot = targets.find(x => x && creep.pos.inRangeTo(x.pos, 3));
    const contact = targets.find(x => x && creep.pos.isNearTo(x.pos));
    // 远射可以与自疗并用。ATTACK 和 HEAL 按实际缺血择一，旧驻军没有近战部件时继续远射。
    const melee = creep.getActiveBodyparts(ATTACK) > 0;
    const wounded = creep.hits < creep.hitsMax;
    const evading = wounded && hostiles.length > 0 && avoidFocusFire(creep, hostiles);
    if (wounded && (evading || !contact || !melee || creep.hits < creep.hitsMax * 0.95)) creep.heal(creep);
    else if (contact && melee) creep.attack(contact);
    if (shot) creep.rangedAttack(shot);
    if (evading) return false;
    if (!danger && rebuild?.step) {
      moveToTarget(creep, rebuild.step.pos, 0, { reusePath: 3, maxRooms: 1 });
    } else if (objective) {
      const dangerous = armed.find(c => c === objective && c.getActiveBodyparts(ATTACK) > 0);
      const range = dangerous ? rangedPursuitRange(creep, dangerous) : melee ? 1 : 2;
      if (!creep.pos.inRangeTo(objective.pos, range)) {
        moveToTarget(creep, objective, range, { reusePath: 2, maxRooms: 1, avoidExitTiles: true });
      }
    } else if (creep.room.controller) {
      moveToTarget(creep, creep.room.controller, 3, { reusePath: 10 });
    }
    return false;
  },
});

function onTargetExit(pos: RoomPosition, target: string): boolean {
  const exits = Game.map.describeExits(pos.roomName);
  return (pos.x === 0 && exits?.[LEFT] === target) || (pos.x === 49 && exits?.[RIGHT] === target) ||
    (pos.y === 0 && exits?.[TOP] === target) || (pos.y === 49 && exits?.[BOTTOM] === target);
}
