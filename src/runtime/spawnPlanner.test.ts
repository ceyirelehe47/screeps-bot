import { setupPathFinderGlobal, setupRoomPositionGlobal, setDefaultMapMocks } from "@mock/movement";
import { readSpawnQueue, consumeSpawnRequest, recordAcceptedSpawn } from "@/runtime/spawnRequests";
import { registerSpawnRequestOwners } from "@/runtime/registerSpawnRequestOwners";
registerSpawnRequestOwners();
import { registerOutboundMissionOwners } from "@/runtime/registerOutboundMissionOwners";
registerOutboundMissionOwners();
jest.mock("@/runtime/defenseMode", () => ({
  isDefenseMode: jest.fn(() => false),
}));

jest.mock("@/runtime/safeZone", () => ({
  getSafeZone: jest.fn(() => new Set()),
}));

import { getSpawnAdmission } from "@/runtime/outboundMissionPolicy";
import { spawnProfiles } from "@/config/spawnProfiles";
import { scheduleSpawnTasks } from "@/runtime/spawnPlanner";
import { mountSpawn } from "@/mount/mountSpawn";
import { isDefenseMode } from "@/runtime/defenseMode";
import { getSafeZone } from "@/runtime/safeZone";
import { getPowerBankConfigName, POWER_BANK_STATUS } from "@/runtime/powerBankConstants";
import { resetPowerCreepControlCacheForTest } from "@/runtime/powerCreepControl";
import { clearSpawnActiveCacheForTest } from "@/runtime/tickContext";

type RuntimeGlobal = typeof global & {
  __runtimeServices?: unknown;
};

function resetRuntimeServices(): void {
  delete (global as RuntimeGlobal).__runtimeServices;
}

function createRoom(name: string, level = 6): Room {
  return {
    name,
    controller: { my: true, level } as StructureController,
    storage: {
      id: `${name}-storage`,
      pos: { x: 10, y: 10, roomName: name, findPathTo: jest.fn(() => []) },
    } as unknown as StructureStorage,
    energyAvailable: 300,
    energyCapacityAvailable: 300,
    find: jest.fn(() => []),
  } as unknown as Room;
}

function createSpawn(room: Room, name: string, active = true): StructureSpawn {
  return {
    name,
    id: `${name}-id` as Id<StructureSpawn>,
    room,
    memory: { spawnList: [] },
    spawning: null,
    isActive: jest.fn(() => active),
    pos: {
      x: 13,
      y: 10,
      roomName: room.name,
      findPathTo: jest.fn(() => []),
    } as unknown as RoomPosition,
    addTask(configName: string) {
      this.memory.spawnList = [...(this.memory.spawnList || []), configName];
      return this.memory.spawnList.length;
    },
  } as unknown as StructureSpawn;
}

function addLiveCarrier(room: Room): void {
  Game.creeps[`carrier-${room.name}`] = {
    name: `carrier-${room.name}`,
    room,
    memory: { role: "carrier" },
  } as Creep;
}

beforeEach(() => {
  setupPathFinderGlobal(); setupRoomPositionGlobal(); setDefaultMapMocks();
  (isDefenseMode as jest.Mock).mockReturnValue(false);
  (getSafeZone as jest.Mock).mockReturnValue(new Set());
  resetRuntimeServices();
  resetPowerCreepControlCacheForTest();
  clearSpawnActiveCacheForTest();
  Game.time += 1;
});

const resetScenarioWorld = () => {
  // Jest 预算归并后多个场景在同一 it 内顺序执行；这里复刻全局
  // beforeEach 的隔离，并额外清空房/spawn/creep 注册，避免跨场景残留。
  setupPathFinderGlobal(); setupRoomPositionGlobal(); setDefaultMapMocks();
  (isDefenseMode as jest.Mock).mockReturnValue(false);
  (getSafeZone as jest.Mock).mockReturnValue(new Set());
  resetRuntimeServices();
  resetPowerCreepControlCacheForTest();
  clearSpawnActiveCacheForTest();
  Game.time += 1;
  Game.rooms = {};
  Game.spawns = {};
  Game.creeps = {};
  Memory.spawns = {};
};

describe("常驻工人接替", () => {
  function setup(level = 7, key = "E4N57:worker:0") {
    resetScenarioWorld();
    const room = createRoom("E4N57", level);
    room.energyCapacityAvailable = level === 6 ? 2300 : 5600;
    const spawn = createSpawn(room, "Spawn27");
    Game.rooms[room.name] = room;
    Game.spawns[spawn.name] = spawn;
    addLiveCarrier(room);
    const lead = spawnProfiles.worker(room).length * CREEP_SPAWN_TIME;
    const worker = { name: "incumbent", room, memory: { role: "worker", configName: key }, ticksToLive: lead } as Creep;
    Game.creeps[worker.name] = worker;
    Memory.data = { creepConfigs: { [key]: { role: "worker", roomName: room.name, args: [] } } };
    Memory.cfg = {};
    Game.flags = {};
    return { key, room, spawn, lead, worker };
  }

  it.each([6, 7])("RCL%i 只在孵化时间边界排一次，现役和出生中的替补不排第三人", level => {
    const { key, spawn, lead, worker } = setup(level);
    worker.ticksToLive = lead + 1;
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).not.toContain(key);
    worker.ticksToLive = lead;
    Game.time++;
    scheduleSpawnTasks();
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).toEqual([key]);
    consumeSpawnRequest(spawn, key);
    Game.creeps.next = { ...worker, name: "next", spawning: true } as Creep;
    Game.time++;
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).toEqual([]);
  });

  it("储备房 48 节工人按原优先级排队，能量不足保留，充足后只提交一次出生", () => {
    const { key, room, spawn, lead } = setup();
    expect(lead).toBe(144);
    Game.flags.RESERVE_E4N57 = { name: "RESERVE_E4N57", pos: room.storage!.pos } as Flag;
    const previous = Object.getOwnPropertyDescriptor(global, "StructureSpawn");
    try {
      Object.assign(global, { StructureSpawn: function StructureSpawn() {} });
      mountSpawn();
      Object.setPrototypeOf(spawn, StructureSpawn.prototype);
      spawn.spawnCreep = jest.fn(() => room.energyAvailable >= 3200 ? OK : ERR_NOT_ENOUGH_ENERGY);
      room.energyAvailable = 2126;
      scheduleSpawnTasks();
      spawn.work();
      expect(readSpawnQueue(spawn)).toEqual([key]);
      expect(spawn.memory._lastSpawnFail?.code).toBe(ERR_NOT_ENOUGH_ENERGY);
      Game.time++;
      room.energyAvailable = 3200;
      scheduleSpawnTasks();
      spawn.work();
      expect(spawn.spawnCreep).toHaveBeenLastCalledWith(spawnProfiles.worker(room), expect.any(String),
        expect.objectContaining({ memory: expect.objectContaining({ role: "worker", configName: key }) }));
      scheduleSpawnTasks();
      spawn.work();
      expect(spawn.spawnCreep).toHaveBeenCalledTimes(2);
      expect(readSpawnQueue(spawn)).toEqual([]);
    } finally {
      if (previous) Object.defineProperty(global, "StructureSpawn", previous);
      else Reflect.deleteProperty(global, "StructureSpawn");
      Game.flags = {};
    }
  });

  it.each(["临时", "自定义", "一次性", "未建仓", "防御中", "低级", "满级", "未知寿命", "出生中"])("%s 不提前下单", condition => {
    const { key, room, worker, spawn } = setup(condition === "低级" ? 5 : condition === "满级" ? 8 : 7,
      condition === "临时" ? "E4N57:worker:1" : "E4N57:worker:0");
    if (condition === "自定义") Object.assign(Memory.data!.creepConfigs![key], { body: [WORK, CARRY, MOVE] });
    if (condition === "一次性") Object.assign(Memory.data!.creepConfigs![key], { spawnOnce: {} });
    if (condition === "未建仓") delete room.storage;
    if (condition === "防御中") (isDefenseMode as jest.Mock).mockReturnValue(true);
    worker.ticksToLive = condition === "未知寿命" ? undefined : 1;
    if (condition === "出生中") Object.assign(worker, { spawning: true });
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).not.toContain(key);
  });
});

describe("外矿运输接替", () => {
  function setup(distance = 60) {
    resetScenarioWorld();
    const room = createRoom("E4N57", 7);
    room.energyCapacityAvailable = room.energyAvailable = 5600;
    const spawn = createSpawn(room, "Spawn27");
    Game.rooms[room.name] = room;
    Game.spawns[spawn.name] = spawn;
    Game.flags = {};
    Memory.cfg = {};
    addLiveCarrier(room);
    const key = "E4N57:remoteMine:E3N57:carrier:1";
    Memory.data = {
      remoteMining: { E3N57: { sourceRoom: room.name, targetRoom: "E3N57", status: "active",
        sourceIds: ["s0", "s1"], sourceDistances: { s0: 75, s1: distance },
        assignedAt: Game.time - 100, updatedAt: Game.time, lastHomeUnloadAt: Game.time - 1 } },
      creepConfigs: { [key]: { role: "remoteMiningCarrier", roomName: room.name, args: ["E3N57", "s1"] } },
    };
    const incumbent = { name: "incumbent", room, ticksToLive: 1,
      memory: { role: "remoteMiningCarrier", configName: key } } as Creep;
    Game.creeps[incumbent.name] = incumbent;
    return { key, room, spawn, incumbent, task: Memory.data.remoteMining!.E3N57, config: Memory.data.creepConfigs![key] };
  }

  it.each([[20, 51], [35, 81], [60, 132], [75, 150]])("单程 %i 格按新车孵化时间 %i 提前排一辆", (distance, lead) => {
    const { key, spawn, incumbent } = setup(distance);
    incumbent.ticksToLive = lead + 1;
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).toEqual([]);
    Game.time++;
    incumbent.ticksToLive = lead;
    scheduleSpawnTasks();
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).toEqual([key]);
    consumeSpawnRequest(spawn, key);
    Game.time++;
    Game.creeps.replacement = { ...incumbent, name: "replacement", spawning: true } as Creep;
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).toEqual([]);
  });

  it("没有卸货记录时，空岗仍可正常派第一辆", () => {
    const { key, spawn, task, incumbent } = setup();
    delete task.lastHomeUnloadAt;
    delete Game.creeps[incumbent.name];
    scheduleSpawnTasks();
    expect(readSpawnQueue(spawn)).toEqual([key]);
  });

  it.each<[string, (world: ReturnType<typeof setup>) => void]>([
    ["尚未卸货", w => { delete w.task.lastHomeUnloadAt; }],
    ["上次派线的旧记录", w => { w.task.lastHomeUnloadAt = w.task.assignedAt - 1; }],
    ["卸货记录过期", w => { w.task.assignedAt = Game.time - 2000; w.task.lastHomeUnloadAt = Game.time - CREEP_LIFE_TIME - 1; }],
    ["目标已暂停", w => { w.task.status = "suspended"; }],
    ["已关闭外矿", () => { Memory.cfg = { remoteMining: { enabled: false } }; }],
    ["母房正在防御", () => (isDefenseMode as jest.Mock).mockReturnValue(true)],
    ["任务已转交", w => { w.task.sourceRoom = "E4N58"; }],
    ["矿点已换位", w => w.task.sourceIds.reverse()],
    ["矿点清单丢失", w => Object.assign(w.task, { sourceIds: undefined })],
    ["一次性配置", w => Object.assign(w.config, { spawnOnce: {} })],
    ["自定义体型", w => { Memory.data!.creepConfigs![w.key] = { ...w.config, body: [CARRY, MOVE] }; }],
    ["手动指定名字", w => { Memory.data!.creepConfigs![w.key] = { ...w.config, name: "manual" }; }],
    ["未建仓", w => { delete w.room.storage; }],
    ["尚在出生", w => Object.assign(w.incumbent, { spawning: true })],
    ["未知寿命", w => { w.incumbent.ticksToLive = undefined; }],
  ])("%s 不提前派车", (_name, change) => {
    const world = setup();
    change(world);
    scheduleSpawnTasks();
    expect(readSpawnQueue(world.spawn)).not.toContain(world.key);
  });

  it("沿用收入任务准入，储备模式能实际孵化，刚暂停的任务撤销排队", () => {
    const previous = Object.getOwnPropertyDescriptor(global, "StructureSpawn");
    try {
      Object.assign(global, { StructureSpawn: function StructureSpawn() {} });
      mountSpawn();
      for (const paused of [false, true]) {
        const { spawn, key, task, room } = setup();
        Game.flags.RESERVE_E4N57 = { name: "RESERVE_E4N57", pos: room.storage!.pos } as Flag;
        Object.setPrototypeOf(spawn, StructureSpawn.prototype);
        spawn.spawnCreep = jest.fn(() => OK);
        scheduleSpawnTasks();
        expect(readSpawnQueue(spawn)).toEqual([key]);
        if (paused) task.status = "defending";
        spawn.work();
        scheduleSpawnTasks();
        spawn.work();
        expect(readSpawnQueue(spawn)).toEqual([]);
        expect(spawn.spawnCreep).toHaveBeenCalledTimes(paused ? 0 : 1);
        if (!paused) {
          const [body, , options] = (spawn.spawnCreep as jest.Mock).mock.calls[0];
          expect(body).toHaveLength(44);
          expect(options.memory).toMatchObject({ role: "remoteMiningCarrier", configName: key });
        }
      }
    } finally {
      if (previous) Object.defineProperty(global, "StructureSpawn", previous);
      else Reflect.deleteProperty(global, "StructureSpawn");
      Game.flags = {};
    }
  });
});

describe("采矿持续补员回归", () => {
  it.each([
    { first: "short", second: "long", firstTtl: 25, secondTtl: 25, bx: 13, onA: "long", onB: "" },
    { first: "long", second: "short", firstTtl: 25, secondTtl: 25, bx: 13, onA: "long", onB: "" },
    { first: "long", second: "short", firstTtl: 25, secondTtl: 33, bx: 27, onA: "long", onB: "short" },
  ])("同一采矿点仅复用通勤距离，按各自体型和当前出生点补员 $first/$bx", scenario => {
    resetScenarioWorld();
    const room = createRoom("E4N63");
    room.energyCapacityAvailable = 800;
    const a = createSpawn(room, "A"), b = createSpawn(room, "B");
    Object.assign(b.pos, { x: scenario.bx });
    Game.rooms[room.name] = room;
    Game.spawns = { B: b, A: a };
    addLiveCarrier(room);
    const source = { id: "mine", pos: { x: 20, y: 10, roomName: room.name, findInRange: () => [] }, room } as unknown as Source;
    Game.getObjectById = jest.fn(() => source) as unknown as typeof Game.getObjectById;
    Memory.cfg = {};
    Memory.data = { creepConfigs: {} };
    const key = `${room.name}:${room.name}:10:10:${room.name}:20:10`;
    Memory.runtime = { spawnPlanner: { sourceWorkerCommutes: { [key]: { commute: 10, updatedAt: Game.time } } } };
    const nameOf = (id: string) => `${room.name}:harvester:${id}`;
    for (const id of [scenario.first, scenario.second]) {
      const configName = nameOf(id);
      Memory.data.creepConfigs![configName] = { role: "harvester", args: ["mine"], roomName: room.name,
        body: id === "short" ? [WORK, MOVE] : [WORK, WORK, WORK, MOVE, MOVE, MOVE] };
      Game.creeps[id] = { name: id, room, memory: { role: "harvester", configName },
        ticksToLive: id === scenario.first ? scenario.firstTtl : scenario.secondTtl } as Creep;
    }
    scheduleSpawnTasks();
    expect(readSpawnQueue(a)).toEqual([nameOf(scenario.onA)]);
    expect(readSpawnQueue(b)).toEqual(scenario.onB ? [nameOf(scenario.onB)] : []);
    expect(Memory.runtime.spawnPlanner!.sourceWorkerCommutes[key].commute).toBe(10);
  });

  it("常驻外矿守军按孵化时间加行程提前补一只，新老交接不排第三只", () => {
    resetScenarioWorld();
    const room = createRoom("W1N57",8);
    room.energyCapacityAvailable = room.energyAvailable = 12900;
    const spawn = createSpawn(room,"guard-home");
    Game.rooms[room.name] = room; Game.spawns[spawn.name] = spawn; addLiveCarrier(room);
    const name = "W1N57:remoteMine:W2N57:defender:0";
    Memory.cfg = { remoteMining: { guardedRooms: { W2N57: { sourceRoom:room.name,enemyUsername:"TooAngel" } } } };
    Memory.data = { creepConfigs: { [name]: { role:"remoteDefender",args:["W2N57"],roomName:room.name } },
      remoteMining: { W2N57: { sourceRoom:room.name,targetRoom:"W2N57",status:"active",sourceIds:["a","b"],
        assignedAt:1,updatedAt:1 } } };
    const actor = (id:string, ttl:number) => ({ name:id, room, memory:{ role:"remoteDefender",configName:name },
      ticksToLive:ttl } as unknown as Creep);
    Game.creeps.old = actor("old",251);
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList).not.toContain(name);
    Game.time++; resetRuntimeServices(); Game.creeps.old.ticksToLive = 250;
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList).toContain(name);
    consumeSpawnRequest(spawn,name);
    Game.time++; resetRuntimeServices(); Game.creeps.next = actor("next",1490);
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList).not.toContain(name);
    Memory.cfg = {};
  });
  it("本 tick 已接受但尚未出现在 spawning 的常驻单位不重复排队", () => {
    resetScenarioWorld();
    const room = createRoom("W6N1");
    const spawn = createSpawn(room, "accepted-worker");
    Game.rooms[room.name] = room; Game.spawns[spawn.name] = spawn; addLiveCarrier(room);
    const name = room.name + ":worker:0";
    Memory.data = { creepConfigs: { [name]: { role: "worker", args: [], roomName: room.name } } };
    scheduleSpawnTasks();
    expect(consumeSpawnRequest(spawn, name)).toBe(true);
    recordAcceptedSpawn(spawn, name, "new-worker");
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList).not.toContain(name);
  });
  function stalledRoom(energy: number) {
    resetScenarioWorld();
    const room = createRoom("E3N54", 3);
    delete room.storage;
    room.energyCapacityAvailable = 800; room.energyAvailable = energy;
    const spawn = createSpawn(room, "Spawn25");
    Game.rooms[room.name] = room; Game.spawns[spawn.name] = spawn; addLiveCarrier(room);
    Memory.cfg = { colonizationSupport: { [room.name]: { enabled: true, sourceRoom: "E1N57" } } };
    const miner = `${room.name}:harvester:local-source`, carrier = `${room.name}:carrier:0`;
    Memory.data = { creepConfigs: { [miner]: { role: "harvester", args: ["local-source"], roomName: room.name },
      [carrier]: { role: "carrier", args: [], roomName: room.name } } };
    Game.getObjectById = jest.fn(() => ({ id: "local-source", energy: 3000 })) as unknown as typeof Game.getObjectById;
    spawn.memory.spawnList = [carrier, miner];
    return { room, spawn, miner, carrier };
  }

  it("213能量、空容器和carrier队首时优先孵化可支付采矿体，重复tick不重复排队", () => {
    const { room, spawn, miner, carrier } = stalledRoom(213);
    scheduleSpawnTasks();
    const rescue = spawn.memory.spawnList![0];
    expect(rescue).toContain(`${room.name}:manual:bootstrapHarvester:`);
    expect(Memory.data!.creepConfigs![rescue].body).toEqual([WORK, MOVE]);
    expect(Memory.data!.creepConfigs![miner].body).toBeUndefined();
    Game.time += 1; resetRuntimeServices();
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList![0]).toBe(rescue);
    expect(spawn.memory.spawnList!.filter(n => n.includes(":bootstrapHarvester:"))).toHaveLength(1);
    expect(spawn.memory.spawnList).toContain(carrier);
  });

  it("650能量足以支付正常矿工时直接把矿工排在800能量carrier前", () => {
    const { spawn, miner } = stalledRoom(650);
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList![0]).toBe(miner);
    expect(spawn.memory.spawnList!.some(n => n.includes(":bootstrapHarvester:"))).toBe(false);
  });
  it("普通自有房团灭后也恢复应急采矿，保留常规配置体型", () => {
    const { spawn, carrier } = stalledRoom(213);
    Memory.cfg = {};
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList![0]).toContain(":bootstrapHarvester:");
    expect(Memory.data!.creepConfigs![spawn.memory.spawnList![0]].body).toEqual([WORK, MOVE]);
    expect(spawn.memory.spawnList).toContain(carrier);
  });

  it("无Storage房间在矿工仍有100TTL时预留下一代补能与运输时间", () => {
    const { room, spawn, miner } = stalledRoom(300);
    spawn.memory.spawnList = [];
    const source = { id: "local-source", pos: { x: 12, y: 42, roomName: room.name, findInRange: () => [] }, room } as unknown as Source;
    Game.getObjectById = jest.fn(() => source) as unknown as typeof Game.getObjectById;
    Game.creeps.miner = { name: "miner", room, memory: { role: "harvester", configName: miner }, ticksToLive: 100 } as Creep;
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList).toContain(miner);
    expect(spawn.memory.spawnList!.some(n => n.includes(":bootstrapHarvester:"))).toBe(false);
  });

  it("已出生本地矿工和仍在孵化的矿工均不会触发额外紧急采矿单位", () => {
    let scenario = stalledRoom(213);
    Game.creeps.miner = { name: "miner", room: scenario.room, memory: { role: "harvester", configName: scenario.miner }, ticksToLive: 1400 } as Creep;
    scheduleSpawnTasks();
    expect(scenario.spawn.memory.spawnList!.some(n => n.includes(":bootstrapHarvester:"))).toBe(false);
    scenario = stalledRoom(213);
    Memory.creeps.inSpawn = { role: "harvester", configName: scenario.miner } as CreepMemory;
    scenario.spawn.spawning = { name: "inSpawn", remainingTime: 10 } as Spawning;
    scheduleSpawnTasks();
    expect(scenario.spawn.memory.spawnList!.some(n => n.includes(":bootstrapHarvester:"))).toBe(false);
  });

  it("紧急矿工寿命结束后重新恢复收入", () => {
    const { room, spawn } = stalledRoom(213);
    scheduleSpawnTasks();
    const first = readSpawnQueue(spawn)[0];
    consumeSpawnRequest(spawn, first);
    delete Memory.data!.creepConfigs![first];
    Game.creeps.recovery = { name: "recovery", room, memory: { role: "harvester", configName: first }, ticksToLive: 1000 } as Creep;
    Game.time += 1; resetRuntimeServices(); scheduleSpawnTasks();
    expect(spawn.memory.spawnList!.some(n => n.includes(":bootstrapHarvester:"))).toBe(false);
    delete Game.creeps.recovery;
    Game.time += 1001; resetRuntimeServices(); scheduleSpawnTasks();
    expect(spawn.memory.spawnList![0]).toContain(":bootstrapHarvester:");
  });
});

describe("spawnPlanner queue ownership 重合同", () => {
  it("清剿后的有限搬运优先于常规 worker，仍遵守 spawnOnce 去重", () => {
    resetScenarioWorld();
    const room = createRoom("W6N1");
    const spawn = createSpawn(room, "loot-source");
    Game.rooms[room.name] = room; Game.spawns[spawn.name] = spawn; addLiveCarrier(room);
    const worker = `${room.name}:worker:0`, haul = `${room.name}:haul:W6N2:carrier:HAUL_W6N1_INVADER_W6N2`;
    Memory.data = { creepConfigs: {
      [worker]: { role: "worker", args: [], roomName: room.name },
      [haul]: { role: "remoteCarrier", args: ["W6N2", "25,25", "invaderSalvage"], roomName: room.name, body: [CARRY, MOVE], spawnOnce: {} },
    } };
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList).toEqual([haul, worker]);
    scheduleSpawnTasks();
    expect(spawn.memory.spawnList!.filter(name => name === haul)).toHaveLength(1);
  });

  // Jest 预算归并：原 4 个所有权参数化变体合并为单一代表性用例。
  const scenarioDistribute = () => {
    const room = createRoom("W6N1");
    const spawnA = createSpawn(room, "W6N1-spawn-a");
    const spawnB = createSpawn(room, "W6N1-spawn-b");
    Game.rooms[room.name] = room;
    Game.spawns[spawnA.name] = spawnA;
    Game.spawns[spawnB.name] = spawnB;
    addLiveCarrier(room);

    const configNames = Array.from({ length: 4 }, (_, slot) => `${room.name}:worker:${slot}`);
    Memory.data = { creepConfigs: Object.fromEntries(configNames.map((configName) => [
      configName,
      { role: "worker", args: [], roomName: room.name },
    ])) } as Memory["data"];

    scheduleSpawnTasks();

    const allQueued = [...spawnA.memory.spawnList!, ...spawnB.memory.spawnList!];
    for (const configName of configNames) {
      expect(allQueued.filter((queued) => queued === configName)).toHaveLength(1);
    }
    expect(spawnA.memory.spawnList).toEqual([configNames[0], configNames[2]]);
    expect(spawnB.memory.spawnList).toEqual([configNames[1], configNames[3]]);
  };

  const scenarioStaleOwner = () => {
    const room = createRoom("E4N63");
    const inactive = createSpawn(room, "E4N63-spawn-a", false);
    const active = createSpawn(room, "E4N63-spawn-b", true);
    Game.rooms[room.name] = room;
    Game.spawns[inactive.name] = inactive;
    Game.spawns[active.name] = active;
    addLiveCarrier(room);

    const worker = `${room.name}:worker:0`;
    const spawnOnce = `${room.name}:war:once`;
    const queuedAt = Game.time - 25;
    Memory.data = { creepConfigs: {
      [worker]: { role: "worker", args: [], roomName: room.name },
      [spawnOnce]: {
        role: "claimer",
        args: [],
        roomName: room.name,
        spawnOnce: { queuedAt },
      },
    } } as Memory["data"];
    inactive.memory.spawnList = [worker, spawnOnce];

    scheduleSpawnTasks();

    expect(inactive.memory.spawnList).toEqual([]);
    expect(active.memory.spawnList).toEqual(expect.arrayContaining([worker, spawnOnce]));
    expect(active.memory.spawnList!.filter((name) => name === worker)).toHaveLength(1);
    expect(active.memory.spawnList!.filter((name) => name === spawnOnce)).toHaveLength(1);
    expect(Memory.data.creepConfigs![spawnOnce].spawnOnce?.queuedAt).toBe(queuedAt);
  };

  const scenarioSpawningDedupe = () => {
    const room = createRoom("E4N64");
    const spawnA = createSpawn(room, "E4N64-spawn-a");
    const spawnB = createSpawn(room, "E4N64-spawn-b");
    Game.rooms[room.name] = room;
    Game.spawns[spawnA.name] = spawnA;
    Game.spawns[spawnB.name] = spawnB;
    addLiveCarrier(room);

    const configName = `${room.name}:worker:0`;
    Memory.data = { creepConfigs: {
      [configName]: { role: "worker", args: [], roomName: room.name },
    } } as Memory["data"];
    Memory.creeps["worker-spawning"] = { configName } as CreepMemory;
    spawnA.spawning = {
      name: "worker-spawning",
      remainingTime: 3,
      needTime: 9,
    } as Spawning;
    spawnA.memory.spawnList = [configName];
    spawnB.memory.spawnList = [configName];

    scheduleSpawnTasks();

    expect(spawnA.memory.spawnList).not.toContain(configName);
    expect(spawnB.memory.spawnList).not.toContain(configName);
    expect(spawnA.spawning?.name).toBe("worker-spawning");
  };

  const scenarioOwnerTokens = () => {
    const sourceRoom = "W4N4";
    const sharedTarget = "E3N60";
    const uniqueTarget = "E4N60";
    const room = createRoom(sourceRoom, 8);
    const spawn = createSpawn(room, `${sourceRoom}-spawn`);
    Game.rooms[room.name] = room;
    Game.spawns[spawn.name] = spawn;
    addLiveCarrier(room);

    const taskA = "bank-task-a";
    const taskB = "bank-task-b";
    const taskC = "bank-task-c";
    const configA = getPowerBankConfigName(sourceRoom, sharedTarget, "hauler", 0, taskA, 0);
    const configB = getPowerBankConfigName(sourceRoom, sharedTarget, "hauler", 0, taskB, 0);
    const ambiguousLegacy = getPowerBankConfigName(sourceRoom, sharedTarget, "hauler", 1);
    const exhaustedLegacy = getPowerBankConfigName(sourceRoom, uniqueTarget, "hauler", 0);
    const task = (id: string, targetRoom: string, exhausted: boolean): PowerBankHarvestTask => ({
      id,
      sourceRoom,
      targetRoom,
      status: "hauling",
      haulingEmptySince: exhausted ? Game.time - 1 : undefined,
    } as PowerBankHarvestTask);
    Memory.data = {
      powerBankHarvest: {
        [taskA]: task(taskA, sharedTarget, true),
        [taskB]: task(taskB, sharedTarget, false),
        [taskC]: task(taskC, uniqueTarget, true),
      },
      creepConfigs: {
        [configA]: { role: "powerBankHauler", args: [sharedTarget, ""], roomName: sourceRoom },
        [configB]: { role: "powerBankHauler", args: [sharedTarget, ""], roomName: sourceRoom },
        [ambiguousLegacy]: {
          role: "powerBankHauler",
          args: [sharedTarget, ""],
          roomName: sourceRoom,
        },
        [exhaustedLegacy]: {
          role: "powerBankHauler",
          args: [uniqueTarget, ""],
          roomName: sourceRoom,
        },
      },
    } as unknown as Memory["data"];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).not.toContain(configA);
    expect(spawn.memory.spawnList).toContain(configB);
    expect(spawn.memory.spawnList).toContain(ambiguousLegacy);
    expect(spawn.memory.spawnList).not.toContain(exhaustedLegacy);
  };

  it("分布/陈旧回收/去重/PowerBank token 覆盖同一合同面", () => {
    scenarioDistribute();
    resetScenarioWorld();
    scenarioStaleOwner();
    resetScenarioWorld();
    scenarioSpawningDedupe();
    resetScenarioWorld();
    scenarioOwnerTokens();
  });
});

describe("spawnPlanner powerbank combat guard 重合同", () => {
  function setupCombatRoom(roomName = "E3N59"): { room: Room; spawn: StructureSpawn } {
    const room = createRoom(roomName, 7);
    const spawn = createSpawn(room, `${roomName}-spawn`);
    Game.rooms[room.name] = room;
    Game.spawns[spawn.name] = spawn;
    addLiveCarrier(room);
    return { room, spawn };
  }

  function makeCombatConfig(
    sourceRoom: string,
    taskId: string | undefined,
  ): { name: string; config: Record<string, unknown> } {
    const name = getPowerBankConfigName(sourceRoom, "E0N60", "attacker", 0, taskId ?? "orphan-task", 0);
    return {
      name,
      config: {
        role: "powerBankAttacker",
        args: ["E0N60", `${sourceRoom}|E0N60`],
        roomName: sourceRoom,
        taskId,
      },
    };
  }

  const scenarioPruneHauling = () => {
    const { spawn } = setupCombatRoom();
    const config = makeCombatConfig("E3N59", "task-hauling");
    Memory.data = {
      powerBankHarvest: {
        "task-hauling": {
          id: "task-hauling",
          sourceRoom: "W1N57",
          targetRoom: "E0N60",
          status: "hauling",
        } as PowerBankHarvestTask,
      },
      creepConfigs: { [config.name]: config.config },
    } as unknown as Memory["data"];
    spawn.memory.spawnList = [config.name];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).not.toContain(config.name);
    expect(Memory.data.creepConfigs?.[config.name]).toBeUndefined();
  };

  const scenarioPruneSource = () => {
    const { spawn } = setupCombatRoom();
    const config = makeCombatConfig("E3N59", "task-rediscovered");
    Memory.data = {
      powerBankHarvest: {
        "task-rediscovered": {
          id: "task-rediscovered",
          sourceRoom: "W1N57",
          targetRoom: "E0N60",
          status: POWER_BANK_STATUS.SPAWNING,
        } as PowerBankHarvestTask,
      },
      creepConfigs: { [config.name]: config.config },
    } as unknown as Memory["data"];
    spawn.memory.spawnList = [config.name];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).not.toContain(config.name);
    expect(Memory.data.creepConfigs?.[config.name]).toBeUndefined();
  };

  const scenarioPruneOrphan = () => {
    const { spawn } = setupCombatRoom();
    const config = makeCombatConfig("E3N59", "task-gone");
    Memory.data = {
      creepConfigs: { [config.name]: config.config },
    } as unknown as Memory["data"];
    spawn.memory.spawnList = [config.name];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).not.toContain(config.name);
    expect(Memory.data.creepConfigs?.[config.name]).toBeUndefined();
  };

  const scenarioQueueActive = () => {
    const { spawn } = setupCombatRoom();
    const config = makeCombatConfig("E3N59", "task-active");
    Memory.data = {
      powerBankHarvest: {
        "task-active": {
          id: "task-active",
          sourceRoom: "E3N59",
          targetRoom: "E0N60",
          status: POWER_BANK_STATUS.SPAWNING,
        } as PowerBankHarvestTask,
      },
      creepConfigs: { [config.name]: config.config },
    } as unknown as Memory["data"];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).toContain(config.name);
    expect(Memory.data.creepConfigs?.[config.name]).toBeDefined();
  };

  const scenarioRetiredAlive = () => {
    const { room, spawn } = setupCombatRoom();
    const config = makeCombatConfig("E3N59", "task-hauling-live");
    Game.creeps["powerBankAttacker-live"] = {
      name: "powerBankAttacker-live",
      room,
      memory: { role: "powerBankAttacker", configName: config.name },
    } as Creep;
    Memory.data = {
      powerBankHarvest: {
        "task-hauling-live": {
          id: "task-hauling-live",
          sourceRoom: "E3N59",
          targetRoom: "E0N60",
          status: "hauling",
        } as PowerBankHarvestTask,
      },
      creepConfigs: { [config.name]: config.config },
    } as unknown as Memory["data"];
    spawn.memory.spawnList = [config.name];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).not.toContain(config.name);
    expect(Memory.data.creepConfigs?.[config.name]).toBeDefined();
  };

  it("修剪（hauling/前源房/孤儿任务）与保活排队（活跃任务/退役保活）覆盖同一合同面", () => {
    scenarioPruneHauling();
    resetScenarioWorld();
    scenarioPruneSource();
    resetScenarioWorld();
    scenarioPruneOrphan();
    resetScenarioWorld();
    scenarioQueueActive();
    resetScenarioWorld();
    scenarioRetiredAlive();
  });
});

describe("spawnPlanner powerbank combat guard edge cases 重合同", () => {
  function setupCombatRoom(roomName = "E3N59"): { room: Room; spawn: StructureSpawn } {
    const room = createRoom(roomName, 7);
    const spawn = createSpawn(room, `${roomName}-spawn`);
    Game.rooms[room.name] = room;
    Game.spawns[spawn.name] = spawn;
    addLiveCarrier(room);
    return { room, spawn };
  }

  function makeCombatConfigEntry(options: {
    sourceRoom: string;
    taskId?: string;
    role?: "powerBankAttacker" | "powerBankHealer";
    index?: number;
    generation?: number;
  }): { name: string; config: Record<string, unknown> } {
    const taskId = options.taskId ?? "task-edge";
    const name = getPowerBankConfigName(
      options.sourceRoom,
      "E0N60",
      options.role === "powerBankHealer" ? "healer" : "attacker",
      options.index ?? 0,
      taskId,
      options.generation ?? 0,
    );
    return {
      name,
      config: {
        role: options.role ?? "powerBankAttacker",
        args: ["E0N60", `${options.sourceRoom}|E0N60`],
        roomName: options.sourceRoom,
        taskId,
        powerBankGeneration: options.generation ?? 0,
      },
    };
  }

  const scenarioReinforce = () => {
    const { spawn } = setupCombatRoom();
    const reinforcement = makeCombatConfigEntry({
      sourceRoom: "E3N59",
      taskId: "task-reinforcement",
      index: 1,
      generation: 1,
    });
    Memory.data = {
      powerBankHarvest: {
        "task-reinforcement": {
          id: "task-reinforcement",
          sourceRoom: "E3N59",
          targetRoom: "E0N60",
          status: POWER_BANK_STATUS.ATTACKING,
          reinforcement: { index: 1, generation: 1, stage: "spawning" },
        } as PowerBankHarvestTask,
      },
      creepConfigs: { [reinforcement.name]: reinforcement.config },
    } as unknown as Memory["data"];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).toContain(reinforcement.name);
    expect(Memory.data.creepConfigs?.[reinforcement.name]).toBeDefined();
  };

  const scenarioSpawningRetired = () => {
    const { room, spawn } = setupCombatRoom();
    const config = makeCombatConfigEntry({ sourceRoom: "E3N59", taskId: "task-spawning" });
    Memory.creeps["powerBankHealer-spawning"] = {
      configName: config.name,
      role: "powerBankHealer",
    } as CreepMemory;
    spawn.spawning = {
      name: "powerBankHealer-spawning",
      remainingTime: 10,
      needTime: 40,
    } as Spawning;
    Memory.data = {
      powerBankHarvest: {
        "task-spawning": {
          id: "task-spawning",
          sourceRoom: "E3N59",
          targetRoom: "E0N60",
          status: "hauling",
        } as PowerBankHarvestTask,
      },
      creepConfigs: { [config.name]: config.config },
    } as unknown as Memory["data"];
    spawn.memory.spawnList = [config.name];

    scheduleSpawnTasks();

    expect(spawn.memory.spawnList).not.toContain(config.name);
    expect(Memory.data.creepConfigs?.[config.name]).toBeDefined();
    expect(spawn.spawning?.name).toBe("powerBankHealer-spawning");
    expect(room).toBeDefined();
  };

  const scenarioDefense = () => {
    (isDefenseMode as jest.Mock).mockReturnValue(true);
    try {
      const { spawn } = setupCombatRoom();
      const config = makeCombatConfigEntry({ sourceRoom: "E3N59", taskId: "task-defense" });
      Memory.data = {
        powerBankHarvest: {
          "task-defense": {
            id: "task-defense",
            sourceRoom: "E3N59",
            targetRoom: "E0N60",
            status: POWER_BANK_STATUS.SPAWNING,
          } as PowerBankHarvestTask,
        },
        creepConfigs: { [config.name]: config.config },
      } as unknown as Memory["data"];

      scheduleSpawnTasks();

      expect(spawn.memory.spawnList).not.toContain(config.name);
      expect(Memory.data.creepConfigs?.[config.name]).toBeDefined();
    } finally {
      (isDefenseMode as jest.Mock).mockReturnValue(false);
    }
  };

  it("增援与孵化中退役覆盖同一合同面", () => {
    scenarioReinforce();
    resetScenarioWorld();
    scenarioSpawningRetired();
  });

  it("defense 模式下跳过战斗配置排队", () => {
    scenarioDefense();
  });
});

it("RESERVE 下调度已投入战争搭档，不启动同源新战争", () => {
  resetScenarioWorld();
  const room = createRoom("W1N1");
  const spawn = createSpawn(room, "S");
  Game.rooms = { W1N1: room }; Game.spawns = { S: spawn }; addLiveCarrier(room);
  Game.flags = { RESERVE: { name: "RESERVE", pos: { roomName: room.name } } as Flag };
  const red = "W1N1:war:W2N2:meleeAttacker:0", green = "W1N1:war:W2N2:healer:0", fresh = "W1N1:war:W3N3:healer:0";
  Memory.data = { creepConfigs: {
    [red]: { role: "meleeAttacker", roomName: room.name, args: ["W2N2"], body: [ATTACK, MOVE] },
    [green]: { role: "healer", roomName: room.name, args: ["W2N2"], body: [HEAL, MOVE] },
    [fresh]: { role: "healer", roomName: room.name, args: ["W3N3"], body: [HEAL, MOVE] },
  }, war: {
    W2N2: { targetRoom: "W2N2", sourceRoom: room.name, status: "clearing", reason: "manual", attempts: 1,
      createdAt: Game.time - 1, updatedAt: Game.time, members: { [red]: { configName: red, creepNames: [], spawnedAt: Game.time - 1 } } },
    W3N3: { targetRoom: "W3N3", sourceRoom: room.name, status: "clearing", reason: "manual", attempts: 1,
      createdAt: Game.time, updatedAt: Game.time },
  } };
  Game.creeps.red = { name: "red", room, memory: { role: "meleeAttacker", configName: red }, ticksToLive: 1000 } as Creep;
  scheduleSpawnTasks();
  expect(spawn.memory.spawnList).toContain(green);
  expect(spawn.memory.spawnList).not.toContain(fresh);
});

describe("邻房驻军轮换", () => {
  it("无接管凭证时仍遵守储备和防御限制，只有旧兵临近寿终才排一个替班", () => {
    resetScenarioWorld();
    const room = createRoom("E3N54", 7);
    room.energyCapacityAvailable = room.energyAvailable = 5600;
    const spawn = createSpawn(room, "guard-home");
    Game.rooms[room.name] = room; Game.spawns[spawn.name] = spawn; addLiveCarrier(room);
    const key = "E3N54:warGuard:E2N54:0";
    Memory.data = { creepConfigs: { [key]: { role: "warGuard", roomName: room.name, args: ["E2N54", room.name, "TooAngel"],
      body: [...Array(8).fill(RANGED_ATTACK), ...Array(10).fill(MOVE), HEAL, HEAL] } } };
    const guard = { name: "guard", room, memory: { role: "warGuard", configName: key }, ticksToLive: 161 } as unknown as Creep;
    Game.creeps.guard = guard;
    const schedule = () => { Game.time++; resetRuntimeServices(); scheduleSpawnTasks(); };
    schedule(); expect(spawn.memory.spawnList).not.toContain(key);
    guard.ticksToLive = 160;
    Game.flags = { RESERVE_E3N54: { name: "RESERVE_E3N54", pos: { roomName: room.name } } as Flag };
    schedule(); expect(spawn.memory.spawnList).not.toContain(key);
    Game.flags = {}; (isDefenseMode as jest.Mock).mockReturnValue(true);
    schedule(); expect(spawn.memory.spawnList).not.toContain(key);
    (isDefenseMode as jest.Mock).mockReturnValue(false);
    schedule(); schedule(); expect(spawn.memory.spawnList.filter(x => x === key)).toHaveLength(1);
    expect(consumeSpawnRequest(spawn, key)).toBe(true);
    Game.creeps.next = { ...guard, name: "next", ticksToLive: 1490 } as Creep;
    schedule(); expect(spawn.memory.spawnList).not.toContain(key);
  });
});

describe("常驻岗位在储备期间的补员", () => {
  function station(viaRoom?: string) {
    resetScenarioWorld();
    const home = viaRoom ? "W1N57" : "E3N54", target = viaRoom ? "W2N58" : "E2N54";
    const room = createRoom(home, viaRoom ? 8 : 7);
    room.energyCapacityAvailable = room.energyAvailable = viaRoom ? 12900 : 5600;
    const spawn = createSpawn(room, "base");
    Game.rooms[home] = room;
    Game.spawns.base = spawn;
    addLiveCarrier(room);
    const key = `${home}:warGuard:${target}:0`;
    const order = { sourceRoom: home, warSourceRoom: home, warCreatedAt: Game.time - 100, enemyUsername: "TooAngel", viaRoom };
    const config = { role: "warGuard" as const, roomName: home, args: [target, home, order.enemyUsername],
      body: spawnProfiles.warGuard(room) };
    Memory.cfg = { warGarrisons: { [target]: order } };
    Memory.data = { creepConfigs: { [key]: config } };
    Memory.runtime = { warGarrisons: { [target]: { ...order, activatedAt: Game.time - 50, lastSeenAt: Game.time } } };
    const state = Memory.runtime.warGarrisons![target];
    const flag = `RESERVE_${home}`;
    Game.flags = { [flag]: { name: flag, pos: room.storage!.pos } as Flag };
    const energy = (value: number) => Object.assign(room.storage!, { store: { getUsedCapacity: () => value } });
    energy(viaRoom ? 147048 : 60380);
    const schedule = () => { Game.time++; resetRuntimeServices(); scheduleSpawnTasks(); };
    return { key, room, spawn, order, config, state, energy, schedule };
  }

  it.each(["RESERVE_E3N54", "RESERVE", "RESERVE_manual"])("%s 下岗位空缺且仓库空时仍排一只，只允许指定母房执行", flag => {
    const { key, spawn, config, energy, schedule } = station();
    Game.flags = { [flag]: { name: flag, pos: spawn.room.storage!.pos } as Flag };
    energy(0);
    schedule(); schedule();
    expect(spawn.memory.spawnList?.filter(n => n === key)).toHaveLength(1);
    expect(getSpawnAdmission(key, config, "E3N54").allowed).toBe(true);
    expect(getSpawnAdmission(key, config, "E4N58").allowed).toBe(false);
    Game.flags.RESERVE = { name: "RESERVE", pos: spawn.room.storage!.pos } as Flag;
    expect(getSpawnAdmission(key, config).allowed).toBe(true);
  });

  it("防御中、目标受保护、长期失明、过期或冒用岗位均不得借用已接防凭证", () => {
    const { key, config, state, order } = station();
    const allowed = () => getSpawnAdmission(key, config).allowed;
    expect(allowed()).toBe(true);
    (isDefenseMode as jest.Mock).mockReturnValue(true);
    expect(allowed()).toBe(false);
    (isDefenseMode as jest.Mock).mockReturnValue(false);
    for (const reason of ["safe_mode", "tower_rebuilt", "target_changed"]) {
      state.blocker = reason;
      expect(allowed()).toBe(false);
    }
    delete state.blocker;
    expect(getSpawnAdmission(key + "1", config).allowed).toBe(false);
    state.lastSeenAt = Game.time - 21;
    expect(allowed()).toBe(false);
    state.lastSeenAt = Game.time;
    order.warCreatedAt++;
    expect(allowed()).toBe(false);
    order.warCreatedAt--;
    delete state.activatedAt;
    expect(allowed()).toBe(false);
  });

  it("中转岗位提前计入 150 tick 孵化、150 tick 路程及当前 Spawn 的剩余时间", () => {
    const { key, room, spawn, schedule } = station("W2N57");
    const old = Game.creeps.old = { name: "old", room, memory: { role: "warGuard", configName: key },
      ticksToLive: 361 } as unknown as Creep;
    Object.assign(spawn, { spawning: { name: "miner", remainingTime: 60 } });
    schedule();
    expect(spawn.memory.spawnList).not.toContain(key);
    old.ticksToLive = 360;
    schedule(); schedule();
    expect(spawn.memory.spawnList?.filter(n => n === key)).toHaveLength(1);
  });
});
