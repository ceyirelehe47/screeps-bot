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
const MAX_DIRECT_WORKER_COVER_HITS = 25000;
const WORKER_COVER_MARGIN_HITS = 20000;
const URGENT_REBUILD_MARGIN_TICKS = 40;
const REBUILD_KILL_MARGIN_TICKS = 20;

interface RebuildPlan {
  isTower: boolean;
  killsWorker: boolean;
  urgent: boolean;
  ticksToComplete: number;
  range: number;
  attack?: Creep | StructureRampart;
  step?: ConstructionSite;
}

function estimateGuardDps(creep: Creep): number {
  const attack = creep.getActiveBodyparts(ATTACK) * ATTACK_POWER;
  const ranged = creep.getActiveBodyparts(RANGED_ATTACK) * RANGED_ATTACK_POWER;
  return attack + ranged || 110;
}

function estimateTicksToComplete(site: ConstructionSite, workers: Creep[]): number {
  const defaultTotal = site.structureType === STRUCTURE_TOWER ? 5000 : 15000;
  const total = site.progressTotal ?? defaultTotal;
  const remaining = Math.max(0, total - (site.progress ?? 0));
  if (remaining <= 0) return 0;
  const workParts = Math.max(1, workers.reduce((sum, worker) => sum + worker.getActiveBodyparts(WORK), 0));
  const energy = workers.reduce((sum, worker) => sum + (worker.store?.getUsedCapacity(RESOURCE_ENERGY) ?? 0), 0);
  const burst = Math.min(remaining, energy);
  // 手持能量按满速施工，后续需采矿补能，保守按 2*WORK/tick 估算持续进度。
  return burst / (workParts * BUILD_POWER) + (remaining - burst) / (workParts * HARVEST_POWER);
}

/**
 * 为敌方正在施工的塔和出生点制定打断方案：
 * 优先杀掉无掩体或可及时击穿薄掩体的建造工人，避免只踩工地放任原地重铺；
 * 工人躲在厚掩体里来不及击穿时，先拆/踩工地保底阻止塔落成。
 */
function interruptRebuild(creep: Creep, enemy: string, hostiles: Creep[], shields: Map<number, StructureRampart>):
  RebuildPlan | undefined {
  const workers = hostiles.filter(c => c.getActiveBodyparts(WORK) > 0);
  if (!workers.length) return;
  const sites = creep.room.find(FIND_HOSTILE_CONSTRUCTION_SITES).filter(s =>
    s.owner.username === enemy && (s.structureType === STRUCTURE_TOWER || s.structureType === STRUCTURE_SPAWN));
  const dps = estimateGuardDps(creep);
  const plans: RebuildPlan[] = [];
  for (const site of sites) {
    const cover = shields.get(tile(site));
    if (cover && cover.owner?.username !== enemy) continue;
    const siteWorkers = workers.filter(worker => worker.pos.inRangeTo(site.pos, 3));
    if (!siteWorkers.length) continue;
    let exposedWorker: Creep | undefined;
    let workerTarget: { worker: Creep; shield: StructureRampart } | undefined;
    for (const worker of siteWorkers) {
      const shield = shields.get(tile(worker));
      if (!shield) {
        if (!exposedWorker || creep.pos.getRangeTo(worker) < creep.pos.getRangeTo(exposedWorker)) exposedWorker = worker;
        continue;
      }
      if (shield.owner?.username === enemy && (!workerTarget || shield.hits < workerTarget.shield.hits
        || (shield.hits === workerTarget.shield.hits && creep.pos.getRangeTo(worker) < creep.pos.getRangeTo(workerTarget.worker)))) {
        workerTarget = { worker, shield };
      }
    }
    if (!exposedWorker && !workerTarget) continue;
    const isTower = site.structureType === STRUCTURE_TOWER;
    const ticksToComplete = estimateTicksToComplete(site, siteWorkers);
    const siteRange = creep.pos.getRangeTo(site);
    const siteStopTicks = siteRange + (cover ? Math.ceil(cover.hits / dps) : 0);
    const total = site.progressTotal ?? (isTower ? 5000 : 15000);
    const progressRatio = total > 0 ? (site.progress ?? 0) / total : 0;
    const urgent = isTower && (progressRatio >= 0.5 || ticksToComplete <= siteStopTicks + URGENT_REBUILD_MARGIN_TICKS);
    if (exposedWorker) {
      const workerKillTicks = creep.pos.getRangeTo(exposedWorker) + Math.ceil((exposedWorker.hits ?? 1200) / dps);
      if (isTower && !cover && ticksToComplete <= siteRange + 5 && siteRange < workerKillTicks) {
        plans.push({ isTower, killsWorker: false, urgent: true, ticksToComplete, range: siteRange, step: site });
      } else {
        plans.push({
          isTower, killsWorker: true, urgent, ticksToComplete,
          range: creep.pos.getRangeTo(exposedWorker), attack: exposedWorker,
        });
      }
      continue;
    }
    const { worker, shield } = workerTarget!;
    const workerHits = worker.hits ?? 1200;
    const workerKillTicks = creep.pos.getRangeTo(worker) + Math.ceil((shield.hits + workerHits) / dps);
    const coverHits = cover?.hits ?? 0;
    const affordableCover = shield.hits < coverHits || (
      shield.hits <= Math.max(MAX_DIRECT_WORKER_COVER_HITS, coverHits + WORKER_COVER_MARGIN_HITS)
      && workerKillTicks + REBUILD_KILL_MARGIN_TICKS < ticksToComplete
      && (!urgent || shield.hits <= coverHits)
    );
    if (affordableCover) {
      plans.push({
        isTower, killsWorker: true, urgent, ticksToComplete,
        range: creep.pos.getRangeTo(worker), attack: shield,
      });
    } else if (!cover) {
      plans.push({ isTower, killsWorker: false, urgent, ticksToComplete, range: siteRange, step: site });
    } else {
      plans.push({ isTower, killsWorker: false, urgent, ticksToComplete, range: siteRange, attack: cover });
    }
  }
  plans.sort((a, b) =>
    Number(b.isTower) - Number(a.isTower)
    || Number(b.urgent) - Number(a.urgent)
    || (a.urgent ? a.ticksToComplete - b.ticksToComplete : 0)
    || Number(b.killsWorker) - Number(a.killsWorker)
    || a.range - b.range
    || a.ticksToComplete - b.ticksToComplete);
  return plans[0];
}

function hasIngressExit(roomName: string, ingress: string): boolean {
  const exits = Game.map?.describeExits?.(roomName);
  return !!exits && Object.values(exits).includes(ingress);
}

function blockNonIngressExits(matrix: CostMatrix, roomName: string, ingress?: string): void {
  const exits = ingress ? Game.map?.describeExits?.(roomName) : undefined;
  const allowTop = exits?.[TOP] === ingress;
  const allowBottom = exits?.[BOTTOM] === ingress;
  const allowLeft = exits?.[LEFT] === ingress;
  const allowRight = exits?.[RIGHT] === ingress;
  for (let i = 0; i < 50; i++) {
    if (!allowTop) matrix.set(i, 0, 255);
    if (!allowBottom) matrix.set(i, 49, 255);
    if (!allowLeft) matrix.set(0, i, 255);
    if (!allowRight) matrix.set(49, i, 255);
  }
}

/** 普通驻军没有强化或装甲。受到超过自疗的集火时，边射击边在房内拉开距离；逼入死角或残血时退回安全来路房。 */
function avoidFocusFire(creep: Creep, hostiles: Creep[], ingress: string): boolean {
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
  const inRoomNext = searchMovementPath(creep.pos, goals, {
    flee: true, maxRooms: 1, maxOps: 350, plainCost: 1, swampCost: 5,
    roomCallback: name => {
      if (name !== creep.room.name) return false;
      const matrix = applyMovementCreepObstacles(getRoomStaticMatrix(name), creep, name);
      blockRoomExits(matrix);
      return matrix;
    },
  })?.path?.[0];
  if (inRoomNext && inRoomNext.roomName === creep.room.name && !isExitTile(inRoomNext) && creep.hits >= creep.hitsMax * 0.55) {
    issueMove(creep, creep.pos.getDirectionTo(inRoomNext));
    return true;
  }
  // 房内无路可逃或已掉至危险血线时，只放开指向来路安全房的出口撤离回血，不跨往敌房。
  if (hasIngressExit(creep.room.name, ingress)) {
    const retreatNext = searchMovementPath(creep.pos, goals, {
      flee: true, maxRooms: 1, maxOps: 350, plainCost: 1, swampCost: 5,
      roomCallback: name => {
        if (name !== creep.room.name) return false;
        const matrix = applyMovementCreepObstacles(getRoomStaticMatrix(name), creep, name);
        blockNonIngressExits(matrix, name, ingress);
        return matrix;
      },
    })?.path?.[0];
    if (retreatNext && retreatNext.roomName === creep.room.name && (!isExitTile(retreatNext) || onTargetExit(retreatNext, ingress))) {
      issueMove(creep, creep.pos.getDirectionTo(retreatNext));
      return true;
    }
  }
  if (inRoomNext && inRoomNext.roomName === creep.room.name && !isExitTile(inRoomNext)) {
    issueMove(creep, creep.pos.getDirectionTo(inRoomNext));
  }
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
    const ingress = state.viaRoom ?? home;
    if (creep.room.name !== target) {
      if (creep.hits < creep.hitsMax) creep.heal(creep);
      if (creep.room.name === ingress && creep.hits < creep.hitsMax * 0.85) {
        // 残血撤回安全来路房后先离口回满血，避免边界反复进出送死。
        if (isExitTile(creep.pos)) moveOffExit(creep);
        return false;
      }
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
    const towerRebuild = rebuild?.isTower ? rebuild : undefined;
    const spawnRebuild = rebuild && !rebuild.isTower ? rebuild : undefined;
    const intruders = hostiles.filter(exposed);
    const armed = intruders.filter(isArmed);
    const builders = intruders.filter(c => c.getActiveBodyparts(WORK) || c.getActiveBodyparts(CLAIM));
    const shelteredWorkers = hostiles.filter(c => c.getActiveBodyparts(WORK) > 0 && shields.get(tile(c))?.owner?.username === enemy);
    const power = creep.room.find(FIND_HOSTILE_POWER_CREEPS).filter(c => c.owner.username === enemy && exposed(c));
    // 先按底层建筑选择目标，实际攻击同格掩体。下一 tick 重新查找，掩体消失即转打建筑。
    const buildings = structures.filter(s => isGarrisonBlocker(s) && s.hits > 0 &&
      (s as OwnedStructure).owner?.username === enemy && (exposed(s) || shields.get(tile(s))?.owner?.username === enemy));
    const surface = (s: Structure | null) => s && (shields.get(tile(s)) ?? s);
    const nearest = <T extends { pos: RoomPosition }>(items: T[]) => items.length ? creep.pos.findClosestByRange(items) : null;
    const danger = nearest(armed);
    // 正在建塔的工人/掩体优先于一般武装目标，防止被肉盾缠斗拖延至塔落成。
    const targets = [towerRebuild?.attack, danger, spawnRebuild?.attack, nearest(builders), nearest(power), nearest(intruders),
      surface(nearest(buildings.filter(s => s.structureType === STRUCTURE_SPAWN))), surface(nearest(buildings))];
    const objective = targets.find(x => !!x);
    const shot = targets.find(x => x && creep.pos.inRangeTo(x.pos, 3));
    const contact = targets.find(x => x && creep.pos.isNearTo(x.pos));
    // 远射可以与自疗并用。ATTACK 和 HEAL 按实际缺血择一，旧驻军没有近战部件时继续远射。
    const melee = creep.getActiveBodyparts(ATTACK) > 0;
    const wounded = creep.hits < creep.hitsMax;
    const evading = wounded && hostiles.length > 0 && avoidFocusFire(creep, hostiles, ingress);
    if (wounded && (evading || !contact || !melee || creep.hits < creep.hitsMax * 0.95)) creep.heal(creep);
    else if (contact && melee) creep.attack(contact);
    if (shot) creep.rangedAttack(shot);
    if (evading) return false;
    if (towerRebuild?.step) {
      moveToTarget(creep, towerRebuild.step.pos, 0, { reusePath: 3, maxRooms: 1 });
    } else if (!danger && spawnRebuild?.step) {
      moveToTarget(creep, spawnRebuild.step.pos, 0, { reusePath: 3, maxRooms: 1 });
    } else if (objective) {
      const dangerous = armed.find(c => c === objective && c.getActiveBodyparts(ATTACK) > 0);
      const range = dangerous ? rangedPursuitRange(creep, dangerous) : melee ? 1 : 2;
      if (!creep.pos.inRangeTo(objective.pos, range)) {
        moveToTarget(creep, objective, range, { reusePath: 2, maxRooms: 1, avoidExitTiles: true });
      }
    } else if (shelteredWorkers.length) {
      // 踩掉厚壳旁塔工地后留在工人身边盯防，秒踩新放 rampart 工地，不回控制器放其重铺。
      const rampartSite = nearest(creep.room.find(FIND_HOSTILE_CONSTRUCTION_SITES).filter(s =>
        s.owner.username === enemy && s.structureType === STRUCTURE_RAMPART && exposed(s)
        && shelteredWorkers.some(w => w.pos.inRangeTo(s.pos, 3))));
      if (rampartSite) {
        moveToTarget(creep, rampartSite.pos, 0, { reusePath: 2, maxRooms: 1 });
      } else {
        const watched = nearest(shelteredWorkers)!;
        if (!creep.pos.isNearTo(watched.pos)) {
          moveToTarget(creep, watched, 1, { reusePath: 3, maxRooms: 1, avoidExitTiles: true });
        }
      }
    } else if (creep.room.controller) {
      moveToTarget(creep, creep.room.controller, 3, { reusePath: 10 });
    }
    return false;
  },
});

function onTargetExit(pos: RoomPosition, target: string): boolean {
  const exits = Game.map?.describeExits?.(pos.roomName);
  return (pos.x === 0 && exits?.[LEFT] === target) || (pos.x === 49 && exits?.[RIGHT] === target) ||
    (pos.y === 0 && exits?.[TOP] === target) || (pos.y === 49 && exits?.[BOTTOM] === target);
}
