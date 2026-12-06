import { earlyRemoteMiningEnabled, hasRecentHomeUnload } from "@/runtime/openingRemoteEconomy";
import { spawnProfiles } from "@/config/spawnProfiles";
import { getCreepConfigService } from "@/runtime/runtimeServices";
import { hasSourceAdjacentLink } from "@/runtime/sourceLink";
import { isRoomInReserveMode } from "@/runtime/roomReserve";
import { peekWorkerTasksByRoom } from "@/runtime/workerTaskPool";
import { formatRoomWorkforceConfigName } from "@/runtime/roomWorkforceIdentity";
import { shouldPauseNativeMineralHarvest } from "@/runtime/mineralHarvestPolicy";

const DEFAULT_WORKER_MAX = 8;
const DEFAULT_WORKER_BASE = 1;

type SourceWorkerRole = "harvester" | "miner";
export type WorkerConstructionTier = 0 | 1 | 2 | 3;

export type ConstructionTierEffect =
  | { readonly kind: "preserve" }
  | { readonly kind: "set"; readonly value: WorkerConstructionTier };

export type ManagedWorkforceConfigSpec =
  | {
      readonly kind: "source";
      readonly configName: string;
      readonly role: SourceWorkerRole;
      readonly args: readonly [Id<Source>];
      readonly source: Source;
      readonly deprecatedConfigName: string;
    }
  | {
      readonly kind: "mineral";
      readonly configName: string;
      readonly role: "mineralHarvester";
      readonly args: readonly [Id<Mineral>];
      readonly mineralId: Id<Mineral>;
    }
  | {
      readonly kind: "carrier";
      readonly configName: string;
      readonly role: "carrier";
      readonly args: readonly [];
      readonly slot: number;
    }
  | {
      readonly kind: "worker";
      readonly configName: string;
      readonly role: "worker";
      readonly args: readonly [];
      readonly slot: number;
    };

export interface RoomWorkforceInventory {
  readonly roomName: string;
  readonly reserveMode: boolean;
  readonly constructionTierEffect: ConstructionTierEffect;
  readonly configs: readonly ManagedWorkforceConfigSpec[];
}

interface WorkerCountDecision {
  readonly count: number;
  readonly constructionTierEffect: Extract<ConstructionTierEffect, { kind: "set" }>;
}

function isMineralEligibleForHarvest(mineral: Mineral): boolean {
  if (mineral.mineralAmount <= 0) {
    return false;
  }

  const structures = mineral.pos.findInRange(FIND_STRUCTURES, 1);
  const hasExtractor = structures.some(structure => structure.structureType === STRUCTURE_EXTRACTOR
    && (typeof structure.isActive !== "function" || structure.isActive()));
  const hasContainer = structures.some((structure) => structure.structureType === STRUCTURE_CONTAINER);
  return hasExtractor && hasContainer;
}

export function getEligibleMineralIds(room: Room): Id<Mineral>[] {
  return room
    .find(FIND_MINERALS)
    .filter((mineral) =>
      isMineralEligibleForHarvest(mineral) &&
      !shouldPauseNativeMineralHarvest(room, mineral.mineralType),
    )
    .map((mineral) => mineral.id);
}

function clamp(value: number, minValue: number, maxValue: number): number {
  return Math.max(minValue, Math.min(maxValue, value));
}

function hasNormalRepairTask(room: Room): boolean {
  const tasks = peekWorkerTasksByRoom(room.name);
  if (Object.keys(tasks).length === 0) {
    return false;
  }

  return Object.values(tasks).some((task) => task.type === "repair" && task.repairMode === "normal" && task.status === "active");
}

function getConstructionTierWithHysteresis(
  previousTier: RoomMemory["workerConstructionTier"],
  constructionCount: number,
): WorkerConstructionTier {
  let tier: WorkerConstructionTier;
  if (previousTier === undefined) {
    if (constructionCount >= 15) {
      tier = 3;
    } else if (constructionCount >= 6) {
      tier = 2;
    } else if (constructionCount >= 1) {
      tier = 1;
    } else {
      tier = 0;
    }
  } else {
    tier = previousTier;
  }

  if (tier < 1 && constructionCount >= 1) {
    tier = 1;
  }
  if (tier >= 1 && constructionCount <= 0) {
    tier = 0;
  }

  if (tier < 2 && constructionCount >= 6) {
    tier = 2;
  }
  if (tier >= 2 && constructionCount <= 4) {
    tier = 1;
  }

  if (tier < 3 && constructionCount >= 15) {
    tier = 3;
  }
  if (tier >= 3 && constructionCount <= 12) {
    tier = 2;
  }

  return tier;
}

export function getWorkerCap(): number {
  const configured = Memory.cfg?.worker?.maxPerRoom;
  const cap = typeof configured === "number" ? configured : DEFAULT_WORKER_MAX;
  return clamp(cap, 1, 10);
}

/** RCL2–3 外矿已回款时，用出生点余粮和控制器旁的容器存量供养额外工人。 */
function getFreightFundedWorkers(room: Room, base: number, cap: number): number {
  const imported = Object.values(Memory.data?.remoteMining ?? {}).some(task =>
    task.sourceRoom === room.name && hasRecentHomeUnload(task));
  if (!imported) return 0;
  const spawns = room.find(FIND_MY_SPAWNS);
  let available = room.find(FIND_DROPPED_RESOURCES).reduce((sum, pile) =>
    sum + (pile.resourceType === RESOURCE_ENERGY && spawns.some(spawn => spawn.pos.inRangeTo(pile.pos, 2)) ? pile.amount : 0), 0);
  // 给常规阵容留下完整的一次孵化补能，只有余量才用于新增岗位。
  available -= room.energyCapacityAvailable;
  if (available <= 0) return 0;

  const controller = room.controller;
  if (controller) {
    for (const structure of room.find(FIND_STRUCTURES)) {
      if (structure.structureType === STRUCTURE_CONTAINER && controller.pos.inRangeTo(structure.pos, 3)) {
        available += structure.store.getUsedCapacity(RESOURCE_ENERGY);
      }
    }
  }
  const lifetime = spawnProfiles.worker(room).reduce((energy, part) =>
    energy + BODYPART_COST[part] + (part === WORK ? CREEP_LIFE_TIME : 0), 0);
  let extra = 0;
  while (extra < 2 && base + extra < cap) {
    const slot = formatRoomWorkforceConfigName(room.name, "worker", base + extra);
    const existing = getCreepConfigService().get(slot)?.roomName === room.name;
    if (available < (existing ? lifetime / 2 : lifetime)) break;
    available -= lifetime;
    extra++;
  }
  return extra;
}

function getDesiredWorkerCountDecision(room: Room): WorkerCountDecision {
  const cap = getWorkerCap();
  const rcl = room.controller?.level ?? 1;
  if (rcl >= 8) {
    return {
      count: 1,
      constructionTierEffect: { kind: "set", value: 0 },
    };
  }

  let desired = rcl < 4 ? 6 - rcl : DEFAULT_WORKER_BASE;

  const constructionCount = room.find(FIND_CONSTRUCTION_SITES).length;
  const constructionTier = getConstructionTierWithHysteresis(
    room.memory.workerConstructionTier,
    constructionCount,
  );
  desired += constructionTier;

  if (hasNormalRepairTask(room)) {
    desired += 1;
  }

  if ((rcl === 2 || rcl === 3) && desired < cap && !room.storage &&
      earlyRemoteMiningEnabled(room.name) && !isRoomInReserveMode(room.name)) {
    desired += getFreightFundedWorkers(room, desired, cap);
  }

  return {
    count: clamp(desired, 1, cap),
    constructionTierEffect: { kind: "set", value: constructionTier },
  };
}

export function applyRoomWorkforceConstructionTierEffect(
  room: Room,
  effect: ConstructionTierEffect,
): void {
  if (effect.kind === "set") {
    room.memory.workerConstructionTier = effect.value;
  }
}

export function getDesiredWorkerCount(room: Room): number {
  const decision = getDesiredWorkerCountDecision(room);
  applyRoomWorkforceConstructionTierEffect(room, decision.constructionTierEffect);
  return decision.count;
}

export function buildRoomWorkforceInventory(room: Room): RoomWorkforceInventory {
  const configs: ManagedWorkforceConfigSpec[] = [];

  const sources = room.find(FIND_SOURCES);
  for (const source of sources) {
    const role: SourceWorkerRole = hasSourceAdjacentLink(source) ? "miner" : "harvester";
    const deprecatedRole: SourceWorkerRole = role === "miner" ? "harvester" : "miner";
    configs.push({
      kind: "source",
      configName: formatRoomWorkforceConfigName(room.name, role, source.id),
      role,
      args: [source.id],
      source,
      deprecatedConfigName: formatRoomWorkforceConfigName(room.name, deprecatedRole, source.id),
    });
  }

  const mineralIds = getEligibleMineralIds(room);
  for (const mineralId of mineralIds) {
    configs.push({
      kind: "mineral",
      configName: formatRoomWorkforceConfigName(room.name, "mineralHarvester", mineralId),
      role: "mineralHarvester",
      args: [mineralId],
      mineralId,
    });
  }

  // 持续攻城要同时装填大身体的 Spawn、矿物与实验室能量。战役退役后走常规岗位回收。
  const rcl = room.controller?.level ?? 0;
  const siegeSupply = rcl >= 7 && Object.values(Memory.data?.war ?? {}).some(task =>
    task.sourceRoom === room.name && task.squad === "siege" && task.oneShot === false &&
    (task.status === "staging" || task.status === "clearing"));
  const carrierCount = siegeSupply ? 3 : rcl <= 4 ? 2 : 1;
  for (let i = 0; i < carrierCount; i++) {
    configs.push({
      kind: "carrier",
      configName: formatRoomWorkforceConfigName(room.name, "carrier", i),
      role: "carrier",
      args: [],
      slot: i,
    });
  }

  const reserveMode = isRoomInReserveMode(room.name);
  const criticalConstruction = reserveMode && room.find(FIND_MY_CONSTRUCTION_SITES).some(site =>
    new Set<StructureConstant>([STRUCTURE_SPAWN, STRUCTURE_STORAGE, STRUCTURE_TOWER, STRUCTURE_EXTENSION]).has(site.structureType));
  const workerDecision: { count: number; constructionTierEffect: ConstructionTierEffect } = reserveMode && !criticalConstruction
    ? { count: 1, constructionTierEffect: { kind: "preserve" } }
    : getDesiredWorkerCountDecision(room);
  const { constructionTierEffect } = workerDecision;
  for (let i = 0; i < workerDecision.count; i++) {
    configs.push({
      kind: "worker",
      configName: formatRoomWorkforceConfigName(room.name, "worker", i),
      role: "worker",
      args: [],
      slot: i,
    });
  }

  return {
    roomName: room.name,
    reserveMode,
    constructionTierEffect,
    configs,
  };
}
