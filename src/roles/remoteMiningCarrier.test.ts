import { clearRemoteSafetyCacheForTest, remoteMiningCarrierRole } from "@/roles/remoteMiningCarrier";
import { clearMovementState, moveToTarget, moveToTargetRoom } from "@/roles/shared";

jest.mock("@/roles/shared", () => ({
  clearMovementState: jest.fn(),
  moveToTarget: jest.fn(),
  moveToTargetRoom: jest.fn(),
}));

jest.mock("@/runtime/cpuPhaseProfiler", () => ({
  measureCreepDecision: (fn: () => any) => fn(),
  measureCreepIntent: (fn: () => any) => fn(),
}));

type RuntimeGlobal = typeof global & {
  __runtimeServices?: unknown;
};

function resetRuntimeServices(): void {
  delete (global as RuntimeGlobal).__runtimeServices;
}

beforeEach(() => {
  jest.clearAllMocks();
  resetRuntimeServices();
  clearRemoteSafetyCacheForTest();
  Game.rooms = {};
  Game.time = 100;
  (Game as Game & { map: GameMap }).map = {
    getRoomLinearDistance: jest.fn(() => 1),
    findRoute: jest.fn(() => [{ room: "W5N5", exit: FIND_EXIT_LEFT }] as ReturnType<GameMap["findRoute"]>),
  } as unknown as GameMap;
  (global as typeof global & { RoomPosition: typeof RoomPosition }).RoomPosition = class RoomPositionMock {
    public x: number;
    public y: number;
    public roomName: string;
    public constructor(x: number, y: number, roomName: string) {
      this.x = x;
      this.y = y;
      this.roomName = roomName;
    }
    public getRangeTo(target: any): number {
      const tx = target.x !== undefined ? target.x : (target.pos?.x ?? 0);
      const ty = target.y !== undefined ? target.y : (target.pos?.y ?? 0);
      return Math.max(Math.abs(this.x - tx), Math.abs(this.y - ty));
    }
  } as unknown as typeof RoomPosition;
});

function createStore(resources: Partial<Record<ResourceConstant, number>>, capacity = 2000): StoreDefinition {
  return {
    ...resources,
    getUsedCapacity: (resource?: ResourceConstant) => {
      if (resource === undefined) {
        return Object.values(resources).reduce((sum, amount) => sum + (amount || 0), 0);
      }
      return resources[resource] || 0;
    },
    getFreeCapacity: (resource?: ResourceConstant) => {
      if (resource === undefined) {
        return capacity - Object.values(resources).reduce((sum, amount) => sum + (amount || 0), 0);
      }
      return capacity - (resources[resource] || 0);
    },
  } as unknown as StoreDefinition;
}

function makeRoom(name: string, opts: { structures?: any[]; droppedResources?: any[]; constructionSites?: any[]; lookData?: Record<string, { creeps?: any[]; structures?: any[]; sites?: any[] }> } = {}): Room {
  const structures = opts.structures || [];
  const droppedResources = opts.droppedResources || [];
  const constructionSites = opts.constructionSites || [];
  const lookData = opts.lookData || {};
  return {
    name,
    find: jest.fn((type: FindConstant, opts?: { filter?: (s: any) => boolean }) => {
      let raw: any[];
      if (type === FIND_STRUCTURES || type === FIND_MY_STRUCTURES) raw = structures;
      else if (type === FIND_DROPPED_RESOURCES) raw = droppedResources;
      else if (type === FIND_CONSTRUCTION_SITES) raw = constructionSites;
      else raw = [];
      if (opts?.filter) return raw.filter(opts.filter);
      return raw;
    }),
    getTerrain: jest.fn(() => ({
      get: jest.fn(() => 0),
    })),
    lookForAt: jest.fn((type: LookConstant, xOrPos: any, y?: number) => {
      const px = typeof xOrPos === "number" ? xOrPos : xOrPos.x;
      const py = typeof xOrPos === "number" ? y! : xOrPos.y;
      const key = `${px},${py}`;
      const entry = lookData[key];
      if (!entry) return [];
      if (type === LOOK_CREEPS) return entry.creeps || [];
      if (type === LOOK_STRUCTURES) return entry.structures || [];
      if (type === LOOK_CONSTRUCTION_SITES) return entry.sites || [];
      return [];
    }),
  } as unknown as Room;
}

function makePos(x: number, y: number, roomName: string): RoomPosition {
  return {
    x, y, roomName,
    getRangeTo: jest.fn((target: any) => {
      if (!target) return 0;
      const tx = target.x !== undefined ? target.x : (target.pos?.x ?? 0);
      const ty = target.y !== undefined ? target.y : (target.pos?.y ?? 0);
      return Math.max(Math.abs(x - tx), Math.abs(y - ty));
    }),
  } as unknown as RoomPosition;
}

function makeSourceContainer(energy: number, pos: RoomPosition): StructureContainer {
  return {
    id: "container-1" as Id<StructureContainer>,
    structureType: STRUCTURE_CONTAINER,
    pos,
    store: createStore({ [RESOURCE_ENERGY]: energy }),
    hits: 200000,
    hitsMax: 250000,
  } as unknown as StructureContainer;
}

function makeCreep(opts: {
  room: Room;
  energy: number;
  capacity?: number;
  memory?: any;
  pos?: RoomPosition;
  name?: string;
}): Creep {
  const capacity = opts.capacity ?? 800;
  const energy = opts.energy;
  return {
    name: opts.name || "rmc-1",
    room: opts.room,
    pos: opts.pos || makePos(25, 25, opts.room.name),
    memory: opts.memory || { configName: "W1N1:remoteMine:W5N5:carrier:src1" },
    store: createStore({ [RESOURCE_ENERGY]: energy }, capacity),
    withdraw: jest.fn(() => OK),
    pickup: jest.fn(() => OK),
    transfer: jest.fn(() => OK),
    repair: jest.fn(() => OK),
    build: jest.fn(() => OK),
    move: jest.fn(() => OK),
    getActiveBodyparts: jest.fn((part: BodyPartConstant) => part === WORK ? 1 : 0),
  } as unknown as Creep;
}

describe("外矿入口 link 卸载", () => {
  it("没有仓库的母房先填孵化设施，满载时到 Spawn 旁交给本地单位取用", () => {
    const spawn = { id: "home-spawn", my: true, structureType: STRUCTURE_SPAWN,
      isActive: () => true, pos: makePos(25, 25, "W1N1"), store: createStore({}, 300) } as StructureSpawn;
    const home = makeRoom("W1N1", { structures: [spawn] });
    Object.assign(spawn, { room: home });
    Object.assign(home, { controller: { my: true, level: 1 } });
    Game.rooms = { W1N1: home };
    Game.spawns = { Spawn1: spawn };
    const creep = makeCreep({ room: home, energy: 100 });
    const near = jest.fn(() => false);
    Object.assign(creep.pos, { isNearTo: near });
    creep.drop = jest.fn(() => OK);
    Memory.data = { remoteMining: { W5N5: { sourceRoom: home.name, targetRoom: "W5N5", status: "active",
      sourceIds: ["s1"], assignedAt: 1, updatedAt: 1 } } };
    const task = Memory.data.remoteMining!.W5N5;
    const role = remoteMiningCarrierRole("W5N5", "s1");
    role.target(creep);
    expect(creep.transfer).toHaveBeenCalledWith(spawn, RESOURCE_ENERGY);
    Object.assign(spawn, { store: createStore({ energy: 300 }, 300) });
    Game.time++;
    role.target(creep);
    expect(moveToTarget).toHaveBeenCalledWith(creep, spawn, 1);
    expect(creep.drop).not.toHaveBeenCalled();
    near.mockReturnValue(true);
    expect(role.target(creep)).toBe(true);
    expect(creep.drop).toHaveBeenCalledWith(RESOURCE_ENERGY);
    expect(task.lastHomeUnloadAt).toBeUndefined();
    const unloadedAt = Game.time++;
    creep.store = createStore({}, 100);
    role.source(creep);
    expect(task.lastHomeUnloadAt).toBe(unloadedAt);
  });

  it("送到已规划入口 link，满载等待发送时不会反向走回 storage", () => {
    const structures: Structure[] = [];
    const home = makeRoom("W1N1", { structures });
    Object.assign(home, { controller: { my: true, level: 8, pos: makePos(20, 20, home.name) },
      storage: { id: "store", structureType: STRUCTURE_STORAGE, pos: makePos(10, 25, home.name), store: createStore({}, 1000000) } });
    const entry = { id: "entry", my: true, structureType: STRUCTURE_LINK, room: home, pos: makePos(47, 19, home.name),
      isActive: () => true, store: createStore({ energy: 800 }, 800) } as unknown as StructureLink;
    const receiver = { id: "receiver", my: true, structureType: STRUCTURE_LINK, room: home, pos: makePos(11, 25, home.name),
      isActive: () => true, store: createStore({}, 800) } as unknown as StructureLink;
    structures.push(entry, receiver);
    Game.rooms[home.name] = home;
    Game.map.describeExits = jest.fn(() => ({ [RIGHT]: "W5N5" }));
    Memory.data = { roomPlanner: { W1N1: { savedAt: 0, timestamp: "", layout: { remote_entry_link: [{ x: 47, y: 19 }] } } },
      remoteMining: { W5N5: { sourceRoom: home.name, targetRoom: "W5N5", status: "active", assignedAt: 1, updatedAt: 1,
        sourceIds: ["s1", "s2"], roadPlan: { generatedAt: 1, positions: [{ x: 0, y: 20, roomName: "W5N5" }] } } } };
    const creep = makeCreep({ room: home, energy: 1000, capacity: 1200, pos: makePos(48, 20, home.name) });
    creep.transfer = jest.fn(() => ERR_FULL);
    const role = remoteMiningCarrierRole("W5N5", "s1");
    role.target(creep); Game.time++; role.target(creep);
    expect(creep.transfer).toHaveBeenNthCalledWith(1, entry, RESOURCE_ENERGY);
    expect(creep.transfer).toHaveBeenNthCalledWith(2, entry, RESOURCE_ENERGY);
    expect(moveToTarget).not.toHaveBeenCalled();
    Object.assign(receiver, { isActive: () => false });
    Game.time++; role.target(creep);
    expect(creep.transfer).toHaveBeenLastCalledWith(home.storage, RESOURCE_ENERGY);
  });
});

describe("外矿取货和运输", () => {
  it("旧 carrier 即使带 WORK 且有余粮，经过破损道路和容器工地也只运输", () => {
    const name = "W5N5";
    const pos = makePos(25, 25, name);
    const road = { id: "road", structureType: STRUCTURE_ROAD, pos, hits: 100, hitsMax: 5000 };
    const site = { id: "site", structureType: STRUCTURE_CONTAINER, pos, my: true };
    const room = makeRoom(name, { structures: [road], constructionSites: [site] });
    const creep = makeCreep({ room, energy: 400, pos });
    Game.getObjectById = jest.fn(() => ({ pos })) as unknown as Game["getObjectById"];
    Memory.data = {};
    const role = remoteMiningCarrierRole(name, "src1");

    expect(role.source!(creep)).toBe(true);
    expect(role.target(creep)).toBe(false);
    expect(moveToTargetRoom).toHaveBeenCalledWith(creep, "W1N1", "W5N5|W1N1", expect.anything());
    expect(creep.build).not.toHaveBeenCalled();
    expect(creep.repair).not.toHaveBeenCalled();
  });

  it("自己的工位旁堆积掉落优先于少量箱存，邻矿工位上的掉落由邻矿回收", () => {
    const name = "W5N5", pos = makePos(10, 10, name);
    const container = makeSourceContainer(10, pos);
    const drops = [[11, 10, 4500], [9, 10, 4200]].map(([x, y, amount]) =>
      ({ pos: makePos(x, y, name), amount, resourceType: RESOURCE_ENERGY }) as Resource);
    const room = makeRoom(name, { structures: [container], droppedResources: drops });
    Game.getObjectById = jest.fn(() => ({ pos })) as unknown as typeof Game.getObjectById;
    Memory.data = { remoteMining: { [name]: { sourceRoom: "W1N1", targetRoom: name, status: "active",
      sourceIds: ["a", "b"], assignedAt: 1, updatedAt: 1, containerPositions: {
        a: {x: 10,y: 10,roomName:name}, b: {x:11,y:10,roomName:name},
      } } } };
    const creep = makeCreep({ room, energy: 0, pos });
    remoteMiningCarrierRole(name, "a").source?.(creep);
    expect(creep.pickup).toHaveBeenCalledWith(drops[1]);
    expect(creep.withdraw).not.toHaveBeenCalled();
  });

  it("explicit-source carrier uses its planned container position instead of a neighboring source container", () => {
    const source1Pos = makePos(5, 31, "W5N5");
    const source2Pos = makePos(6, 32, "W5N5");
    const source1 = { id: "src1", pos: source1Pos } as unknown as Source;
    const source2 = { id: "src2", pos: source2Pos } as unknown as Source;
    const source1Container = makeSourceContainer(1500, makePos(4, 32, "W5N5"));
    const source2Drop = {
      id: "drop-src2",
      resourceType: RESOURCE_ENERGY,
      amount: 1200,
      pos: makePos(5, 33, "W5N5"),
    } as unknown as Resource;
    const room = makeRoom("W5N5", { structures: [source1Container], droppedResources: [source2Drop] });
    const creep = makeCreep({ room, energy: 0, pos: makePos(5, 34, "W5N5") });

    (Game.getObjectById as jest.Mock) = jest.fn((id: string) => {
      if (id === "src1") return source1;
      if (id === "src2") return source2;
      return null;
    });
    Memory.data = {
      remoteMining: {
        W5N5: {
          sourceRoom: "W1N1",
          targetRoom: "W5N5",
          status: "active",
          sourceIds: ["src1", "src2"],
          containerPositions: {
            src1: { x: 4, y: 32, roomName: "W5N5" },
            src2: { x: 5, y: 33, roomName: "W5N5" },
          },
          assignedAt: 50,
          updatedAt: 50,
        },
      },
    } as Memory["data"];

    const result = remoteMiningCarrierRole("W5N5", "src2").source?.(creep);

    expect(creep.withdraw).not.toHaveBeenCalledWith(source1Container, RESOURCE_ENERGY);
    expect(creep.pickup).toHaveBeenCalledWith(source2Drop);
    expect(result).toBe(false);
  });
});

describe("container approach behavior", () => {
  it("assigned-source carrier idles near an empty container and clears stale pathing state", () => {
    const containerPos = makePos(26, 25, "W5N5");
    const container = makeSourceContainer(0, containerPos);
    const sourcePos = makePos(27, 25, "W5N5");
    const room = makeRoom("W5N5", { structures: [container] });

    const creepPos = makePos(29, 25, "W5N5");
    const creep = makeCreep({ room, energy: 0, pos: creepPos });

    (Game.getObjectById as jest.Mock) = jest.fn(() => ({ pos: sourcePos, id: "src-1" }));

    const result = remoteMiningCarrierRole("W5N5", "src-1").source?.(creep);

    expect(result).toBe(false);
    const containerCalls = (moveToTarget as jest.Mock).mock.calls.filter(
      (call: any[]) => call[1] === container,
    );
    expect(containerCalls).toHaveLength(0);
    expect(clearMovementState).toHaveBeenCalledWith(creep);
    expect(creep.move).not.toHaveBeenCalled();
  });
});

describe("stable cardinal route passing", () => {
  function roomChangeCalls(): any[] {
    return (moveToTargetRoom as jest.Mock).mock.calls;
  }

  beforeEach(() => {
    Memory.data = {
      remoteMining: {
        W5N5: {
          sourceRoom: "W1N1",
          targetRoom: "W5N5",
          status: "active",
          sourceIds: ["src1"],
          assignedAt: 50,
          updatedAt: 50,
        },
      },
    } as Memory["data"];
  });

  describe("无主外矿的遗留采矿器", () => {
    function setup() {
      const home = makeRoom("W1N1");
      const remote = makeRoom("W5N5");
      const extractor = { structureType: STRUCTURE_EXTRACTOR, isActive: jest.fn(() => false) } as const;
      const hostileStructures: Partial<Structure>[] = [extractor];
      const hostiles: Partial<Creep>[] = [];
      const structures: Partial<Structure>[] = [extractor];
      const controller = { my: false, reservation: { username: "me", ticksToEnd: 2000 } };
      Object.assign(remote, { controller, find: jest.fn((type: FindConstant) => {
        if (type === FIND_HOSTILE_STRUCTURES) return hostileStructures;
        if (type === FIND_HOSTILE_CREEPS) return hostiles;
        if (type === FIND_STRUCTURES) return structures;
        return [];
      }) });
      Game.spawns = { Spawn1: { owner: { username: "me" } } as StructureSpawn };
      Game.rooms = { W1N1: home, W5N5: remote };
      const creep = makeCreep({ room: home, energy: 0 });
      const role = remoteMiningCarrierRole("W5N5", "src1");
      return { home, remote, creep, role, extractor, hostileStructures, hostiles, structures, controller };
    }

    it("自家预定的外矿可出车，同 tick 复用检查，下一 tick 重新检查", () => {
      const { home, creep, role, extractor } = setup();
      role.source!(creep);
      role.source!(makeCreep({ room: home, name: "second", energy: 0 }));
      expect(roomChangeCalls().map(call => call[1])).toEqual(["W5N5", "W5N5"]);
      expect(extractor.isActive).toHaveBeenCalledTimes(1);
      extractor.isActive.mockReturnValue(true);
      Game.time++;
      role.source!(creep);
      expect(roomChangeCalls()).toHaveLength(2);
      expect(clearMovementState).toHaveBeenCalledWith(creep);
    });

    it("外矿内的运输车可以在原岗位取能", () => {
      const { remote, role, structures } = setup();
      const pos = makePos(26, 25, remote.name);
      const container = makeSourceContainer(2000, pos);
      structures.push(container);
      Game.getObjectById = jest.fn(() => ({ id: "src1", pos })) as unknown as Game["getObjectById"];
      const creep = makeCreep({ room: remote, energy: 0 });
      role.source!(creep);
      expect(creep.withdraw).toHaveBeenCalledWith(container, RESOURCE_ENERGY);
      expect(roomChangeCalls()[0][1]).toBe("W1N1");
    });

    it.each<[string, (world: ReturnType<typeof setup>) => void]>([
      ["状态未知", w => { w.hostileStructures[0] = { structureType: STRUCTURE_EXTRACTOR }; }],
      ["其他建筑", w => w.hostileStructures.push({ structureType: STRUCTURE_TOWER, isActive: () => false })],
      ["核心", w => w.hostileStructures.push({ structureType: STRUCTURE_INVADER_CORE })],
      ["守卫巢穴", w => w.structures.push({ structureType: STRUCTURE_KEEPER_LAIR })],
      ["敌方单位", w => w.hostiles.push({ getActiveBodyparts: () => 1 })],
      ["敌方预定", w => { w.controller.reservation.username = "other"; }],
      ["敌方占领", w => Object.assign(w.controller, { owner: { username: "other" } })],
      ["无控制器", w => Object.assign(w.remote, { controller: undefined })],
      ["任务暂停", () => { Memory.data!.remoteMining!.W5N5.status = "suspended"; }],
      ["没有任务", () => { delete Memory.data!.remoteMining!.W5N5; }],
    ])("%s 时仍停留在母房", (_reason, change) => {
      const world = setup();
      change(world);
      world.role.source!(world.creep);
      expect(moveToTargetRoom).not.toHaveBeenCalled();
      expect(clearMovementState).toHaveBeenCalledWith(world.creep);
    });
  });

  it("遇敌回到母房后载货切到卸货，空车释放交通状态", () => {
    Memory.data!.remoteMining!.W5N5.status = "defending";
    const home = makeRoom("W1N1");
    const role = remoteMiningCarrierRole("W5N5", "src1");
    const loaded = makeCreep({ room: home, energy: 400 });
    expect(role.source?.(loaded)).toBe(true);
    expect(clearMovementState).toHaveBeenCalledWith(loaded);
    const empty = makeCreep({ room: home, energy: 0, name: "empty" });
    expect(role.source?.(empty)).toBe(false);
    expect(role.target(empty)).toBe(false);
    expect(clearMovementState).toHaveBeenCalledWith(empty);
    expect(moveToTargetRoom).not.toHaveBeenCalled();
  });

  it("outbound travel passes the home->target two-room route", () => {
    const homeRoom = makeRoom("W1N1");
    const creep = makeCreep({ room: homeRoom, energy: 0 });

    remoteMiningCarrierRole("W5N5", "src1").source?.(creep);

    const calls = roomChangeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toBe("W5N5");
    expect(calls[0][2]).toBe("W1N1|W5N5");
  });

  it("suspended task retreat passes the reversed target->home route from both phases", () => {
    Memory.data!.remoteMining!.W5N5.status = "suspended";
    const targetRoom = makeRoom("W5N5");
    const creepInTarget = makeCreep({ room: targetRoom, energy: 0 });
    const loadedCreep = makeCreep({
      room: targetRoom,
      energy: 400,
      name: "rmc-loaded",
    });

    remoteMiningCarrierRole("W5N5", "src1").source?.(creepInTarget);
    remoteMiningCarrierRole("W5N5", "src1").target?.(loadedCreep);

    const calls = roomChangeCalls();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call[1]).toBe("W1N1");
      expect(call[2]).toBe("W5N5|W1N1");
    }
  });
});


it("取到少量能量仍保持取货阶段，下 tick 满载后才切换", () => {
  const pos = makePos(26, 25, "W5N5"), container = makeSourceContainer(20, pos);
  const room = makeRoom("W5N5", { structures: [container] });
  const creep = makeCreep({ room, energy: 0, pos: makePos(25, 25, "W5N5") });
  Game.getObjectById = jest.fn(() => ({ id: "src1", pos: makePos(27, 25, "W5N5") })) as unknown as Game["getObjectById"];
  Memory.data = { remoteMining: { W5N5: { sourceRoom: "W1N1", targetRoom: "W5N5", status: "active", sourceIds: ["src1"],
    assignedAt: 1, updatedAt: 1 } } };
  const role = remoteMiningCarrierRole("W5N5", "src1");
  expect(role.source!(creep)).toBe(false);
  expect(creep.withdraw).toHaveBeenCalledWith(container, RESOURCE_ENERGY);
  Object.assign(creep, { store: createStore({ energy: 800 }, 800) });
  Game.time += 1;
  expect(role.source!(creep)).toBe(true);
});
