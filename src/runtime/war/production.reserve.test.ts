import { registerOutboundMissionOwners } from "@/runtime/registerOutboundMissionOwners";
registerOutboundMissionOwners();
jest.mock("@/runtime/defenseMode", () => ({ isDefenseMode: jest.fn(() => false) }));
import { enqueueConfig, ensureControllerAttackConfig, prepareCombatSquad } from "@/runtime/war/production";
import { getSpawnAdmission } from "@/runtime/outboundMissionPolicy";
import { isDefenseMode } from "@/runtime/defenseMode";
import * as boosts from "@/runtime/powerBankBoost";
import type { WarTask } from "@/runtime/war/store";

beforeEach(() => {
  jest.restoreAllMocks(); jest.mocked(isDefenseMode).mockReturnValue(false);
  delete (global as typeof global & { __runtimeServices?: unknown }).__runtimeServices;
  Game.time++; Game.creeps = {}; Memory.creeps = {}; Memory.cfg = {}; Memory.runtime = {};
  Game.flags = { RESERVE: { name: "RESERVE", pos: { roomName: "W1N1" } } as Flag };
  Memory.data = { creepConfigs: {}, war: {} };
});
function setup() {
  const red = "W1N1:war:W2N2:g1:meleeAttacker:0", green = "W1N1:war:W2N2:g1:healer:0";
  const task = { targetRoom: "W2N2", sourceRoom: "W1N1", status: "staging", squad: "t3Duo", boostTier: "t3",
    activeGeneration: { id: 1, phase: "preparing", createdAt: Game.time, boostTaskId: "boost",
      configNames: { meleeAttacker: red, healer: green } } } as WarTask;
  Memory.data!.war!.W2N2 = task;
  Memory.data!.creepConfigs![green] = { role: "healer", roomName: "W1N1", args: ["W2N2"], spawnOnce: {} };
  const spawn = { room: { name: "W1N1" }, memory: { spawnList: [] } } as unknown as StructureSpawn;
  Game.spawns = { S: spawn };
  return { task, red, green, spawn };
}
it("RESERVE 下在途搭档可由 war 生产者排队，陌生和新任务不排队", () => {
  const { task, red, green, spawn } = setup();
  enqueueConfig(spawn, green, true);
  expect(spawn.memory.spawnList).toEqual([]);
  expect(Memory.data!.creepConfigs![green].spawnOnce!.queuedAt).toBeUndefined();
  task.members = { [red]: { configName: red, creepNames: ["red"], spawnedAt: Game.time - 1 } };
  Game.time++;
  Game.creeps.red = { name: "red", room: { name: "W1N1" }, memory: { configName: red } } as Creep;
  enqueueConfig(spawn, green, true);
  expect(spawn.memory.spawnList).toEqual([green]);
  expect(Memory.data!.creepConfigs![green].spawnOnce!.queuedAt).toBe(Game.time);
  spawn.memory.spawnList = [];
  jest.mocked(isDefenseMode).mockReturnValue(true);
  enqueueConfig(spawn, green, true);
  expect(spawn.memory.spawnList).toEqual([]);
});
it("已投入战争的强化准备可继续，新任务与防御模式仍保留门控", () => {
  const { task, red } = setup();
  const prepare = jest.spyOn(boosts, "prepareBoosts").mockReturnValue({ status: "ready", labs: [] });
  expect(prepareCombatSquad(task)).toBe(false);
  expect(prepare).not.toHaveBeenCalled();
  task.members = { [red]: { configName: red, creepNames: ["red"], spawnedAt: Game.time - 1 } };
  Game.time++;
  Game.creeps.red = { name: "red", room: { name: "W1N1" }, memory: { configName: red } } as Creep;
  expect(prepareCombatSquad(task)).toBe(true);
  expect(prepare).toHaveBeenCalledTimes(1);
  task.activeGeneration!.phase = "preparing";
  jest.mocked(isDefenseMode).mockReturnValue(true);
  expect(prepareCombatSquad(task)).toBe(false);
  expect(prepare).toHaveBeenCalledTimes(1);
});

it("战争已有强化投入时，仍只允许配置指定的源房出生", () => {
  const { task, green } = setup();
  task.activeGeneration!.boostGateOpenedAt = Game.time;
  task.activeGeneration!.phase = "assembling";
  const cfg = Memory.data!.creepConfigs![green];
  expect(getSpawnAdmission(green, cfg, task.sourceRoom).allowed).toBe(true);
  expect(getSpawnAdmission(green, cfg, "W8N8").allowed).toBe(false);
});

it("控制器兵被储备策略拒绝后不记为已排队，解除储备即可真正入队", () => {
  const { task, spawn } = setup();
  const configName = "W1N1:war:W2N2:controllerAttacker:0";
  Game.rooms.W2N2 = { controller: { upgradeBlocked: 300 } } as Room;
  ensureControllerAttackConfig(task);
  expect(spawn.memory.spawnList).toEqual([]);
  expect(task.controllerAttackerLastQueuedAt).toBeUndefined();
  Game.flags = {};
  Game.time++;
  ensureControllerAttackConfig(task);
  expect(spawn.memory.spawnList).toEqual([configName]);
  expect(task.controllerAttackerLastQueuedAt).toBe(Game.time);
});

it("八级房控制器队伍按 12000 预算组装 18 对 CLAIM 和 MOVE，七级房使用原容量", () => {
  const { task, spawn } = setup();
  const room = spawn.room;
  Game.rooms = { [room.name]: room };
  Object.assign(room, { controller: { level: 8 }, energyCapacityAvailable: 12_900 });
  ensureControllerAttackConfig(task);
  const body = () => Memory.data!.creepConfigs!["W1N1:war:W2N2:controllerAttacker:0"].body!;
  expect(body()).toEqual([...Array(18).fill(CLAIM), ...Array(18).fill(MOVE)]);
  Object.assign(room, { controller: { level: 7 }, energyCapacityAvailable: 5600 });
  ensureControllerAttackConfig(task);
  expect(body()).toHaveLength(16);
});

it("母房进入 RESERVE 且未开 boost gate 时，自动释放已有 boost 准备占用以恢复母房合成", () => {
  const { task } = setup();
  const release = jest.spyOn(boosts, "releaseBoostLabs").mockImplementation(() => {});
  const prepare = jest.spyOn(boosts, "prepareBoosts");
  task.boostLabs = ["lab-1", "lab-2"];
  Memory.runtime = {
    powerBankBoost: {
      boost: { taskId: "boost", sourceRoomName: "W1N1", labs: {} },
    },
  } as unknown as Memory["runtime"];

  expect(prepareCombatSquad(task)).toBe(false);
  expect(prepare).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith("boost", "W1N1");
  expect(task.boostLabs).toEqual([]);
});
