jest.mock("@/movement/roomPath", () => ({ searchRoomPath: jest.fn() }));
import { searchRoomPath } from "@/movement/roomPath";
jest.mock("@/roles/shared", () => ({ moveToTarget: jest.fn(), moveToTargetRoom: jest.fn() }));
jest.mock("@/runtime/retirement", () => ({ retireCreep: jest.fn() }));
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { retireCreep } from "@/runtime/retirement";
import { MockPos } from "@mock/powerBank";
import { warGuardRole } from "./warGuard";
import { moveOffExit } from "@/movement/traffic";
jest.mock("@/movement/traffic", () => ({ ...jest.requireActual("@/movement/traffic"), moveOffExit: jest.fn() }));

const target = "E2N54", home = "E3N54", enemy = "TooAngel";
const order = { sourceRoom: home, enemyUsername: enemy, warSourceRoom: "E4N58", warCreatedAt: 100 };
const role = warGuardRole(target, home, enemy);
const setup = (units: unknown[] = [], sites: unknown[] = [], buildings: unknown[] = [], melee = false) => {
  jest.clearAllMocks();
  Memory.cfg = { warGarrisons: { [target]: order } };
  Memory.runtime = { warGarrisons: { [target]: { ...order, activatedAt: 125 } } };
  Game.rooms = {
    [home]: { name: home, controller: { my: true } } as Room,
    [target]: { name: target, controller: { owner: { username: enemy }, pos: new MockPos(10, 10, target) },
      find: (kind: FindConstant) => kind === FIND_HOSTILE_CREEPS ? units : kind === FIND_HOSTILE_CONSTRUCTION_SITES ? sites : kind === FIND_HOSTILE_STRUCTURES ? buildings : [] } as unknown as Room,
  };
  return { room: Game.rooms[target], hits: 1800, hitsMax: 2000, pos: new MockPos(25, 25, target),
    getActiveBodyparts: (part:BodyPartConstant) => melee && part === ATTACK ? 5 : 0,
    attack: jest.fn(), heal: jest.fn(), rangedAttack: jest.fn() } as unknown as Creep;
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
it("从相邻房出发，无敌方工人时忽略空工地，守控制器且不追第三方", () => {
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
  expect(moveToTarget).toHaveBeenLastCalledWith(guard, guard.room.controller, 3, expect.anything());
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

it("经指定中转房抵达目标，最后一段仍选择连通控制器的入口", () => {
  const guard = setup();
  const viaRoom = "E3N55";
  const map = Game.map;
  Game.map = { ...map, describeExits: () => ({ [LEFT]: target, [RIGHT]: home }) } as GameMap;
  try {
    Memory.cfg!.warGarrisons![target] = { ...order, viaRoom };
    Memory.runtime!.warGarrisons![target].viaRoom = viaRoom;
    guard.room = Game.rooms[home];
    guard.pos = new MockPos(18, 18, home) as unknown as RoomPosition;
    role.target(guard);
    expect(moveToTargetRoom).toHaveBeenCalledWith(guard, viaRoom, undefined, expect.objectContaining({ routePurpose: "combat" }));
    expect(searchRoomPath).not.toHaveBeenCalled();
    guard.room = { name: viaRoom } as Room;
    guard.pos = new MockPos(49, 16, viaRoom) as unknown as RoomPosition;
    role.target(guard);
    expect(moveOffExit).toHaveBeenCalledWith(guard);
    expect(searchRoomPath).not.toHaveBeenCalled();
    guard.pos = new MockPos(15, 20, viaRoom) as unknown as RoomPosition;
    const exit = new MockPos(0, 21, viaRoom);
    (searchRoomPath as jest.Mock).mockReturnValueOnce({ incomplete: false, path: [exit, new MockPos(49, 21, target)] });
    role.target(guard);
    expect(searchRoomPath).toHaveBeenCalledWith(guard.pos, Game.rooms[target].controller!.pos,
      expect.objectContaining({ restrictToEndpoints: true, maxRooms: 2 }), "execution");
    expect(moveToTarget).toHaveBeenCalledWith(guard, exit, 0, expect.anything());
    guard.pos = exit as unknown as RoomPosition;
    role.target(guard);
    expect(moveToTargetRoom).toHaveBeenLastCalledWith(guard, target, undefined, expect.anything());
  } finally { Game.map = map; }
});

const structure = (type: StructureConstant, x:number, owner = enemy) => ({
  structureType:type, pos:new MockPos(x,25,target), hits:1000, owner:{username:owner},
});
const hostile = (x:number, part?: BodyPartConstant) => ({
  owner:{username:enemy},pos:new MockPos(x,25,target),getActiveBodyparts:(p:BodyPartConstant)=> Number(p===part),
});
it("满血贴身近远双打，负伤自疗仍远射，先处理会还击的守军", () => {
  const danger = hostile(26,RANGED_ATTACK);
  const guard = setup([hostile(26,WORK),danger,hostile(24)],[],[structure(STRUCTURE_LAB,24)],true);
  guard.hits = guard.hitsMax;
  role.target(guard);
  expect(guard.attack).toHaveBeenCalledWith(danger);
  expect(guard.rangedAttack).toHaveBeenCalledWith(danger);
  expect(guard.heal).not.toHaveBeenCalled();
  guard.hits = 1500;
  role.target(guard);
  expect(guard.attack).toHaveBeenCalledTimes(1);
  expect(guard.heal).toHaveBeenCalledWith(guard);
  expect(guard.rangedAttack).toHaveBeenCalledTimes(2);
});
it("不打城墙、rampart、掩体下目标、控制器或第三方设施，拆除暴露建筑", () => {
  const lab = structure(STRUCTURE_LAB,27);
  const guard = setup([hostile(26,WORK)],[],[structure(STRUCTURE_WALL,24),structure(STRUCTURE_RAMPART,26),
    structure(STRUCTURE_TERMINAL,26),structure(STRUCTURE_CONTROLLER,24),structure(STRUCTURE_LINK,24,"third"),lab],true);
  role.target(guard);
  expect(guard.rangedAttack).toHaveBeenCalledWith(lab);
  expect(guard.attack).not.toHaveBeenCalled();
  expect(moveToTarget).toHaveBeenCalledWith(guard,lab,1,expect.objectContaining({maxRooms:1}));
});
it("剩余普通 creep 先于建筑，优先目标尚远时仍会攻击身边的暴露建筑", () => {
  const civilian = hostile(31),extension = structure(STRUCTURE_EXTENSION,26);
  const guard = setup([civilian],[],[extension],true);
  role.target(guard);
  expect(moveToTarget).toHaveBeenCalledWith(guard,civilian,1,expect.objectContaining({maxRooms:1}));
  expect(guard.rangedAttack).toHaveBeenCalledWith(extension);
});
it("只有墙和掩体时不把火力浪费在防御结构上", () => {
  const guard=setup([],[],[structure(STRUCTURE_WALL,24),structure(STRUCTURE_RAMPART,26)],true);
  role.target(guard);
  expect(guard.rangedAttack).not.toHaveBeenCalled();
  expect(guard.attack).not.toHaveBeenCalled();
});
