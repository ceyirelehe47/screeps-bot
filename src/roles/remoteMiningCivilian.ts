import { remoteCivilianMustReturn } from "@/runtime/remoteMiningMissionPolicy";
import { clearMovementState, moveToTargetRoom } from "@/roles/shared";
import { moveOffExit } from "@/movement/traffic";
import { getTickContextService } from "@/runtime/runtimeServices";

function hasArmedBody(creep: Creep): boolean {
  if (typeof creep.getActiveBodyparts === "function") {
    return creep.getActiveBodyparts(ATTACK) > 0 || creep.getActiveBodyparts(RANGED_ATTACK) > 0;
  }
  return Array.isArray(creep.body) && creep.body.some(
    part => part.hits > 0 && (part.type === ATTACK || part.type === RANGED_ATTACK),
  );
}

function getArmedHostilesInRoom(room: Room | undefined): Creep[] {
  if (!room || typeof room.find !== "function") return [];
  const ctx = getTickContextService().getRoomContext(room);
  const hostiles = ctx ? ctx.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
  return hostiles.filter(hasArmedBody);
}

/** 同一 tick 的远矿安全状态适用于已失去出生配置的旧工人。 */
export function shelterRemoteMiningCivilian(creep: Creep, targetRoom?: string): boolean {
  const [home, kind, target] = (creep.memory?.configName ?? "").split(":");
  if (kind !== "remoteMine" || !targetRoom || target !== targetRoom) return false;
  const task = Memory.data?.remoteMining?.[targetRoom];
  if (!task || task.sourceRoom !== home || !remoteCivilianMustReturn(task)) return false;
  if (creep.room.name !== home) {
    const armedHostiles = creep.room.name === target ? getArmedHostilesInRoom(creep.room) : [];
    const costCallback = armedHostiles.length > 0
      ? (roomName: string, matrix: PathFinder["CostMatrix"]) => {
          if (roomName !== target) return matrix;
          for (const hostile of armedHostiles) {
            const radius = hostile.getActiveBodyparts?.(RANGED_ATTACK) > 0 ? 4 : 3;
            for (let dx = -radius; dx <= radius; dx++) {
              for (let dy = -radius; dy <= radius; dy++) {
                const x = hostile.pos.x + dx;
                const y = hostile.pos.y + dy;
                if (x <= 0 || x >= 49 || y <= 0 || y >= 49) continue;
                const dist = Math.max(Math.abs(dx), Math.abs(dy));
                const penalty = dist <= 1 ? 200 : dist <= 2 ? 120 : 60;
                const current = matrix.get(x, y);
                if (current < 255 && penalty > current) {
                  matrix.set(x, y, penalty);
                }
              }
            }
          }
          return matrix;
        }
      : undefined;
    moveToTargetRoom(creep, home, creep.room.name === target ? target + "|" + home : undefined, {
      plainCost: 2,
      swampCost: 10,
      profile: "travel",
      reusePath: armedHostiles.length > 0 ? 3 : 10,
      ...(costCallback ? { costCallback, cacheKey: `remote-retreat:${target}:${Game.time}` } : {}),
    });
  } else {
    clearMovementState(creep);
    if (creep.pos.x === 0 || creep.pos.x === 49 || creep.pos.y === 0 || creep.pos.y === 49) moveOffExit(creep);
  }
  return true;
}
