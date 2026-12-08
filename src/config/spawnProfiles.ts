import { creepEnergyCapacity } from "@/runtime/spawnEnergy";
import { SIEGE_BODIES } from "@/runtime/war/siegeRoster";
import type { RoleName } from "@/types/system";
import { COLONIZATION_UPGRADER_BODY } from "@/config/colonizationSupport";
import {
  POWER_BANK_BODY_RCL6,
  POWER_BANK_BODY_RCL7,
  POWER_BANK_BODY_RCL8,
} from "@/runtime/powerBankConstants";
import { buildStandardCarrierBody } from "@/runtime/carrierBodyPolicy";
import { getRegenSourceLevelForRoom } from "@/runtime/powerCreepControl";
import { DEPOSIT_BODY } from "@/runtime/depositViability";

type SpawnBodyGenerator = (room: Room) => BodyPartConstant[];

const MAX_BODY_SIZE = 50;

export const HUB_UPGRADER_BODY: BodyPartConstant[] = [
  ...Array(15).fill(WORK),
  ...Array(5).fill(CARRY),
  ...Array(10).fill(MOVE),
];

function clampByCapacity(parts: BodyPartConstant[], room: Room): BodyPartConstant[] {
  const result: BodyPartConstant[] = [];
  const capacity = creepEnergyCapacity(room);
  let total = 0;

  for (const part of parts) {
    if (result.length >= MAX_BODY_SIZE) {
      break;
    }
    const cost = BODYPART_COST[part];
    if (total + cost > capacity) {
      break;
    }
    total += cost;
    result.push(part);
  }

  return result.length > 0 ? result : [WORK, CARRY, MOVE];
}

function oneOneOneBody(room: Room): BodyPartConstant[] {
  const tripletCost = BODYPART_COST[WORK] + BODYPART_COST[CARRY] + BODYPART_COST[MOVE];
  // 按完整组限制体型，避免 50 节截断把最后一组的 MOVE 切掉。
  const tripletCount = Math.max(1, Math.min(
    Math.floor(MAX_BODY_SIZE / 3),
    Math.floor(creepEnergyCapacity(room) / tripletCost),
  ));
  const parts: BodyPartConstant[] = [];

  for (let i = 0; i < tripletCount; i++) {
    parts.push(WORK, CARRY, MOVE);
  }

  return clampByCapacity(parts, room);
}

function twoToOneWorkMoveBody(room: Room): BodyPartConstant[] {
  const unitCost = BODYPART_COST[WORK] * 2 + BODYPART_COST[MOVE];
  const maxUnitsByBodySize = Math.floor(MAX_BODY_SIZE / 3);
  const unitCount = Math.max(
    1,
    Math.min(
      maxUnitsByBodySize,
      Math.floor(creepEnergyCapacity(room) / unitCost),
    ),
  );
  const parts: BodyPartConstant[] = [];

  for (let i = 0; i < unitCount; i++) {
    parts.push(WORK, WORK, MOVE);
  }

  return clampByCapacity(parts, room);
}

const FIXED_MINER_BODY: BodyPartConstant[] = [WORK, WORK, WORK, WORK, WORK, MOVE, MOVE, MOVE];
const BASE_LINK_MINER_WORK_PARTS = 6;
const LINK_MINER_CARRY_PARTS = 8;
const LINK_MINER_NON_MOVE_PARTS_PER_MOVE = 2;
const COLONIZER_HARVESTER_BODY: BodyPartConstant[] = [
  WORK,
  WORK,
  WORK,
  WORK,
  WORK,
  MOVE,
  MOVE,
  MOVE,
  MOVE,
  MOVE,
];

export function getHarvesterBody(room: Room): BodyPartConstant[] {
  const fixedBodyCost = FIXED_MINER_BODY.reduce((sum, part) => sum + BODYPART_COST[part], 0);
  if (creepEnergyCapacity(room) >= fixedBodyCost) {
    return [...FIXED_MINER_BODY];
  }

  // 两个 WORK 一组之后，先用余量补一个 WORK，再补 MOVE。350 容量即可多采 2 能量/tick。
  return clampByCapacity([...twoToOneWorkMoveBody(room), WORK, MOVE], room);
}

export function getLinkMinerWorkPartsForRegenSourceLevel(level: number): number {
  const normalizedLevel = Math.max(0, Math.min(
    POWER_INFO[PWR_REGEN_SOURCE].effect.length,
    Math.floor(level),
  ));
  if (normalizedLevel <= 0) {
    return BASE_LINK_MINER_WORK_PARTS;
  }

  const sourceEnergyPerTick = SOURCE_ENERGY_CAPACITY / ENERGY_REGEN_TIME;
  const regenEnergyPerTick = POWER_INFO[PWR_REGEN_SOURCE].effect[normalizedLevel - 1]
    / POWER_INFO[PWR_REGEN_SOURCE].period;
  return Math.max(
    BASE_LINK_MINER_WORK_PARTS,
    Math.ceil((sourceEnergyPerTick + regenEnergyPerTick) / HARVEST_POWER),
  );
}

export function getLinkMinerBodyForRegenSourceLevel(level: number): BodyPartConstant[] {
  const workParts = getLinkMinerWorkPartsForRegenSourceLevel(level);
  const moveParts = Math.ceil(
    (workParts + LINK_MINER_CARRY_PARTS) / LINK_MINER_NON_MOVE_PARTS_PER_MOVE,
  );

  return [
    ...Array<BodyPartConstant>(workParts).fill(WORK),
    ...Array<BodyPartConstant>(LINK_MINER_CARRY_PARTS).fill(CARRY),
    ...Array<BodyPartConstant>(moveParts).fill(MOVE),
  ];
}

export function getLinkMinerBody(room: Room): BodyPartConstant[] {
  return getLinkMinerBodyForRegenSourceLevel(getRegenSourceLevelForRoom(room.name));
}

function homeDefenderBody(room: Room): BodyPartConstant[] {
  const unitCost = BODYPART_COST[ATTACK] + BODYPART_COST[MOVE];
  const unitCount = Math.max(1, Math.min(25, Math.floor(creepEnergyCapacity(room) / unitCost)));
  const parts: BodyPartConstant[] = [];

  for (let i = 0; i < unitCount; i++) {
    parts.push(ATTACK, MOVE);
  }

  return clampByCapacity(parts, room);
}

function meleeAttackBody(room: Room): BodyPartConstant[] {
  const unitCost = BODYPART_COST[TOUGH] + BODYPART_COST[ATTACK] + BODYPART_COST[MOVE] * 2;
  const unitCount = Math.max(1, Math.min(10, Math.floor(creepEnergyCapacity(room) / unitCost)));
  const parts: BodyPartConstant[] = [];

  for (let i = 0; i < unitCount; i++) {
    parts.push(TOUGH, ATTACK, MOVE, MOVE);
  }

  return clampByCapacity(parts, room);
}

function healerBody(room: Room): BodyPartConstant[] {
  const pairCost = BODYPART_COST[HEAL] + BODYPART_COST[MOVE];
  const pairCount = Math.max(1, Math.min(8, Math.floor(creepEnergyCapacity(room) / pairCost)));
  const parts: BodyPartConstant[] = [];

  for (let i = 0; i < pairCount; i++) {
    parts.push(HEAL, MOVE);
  }

  return clampByCapacity(parts, room);
}

function powerBankScoutBody(): BodyPartConstant[] {
  return [MOVE];
}

function powerBankAttackerBody(room: Room): BodyPartConstant[] {
  const rcl = room.controller?.level ?? 0;
  if (rcl >= 8) return [...POWER_BANK_BODY_RCL8.attacker];
  if (rcl >= 7) return [...POWER_BANK_BODY_RCL7.attacker];
  return [...POWER_BANK_BODY_RCL6.attacker];
}

function powerBankHealerBody(room: Room): BodyPartConstant[] {
  const rcl = room.controller?.level ?? 0;
  if (rcl >= 8) return [...POWER_BANK_BODY_RCL8.healer];
  if (rcl >= 7) return [...POWER_BANK_BODY_RCL7.healer];
  return [...POWER_BANK_BODY_RCL6.healer];
}

function powerBankHaulerBody(room: Room): BodyPartConstant[] {
  const pairCost = BODYPART_COST[CARRY] + BODYPART_COST[MOVE];
  const pairCount = Math.max(1, Math.min(25, Math.floor(creepEnergyCapacity(room) / pairCost)));
  const parts: BodyPartConstant[] = [];

  for (let i = 0; i < pairCount; i++) {
    parts.push(CARRY, MOVE);
  }

  return clampByCapacity(parts, room);
}

function remoteDefenderBody(room: Room): BodyPartConstant[] {
  const capacity = creepEnergyCapacity(room);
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
    const totalParts = rangedCount + healCount + slots;
    if (totalParts > MAX_BODY_SIZE) continue;
    const totalCost = rangedCount * rangedCost + healCount * healCost + slots * moveCost;
    if (totalCost <= capacity) {
      bestSlots = slots;
      break;
    }
  }

  if (bestSlots === 0) {
    return [RANGED_ATTACK, HEAL, MOVE, MOVE];
  }

  const healCount = Math.max(1, Math.round(bestSlots * 0.3));
  const rangedCount = bestSlots - healCount;

  const parts: BodyPartConstant[] = [];
  for (let i = 0; i < rangedCount; i++) parts.push(RANGED_ATTACK);
  for (let i = 0; i < healCount; i++) parts.push(HEAL);
  for (let i = 0; i < bestSlots; i++) parts.push(MOVE);

  return parts;
}

function remoteWorkerBody(room: Room): BodyPartConstant[] {
  const tripletCost = BODYPART_COST[WORK] + BODYPART_COST[CARRY] + BODYPART_COST[MOVE];
  const maxTriplets = 10;
  const tripletCount = Math.max(1, Math.min(maxTriplets, Math.floor(creepEnergyCapacity(room) / tripletCost)));
  const parts: BodyPartConstant[] = [];

  for (let i = 0; i < tripletCount; i++) {
    parts.push(WORK, CARRY, MOVE);
  }

  return clampByCapacity(parts, room);
}

function remoteMiningCarrierBody(room: Room): BodyPartConstant[] {
  // 满载走公路时，一个 MOVE 可带两个 CARRY。
  const maxCarry = Math.floor(MAX_BODY_SIZE * 2 / 3);
  const capacity = creepEnergyCapacity(room);
  for (let carry = maxCarry; carry > 0; carry--) {
    const move = Math.ceil(carry / 2);
    if (carry * BODYPART_COST[CARRY] + move * BODYPART_COST[MOVE] <= capacity) {
      return [...Array<BodyPartConstant>(carry).fill(CARRY), ...Array<BodyPartConstant>(move).fill(MOVE)];
    }
  }
  return [];
}

function remoteMiningReserverBody(room: Room): BodyPartConstant[] {
  const pairCost = BODYPART_COST[CLAIM] + BODYPART_COST[MOVE];
  const maxPairs = Math.max(1, Math.min(3, Math.floor(creepEnergyCapacity(room) / pairCost)));
  const parts: BodyPartConstant[] = [];
  for (let i = 0; i < maxPairs; i++) {
    parts.push(CLAIM, MOVE);
  }
  return clampByCapacity(parts, room);
}

export const spawnProfiles: Record<RoleName, SpawnBodyGenerator> = {
  harvester: (room) => getHarvesterBody(room),
  mineralHarvester: twoToOneWorkMoveBody,
  miner: getLinkMinerBody,
  carrier: (room) => buildStandardCarrierBody(creepEnergyCapacity(room)),
  worker: oneOneOneBody,
  upgrader: () => [...HUB_UPGRADER_BODY],
  hubUpgrader: () => [...HUB_UPGRADER_BODY],
  scout: () => [MOVE],
  claimer: () => [CLAIM, MOVE],
  colonizerHarvester: () => [...COLONIZER_HARVESTER_BODY],
  colonizerWorker: oneOneOneBody,
  colonizerUpgrader: () => [...COLONIZATION_UPGRADER_BODY],
  meleeAttacker: meleeAttackBody,
  siegeUnit: () => [...SIEGE_BODIES.escort],
  healer: healerBody,
  homeDefender: homeDefenderBody,
  warGuard: room => {
    // 每个非 MOVE 部件配一个 MOVE。保留后排治疗，普通驻军不申请强化矿。
    const tiers = [[5,11,9],[4,9,7],[3,7,5],[2,5,3],[2,4,2],[1,2,1],[1,1,1]];
    for (const [melee,ranged,heal] of tiers) {
      const move = melee + ranged + heal;
      const cost = melee * BODYPART_COST[ATTACK] + ranged * BODYPART_COST[RANGED_ATTACK] +
        heal * BODYPART_COST[HEAL] + move * BODYPART_COST[MOVE];
      if (cost <= creepEnergyCapacity(room)) return [
        ...Array(melee).fill(ATTACK), ...Array(ranged).fill(RANGED_ATTACK), ...Array(move).fill(MOVE), ...Array(heal).fill(HEAL),
      ];
    }
    return [RANGED_ATTACK,MOVE];
  },
  crossShardClaimer: () => [CLAIM, MOVE],
  crossShardColonizerHarvester: () => [...COLONIZER_HARVESTER_BODY],
  crossShardColonizerWorker: oneOneOneBody,
  flagScout: () => [MOVE],
  remoteCarrier: (room) => buildStandardCarrierBody(creepEnergyCapacity(room)),
  remoteMiningCarrier: remoteMiningCarrierBody,
  remoteMiningReserver: remoteMiningReserverBody,
  powerBankScout: powerBankScoutBody,
  powerBankAttacker: powerBankAttackerBody,
  powerBankHealer: powerBankHealerBody,
  powerBankHauler: powerBankHaulerBody,
  depositHarvester: () => [...DEPOSIT_BODY],
  remoteWorker: remoteWorkerBody,
  remoteDefender: remoteDefenderBody,
};
