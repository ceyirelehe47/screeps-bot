import type { ResourceTransferTask } from "@/runtime/logistics/resourceTransferTasks";
import { getTerminalAmountOutsideMarketSaleExposure } from "@/runtime/marketSaleExposure";
import { resolveRoomEnergyPolicyForRoom } from "@/runtime/roomEnergyPolicy";
import { isRoomInReserveMode } from "@/runtime/roomReserve";

export const PROCESSING_RUNWAY_TICKS = 1_000;
export const PROCESSING_SHIPMENT = "powerProcessing:nearby";

export function isPowerProcessingShipment(task: ResourceTransferTask): boolean {
  return task.origin === "automatic" && task.status === "pending" && task.resource === RESOURCE_POWER &&
    task.reason === PROCESSING_SHIPMENT && task.fromRoomName !== task.toRoomName && task.treasurySlice === undefined;
}

export function processingBudget(room: Room): number {
  const policy = resolveRoomEnergyPolicyForRoom(room.name);
  return Math.max(0, (room.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0) +
    (room.terminal ? getTerminalAmountOutsideMarketSaleExposure(room.terminal, RESOURCE_ENERGY, room.name) : 0) -
    policy.energyFloor - policy.terminalEnergyReserve);
}

export function processingTarget(processor: StructurePowerSpawn, budget: number): number {
  let rate = 1;
  for (const effect of processor.effects ?? []) {
    if (effect.effect !== PWR_OPERATE_POWER || effect.ticksRemaining <= 0) continue;
    const value = POWER_INFO[PWR_OPERATE_POWER].effect;
    const extra = Array.isArray(value) ? value[(effect.level ?? 1) - 1] : value;
    if (typeof extra === "number") rate = Math.max(rate, 1 + extra);
  }
  return Math.min(PROCESSING_RUNWAY_TICKS * rate, Math.floor(budget / POWER_SPAWN_ENERGY_RATIO));
}

/** 只有仍能就地消耗的自动加工单可以直达终端。手工单、旧任务和市场货物不借用此额度。 */
export function powerProcessingNeed(task: ResourceTransferTask, stock: number): number | undefined {
  if (!isPowerProcessingShipment(task)) return undefined;
  const room = Game.rooms[task.toRoomName];
  if (!room?.controller?.my || !room.terminal || isRoomInReserveMode(room.name)) return 0;
  const processor = room.find(FIND_MY_STRUCTURES).find((s): s is StructurePowerSpawn =>
    s.structureType === STRUCTURE_POWER_SPAWN && (typeof s.isActive !== "function" || s.isActive()));
  return processor ? Math.max(0, processingTarget(processor, processingBudget(room)) -
    processor.store.getUsedCapacity(RESOURCE_POWER) - stock) : 0;
}
