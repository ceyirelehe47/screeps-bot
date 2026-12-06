import { searchRoomPath } from "@/movement/roomPath";
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { retireCreep } from "@/runtime/retirement";
import type { RoleFactory } from "@/types/system";

// 外墙可能只打通了一个入口。从母房到控制器验证整段可达性，再交给现有移动层。
const openings = new Map<string, { exit: RoomPosition; until: number }>();
function approach(creep: Creep, home: string, target: string, controller?: StructureController): void {
  if (creep.room.name === home) {
    const key = home + ":" + target;
    let gate = openings.get(key);
    if (!gate || gate.until < Game.time) {
      if (!controller) return;
      const route = searchRoomPath(creep.pos, controller.pos, { range: 3, maxRooms: 2, maxOps: 5000 });
      if (route.incomplete) return;
      const next = route.path.findIndex(p => p.roomName === target);
      if (next < 0) return;
      const exit = next === 0 ? creep.pos : route.path[next - 1];
      if (exit.roomName !== home || !(exit.x === 0 || exit.y === 0 || exit.x === 49 || exit.y === 49)) return;
      gate = { exit, until: Game.time + 50 };
      if (openings.size >= 32) openings.clear();
      openings.set(key, gate);
    }
    if (!creep.pos.isEqualTo(gate.exit)) {
      if (moveToTarget(creep, gate.exit, 0, { reusePath: 10, avoidExitTiles: true }) === ERR_NO_PATH) openings.delete(key);
      return;
    }
  }
  moveToTargetRoom(creep, target, undefined, { routePurpose: "combat", reusePath: 10 });
}

/** 普通驻军只在指定房间拦截指定对手，不沿途追击或调用强化。 */
export const warGuardRole: RoleFactory = (target, home, enemy) => ({
  target(creep) {
    const state = Memory.runtime?.warGarrisons?.[target];
    const order = Memory.cfg?.warGarrisons?.[target];
    const room = Game.rooms[target];
    const owner = room?.controller?.owner?.username ?? room?.controller?.reservation?.username;
    if (!order || order.sourceRoom !== home || order.enemyUsername !== enemy ||
        state?.activatedAt === undefined || state.warCreatedAt !== order.warCreatedAt ||
        state.sourceRoom !== home || state.enemyUsername !== enemy || state.warSourceRoom !== order.warSourceRoom ||
        !Game.rooms[home]?.controller?.my || state.blocker === "tower_rebuilt" ||
        room && (!room.controller || room.controller.my || owner && owner !== enemy)) {
      retireCreep(creep, { owner: "war", mode: "recycle", roomName: home });
      return false;
    }
    if (creep.hits < creep.hitsMax) creep.heal(creep);
    if (creep.room.name !== target) {
      approach(creep, home, target, room?.controller);
      return false;
    }

    const intruders = creep.room.find(FIND_HOSTILE_CREEPS).filter(c => c.owner.username === enemy);
    const nearest = creep.pos.findClosestByRange(intruders);
    const builders = intruders.filter(c => c.getActiveBodyparts(WORK) || c.getActiveBodyparts(CLAIM));
    const priority = creep.pos.findClosestByRange(builders) ?? nearest;
    const spawn = creep.room.find(FIND_HOSTILE_STRUCTURES).find(s =>
      s.structureType === STRUCTURE_SPAWN && s.owner.username === enemy);
    const site = creep.pos.findClosestByRange(creep.room.find(FIND_HOSTILE_CONSTRUCTION_SITES)
      .filter(s => s.owner.username === enemy && (s.structureType === STRUCTURE_SPAWN || s.structureType === STRUCTURE_TOWER)));
    const aim = [priority, nearest, spawn].find(x => x && creep.pos.inRangeTo(x, 3));
    if (aim) creep.rangedAttack(aim);
    if (priority) moveToTarget(creep, priority, 2, { reusePath: 2 });
    else if (spawn) moveToTarget(creep, spawn, 3, { reusePath: 3 });
    else if (site) moveToTarget(creep, site.pos, 0, { reusePath: 3 });
    else if (creep.room.controller) moveToTarget(creep, creep.room.controller, 3, { reusePath: 10 });
    return false;
  },
});
