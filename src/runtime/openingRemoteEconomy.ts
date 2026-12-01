import type { RemoteMiningTask } from "@/runtime/remoteMining";

export function earlyRemoteMiningEnabled(roomName: string): boolean {
  const config = Memory.cfg?.remoteMining;
  return config?.enabled !== false && Array.isArray(config?.earlyRooms) && config.earlyRooms.includes(roomName);
}

/** 仅采用本次派线后、最近一个 creep 寿命内确认过的母房卸货。 */
export function hasRecentHomeUnload(task: RemoteMiningTask): boolean {
  const tick = task.lastHomeUnloadAt;
  return task.status === "active" && tick !== undefined && tick >= task.assignedAt &&
    tick <= Game.time && Game.time - tick <= CREEP_LIFE_TIME;
}
