import { ensureCreepMovementState } from "@/movement/creepState";

/** 开火可达三格，跟进留一格余量。对近战目标只在连续观察到其远离时缩短间距。 */
export function rangedPursuitRange(creep: Creep, target: Creep | PowerCreep): 2 | 3 {
  if (!("getActiveBodyparts" in target) || !target.getActiveBodyparts(ATTACK)) return 2;
  if (!target.id) return 3;
  const state = ensureCreepMovementState(creep);
  const old = state.meleeTrack;
  const { roomName, x, y } = target.pos;
  if (old && old.id === target.id && old.room === roomName && old.tick === Game.time) {
    return old.receding ? 2 : 3;
  }
  // 在我方当前坐标下比较对手两帧的位置，自身移动不会让静止目标看起来在逃跑。
  const receding = !!old && old.id === target.id && old.room === roomName && old.tick === Game.time - 1 &&
    target.fatigue === 0 && Math.max(Math.abs(x - old.x), Math.abs(y - old.y)) === 1 &&
    creep.pos.getRangeTo(target.pos) > Math.max(Math.abs(creep.pos.x - old.x), Math.abs(creep.pos.y - old.y));
  state.meleeTrack = { id: target.id, room: roomName, x, y, tick: Game.time, receding };
  return receding ? 2 : 3;
}
