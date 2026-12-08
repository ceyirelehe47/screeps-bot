// RCL8 满配三座 Spawn，每座 300。容量已低到仅够 Spawn 时保留灾后重启能力。
const RCL8_SPAWN_ENERGY = 3 * 300;

export function skipSpawnRefill(room: Room | null | undefined): boolean {
  return room?.controller?.level === 8 && room.energyCapacityAvailable > RCL8_SPAWN_ENERGY;
}

/** 身体预算只用可持续补满的容量；原生可用能量和遥测仍以房间实际值为准。 */
export function creepEnergyCapacity(room: Room): number;
export function creepEnergyCapacity(room: Room | undefined): number | undefined;
export function creepEnergyCapacity(room: Room | undefined): number | undefined {
  if (!room) return undefined;
  return skipSpawnRefill(room) ? room.energyCapacityAvailable - RCL8_SPAWN_ENERGY : room.energyCapacityAvailable;
}
