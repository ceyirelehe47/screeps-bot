import { remoteGuardEnemy } from "@/runtime/remoteMiningMissionPolicy";
import { getTickContextService } from "@/runtime/runtimeServices";
import { creepEnergyCapacity } from "@/runtime/spawnEnergy";
import type { RemoteMiningTask } from "@/runtime/remoteMining";

const INVADER_USERNAME = "Invader";
const MAX_BODY_SIZE = 50;
const CORE_BUSTER_PAIR_COST = BODYPART_COST[ATTACK] + BODYPART_COST[MOVE];
const MAX_CORE_BUSTER_PAIRS = 16;
const MIN_CORE_BUSTER_PAIRS = 4;

/**
 * 近战拆迁兵（ATTACK/MOVE）拆 100,000 hits L0 Invader Core 最低容量：
 * 4 ATTACK / 4 MOVE = 520 能量（约 834 tick 拆完，远小于 1500 TTL）。
 * RCL 4 (1300 容量) 可出 10 ATTACK / 10 MOVE，约 334 tick 拆完。
 */
export const REMOTE_CORE_BUSTER_MIN_CAPACITY = MIN_CORE_BUSTER_PAIRS * CORE_BUSTER_PAIR_COST;

export type RemoteThreatMode = "none" | "core_only" | "invader_raid" | "player_or_guard";

export interface RemoteThreatAssessment {
  mode: RemoteThreatMode;
  invaderCount: number;
  hostileAttackDps: number;
  hostileRangedDps: number;
  hostileHealHps: number;
  hostileTotalHits: number;
  hasStrongHealer: boolean;
  needsReinforcement: boolean;
}

const EMPTY_ASSESSMENT: RemoteThreatAssessment = {
  mode: "none",
  invaderCount: 0,
  hostileAttackDps: 0,
  hostileRangedDps: 0,
  hostileHealHps: 0,
  hostileTotalHits: 0,
  hasStrongHealer: false,
  needsReinforcement: false,
};

function getHostileCreepsInRoom(room: Room): Creep[] {
  const ctx = getTickContextService().getRoomContext(room);
  return ctx ? ctx.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
}

function getHostileStructuresInRoom(room: Room): Structure[] {
  const ctx = getTickContextService().getRoomContext(room);
  return ctx ? ctx.getHostileStructures() : room.find(FIND_HOSTILE_STRUCTURES);
}

function getBoostMultiplier(part: BodyPartDefinition, kind: typeof ATTACK | typeof RANGED_ATTACK | typeof HEAL): number {
  if (!part.boost) return 1;
  if (kind === ATTACK) {
    return (BOOSTS.attack as Record<string, { attack?: number }>)[part.boost]?.attack ?? 1;
  }
  if (kind === RANGED_ATTACK) {
    return (BOOSTS.ranged_attack as Record<string, { rangedAttack?: number }>)[part.boost]?.rangedAttack ?? 1;
  }
  return (BOOSTS.heal as Record<string, { heal?: number }>)[part.boost]?.heal ?? 1;
}

function getActivePartPower(
  creep: Creep,
  part: typeof ATTACK | typeof RANGED_ATTACK | typeof HEAL,
  basePower: number,
): number {
  if (Array.isArray(creep.body) && creep.body.length > 0) {
    let total = 0;
    for (const bp of creep.body) {
      if (bp.type === part && bp.hits > 0) {
        total += basePower * getBoostMultiplier(bp, part);
      }
    }
    return total;
  }
  if (typeof creep.getActiveBodyparts === "function") {
    return creep.getActiveBodyparts(part) * basePower;
  }
  return 0;
}

function maxSingleDefenderRangedDps(sourceRoomName: string): number {
  const sourceRoom = Game.rooms[sourceRoomName];
  const capacity = sourceRoom ? creepEnergyCapacity(sourceRoom) : 5600;
  const full = buildFullDefenderBody(capacity);
  return full.filter(part => part === RANGED_ATTACK).length * RANGED_ATTACK_POWER;
}

export function assessRemoteThreat(
  room: Room | undefined,
  task: RemoteMiningTask | undefined,
): RemoteThreatAssessment {
  if (!task) {
    return { ...EMPTY_ASSESSMENT };
  }

  if (task.defenseReason === "player_aggression" || !!remoteGuardEnemy(task)) {
    return { ...EMPTY_ASSESSMENT, mode: "player_or_guard" };
  }

  if (room) {
    const invaders = getHostileCreepsInRoom(room).filter(
      creep => (creep.owner as { username?: string } | undefined)?.username === INVADER_USERNAME,
    );

    if (invaders.length > 0) {
      let hostileAttackDps = 0;
      let hostileRangedDps = 0;
      let hostileHealHps = 0;
      let hostileTotalHits = 0;

      for (const invader of invaders) {
        hostileAttackDps += getActivePartPower(invader, ATTACK, ATTACK_POWER);
        hostileRangedDps += getActivePartPower(invader, RANGED_ATTACK, RANGED_ATTACK_POWER);
        hostileHealHps += getActivePartPower(invader, HEAL, HEAL_POWER);
        hostileTotalHits += invader.hits ?? 0;
      }

      const singleMaxDps = Math.max(40, maxSingleDefenderRangedDps(task.sourceRoom));
      const hasStrongHealer = hostileHealHps >= 72;
      const needsReinforcement =
        invaders.length >= 2 &&
        (hostileHealHps >= singleMaxDps * 0.6 ||
          hostileRangedDps >= 120 ||
          (invaders.length >= 3 && hostileHealHps >= 48));

      return {
        mode: "invader_raid",
        invaderCount: invaders.length,
        hostileAttackDps,
        hostileRangedDps,
        hostileHealHps,
        hostileTotalHits,
        hasStrongHealer,
        needsReinforcement,
      };
    }

    const hasLevel0Core = getHostileStructuresInRoom(room).some(
      structure =>
        structure.structureType === STRUCTURE_INVADER_CORE &&
        (structure as StructureInvaderCore).level === 0,
    );
    if (hasLevel0Core) {
      return { ...EMPTY_ASSESSMENT, mode: "core_only" };
    }
  }

  if (task.defenseReason === "npc_invader_core") {
    return { ...EMPTY_ASSESSMENT, mode: "core_only" };
  }

  if (task.defenseReason === "npc_invader") {
    // 无视野时按中等单兵入侵估算，避免误出过小或过满的防守体型。
    return {
      mode: "invader_raid",
      invaderCount: 1,
      hostileAttackDps: 90,
      hostileRangedDps: 40,
      hostileHealHps: 24,
      hostileTotalHits: 1500,
      hasStrongHealer: false,
      needsReinforcement: false,
    };
  }

  return { ...EMPTY_ASSESSMENT };
}

export function buildInvaderCoreBusterBody(capacity: number): BodyPartConstant[] {
  const pairs = Math.max(1, Math.min(MAX_CORE_BUSTER_PAIRS, Math.floor(capacity / CORE_BUSTER_PAIR_COST)));
  return [
    ...Array<BodyPartConstant>(pairs).fill(ATTACK),
    ...Array<BodyPartConstant>(pairs).fill(MOVE),
  ];
}

export function buildFullDefenderBody(capacity: number): BodyPartConstant[] {
  const rangedCost = BODYPART_COST[RANGED_ATTACK];
  const healCost = BODYPART_COST[HEAL];
  const moveCost = BODYPART_COST[MOVE];
  const minFull = rangedCost + healCost + moveCost * 2;

  if (capacity < minFull) {
    return [RANGED_ATTACK, MOVE];
  }

  let bestSlots = 0;
  for (let slots = 25; slots >= 2; slots--) {
    const healCount = Math.max(1, Math.round(slots * 0.3));
    const rangedCount = slots - healCount;
    if (rangedCount < 1) continue;
    if (rangedCount + healCount + slots > MAX_BODY_SIZE) continue;
    const totalCost = rangedCount * rangedCost + healCount * healCost + slots * moveCost;
    if (totalCost <= capacity) {
      bestSlots = slots;
      break;
    }
  }

  if (bestSlots === 0) {
    return [RANGED_ATTACK, MOVE, MOVE, HEAL];
  }

  const healCount = Math.max(1, Math.round(bestSlots * 0.3));
  const rangedCount = bestSlots - healCount;
  // HEAL 放末尾，挨打时尽量保留治疗能力。
  return [
    ...Array<BodyPartConstant>(rangedCount).fill(RANGED_ATTACK),
    ...Array<BodyPartConstant>(bestSlots).fill(MOVE),
    ...Array<BodyPartConstant>(healCount).fill(HEAL),
  ];
}

export function buildThreatScaledDefenderBody(
  capacity: number,
  assessment: RemoteThreatAssessment,
): BodyPartConstant[] {
  if (assessment.mode === "core_only") {
    return buildInvaderCoreBusterBody(capacity);
  }

  if (assessment.mode === "player_or_guard" || assessment.mode === "none") {
    return buildFullDefenderBody(capacity);
  }

  const rangedCost = BODYPART_COST[RANGED_ATTACK];
  const healCost = BODYPART_COST[HEAL];
  const moveCost = BODYPART_COST[MOVE];
  const minFull = rangedCost + healCost + moveCost * 2;

  if (capacity < minFull) {
    return [RANGED_ATTACK, MOVE];
  }

  let desiredRanged = Math.max(4, Math.ceil((assessment.hostileHealHps * 1.65 + 40) / RANGED_ATTACK_POWER));
  let desiredHeal = Math.max(
    2,
    Math.ceil((assessment.hostileRangedDps * 1.35 + (assessment.hostileAttackDps > 0 ? 12 : 0)) / HEAL_POWER),
  );

  // 单兵最多 25 个战斗部件 + 25 MOVE = 50 部件。
  if (desiredRanged + desiredHeal > 25) {
    const scale = 25 / (desiredRanged + desiredHeal);
    desiredHeal = Math.max(2, Math.round(desiredHeal * scale));
    desiredRanged = Math.max(1, 25 - desiredHeal);
  }

  const computeCost = (ranged: number, heal: number): number =>
    ranged * rangedCost + heal * healCost + (ranged + heal) * moveCost;

  while (computeCost(desiredRanged, desiredHeal) > capacity && desiredRanged + desiredHeal > 2) {
    if (desiredRanged > desiredHeal && desiredRanged > 1) {
      desiredRanged--;
    } else if (desiredHeal > 1) {
      desiredHeal--;
    } else if (desiredRanged > 1) {
      desiredRanged--;
    } else {
      break;
    }
  }

  if (computeCost(desiredRanged, desiredHeal) > capacity) {
    return [RANGED_ATTACK, MOVE];
  }

  const moveCount = desiredRanged + desiredHeal;
  return [
    ...Array<BodyPartConstant>(desiredRanged).fill(RANGED_ATTACK),
    ...Array<BodyPartConstant>(moveCount).fill(MOVE),
    ...Array<BodyPartConstant>(desiredHeal).fill(HEAL),
  ];
}
