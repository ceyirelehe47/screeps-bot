import { isMarketBaseResource } from "@/runtime/marketBaseResourcePolicy";
import { BASE_MINERAL_NO_BID_ROUNDS, readBaseMineralOverflow, storageMineralPressure } from "@/runtime/baseMineralOverflow";

export const UNMANAGED_NATIVE_MINERAL_PAUSE_STOCK = 150_000;

function isUnmanagedCompactMarketLane(roomName: string, resource: ResourceConstant): boolean {
  const live = Memory.data?.market?.live;
  if (!live || live.phase !== "active" || !Array.isArray(live.lanes)) return false;
  return !live.lanes.some((lane) => lane.roomName === roomName && lane.resource === resource);
}

/** 原矿只在确认卖不动、无市场出口且囤积过量、或仓储承压时停采；暂停后降到溢出线以下才恢复。 */
export function shouldPauseNativeMineralHarvest(room: Room | undefined, resource: ResourceConstant): boolean {
  if (!room || !isMarketBaseResource(resource)) return false;
  const stored = room.storage?.store.getUsedCapacity?.(resource) ?? 0;
  const terminal = room.terminal?.store.getUsedCapacity?.(resource) ?? 0;
  if (!Number.isSafeInteger(stored) || stored < 0 || !Number.isSafeInteger(terminal) || terminal < 0) return true;
  const observation = readBaseMineralOverflow(room.name, resource);
  if (storageMineralPressure(room)) return true;
  const stock = stored + terminal;
  const current = observation?.complete && observation.observedAt <= Game.time && Game.time - observation.observedAt <= 200;
  if (observation?.paused && stock > observation.overflowThreshold) return true;
  if (!current || !observation) {
    return stock >= UNMANAGED_NATIVE_MINERAL_PAUSE_STOCK && isUnmanagedCompactMarketLane(room.name, resource);
  }
  if (stock <= observation.overflowThreshold) {
    return false;
  }
  if (observation.paused) return true;
  if (stock > observation.liquidationThreshold && observation.noBidRounds >= BASE_MINERAL_NO_BID_ROUNDS) {
    return true;
  }
  return false;
}
