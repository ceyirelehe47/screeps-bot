jest.mock("@/movement/roomPath", () => ({ searchRoomPath: jest.fn() }));
import { searchRoomPath } from "@/movement/roomPath";
jest.mock("@/roles/shared", () => ({ moveToTarget: jest.fn(), moveToTargetRoom: jest.fn() }));
jest.mock("@/runtime/retirement", () => ({ retireCreep: jest.fn() }));
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { retireCreep } from "@/runtime/retirement";
import { MockPos } from "@mock/powerBank";
import { warGuardRole } from "./warGuard";

const target = "E2N54", home = "E3N54", enemy = "TooAngel";
const order = { sourceRoom: home, enemyUsername: enemy, warSourceRoom: "E4N58", warCreatedAt: 100 };
const role = warGuardRole(target, home, enemy);
const setup = (units: unknown[] = [], sites: unknown[] = []) => {
  jest.clearAllMocks();
  Memory.cfg = { warGarrisons: { [target]: order } };
  Memory.runtime = { warGarrisons: { [target]: { ...order, activatedAt: 125 } } };
  Game.rooms = {
    [home]: { name: home, controller: { my: true } } as Room,
    [target]: { name: target, controller: { owner: { username: enemy }, pos: new MockPos(10, 10, target) },
      find: (kind: FindConstant) => kind === FIND_HOSTILE_CREEPS ? units : kind === FIND_HOSTILE_CONSTRUCTION_SITES ? sites : [] } as unknown as Room,
  };
  return { room: Game.rooms[target], hits: 1800, hitsMax: 2000, pos: new MockPos(25, 25, target),
    heal: jest.fn(), rangedAttack: jest.fn() } as unknown as Creep;
};

it("只接战指定玩家，优先打重建工人并自疗", () => {
  const unit = (username: string, x: number, work: boolean) => ({ owner: { username }, pos: new MockPos(x, 25, target),
    getActiveBodyparts: (p: BodyPartConstant) => p === WORK && work ? 1 : 0 });
  const builder = unit(enemy, 28, true);
  const guard = setup([unit("other", 26, true), unit(enemy, 27, false), builder]);
  role.target(guard);
  expect(guard.heal).toHaveBeenCalledWith(guard);
  expect(guard.rangedAttack).toHaveBeenCalledWith(builder);
  expect(moveToTarget).toHaveBeenCalledWith(guard, builder, 2, expect.anything());
});
it("从相邻房出发，踩掉对手工地，无目标守控制器，不追第三方", () => {
  const site = { owner: { username: enemy }, structureType: STRUCTURE_SPAWN, pos: new MockPos(22, 25, target) };
  const guard = setup([], [site]);
  guard.room = Game.rooms[home]; guard.pos = new MockPos(12, 12, home) as unknown as RoomPosition;
  const exit = new MockPos(0, 16, home);
  (searchRoomPath as jest.Mock).mockReturnValueOnce({ incomplete: true, path: [] });
  role.target(guard);
  expect(moveToTargetRoom).not.toHaveBeenCalled();
  (searchRoomPath as jest.Mock).mockReturnValue({ incomplete: false, path: [exit, new MockPos(49, 16, target)] });
  role.target(guard);
  expect(moveToTarget).toHaveBeenCalledWith(guard, exit, 0, expect.anything());
  guard.pos = exit as unknown as RoomPosition;
  role.target(guard);
  expect(moveToTargetRoom).toHaveBeenCalledWith(guard, target, undefined, expect.objectContaining({ routePurpose: "combat" }));
  guard.room = Game.rooms[target]; role.target(guard);
  expect(moveToTarget).toHaveBeenCalledWith(guard, site.pos, 0, expect.anything());
  const other = setup([{ owner: { username: "other" } }]);
  role.target(other);
  expect(other.rangedAttack).not.toHaveBeenCalled();
  expect(moveToTarget).toHaveBeenCalledWith(other, other.room.controller, 3, expect.anything());
});
it("控制器换主或指令撤销立刻停止接战并回收", () => {
  const guard = setup();
  guard.room.controller!.owner = { username: "third" }; role.target(guard);
  expect(retireCreep).toHaveBeenCalledWith(guard, { owner: "war", mode: "recycle", roomName: home });
  const cancelled = setup(); delete Memory.cfg!.warGarrisons;
  role.target(cancelled); expect(retireCreep).toHaveBeenCalled();
  expect(moveToTarget).not.toHaveBeenCalled();
});
