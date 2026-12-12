import { retireCreep } from "@/runtime/retirement";
import { getTickContextService } from "@/runtime/runtimeServices";
import { issueMove, moveOffExit } from "@/movement/traffic";
import { remoteGuardEnemy } from "@/runtime/remoteMiningMissionPolicy";
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { rangedPursuitRange } from "@/roles/rangedPursuit";
import { getPositionAtDirection, isExitTile, isWalkableStructure } from "@/movement/common";
import type { RoleFactory } from "@/types/system";
import type { RemoteDefenseReason } from "@/runtime/remoteMining";

const SOURCE_KEEPER_USERNAME = "Source Keeper";
const INVADER_USERNAME = "Invader";
const FLEE_DIRECTIONS: DirectionConstant[] = [TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT];

type RemoteDefenseTarget = Creep | StructureInvaderCore;

function getTargetRoomFromConfig(creep: Creep): string | null {
  const parts = creep.memory.configName?.split(":");
  if (!parts || parts.length < 3) return null;
  return parts[2];
}

function getSourceRoomFromConfig(creep: Creep): string | null {
  const parts = creep.memory.configName?.split(":");
  if (!parts || parts.length < 1) return null;
  return parts[0];
}

function getDefenseReason(targetRoom: string): RemoteDefenseReason | null {
  const task = Memory.data?.remoteMining?.[targetRoom];
  if (!task || task.status !== "defending") return null;
  return task.defenseReason ?? null;
}

function getUsername(creep: Creep): string {
  return (creep.owner as { username: string } | undefined)?.username ?? "";
}

function hasBodyPart(creep: Creep, partType: BodyPartConstant): boolean {
  if (typeof creep.getActiveBodyparts === "function") {
    return creep.getActiveBodyparts(partType) > 0;
  }
  return creep.body?.some((bp: BodyPartDefinition) => bp.type === partType && bp.hits > 0) ?? false;
}

function isEligibleTarget(hostile: Creep, defenseReason: RemoteDefenseReason | null): boolean {
  const username = getUsername(hostile);
  if (username === SOURCE_KEEPER_USERNAME) return false;
  if (username === INVADER_USERNAME) {
    return true;
  }
  return defenseReason === "player_aggression";
}

function isBoundaryBlockerTarget(creep: Creep, hostile: Creep, defenseReason: RemoteDefenseReason | null): boolean {
  if (!isExitTile(creep.pos) || creep.pos.getRangeTo(hostile.pos) > 3) {
    return false;
  }

  const username = getUsername(hostile);
  if (username === SOURCE_KEEPER_USERNAME) {
    return false;
  }
  if (username === INVADER_USERNAME) {
    return true;
  }
  return defenseReason === "player_aggression";
}

function getEligibleTargets(creep: Creep, hostiles: Creep[], defenseReason: RemoteDefenseReason | null, guardEnemy?: string): Creep[] {
  if (guardEnemy) {
    return hostiles.filter(c => getUsername(c) === INVADER_USERNAME ||
      (getUsername(c) === guardEnemy && [ATTACK, RANGED_ATTACK, HEAL, WORK, CLAIM].some(p => hasBodyPart(c, p))));
  }
  const activeThreats = hostiles.filter((h) => isEligibleTarget(h, defenseReason));
  if (activeThreats.length > 0) {
    return activeThreats;
  }
  return hostiles.filter((h) => isBoundaryBlockerTarget(creep, h, defenseReason));
}

function targetPriorityScore(hostile: Creep): number {
  const healParts = typeof hostile.getActiveBodyparts === "function"
    ? hostile.getActiveBodyparts(HEAL) : 0;
  const rangedParts = typeof hostile.getActiveBodyparts === "function"
    ? hostile.getActiveBodyparts(RANGED_ATTACK) : 0;
  const attackParts = typeof hostile.getActiveBodyparts === "function"
    ? hostile.getActiveBodyparts(ATTACK) : 0;
  if (healParts > 0) return 3;
  if (rangedParts > 0) return 2;
  if (attackParts > 0) return 1;
  return 0;
}

function pickTarget(creep: Creep, eligible: Creep[]): Creep | null {
  if (eligible.length === 0) return null;
  let best: Creep | null = null;
  let bestScore = -1;
  let bestInRange = false;
  let bestHpRatio = Infinity;
  let bestRange = Infinity;
  for (const hostile of eligible) {
    const score = targetPriorityScore(hostile);
    const range = creep.pos.getRangeTo(hostile.pos);
    const inRange = range <= 3;
    const hpRatio = hostile.hitsMax > 0 ? hostile.hits / hostile.hitsMax : 1;
    const better =
      score > bestScore ||
      (score === bestScore && inRange && !bestInRange) ||
      (score === bestScore &&
        inRange === bestInRange &&
        (inRange
          ? hpRatio < bestHpRatio - 0.05 || (Math.abs(hpRatio - bestHpRatio) <= 0.05 && range < bestRange)
          : range < bestRange));
    if (better) {
      bestScore = score;
      bestInRange = inRange;
      bestHpRatio = hpRatio;
      bestRange = range;
      best = hostile;
    }
  }
  return best;
}

function pickInvaderCoreTarget(
  creep: Creep,
  defenseReason: RemoteDefenseReason | null,
): StructureInvaderCore | null {
  if (defenseReason !== "npc_invader_core") {
    return null;
  }

  const roomContext = getTickContextService().getRoomContext(creep.room);
  const cores = (roomContext
    ? roomContext.getHostileStructures().filter((structure) => structure.structureType === STRUCTURE_INVADER_CORE)
    : creep.room.find(FIND_HOSTILE_STRUCTURES, {
        filter: structure => structure.structureType === STRUCTURE_INVADER_CORE,
      })) as StructureInvaderCore[];
  return creep.pos.findClosestByRange(cores);
}

function isInvaderCoreTarget(target: RemoteDefenseTarget): target is StructureInvaderCore {
  return "structureType" in target && target.structureType === STRUCTURE_INVADER_CORE;
}

function isFriendlyRemoteCreep(creep: Creep, sourceRoom: string, targetRoom: string): boolean {
  const prefix = `${sourceRoom}:remoteMine:${targetRoom}:`;
  return creep.my && !!creep.memory.configName?.startsWith(prefix);
}

function getFleeDirection(creep: Creep, hostile: Creep): DirectionConstant {
  const dir = hostile.pos.getDirectionTo(creep.pos);
  if (dir !== null) return dir;
  const dx = creep.pos.x - hostile.pos.x;
  const dy = creep.pos.y - hostile.pos.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? RIGHT : LEFT;
  }
  return dy >= 0 ? BOTTOM : TOP;
}

function isTilePassableForFlee(room: Room, pos: RoomPosition): boolean {
  if (isExitTile(pos)) {
    return false;
  }
  if (typeof room.getTerrain === "function") {
    const terrain = room.getTerrain();
    if (terrain && terrain.get(pos.x, pos.y) === TERRAIN_MASK_WALL) {
      return false;
    }
  }
  if (typeof room.lookForAt === "function") {
    const structures = room.lookForAt(LOOK_STRUCTURES, pos.x, pos.y) as Structure[];
    if (structures.some(structure => !isWalkableStructure(structure))) {
      return false;
    }
    const creeps = room.lookForAt(LOOK_CREEPS, pos.x, pos.y) as Creep[];
    if (creeps.length > 0) {
      return false;
    }
  }
  return true;
}

function getTileMovePenalty(room: Room, pos: RoomPosition): number {
  if (typeof room.lookForAt === "function") {
    const structures = room.lookForAt(LOOK_STRUCTURES, pos.x, pos.y) as Structure[];
    if (structures.some(structure => structure.structureType === STRUCTURE_ROAD)) {
      return 0;
    }
  }
  if (typeof room.getTerrain === "function") {
    const terrain = room.getTerrain();
    if (terrain && terrain.get(pos.x, pos.y) === TERRAIN_MASK_SWAMP) {
      return 2;
    }
  }
  return 1;
}

function getSafeFleeDirection(
  creep: Creep,
  primaryHostile: Creep,
  currentRange: number,
  allMeleeThreats: Creep[] = [primaryHostile],
): DirectionConstant | null {
  const threats = allMeleeThreats.length > 0 ? allMeleeThreats : [primaryHostile];
  const preferred = getFleeDirection(creep, primaryHostile);
  let bestDirection: DirectionConstant | null = null;
  let bestScore = -Infinity;

  for (const direction of FLEE_DIRECTIONS) {
    const nextPos = getPositionAtDirection(creep.pos, direction);
    if (!nextPos || !isTilePassableForFlee(creep.room, nextPos)) {
      continue;
    }
    const minThreatRange = threats.reduce(
      (minRange, threat) => Math.min(minRange, nextPos.getRangeTo(threat.pos)),
      Infinity,
    );
    const primaryRange = nextPos.getRangeTo(primaryHostile.pos);
    // 至少拉开到比当前更远，或远离所有贴身近战威胁。
    const currentMinThreat = threats.reduce(
      (minRange, threat) => Math.min(minRange, creep.pos.getRangeTo(threat.pos)),
      Infinity,
    );
    if (minThreatRange < currentMinThreat && primaryRange <= currentRange) {
      continue;
    }
    if (minThreatRange === currentMinThreat && primaryRange <= currentRange && !isExitTile(creep.pos)) {
      continue;
    }

    const terrainPenalty = getTileMovePenalty(creep.room, nextPos);
    const preferredBonus = direction === preferred ? 0.25 : 0;
    const score = minThreatRange * 10 + primaryRange * 2 - terrainPenalty * 1.5 + preferredBonus;
    if (score > bestScore) {
      bestScore = score;
      bestDirection = direction;
    }
  }

  return bestDirection;
}

function moveInwardDuringBoundaryReady(creep: Creep, targetRoom: string): void {
  if (creep.room.name !== targetRoom || !isExitTile(creep.pos)) {
    return;
  }

  const defenseReason = getDefenseReason(targetRoom);
  const hostiles: Creep[] = getTickContextService().getRoomContext(creep.room)?.getHostileCreeps()
    ?? creep.room.find(FIND_HOSTILE_CREEPS);
  const target = pickTarget(creep, getEligibleTargets(creep, hostiles, defenseReason));
  if (!target) {
    return;
  }

  const targetRange = creep.pos.getRangeTo(target.pos);
  const fleeDir = getSafeFleeDirection(creep, target, targetRange);
  if (fleeDir !== null) {
    issueMove(creep, fleeDir);
  }
}

function retireTowardSource(creep: Creep, sourceRoom: string): void {
  if (creep.room.name !== sourceRoom) {
    moveToTargetRoom(creep, sourceRoom, undefined, { reusePath: 5 });
    return;
  }

  const spawns = getTickContextService().getSpawnsByRoom(sourceRoom);
  if ((creep.ticksToLive ?? 0) > 100 && spawns.length > 0) {
    retireCreep(creep, { owner: "remoteMining", mode: "recycle", roomName: sourceRoom });
    return;
  }

  moveToTarget(creep, new RoomPosition(25, 25, sourceRoom), 3, { reusePath: 5 });
  if (creep.pos.roomName === sourceRoom) {
    retireCreep(creep, { owner: "remoteMining", mode: "suicide" });
  }
}

export const remoteDefenderRole: RoleFactory = (...args: string[]) => {
  const targetRoom = args[0];
  return {
    prepare: (creep: Creep): boolean => {
      const resolvedTargetRoom = targetRoom || getTargetRoomFromConfig(creep);
      if (resolvedTargetRoom) {
        moveInwardDuringBoundaryReady(creep, resolvedTargetRoom);
      }
      return true;
    },

    target: (creep: Creep): boolean => {
      const resolvedTargetRoom = targetRoom || getTargetRoomFromConfig(creep);
      if (!resolvedTargetRoom) return false;

      const sourceRoom = getSourceRoomFromConfig(creep) ?? resolvedTargetRoom;
      const task = Memory.data?.remoteMining?.[resolvedTargetRoom];
      const guardEnemy = task && task.sourceRoom === sourceRoom &&
        creep.memory.configName === `${sourceRoom}:remoteMine:${resolvedTargetRoom}:defender:0`
        ? remoteGuardEnemy(task) : undefined;
      const defending = task?.status === "defending" || !!guardEnemy;

      if (!defending && creep.room.name !== resolvedTargetRoom) {
        retireTowardSource(creep, sourceRoom);
        return false;
      }

      if (creep.room.name !== resolvedTargetRoom) {
        const canHeal = hasBodyPart(creep, HEAL);
        if (canHeal && creep.hits < creep.hitsMax) {
          creep.heal(creep);
        }
        // 撤回母房疗伤时回满到 90% 再重新进房，避免 49%/51% 跨房边界乒乓。
        if (creep.room.name === sourceRoom && canHeal && creep.hits < creep.hitsMax * 0.9) {
          if (isExitTile(creep.pos)) {
            moveOffExit(creep);
          }
          return false;
        }
        moveToTargetRoom(creep, resolvedTargetRoom, undefined, {
          plainCost: 2,
          swampCost: 10,
          profile: "travel" as const,
          reusePath: 10,
        });
        return false;
      }

      const defenseReason = getDefenseReason(resolvedTargetRoom);

      const hostiles: Creep[] = getTickContextService().getRoomContext(creep.room)?.getHostileCreeps()
        ?? creep.room.find(FIND_HOSTILE_CREEPS);
      const eligible = getEligibleTargets(creep, hostiles, defenseReason, guardEnemy);
      const hostileTarget = pickTarget(creep, eligible);
      const target: RemoteDefenseTarget | null = hostileTarget ?? pickInvaderCoreTarget(creep, defenseReason);

      if (!target) {
        if (!defending) {
          retireTowardSource(creep, sourceRoom);
        } else if (guardEnemy) {
          if (creep.hits < creep.hitsMax) creep.heal(creep);
          if (isExitTile(creep.pos)) moveOffExit(creep);
          else {
            const posts = Object.values(task?.containerPositions ?? {});
            const hold = posts.length === 2 ? new RoomPosition(
              Math.floor((posts[0].x + posts[1].x) / 2), Math.floor((posts[0].y + posts[1].y) / 2),
              resolvedTargetRoom) : creep.room.controller?.pos;
            if (hold && creep.pos.getRangeTo(hold) > 3) {
              moveToTarget(creep, hold, 3, { maxRooms: 1, avoidExitTiles: true, reusePath: 15 });
            }
          }
        }
        return false;
      }

      if (creep.hits < creep.hitsMax * 0.5) {
        if (hasBodyPart(creep, HEAL)) {
          creep.heal(creep);
        }
        // 撤退途中仍可同步对射程内敌方开火，压制追击火力。
        if (!isInvaderCoreTarget(target) && hasBodyPart(creep, RANGED_ATTACK) && creep.pos.getRangeTo(target.pos) <= 3) {
          creep.rangedAttack(target);
        }
        if (creep.room.name !== sourceRoom) {
          moveToTargetRoom(creep, sourceRoom, undefined, { reusePath: 5 });
        } else {
          moveToTarget(creep, new RoomPosition(25, 25, sourceRoom), 3, { reusePath: 5 });
        }
        return false;
      }

      if (creep.hits < creep.hitsMax) {
        creep.heal(creep);
      } else {
        let healed = false;
        const friendlies = getTickContextService().getAllCreeps().filter(
          (c) => c.name !== creep.name && isFriendlyRemoteCreep(c, sourceRoom, resolvedTargetRoom) && c.hits < c.hitsMax,
        );
        const adjacent = friendlies.filter((f) => creep.pos.getRangeTo(f.pos) <= 1);
        if (adjacent.length > 0) {
          const mostDamaged = adjacent.reduce((a, b) =>
            (a.hitsMax - a.hits) > (b.hitsMax - b.hits) ? a : b,
          );
          creep.heal(mostDamaged);
          healed = true;
        }
        if (!healed) {
          const inRangedRange = friendlies.filter((f) => creep.pos.getRangeTo(f.pos) <= 3);
          if (inRangedRange.length > 0) {
            const mostDamaged = inRangedRange.reduce((a, b) =>
              (a.hitsMax - a.hits) > (b.hitsMax - b.hits) ? a : b,
            );
            creep.rangedHeal(mostDamaged);
          }
        }
      }

      const targetRange = creep.pos.getRangeTo(target.pos);
      const hasAttack = hasBodyPart(creep, ATTACK);
      const hasRanged = hasBodyPart(creep, RANGED_ATTACK);

      if (isInvaderCoreTarget(target)) {
        if (hasAttack) {
          if (targetRange <= 1) {
            creep.attack(target);
          } else {
            moveToTarget(creep, target, 1, { reusePath: 5, avoidExitTiles: true });
          }
          if (hasRanged && targetRange <= 3) {
            creep.rangedAttack(target);
          }
          return false;
        }
        if (targetRange <= 3) {
          // Never use rangedMassAttack for structure clearance: a single-target
          // intent guarantees unrelated player structures are not damaged.
          creep.rangedAttack(target);
        } else {
          moveToTarget(creep, target, 3, { reusePath: 5, avoidExitTiles: true });
        }
        return false;
      }

      if (!hasRanged && hasAttack) {
        if (targetRange <= 1) {
          creep.attack(target);
        } else if (!creep.fatigue) {
          moveToTarget(creep, target, 1, { reusePath: 2, avoidExitTiles: true, maxRooms: 1 });
        }
        return false;
      }

      if (targetRange <= 3) {
        const eligibleInRange3 = eligible.filter((h) => creep.pos.getRangeTo(h.pos) <= 3);
        if (defenseReason === "npc_invader_core" || guardEnemy) {
          // Core clearance is always single-target, even while clearing an
          // Invader escort. Mass attack could damage unrelated player structures.
          creep.rangedAttack(target);
        } else if (eligibleInRange3.length >= 3) {
          creep.rangedMassAttack();
        } else {
          creep.rangedAttack(target);
        }
      }

      const followRange = rangedPursuitRange(creep, target);
      const nearbyMeleeThreats = eligible.filter(
        h => hasBodyPart(h, ATTACK) && creep.pos.getRangeTo(h.pos) <= 2,
      );
      const shouldFleeMelee = nearbyMeleeThreats.length > 0 || (hasBodyPart(target, ATTACK) && targetRange < followRange);
      const shouldStepOffExit = isExitTile(creep.pos) && targetRange <= 3;
      if (shouldFleeMelee || shouldStepOffExit) {
        const primaryThreat = nearbyMeleeThreats[0] ?? target;
        const primaryRange = creep.pos.getRangeTo(primaryThreat.pos);
        const fleeDir = getSafeFleeDirection(creep, primaryThreat, primaryRange, nearbyMeleeThreats.length > 0 ? nearbyMeleeThreats : [target]);
        // Tactical directional move — not destination pathfinding
        if (fleeDir !== null) {
          issueMove(creep, fleeDir);
        }
      } else if (targetRange > followRange && !creep.fatigue) {
        // 发出远程攻击后同 tick 仍可移动。追到两格，目标再走一步仍在射程内。
        moveToTarget(creep, target, followRange, { reusePath: 2, avoidExitTiles: true, maxRooms: 1 });
      }

      return false;
    },
  };
};
