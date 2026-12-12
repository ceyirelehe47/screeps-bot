import { shelterRemoteMiningCivilian } from "@/roles/remoteMiningCivilian";
import type { RoleFactory } from "@/types/system";
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { measureCreepIntent } from "@/runtime/cpuPhaseProfiler";
import { getMyUsername } from "@/runtime/remoteMining";
import { retireCreep } from "@/runtime/retirement";

const REMOTE_RESERVATION_FULL_TICKS = 4950;

/**
 * 只在指定外矿房续约，遇到 Invader 预定时先清除。避险回家后仍可从工作阶段恢复行程。
 */
export const remoteMiningReserverRole: RoleFactory = (targetRoom?: string, encodedRouteRooms?: string) => ({
  source: (creep): boolean => {
    if (shelterRemoteMiningCivilian(creep, targetRoom)) return false;
    if (targetRoom && creep.room.name !== targetRoom) {
      moveToTargetRoom(creep, targetRoom, encodedRouteRooms, { plainCost: 2, swampCost: 10 });
      return false;
    }
    return true;
  },
  target: (creep): boolean => {
    if (shelterRemoteMiningCivilian(creep, targetRoom)) return false;
    if (targetRoom && creep.room.name !== targetRoom) {
      moveToTargetRoom(creep, targetRoom, encodedRouteRooms, { plainCost: 2, swampCost: 10 });
      return false;
    }
    const controller = creep.room.controller;
    if (!controller) return false;

    // Owned rooms (mine or hostile) – no action
    if (controller.my || controller.owner) return false;

    const myUsername = getMyUsername();
    const reservation = controller.reservation?.username;
    if (reservation && reservation !== myUsername && reservation !== "Invader") return false;
    if (
      reservation === myUsername &&
      (controller.reservation?.ticksToEnd ?? 0) >= REMOTE_RESERVATION_FULL_TICKS &&
      typeof creep.suicide === "function"
    ) {
      retireCreep(creep, { owner: "remoteMining", mode: "suicide" });
      return false;
    }
    const code = measureCreepIntent(() => reservation === "Invader"
      ? creep.attackController(controller) : creep.reserveController(controller));
    if (code === ERR_NOT_IN_RANGE) {
      moveToTarget(creep, controller, 1, { plainCost: 2, swampCost: 8, maxRooms: 1 });
    }

    return false;
  },
});
