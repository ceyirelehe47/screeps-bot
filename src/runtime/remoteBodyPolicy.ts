import { assessRemoteThreat, buildThreatScaledDefenderBody } from "@/runtime/remoteDefensePolicy";
import { getTickContextService } from "@/runtime/runtimeServices";
import { creepEnergyCapacity } from "@/runtime/spawnEnergy";
import type { CreepConfig } from "@/types/system";
import type { RemoteMiningTask } from "@/runtime/remoteMining";

const MAX_BODY_SIZE = 50;
const REMOTE_CARRIER_MIN_CARRY = 8;
const REMOTE_CARRIER_MAX_CARRY = Math.floor((MAX_BODY_SIZE * 2) / 3);
const REMOTE_RESERVER_MAX_PAIRS = 6;
const RESERVER_PAIR_COST = BODYPART_COST[CLAIM] + BODYPART_COST[MOVE];

// 6W 1C 3M = 800e: 12e/t 采完 3000 矿仅需 250 tick，留 50 tick 空窗免费自修矿箱；空载走公路 0 疲劳。
const REMOTE_HARVESTER_BODY_FULL: BodyPartConstant[] = [
  WORK, WORK, WORK, WORK, WORK, WORK,
  CARRY,
  MOVE, MOVE, MOVE,
];

// 5W 1C 3M = 700e: 中低容量母房兼容体型，同样自带修箱能力。
const REMOTE_HARVESTER_BODY_MID: BodyPartConstant[] = [
  WORK, WORK, WORK, WORK, WORK,
  CARRY,
  MOVE, MOVE, MOVE,
];

// 3W 6C 5M = 850e: 满载 9 非 MOVE / 5 MOVE，公路 0 疲劳；用于无工地时的日常路/箱维护。
const REMOTE_MAINTENANCE_WORKER_FULL: BodyPartConstant[] = [
  WORK, WORK, WORK,
  CARRY, CARRY, CARRY, CARRY, CARRY, CARRY,
  MOVE, MOVE, MOVE, MOVE, MOVE,
];

// 2W 4C 3M = 550e: 低容量维护体型。
const REMOTE_MAINTENANCE_WORKER_SMALL: BodyPartConstant[] = [
  WORK, WORK,
  CARRY, CARRY, CARRY, CARRY,
  MOVE, MOVE, MOVE,
];

function getBodyCost(parts: readonly BodyPartConstant[]): number {
  return parts.reduce((sum, part) => sum + BODYPART_COST[part], 0);
}

export function buildDistanceSizedRemoteCarrierBody(
  capacity: number,
  oneWayDistance: number,
  energyPerTick: number = 10,
): BodyPartConstant[] | null {
  if (!Number.isFinite(oneWayDistance) || oneWayDistance <= 0) {
    return null;
  }
  const roundTripTicks = oneWayDistance * 2 + 4;
  const desiredCarry = Math.max(
    REMOTE_CARRIER_MIN_CARRY,
    Math.min(
      REMOTE_CARRIER_MAX_CARRY,
      Math.ceil((energyPerTick * roundTripTicks * 1.15) / CARRY_CAPACITY),
    ),
  );

  for (let carry = desiredCarry; carry > 0; carry--) {
    const move = Math.ceil(carry / 2);
    if (carry + move > MAX_BODY_SIZE) continue;
    const cost = carry * BODYPART_COST[CARRY] + move * BODYPART_COST[MOVE];
    if (cost <= capacity) {
      return [
        ...Array<BodyPartConstant>(carry).fill(CARRY),
        ...Array<BodyPartConstant>(move).fill(MOVE),
      ];
    }
  }
  return null;
}

export function buildRemoteReserverBody(capacity: number): BodyPartConstant[] | null {
  const pairs = Math.min(REMOTE_RESERVER_MAX_PAIRS, Math.floor(capacity / RESERVER_PAIR_COST));
  if (pairs < 2) {
    return null;
  }
  const parts: BodyPartConstant[] = [];
  for (let i = 0; i < pairs; i++) {
    parts.push(CLAIM, MOVE);
  }
  return parts;
}

function hasMyConstructionSites(room: Room | undefined): boolean {
  if (!room) return false;
  const ctx = getTickContextService().getRoomContext(room);
  const sites = ctx ? ctx.getConstructionSites() : room.find(FIND_CONSTRUCTION_SITES);
  return sites.some(site => site.my);
}

/**
 * 外矿角色按实际运距、施工/维护状态与敌方威胁动态选型，不把静态 body 写进 creepConfigs，
 * 既减小 Memory 序列化开销，又兼容显式 config.body 覆盖和基础 spawnProfiles 契约。
 */
export function resolveRemoteMiningBody(
  room: Room,
  configName: string,
  config: CreepConfig,
): BodyPartConstant[] | null {
  if (config.body && config.body.length > 0) {
    return null;
  }
  if (!configName.includes(":remoteMine:")) {
    return null;
  }

  const [, kind, targetRoom] = configName.split(":");
  if (kind !== "remoteMine" || !targetRoom) {
    return null;
  }

  const capacity = creepEnergyCapacity(room);
  const task: RemoteMiningTask | undefined = Memory.data?.remoteMining?.[targetRoom];

  if (config.role === "colonizerHarvester") {
    if (capacity >= getBodyCost(REMOTE_HARVESTER_BODY_FULL)) {
      return [...REMOTE_HARVESTER_BODY_FULL];
    }
    if (capacity >= getBodyCost(REMOTE_HARVESTER_BODY_MID)) {
      return [...REMOTE_HARVESTER_BODY_MID];
    }
    return null;
  }

  if (config.role === "remoteMiningCarrier") {
    const sourceId = config.args[1];
    const distance = sourceId ? task?.sourceDistances?.[sourceId] : undefined;
    if (distance === undefined) {
      return null;
    }
    const energyPerTick = (room.controller?.level ?? 8) >= 4 ? 10 : 5;
    return buildDistanceSizedRemoteCarrierBody(capacity, distance, energyPerTick);
  }

  if (config.role === "remoteWorker") {
    const visibleTarget = Game.rooms[targetRoom];
    // 只有可见且无己方工地时才切到轻量维护体型；新建/重建期沿用全尺寸建造体。
    if (visibleTarget && !hasMyConstructionSites(visibleTarget)) {
      if (capacity >= getBodyCost(REMOTE_MAINTENANCE_WORKER_FULL)) {
        return [...REMOTE_MAINTENANCE_WORKER_FULL];
      }
      if (capacity >= getBodyCost(REMOTE_MAINTENANCE_WORKER_SMALL)) {
        return [...REMOTE_MAINTENANCE_WORKER_SMALL];
      }
    }
    return null;
  }

  if (config.role === "remoteMiningReserver") {
    return buildRemoteReserverBody(capacity);
  }

  if (config.role === "remoteDefender") {
    const assessment = assessRemoteThreat(Game.rooms[targetRoom], task);
    return buildThreatScaledDefenderBody(capacity, assessment);
  }

  return null;
}
