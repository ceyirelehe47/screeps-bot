import { HUB_UPGRADER_BODY } from "@/config/spawnProfiles";
import { isDefenseMode } from "@/runtime/defenseMode";
import { getActivePowerBankBoostLabIds } from "@/runtime/powerBankBoostMemory";
import { resolveRoomEnergyPolicyForRoom } from "@/runtime/roomEnergyPolicy";
import { isRoomInReserveMode } from "@/runtime/roomReserve";
import type { CreepConfig } from "@/types/system";

export const RCL8_UPGRADER_RECOVERY_START_TICKS = 175_000;
export const RCL8_UPGRADER_RECOVERY_STOP_TICKS = 195_000;
export const RCL8_UPGRADER_MAINTENANCE_BODY: readonly BodyPartConstant[] = [WORK, CARRY, MOVE];
export const SELF_BOOST_UPGRADER_MIN_STORAGE_ENERGY = 40_000;
export const SELF_BOOST_UPGRADE_COMPOUNDS: readonly ResourceConstant[] = [
  RESOURCE_CATALYZED_GHODIUM_ACID,
  RESOURCE_GHODIUM_ACID,
  RESOURCE_GHODIUM_HYDRIDE,
];

export interface SelfBoostUpgradePlan {
  compound: ResourceConstant;
  body: BodyPartConstant[];
  workParts: number;
  mineralAmount: number;
  energyAmount: number;
}

function getControllerDowngradeTicks(controller: StructureController): number {
  return controller.ticksToDowngrade ?? RCL8_UPGRADER_RECOVERY_STOP_TICKS;
}

export function shouldMaintainDedicatedUpgrader(
  controller: StructureController,
  hasExistingTask: boolean,
): boolean {
  if (!controller.my || controller.level !== 8) return false;

  const ticksToDowngrade = getControllerDowngradeTicks(controller);
  return hasExistingTask
    ? ticksToDowngrade < RCL8_UPGRADER_RECOVERY_STOP_TICKS
    : ticksToDowngrade <= RCL8_UPGRADER_RECOVERY_START_TICKS;
}

export function isDedicatedUpgraderControllerRunnable(controller: StructureController): boolean {
  if (!controller.my || controller.level !== 8) return false;
  return getControllerDowngradeTicks(controller) < RCL8_UPGRADER_RECOVERY_STOP_TICKS;
}

export function isRcl8MaintenanceUpgraderConfig(
  configName: string,
  config: CreepConfig | undefined,
): boolean {
  if (
    !config?.roomName ||
    config.role !== "upgrader" ||
    configName !== `${config.roomName}:upgrader:0` ||
    Memory.data?.manualUpgraders?.[config.roomName]?.maintenance !== true ||
    config.body?.length !== RCL8_UPGRADER_MAINTENANCE_BODY.length ||
    !config.body.every((part, index) => part === RCL8_UPGRADER_MAINTENANCE_BODY[index])
  ) {
    return false;
  }

  const controller = Game.rooms[config.roomName]?.controller;
  return !!controller &&
    controller.level === 8 &&
    isDedicatedUpgraderControllerRunnable(controller);
}

function getBodyCost(body: readonly BodyPartConstant[]): number {
  return body.reduce((sum, part) => sum + (BODYPART_COST[part] ?? 0), 0);
}

export function buildSelfBoostUpgraderBody(energyCapacity: number): BodyPartConstant[] | null {
  const fullCost = getBodyCost(HUB_UPGRADER_BODY);
  if (energyCapacity >= fullCost) {
    return [...HUB_UPGRADER_BODY];
  }
  // 3 WORK + 1 CARRY + 2 MOVE = 450 能量；至少 6 WORK 才值得使用强化化合物。
  const groups = Math.min(5, Math.floor(energyCapacity / 450));
  if (groups < 2) {
    return null;
  }
  return [
    ...Array(groups * 3).fill(WORK),
    ...Array(groups).fill(CARRY),
    ...Array(groups * 2).fill(MOVE),
  ];
}

function getLocalUpgradeBoostStock(
  room: Room,
  availableLabs: readonly StructureLab[],
  compound: ResourceConstant,
): number {
  let total = (room.storage?.store.getUsedCapacity(compound) ?? 0) +
    (room.terminal?.store.getUsedCapacity(compound) ?? 0);
  for (const lab of availableLabs) {
    if (lab.mineralType === compound) {
      total += lab.store.getUsedCapacity(compound) ?? 0;
    }
  }
  return total;
}

function getLocalLabEnergyAvailable(room: Room, availableLabs: readonly StructureLab[]): number {
  const storageEnergy = room.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
  const terminalEnergy = room.terminal
    ? Math.max(
        0,
        (room.terminal.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0) -
          resolveRoomEnergyPolicyForRoom(room.name).terminalEnergyReserve,
      )
    : 0;
  const maxLabEnergy = availableLabs.reduce(
    (max, lab) => Math.max(max, lab.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0),
    0,
  );
  return storageEnergy + terminalEnergy + maxLabEnergy;
}

/** 非 8 级房本地具备 Lab、升级强化矿和能量余量时，返回自给自足的 boost 升级方案。 */
export function resolveSelfBoostUpgradePlan(
  room: Room | undefined,
  boostTaskId: string,
): SelfBoostUpgradePlan | null {
  const controller = room?.controller;
  if (!room || !controller?.my || controller.level < 6 || controller.level >= 8 || controller.upgradeBlocked) {
    return null;
  }
  if (isDefenseMode(room.name) || isRoomInReserveMode(room.name)) {
    return null;
  }
  const storageEnergy = room.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
  if (storageEnergy < SELF_BOOST_UPGRADER_MIN_STORAGE_ENERGY) {
    return null;
  }
  const body = buildSelfBoostUpgraderBody(room.energyCapacityAvailable ?? 0);
  if (!body) {
    return null;
  }

  const homeDefenseBoostLabId = Memory.cfg?.homeDefense?.rooms?.[room.name]?.boostLabId;
  const reservedLabIds = getActivePowerBankBoostLabIds(room.name, boostTaskId);
  const availableLabs = (room.find(FIND_MY_STRUCTURES, {
    filter: (structure): structure is StructureLab =>
      structure.structureType === STRUCTURE_LAB &&
      (typeof structure.isActive !== "function" || structure.isActive()),
  }) as StructureLab[]).filter(
    (lab) => lab.id !== homeDefenseBoostLabId && !reservedLabIds.has(lab.id),
  );
  if (availableLabs.length === 0) {
    return null;
  }

  const workParts = body.filter((part) => part === WORK).length;
  const mineralAmount = workParts * LAB_BOOST_MINERAL;
  const energyAmount = workParts * LAB_BOOST_ENERGY;
  if (getLocalLabEnergyAvailable(room, availableLabs) < energyAmount) {
    return null;
  }

  for (const compound of SELF_BOOST_UPGRADE_COMPOUNDS) {
    if (getLocalUpgradeBoostStock(room, availableLabs, compound) >= mineralAmount) {
      return { compound, body, workParts, mineralAmount, energyAmount };
    }
  }
  return null;
}

export function isSelfBoostUpgraderConfig(
  configName: string,
  config: CreepConfig | undefined,
): boolean {
  if (
    !config?.roomName ||
    config.role !== "upgrader" ||
    configName !== `${config.roomName}:upgrader:0` ||
    Memory.data?.manualUpgraders?.[config.roomName]?.boostedUpgrade !== true
  ) {
    return false;
  }
  const room = Game.rooms[config.roomName];
  return resolveSelfBoostUpgradePlan(room, `upgrader:${config.roomName}`) !== null;
}
