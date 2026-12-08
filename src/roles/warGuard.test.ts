jest.mock("@/movement/roomPath", () => ({ searchRoomPath: jest.fn() }));
import { searchRoomPath } from "@/movement/roomPath";
jest.mock("@/roles/shared", () => ({ moveToTarget: jest.fn(), moveToTargetRoom: jest.fn() }));
jest.mock("@/runtime/retirement", () => ({ retireCreep: jest.fn() }));
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { retireCreep } from "@/runtime/retirement";
import { MockPos } from "@mock/powerBank";
import { warGuardRole } from "./warGuard";
import { searchMovementPath } from "@/movement/pathSearch";
jest.mock("@/movement/pathSearch", () => ({ ...jest.requireActual("@/movement/pathSearch"), searchMovementPath: jest.fn() }));
import { issueMove, moveOffExit } from "@/movement/traffic";
jest.mock("@/movement/traffic", () => ({ ...jest.requireActual("@/movement/traffic"), moveOffExit: jest.fn(), issueMove: jest.fn() }));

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
it("近战敌人远离时驻军同步射击与跟进，目标站定后恢复三格间距", () => {
  const foe = { ...hostile(28,ATTACK), id:"guard-foe",fatigue:0 };
  const guard = setup([foe],[],[],true);
  guard.name = "guard-chase";
  role.target(guard);
  expect(moveToTarget).not.toHaveBeenCalled();
  Game.time++;
  guard.pos = new MockPos(26,25,target) as unknown as RoomPosition;
  foe.pos = new MockPos(29,25,target);
  role.target(guard);
  expect(moveToTarget).toHaveBeenCalledWith(guard,foe,2,expect.objectContaining({maxRooms:1}));
  Game.time++; role.target(guard);
  expect(moveToTarget).toHaveBeenCalledTimes(1);
  expect(guard.rangedAttack).toHaveBeenCalledTimes(3);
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
it("墙、空掩体、控制器、第三方建筑和第三方掩体都不进入攻击列表", () => {
  const lab = structure(STRUCTURE_LAB,27);
  const guard = setup([hostile(26,WORK)],[],[structure(STRUCTURE_WALL,24),structure(STRUCTURE_RAMPART,26,"third"),
    structure(STRUCTURE_TERMINAL,26),structure(STRUCTURE_CONTROLLER,24),structure(STRUCTURE_LINK,24,"third"),
    structure(STRUCTURE_RAMPART,24),lab],true);
  role.target(guard);
  expect(guard.rangedAttack).toHaveBeenCalledWith(lab);
  expect(guard.attack).not.toHaveBeenCalled();
  expect(moveToTarget).toHaveBeenCalledWith(guard,lab,1,expect.objectContaining({maxRooms:1}));
});
it("先拆同格掩体，下一帧转打终端；只剩掩体时停止", () => {
  const cover = structure(STRUCTURE_RAMPART,26), terminal = structure(STRUCTURE_TERMINAL,26);
  const buildings = [terminal, cover];
  const guard = setup([],[],buildings,true);
  guard.hits = guard.hitsMax;
  role.target(guard);
  expect(guard.attack).toHaveBeenCalledWith(cover);
  expect(guard.rangedAttack).toHaveBeenCalledWith(cover);
  buildings.pop();
  role.target(guard);
  expect(guard.attack).toHaveBeenLastCalledWith(terminal);
  expect(guard.rangedAttack).toHaveBeenLastCalledWith(terminal);
  buildings[0] = cover;
  role.target(guard);
  expect(guard.attack).toHaveBeenCalledTimes(2);
  expect(guard.rangedAttack).toHaveBeenCalledTimes(2);
});
it("远处有掩体的出生点保留建筑优先级，贴身仍能处理别的设施", () => {
  const cover = structure(STRUCTURE_RAMPART,32), lab = structure(STRUCTURE_LAB,26);
  const guard = setup([],[],[lab,cover,structure(STRUCTURE_SPAWN,32)],true);
  role.target(guard);
  expect(moveToTarget).toHaveBeenCalledWith(guard,cover,1,expect.objectContaining({maxRooms:1}));
  expect(guard.rangedAttack).toHaveBeenCalledWith(lab);
});
it("工人和塔工地各有掩体时先打开较薄的工地掩体，再踩工地，忽略远处搬运工", () => {
  const worker = hostile(27,WORK), roof = structure(STRUCTURE_RAMPART,27);
  const site = structure(STRUCTURE_TOWER,26), cover = structure(STRUCTURE_RAMPART,26);
  cover.hits = 1;
  const buildings = [roof,cover];
  const guard = setup([worker,hostile(32)],[site],buildings,true);
  guard.hits = guard.hitsMax;
  role.target(guard);
  expect(guard.attack).toHaveBeenCalledWith(cover);
  expect(guard.rangedAttack).toHaveBeenCalledWith(cover);
  buildings.pop();
  role.target(guard);
  expect(moveToTarget).toHaveBeenLastCalledWith(guard,site.pos,0,expect.objectContaining({maxRooms:1}));
  expect(guard.attack).toHaveBeenCalledTimes(1);
});
it("出生点工人的掩体更薄时先打开工人，暴露后立即转火工人", () => {
  const worker = hostile(26,WORK), roof = structure(STRUCTURE_RAMPART,26);
  const site = structure(STRUCTURE_SPAWN,28), cover = structure(STRUCTURE_RAMPART,28);
  roof.hits = 5;
  const buildings = [cover,roof];
  const guard = setup([worker],[site],buildings);
  role.target(guard);
  expect(guard.rangedAttack).toHaveBeenCalledWith(roof);
  buildings.pop();
  role.target(guard);
  expect(guard.rangedAttack).toHaveBeenLastCalledWith(worker);
});
it("指定玩家没有能在范围内施工的工人时不拆工地掩体，第三方工地也不触发", () => {
  const cover = structure(STRUCTURE_RAMPART,26), site = structure(STRUCTURE_TOWER,26);
  const other = { ...hostile(27,WORK), owner:{username:"third"} };
  for (const units of [[], [hostile(27,CLAIM)], [hostile(30,WORK)], [other]]) {
    const guard = setup(units,[site],[cover,structure(STRUCTURE_RAMPART,27)],true);
    role.target(guard);
    expect(guard.rangedAttack).not.toHaveBeenCalled();
    expect(guard.attack).not.toHaveBeenCalled();
  }
  const guard = setup([hostile(27,WORK)],[structure(STRUCTURE_TOWER,26,"third")],[cover,structure(STRUCTURE_RAMPART,27)]);
  role.target(guard);
  expect(guard.rangedAttack).not.toHaveBeenCalled();
});
it("暴露的武装单位仍优先，安全模式下不再攻击掩体", () => {
  const danger = hostile(24,ATTACK);
  const guard = setup([danger,hostile(27,WORK)],[structure(STRUCTURE_TOWER,26)],
    [structure(STRUCTURE_RAMPART,26),structure(STRUCTURE_RAMPART,27),structure(STRUCTURE_LAB,26)]);
  role.target(guard);
  expect(guard.rangedAttack).toHaveBeenCalledWith(danger);
  Object.assign(guard.room.controller!,{safeMode:10});
  role.target(guard);
  expect(retireCreep).toHaveBeenCalled();
  expect(guard.rangedAttack).toHaveBeenCalledTimes(1);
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

function shooter(x: number, boost?: MineralBoostConstant) {
  return { ...hostile(x, RANGED_ATTACK),
    body: Array.from({ length: 8 }, () => ({ type: RANGED_ATTACK, hits: 100, boost })),
  };
}

it("集火超过 9 HEAL 时边自疗边远射并在房内脱离，不跟进也不跨出口", () => {
  const right = shooter(27), left = shooter(24), third = shooter(26, "KO");
  const guard = setup([right, left, third], [], [structure(STRUCTURE_RAMPART, 27)], true);
  guard.getActiveBodyparts = part => part === HEAL ? 9 : 5;
  (searchMovementPath as jest.Mock).mockReturnValueOnce({ path: [new MockPos(25, 26, target)] });
  role.target(guard);
  expect(searchMovementPath).toHaveBeenCalledWith(guard.pos, expect.arrayContaining([
    { pos: right.pos, range: 4 }, { pos: left.pos, range: 4 }, { pos: third.pos, range: 4 },
  ]), expect.objectContaining({ flee: true, maxRooms: 1, maxOps: 350 }));
  expect(issueMove).toHaveBeenCalledWith(guard, BOTTOM);
  expect(guard.heal).toHaveBeenCalledWith(guard);
  expect(guard.rangedAttack).toHaveBeenCalled();
  expect(moveToTarget).not.toHaveBeenCalled();
  (searchMovementPath as jest.Mock).mockReturnValueOnce({ path: [new MockPos(0, 25, target)] });
  role.target(guard);
  expect(issueMove).toHaveBeenCalledTimes(1);
});

it("单个 8 远程可扛住时继续跟进，强化后才拉开，退至四格先补血", () => {
  const unit = shooter(28);
  const guard = setup([unit], [], [], true);
  guard.getActiveBodyparts = part => part === HEAL ? 9 : 5;
  role.target(guard);
  expect(searchMovementPath).not.toHaveBeenCalled();
  expect(moveToTarget).toHaveBeenCalledWith(guard, unit, 1, expect.anything());
  Object.assign(unit, shooter(28, "KO"));
  (searchMovementPath as jest.Mock).mockReturnValueOnce({ path: [] });
  role.target(guard);
  expect(searchMovementPath).toHaveBeenCalledTimes(1);
  expect(moveToTarget).toHaveBeenCalledTimes(1);
  unit.pos.x = 29;
  role.target(guard);
  expect(moveToTarget).toHaveBeenCalledTimes(1);
  guard.hits = guard.hitsMax;
  role.target(guard);
  expect(moveToTarget).toHaveBeenCalledTimes(2);
});

it("新兵在母房短等重建塔消失，等待期间不进房，逾期按原策略回收", () => {
  const guard = setup();
  guard.room = Game.rooms[home];
  guard.pos = new MockPos(25, 24, home) as unknown as RoomPosition;
  guard.ticksToLive = 1499;
  const state = Memory.runtime!.warGarrisons![target];
  state.blocker = "tower_rebuilt";
  role.target(guard);
  expect(retireCreep).not.toHaveBeenCalled();
  expect(moveToTarget).not.toHaveBeenCalled();
  expect(moveToTargetRoom).not.toHaveBeenCalled();
  guard.ticksToLive = 1450;
  role.target(guard);
  expect(retireCreep).toHaveBeenCalledWith(guard, { owner: "war", mode: "recycle", roomName: home });
});
