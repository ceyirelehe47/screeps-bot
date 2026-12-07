import { spawnProfiles } from "@/config/spawnProfiles";
import { runSiegeCampaign } from "./siege";
import { admitWarTasks } from "./admission";
jest.mock("@/runtime/powerBankObserver", () => ({
  ...jest.requireActual("@/runtime/powerBankObserver"), requestCombatObservation: jest.fn(() => true),
}));
import { requestCombatObservation } from "@/runtime/powerBankObserver";
import { runWarGarrisons } from "./garrison";
import { runWarControl, configureWarRebuildWatch } from "@/runtime/warControl";
import { runWarRebuildWatches } from "./rebuildWatch";
import { type WarTask } from "./store";
import { MockPos } from "@mock/powerBank";

const home = "E3N54", target = "E2N54", other = "E3N53", enemy = "TooAngel";
const order = { sourceRoom: home, enemyUsername: enemy, warSourceRoom: "E4N58", warCreatedAt: 100 };
const key = `${home}:warGuard:${target}:0`;
const reset = () => { delete (global as typeof global & { __runtimeServices?: unknown }).__runtimeServices; };
function station(name: string, structures: Structure[] = [], units: Creep[] = []): Room {
  return { name, controller: { level: 8, owner: { username: enemy }, my: false },
    find: (kind: FindConstant) => kind === FIND_HOSTILE_STRUCTURES || kind === FIND_STRUCTURES ? structures :
      kind === FIND_HOSTILE_CREEPS ? units : [] } as unknown as Room;
}
function task(name: string): WarTask {
  return { targetRoom: name, sourceRoom: order.warSourceRoom, status: "clearing", reason: "manual",
    createdAt: 100, updatedAt: 100, attempts: 1, squad: "t3Duo", boostTier: "t3" };
}
function step(ticks = 1) {
  for (let i = 0; i < ticks; i++) { Game.time++; reset(); runWarGarrisons(Memory.data!.war!); }
}
const structure = (structureType: StructureConstant) => ({ structureType, owner: { username: enemy } }) as unknown as Structure;
const initialMap = Game.map;
beforeEach(() => {
  reset(); jest.clearAllMocks(); Game.time = 100;
  Memory.cfg = { warGarrisons: { [target]: { ...order } } };
  Memory.data = { war: { [target]: task(target) }, creepConfigs: {} };
  Memory.runtime = {}; Memory.creeps = {}; Memory.analytics = {};
  Game.map = { ...initialMap, describeExits: () => ({ [LEFT]: target, [BOTTOM]: other }) } as GameMap;
  Game.flags = {}; Game.creeps = {}; Game.spawns = {};
  const source = { name: home, controller: { my: true, level: 7, owner: { username: "me" } }, energyCapacityAvailable: 5600, find: () => [] } as unknown as Room;
  Game.rooms = { [home]: source, [order.warSourceRoom]: { ...source, name: order.warSourceRoom } as Room, [target]: station(target) };
});
afterEach(() => { Game.map = initialMap; reset(); });

it("两房独立接管，撤销强化队与控制器队列，任务回收后保留驻军并拦住重复巡逻", () => {
  Memory.cfg!.warGarrisons![other] = { ...order };
  Memory.data!.war![other] = task(other);
  Game.rooms[other] = station(other, [structure(STRUCTURE_TOWER)]);
  Game.rooms[target] = station(target, [structure(STRUCTURE_RAMPART)]);
  const old = `${order.warSourceRoom}:war:${target}:meleeAttacker:0`;
  const actor = { name: "old", pos: new MockPos(10, 10, target), room: Game.rooms[target], memory: { configName: old, role: "meleeAttacker" } } as unknown as Creep;
  Game.creeps.old = actor; Memory.creeps.old = actor.memory;
  Memory.data!.creepConfigs![old] = { roomName: order.warSourceRoom, role: "meleeAttacker", args: [target] };
  const sp = Game.spawns.test = { name: "test", room: Game.rooms[order.warSourceRoom], memory: { spawnList: [old, "unrelated"] } } as unknown as StructureSpawn;
  step(19);
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  step();
  expect(Memory.data!.war![target].status).toBe("done");
  expect(sp.memory.spawnList).toEqual(["unrelated"]);
  expect(actor.memory._recycleToRoom).toBe(order.warSourceRoom);
  expect(Memory.data!.war![other].status).toBe("clearing");
  expect(Memory.data!.creepConfigs![key]).toMatchObject({ role: "warGuard", args: [target, home, enemy], roomName: home });
  const body = Memory.data!.creepConfigs![key].body!;
  expect(body.reduce((n, p) => n + BODYPART_COST[p], 0)).toBe(5550);
  expect(body).toHaveLength(50);
  expect(body.filter(p => p === MOVE)).toHaveLength(25);
  expect(body.filter(p => p === RANGED_ATTACK)).toHaveLength(11);
  expect(body.filter(p => p === ATTACK)).toHaveLength(5);
  expect(body.filter(p => p === HEAL)).toHaveLength(9);
  Memory.data!.war = {};
  configureWarRebuildWatch(home, [target], enemy, 1, true);
  const id = Object.keys(Memory.cfg!.warRebuildWatch!)[0];
  Memory.runtime!.warRebuildWatch = { [id]: { armedAt: 105, clearedRooms: [target], targets: {} } };
  step(); runWarRebuildWatches({});
  expect(Memory.runtime!.warRebuildWatch![id].targets[target].blocker).toBe("garrison");
  expect(Memory.data!.creepConfigs![key].roomName).toBe(home);
  expect(Memory.data!.war).toEqual({});
});

it("视野缺口、跳帧、武装和 Spawn 分别重置确认时间，民用重建者不阻止接管", () => {
  step(19);
  delete Game.rooms[target]; step();
  expect(requestCombatObservation).toHaveBeenCalledWith(target);
  Game.rooms[target] = station(target); step(19); Game.time += 2; step();
  expect(Memory.runtime!.warGarrisons![target].clearSince).toBe(Game.time);
  Game.rooms[target] = station(target, [structure(STRUCTURE_SPAWN)]); step();
  expect(Memory.runtime!.warGarrisons![target].clearSince).toBeUndefined();
  Game.rooms[target] = station(target, [], [{ getActiveBodyparts: (p: BodyPartConstant) => p === HEAL ? 1 : 0 } as Creep]);
  step(21); expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  Game.rooms[target] = station(target, [], [{ getActiveBodyparts: () => 0 } as unknown as Creep]);
  step(20); expect(Memory.data!.creepConfigs![key]).toBeDefined();
});
it("失败、重开、不同来源和手动撤单均不能借旧凭证接管", () => {
  const tasks = Memory.data!.war!;
  tasks[target].status = "failed"; step(21);
  tasks[target] = { ...task(target), createdAt: 101 }; step(21);
  tasks[target] = { ...task(target), sourceRoom: home }; step(21);
  delete tasks[target]; step(21);
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  expect(Memory.runtime!.warGarrisons![target].activatedAt).toBeUndefined();
});
it("战争入口在共享与独立任务再次分配生产前完成交接", () => {
  step(19); Game.time++; reset(); runWarControl();
  expect(Memory.runtime!.warGarrisons![target].activatedAt).toBe(Game.time);
  expect(Memory.data!.war![target].status).toBe("done");
  expect(Object.keys(Memory.data!.creepConfigs!)).toEqual([key]);
});
it("驻军遇塔暂停，移除配置后清理出生队列与状态", () => {
  step(20); Game.rooms[target] = station(target, [structure(STRUCTURE_TOWER)]); step();
  expect(Memory.runtime!.warGarrisons![target].blocker).toBe("tower_rebuilt");
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  Game.rooms[target] = station(target); step();
  expect(Memory.data!.creepConfigs![key]).toBeDefined();
  const sp = Game.spawns.test = { name: "test", room: Game.rooms[home], memory: { spawnList: [key, "other"] } } as unknown as StructureSpawn;
  delete Memory.cfg!.warGarrisons; step();
  expect(sp.memory.spawnList).toEqual(["other"]);
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  expect(Memory.runtime!.warGarrisons![target]).toBeUndefined();
});
it("第三方换主立即退役，失去原目标身份后不自动重开", () => {
  step(20);
  Game.rooms[target].controller!.owner = { username: "new" }; step();
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  Game.rooms[target] = station(target); step(21);
  expect(Memory.runtime!.warGarrisons![target].blocker).toBe("target_changed");
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
});

it("远征首队仍在役时保持原队，确实用尽且见到原主才交接给邻房，后续可转驻军", () => {
  Memory.cfg!.warGarrisons![target].reinforceFromHome = true;
  const first = Memory.data!.war![target];
  first.oneShot = true;
  Game.rooms[target] = station(target, [structure(STRUCTURE_TOWER)]);
  step(3);
  expect(Memory.data!.war![target]).toBe(first);
  Object.assign(first, { status: "failed", failReason: "generation_exhausted", assetsReleasedAt: Game.time });
  delete Game.rooms[target]; step();
  expect(Memory.data!.war![target]).toBe(first);
  Game.rooms[target] = station(target, [structure(STRUCTURE_SPAWN)]); step();
  const next = Memory.data!.war![target];
  expect(next).toMatchObject({ sourceRoom: home, targetRoom: target, oneShot: false, routeRooms: [home, target],
    squad: "t3Duo", tactic: "t3TowerDrainDuo", createdAt: Game.time });
  expect(Memory.runtime!.warGarrisons![target].reliefCreatedAt).toBe(next.createdAt);
  step(2); expect(Memory.data!.war![target]).toBe(next);
  Game.rooms[target] = station(target); step(20);
  expect(next.status).toBe("done");
  expect(Memory.data!.creepConfigs![key].role).toBe("warGuard");
});
it("不会重开停止或无进展失败的清剿，也不会在换主后开新队", () => {
  Memory.cfg!.warGarrisons![target].reinforceFromHome = true;
  const first = Memory.data!.war![target];
  Object.assign(first, { oneShot: true, status: "failed", failReason: "campaign_no_progress", assetsReleasedAt: Game.time });
  Game.rooms[target] = station(target, [structure(STRUCTURE_SPAWN)]);
  step(); expect(Memory.data!.war![target]).toBe(first);
  first.failReason = "generation_exhausted";
  Game.rooms[target].controller!.owner = { username: "third" }; step();
  expect(Memory.data!.war![target]).toBe(first);
  expect(Memory.runtime!.warGarrisons![target].blocker).toBe("target_changed");
});

it("双人队确实用尽后围城排队，旧巡逻不能接管，只有指定前房驻军就位后才启用", () => {
  const prior = {targetRoom:other,createdAt:80};
  const first = Memory.data!.war![target];
  Object.assign(first,{oneShot:true, siegeAfter:prior, status:"failed",failReason:"generation_exhausted",
    assetsReleasedAt:Game.time,routeRooms:[order.warSourceRoom,home,target]});
  Game.rooms[order.warSourceRoom].energyCapacityAvailable = 12900;
  Game.rooms[target] = station(target,[structure(STRUCTURE_SPAWN)]);
  Memory.cfg!.warRebuildWatch = {watch:{sourceRoom:order.warSourceRoom,targetRooms:[target],
    enemyUsername:enemy,intervalTicks:100,sharedSquad:true}};
  step();
  const queued = Memory.data!.war![target];
  expect(queued).toMatchObject({squad:"siege",oneShot:false,sourceRoom:order.warSourceRoom,siegeAfter:prior});
  queued.sharedSquadWatchId = "watch";
  const state = Memory.runtime!.warGarrisons!;
  expect(state[target].reliefCreatedAt).toBe(queued.createdAt);
  state[other] = {...order,warCreatedAt:79,activatedAt:Game.time};
  const tick = () => { Game.time++; reset(); admitWarTasks(Memory.data!.war!); };
  tick();
  expect(queued.sharedSquadWatchId).toBeUndefined();
  expect(queued.status).toBe("queued");
  expect(Memory.data!.creepConfigs).toEqual({});
  state[other].warCreatedAt = 80;
  state[other].blocker = "tower_rebuilt"; tick();
  expect(queued.siegeAfter).toEqual(prior);
  delete state[other].blocker; tick();
  expect(queued.siegeAfter).toBeUndefined();
  expect(queued.status).toBe("staging");
  expect(queued.siegeWingCount).toBe(2);
});

it("绑定驻军的围城在最后一个 Spawn 消失后仍清理功能建筑，并由驻军统一确认完成", () => {
  const siege = Memory.data!.war![target];
  Object.assign(siege,{squad:"siege", oneShot:false, clearSince:1, siegeStagingRoom:home});
  Game.rooms[target] = station(target,[structure(STRUCTURE_TOWER)]);
  step(); runSiegeCampaign(siege);
  expect(siege.order).toBe("engage");
  expect(siege.clearSince).toBeUndefined();
  Game.rooms[target] = station(target,[structure(STRUCTURE_RAMPART)]);
  step(19); runSiegeCampaign(siege);
  expect(siege.order).toBe("confirm");
  expect(siege.status).not.toBe("done");
  step();
  expect(siege.status).toBe("done");
  expect(Memory.data!.creepConfigs![key].role).toBe("warGuard");
});

it("驻军提前清理暴露建筑，主力只保留到受保护的终端打开，空墙不延长战役", () => {
  const pos = new MockPos(12,2,target);
  const cover = Object.assign(structure(STRUCTURE_RAMPART), {pos});
  const terminal = Object.assign(structure(STRUCTURE_TERMINAL), {pos});
  const lab = Object.assign(structure(STRUCTURE_LAB), {pos:new MockPos(20,10,target)});
  Game.rooms[target] = station(target,[cover,terminal,lab]);
  step(19);
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  step();
  expect(Memory.data!.creepConfigs![key].role).toBe("warGuard");
  expect(Memory.data!.war![target].status).toBe("clearing");
  Game.rooms[target] = station(target,[structure(STRUCTURE_WALL),terminal,lab]);
  step();
  expect(Memory.data!.war![target].status).toBe("done");
  expect(Memory.data!.creepConfigs![key].role).toBe("warGuard");
});

it.each([800,1300,1800,2300,3000,5500,5600,12900])("驻军在 %i 容量内保留三种能力且不超过五十节", capacity => {
  const body = spawnProfiles.warGuard({energyCapacityAvailable:capacity} as Room);
  expect(body.length).toBeLessThanOrEqual(50);
  expect(body.reduce((a,b) => a+BODYPART_COST[b],0)).toBeLessThanOrEqual(capacity);
  expect(body).toEqual(expect.arrayContaining([ATTACK,RANGED_ATTACK,HEAL]));
  expect(body.filter(b => b === MOVE).length).toBe(body.length/2);
});
