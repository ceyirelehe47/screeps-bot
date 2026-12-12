import { chooseWarOrder } from "./campaign";
import { ensureControllerAttackConfig } from "./production";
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

it("只接纳明确指定且两段都相邻的中转路线，驻军由原母房生产", () => {
  const h = "W1N57", via = "W2N57", n = "W2N58";
  Game.rooms[h] = { ...Game.rooms[home], name: h } as Room;
  Game.rooms[n] = station(n);
  Game.map.describeExits = jest.fn((room: string) => room === h ? { [LEFT]: via } :
    room === via ? { [TOP]: n, [RIGHT]: h } : {}) as GameMap["describeExits"];
  const cfg = { ...order, sourceRoom: h, warSourceRoom: h, viaRoom: "W2N59" };
  Memory.cfg!.warGarrisons = { [n]: cfg };
  Memory.data!.war = { [n]: { ...task(n), sourceRoom: h } };
  step(21);
  expect(Memory.runtime!.warGarrisons![n].blocker).toBe("invalid_route");
  expect(Memory.data!.creepConfigs).toEqual({});
  cfg.viaRoom = via;
  const active = Memory.data!.war![n];
  const main = `${h}:war:${n}:g1:meleeAttacker:0`, post = `${h}:warGuard:${n}:0`;
  active.activeGeneration = { id: 1, phase: "deployed", createdAt: 100, boostTaskId: "t",
    configNames: { meleeAttacker: main, healer: `${h}:war:${n}:g1:healer:0` } };
  const actor = (name: string, configName: string, x: number) => {
    const memory = Memory.creeps[name] = { configName, role: name === "guard" ? "warGuard" : "meleeAttacker" };
    Game.creeps[name] = { name, pos: new MockPos(x, 12, n), room: Game.rooms[n], memory } as unknown as Creep;
  };
  actor("red", main, 10);
  step(20);
  expect(Memory.runtime!.warGarrisons![n].activatedAt).toBe(Game.time);
  expect(Memory.data!.creepConfigs![post]).toMatchObject({ roomName: h, args: [n,h,enemy] });
  expect(active.garrisonHandoffAt).toBe(Game.time);
  admitWarTasks(Memory.data!.war!);
  expect(active.status).toBe("clearing");
  expect(active.activeGeneration.id).toBe(1);
  actor("guard", post, 0); step();
  expect(active.status).toBe("clearing");
  actor("guard", post, 1); step();
  expect(active.status).toBe("done");
  expect(Game.creeps.red.memory._recycleToRoom).toBe(h);
});

it("邻房补剿主力留到驻军孵化完毕并实际进房，接班前重建塔会取消交接", () => {
  step(20);
  Memory.cfg!.warRebuildWatch = { watch: { sourceRoom: order.warSourceRoom, enemyUsername: enemy,
    targetRooms: [target], intervalTicks: 10 } };
  Memory.runtime!.warRebuildWatch = { watch: { armedAt: 100, clearedRooms: [target],
    targets: { [target]: { lastTriggeredAt: Game.time } } } };
  const main = `${home}:war:${target}:g1:meleeAttacker:0`;
  const active: WarTask = { ...task(target), sourceRoom: home, createdAt: Game.time, rebuildIgnoreStructureIds: [],
    activeGeneration: { id: 1, phase: "deployed", createdAt: Game.time, boostTaskId: "t",
      configNames: { meleeAttacker: main, healer: `${home}:war:${target}:g1:healer:0` } } };
  Memory.data!.war![target] = active;
  const place = (name: string, configName: string, room: string, x: number, spawning = false) => {
    const memory = Memory.creeps[name] = { configName, role: name === "guard" ? "warGuard" : "meleeAttacker" };
    Game.creeps[name] = { name, room: Game.rooms[room], pos: new MockPos(x,20,room), spawning, memory } as unknown as Creep;
  };
  place("red",main,target,25);
  place("guard",key,home,16,true);
  step(150); admitWarTasks(Memory.data!.war!);
  expect(active.garrisonHandoffAt).toBe(Game.time);
  expect(active.status).toBe("clearing");
  expect(active.activeGeneration!.id).toBe(1);
  expect(Game.creeps.red.memory._recycleToRoom).toBeUndefined();
  place("guard",key,home,1); step();
  expect(active.garrisonHandoffAt).toBe(Game.time);
  Game.rooms[target] = station(target,[structure(STRUCTURE_TOWER)]); step();
  expect(active.garrisonHandoffAt).not.toBe(Game.time);
  expect(Memory.runtime!.warGarrisons![target].blocker).toBe("tower_rebuilt");
  expect(Game.creeps.red.memory._recycleToRoom).toBeUndefined();
  Game.rooms[target] = station(target);
  place("guard",key,target,49); step();
  expect(active.status).toBe("clearing");
  place("guard",key,target,48); step();
  expect(active.status).toBe("done");
  expect(Game.creeps.red.memory._recycleToRoom).toBe(home);
});

it("接管后结束旧监视器自动补剿并清队列，避免再生红绿队，保留独立手动战役", () => {
  step(20);
  Memory.cfg!.warRebuildWatch = { watch: { sourceRoom: order.warSourceRoom, enemyUsername: enemy,
    targetRooms: [target], intervalTicks: 10, sharedSquad: true } };
  Memory.runtime!.warRebuildWatch = { watch: { armedAt: 100, clearedRooms: [target], targets: {
    [target]: { lastTriggeredAt: Game.time },
  } } };
  const old = `${order.warSourceRoom}:war:${target}:meleeAttacker:0`;
  const sp = Game.spawns.test = { name: "test", room: Game.rooms[order.warSourceRoom], memory: { spawnList: [old, "other"] } } as unknown as StructureSpawn;
  Memory.data!.creepConfigs![old] = { role: "meleeAttacker", roomName: order.warSourceRoom, args: [target] };
  const rebuild: WarTask = { ...task(target), createdAt: Game.time, squad: "towerDrainDuo",
    sharedSquadWatchId: "watch", rebuildIgnoreStructureIds: [], npcAuto: true };
  Memory.data!.war![target] = rebuild;
  Game.rooms[target] = station(target,[structure(STRUCTURE_EXTENSION)]);
  Game.time++; reset(); runWarControl();
  expect(rebuild.status).toBe("done");
  expect(sp.memory.spawnList).toEqual(["other"]);
  expect(Object.keys(Memory.data!.creepConfigs!)).toEqual([key]);
  Memory.data!.war![target] = { ...task(target), createdAt: Game.time, rebuildIgnoreStructureIds: [] };
  step();
  expect(Memory.data!.war![target].status).toBe("clearing");
});

it("驻军遭遇原玩家重建塔时由驻军母房增援，塔消失后不再由旧巡逻重复出兵", () => {
  step(20);
  Memory.cfg!.warRebuildWatch = { watch: { sourceRoom: order.warSourceRoom, enemyUsername: enemy,
    targetRooms: [target], intervalTicks: 10, sharedSquad: true } };
  Memory.runtime!.warRebuildWatch = { watch: { armedAt: 100, clearedRooms: [target],
    targets: { [target]: { pendingObservationAt: Game.time, lastTriggeredEvidenceIds: [] } } } };
  Game.rooms[target] = station(target,[Object.assign(structure(STRUCTURE_TOWER), { id: "new-tower" })]);
  step(); runWarRebuildWatches(Memory.data!.war!);
  const rebuilt = Memory.data!.war![target];
  expect(rebuilt).toMatchObject({ sourceRoom: home, routeRooms: [home,target], squad: "t3Duo", status: "staging" });
  Game.rooms[target] = station(target);
  step(); runWarRebuildWatches(Memory.data!.war!);
  expect(rebuilt.status).toBe("done");
  expect(Memory.data!.creepConfigs![key].roomName).toBe(home);
  expect(Memory.runtime!.warRebuildWatch!.watch.targets[target].blocker).toBe("garrison");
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
it("已接管房间安全模式下撤队、清排队并停补剿，失去视野不重启，保护结束后复查原塔", () => {
  step(20);
  const guard = { name: "g", room: Game.rooms[target], memory: { configName: key, role: "warGuard" } } as unknown as Creep;
  Game.creeps.g = guard; Memory.creeps.g = guard.memory;
  const sp = Game.spawns.s = { name: "s", room: Game.rooms[home], memory: { spawnList: [key,"other"] } } as unknown as StructureSpawn;
  const old = Memory.data!.war![target] = { ...task(target), createdAt: Game.time, sourceRoom: home, rebuildIgnoreStructureIds: [] };
  Memory.cfg!.warRebuildWatch = { watch: { sourceRoom: order.warSourceRoom, targetRooms: [target], enemyUsername: enemy, intervalTicks: 10 } };
  Memory.runtime!.warRebuildWatch = { watch: { armedAt: 100, clearedRooms: [target], targets: {
    [target]: { lastTriggeredAt: Game.time, lastTriggeredEvidenceIds: ["structure:tower"] },
  } } };
  const guarded = station(target, [Object.assign(structure(STRUCTURE_TOWER), { id:"tower" })]);
  Object.assign(guarded.controller!, { safeMode: 2 });
  Game.rooms[target] = guarded;
  const tick = () => { step(); runWarRebuildWatches(Memory.data!.war!); };
  tick();
  expect(old.status).toBe("done");
  expect(guard.memory._recycleToRoom).toBe(home);
  expect(sp.memory.spawnList).toEqual(["other"]);
  expect(Memory.runtime!.warGarrisons![target].blocker).toBe("safe_mode");
  expect(Memory.runtime!.warRebuildWatch!.watch.targets[target].nextObservationAt).toBe(Game.time+2);
  delete Game.rooms[target]; tick(); tick();
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  expect(Memory.data!.war![target]).toBe(old);
  Game.rooms[target] = guarded;
  Object.assign(guarded.controller!, { safeMode: undefined });
  tick(); tick();
  expect(Memory.data!.war![target]).toMatchObject({ sourceRoom: home, status:"staging", squad:"t3Duo" });
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
});

it("保护期内即便塔已消失也不补普通驻军，解禁后恢复原岗位", () => {
  step(20);
  Object.assign(Game.rooms[target].controller!, { safeMode: 8 });
  step(3);
  expect(Memory.data!.creepConfigs![key]).toBeUndefined();
  expect(Memory.runtime!.warGarrisons![target].blocker).toBe("safe_mode");
  Object.assign(Game.rooms[target].controller!, { safeMode: undefined });
  step();
  expect(Memory.data!.creepConfigs![key].roomName).toBe(home);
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

it("短时重建塔撤下队列但保留在孵化的替补，塔消失恢复同一岗位，安全模式仍回收", () => {
  step(20);
  const guard = Game.creeps.newborn = { name: "newborn", spawning: true, room: Game.rooms[home],
    memory: { role: "warGuard", configName: key } } as unknown as Creep;
  Memory.creeps.newborn = guard.memory;
  const spawn = Game.spawns.home = { name: "home", room: Game.rooms[home],
    memory: { spawnList: [key, "other"] } } as unknown as StructureSpawn;
  Game.rooms[target] = station(target, [structure(STRUCTURE_TOWER)]);
  step(18);
  expect(guard.memory.configName).toBe(key);
  expect(guard.memory._recycleToRoom).toBeUndefined();
  expect(spawn.memory.spawnList).toEqual(["other"]);
  expect(Memory.data!.creepConfigs![key].roomName).toBeUndefined();
  Object.assign(guard, { spawning: false, ticksToLive: 1499 });
  step(19);
  Game.rooms[target] = station(target);
  step();
  expect(Memory.data!.creepConfigs![key].roomName).toBe(home);
  expect(guard.memory.configName).toBe(key);
  Object.assign(Game.rooms[target].controller!, { safeMode: 300 });
  step();
  expect(guard.memory._recycleToRoom).toBe(home);
});

it("短时塔消失后有武装单位时，已接管的补剿不重复派 CLAIM，独立手动任务保持原样", () => {
  step(20);
  const rebuild = { ...task(target), sourceRoom: home, createdAt: Game.time, rebuildIgnoreStructureIds: [] };
  Memory.cfg!.warRebuildWatch = { watch: { sourceRoom: home, enemyUsername: enemy, targetRooms: [target], intervalTicks: 10 } };
  Memory.runtime!.warRebuildWatch = { watch: { armedAt: 100, clearedRooms: [target],
    targets: { [target]: { lastTriggeredAt: Game.time } } } };
  const room = station(target, [], [{ getActiveBodyparts: (part: BodyPartConstant) => part === RANGED_ATTACK ? 8 : 0 } as Creep]);
  expect(chooseWarOrder(rebuild, room)).toBe("engage");
  expect(chooseWarOrder({ ...rebuild, createdAt: Game.time + 1 }, room)).toBe("suppress");
  expect(chooseWarOrder(rebuild, station(target))).toBe("suppress");
});

it("已激活驻军尚未进房站稳时，不派 controllerAttacker 抢占母房 Spawn 队列，驻军到岗后恢复", () => {
  step(20);
  const spawn = Game.spawns.home = { name: "home", room: Game.rooms[home],
    memory: { spawnList: [key] } } as unknown as StructureSpawn;
  const campaign = { ...task(target), sourceRoom: home, routeRooms: [home, target] };
  ensureControllerAttackConfig(campaign);
  expect(spawn.memory.spawnList).toEqual([key]);
  expect(Memory.data!.creepConfigs![`${home}:war:${target}:controllerAttacker:0`]).toBeUndefined();

  Game.creeps.guardOnPost = {
    name: "guardOnPost",
    spawning: false,
    room: Game.rooms[target],
    pos: { x: 25, y: 25, roomName: target },
    memory: { role: "warGuard", configName: key },
  } as unknown as Creep;
  Memory.creeps.guardOnPost = Game.creeps.guardOnPost.memory;
  Game.time++;
  reset();
  ensureControllerAttackConfig(campaign);
  expect(spawn.memory.spawnList[0]).toBe(`${home}:war:${target}:controllerAttacker:0`);
});
