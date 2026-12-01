import { cadenceOffset, isDue } from "@/runtime/cadence";
const cadenceTick = (tick: number): number => tick + cadenceOffset("workerTasks.refresh", 3);
jest.mock("@/runtime/defenseMode", () => ({
  isDefenseMode: jest.fn(() => false),
}));

jest.mock("@/runtime/safeZone", () => ({
  getSafeZone: jest.fn(() => new Set<number>()),
}));

import {
  clearCreepAssignmentStateForTest,
  ensureCreepAssignmentState,
  getCreepAssignmentState,
  pruneDeadCreepAssignmentState,
} from "@/runtime/creepAssignmentState";
import { isDefenseMode } from "@/runtime/defenseMode";
import { getCreepConfigService } from "@/runtime/runtimeServices";
import { getSafeZone } from "@/runtime/safeZone";
import {
  assignWorkerTask,
  deferUnreachableWorkerTask,
  cleanupWorkerTaskBoard,
  clearWorkerTaskBoardForTest,
  getAssignedWorkerTaskId,
  getWorkerTasksByRoom,
  isWorkerTaskSafeForCreep,
  peekWorkerTaskBoard,
  refreshWorkerTasks,
  releaseWorkerTask,
} from "@/runtime/workerTaskPool";
import { getDesiredWorkerCount } from "@/runtime/roomWorkforce";
import type { RoleName, WorkerTask } from "@/types/system";

type RuntimeGlobal = typeof global & {
  RoomPosition?: typeof MockRoomPosition;
  __runtimeServices?: unknown;
  __workerTaskBoard?: Record<string, Record<string, WorkerTask>>;
};

class MockRoomPosition {
  public constructor(
    public readonly x: number,
    public readonly y: number,
    public readonly roomName: string,
  ) {}

  public getRangeTo(target: { x: number; y: number }): number {
    return Math.max(Math.abs(target.x - this.x), Math.abs(target.y - this.y));
  }

  public findInRange(): never[] {
    return [];
  }
}

function createPos(roomName: string, x: number, y: number): RoomPosition {
  return new MockRoomPosition(x, y, roomName) as unknown as RoomPosition;
}

function createCreep(
  name: string,
  roomName: string,
  x = 25,
  y = 25,
  configName?: string,
): Creep {
  const room = (Game.rooms[roomName] || { name: roomName }) as Room;
  return {
    name,
    room,
    pos: createPos(roomName, x, y),
    memory: {
      configName,
      role: "worker",
    } as CreepMemory,
  } as Creep;
}

function createTask(
  id: string,
  roomName: string,
  targetId: string,
  overrides: Partial<WorkerTask> = {},
): WorkerTask {
  return {
    id,
    type: "build",
    targetId,
    roomName,
    priority: 300,
    assignedCreeps: [],
    maxAssignees: 1,
    status: "active",
    updatedAt: Game.time,
    ...overrides,
  };
}

function createTarget(id: string, roomName: string, x: number, y: number): RoomObject {
  return {
    id,
    pos: createPos(roomName, x, y),
    room: (Game.rooms[roomName] || { name: roomName }) as Room,
  } as unknown as RoomObject;
}

function publishTask(task: WorkerTask): WorkerTask {
  getWorkerTasksByRoom(task.roomName)[task.id] = task;
  return task;
}

function createOwnedRoom(
  name: string,
  options: {
    level?: number;
    structures?: Structure<StructureConstant>[];
    myStructures?: Structure<StructureConstant>[];
    constructionSites?: ConstructionSite[];
    storage?: StructureStorage;
  } = {},
): Room {
  const roomMemory = {} as RoomMemory;
  Memory.rooms[name] = roomMemory;
  const structures = options.structures || [];
  const myStructures = options.myStructures || [];
  const constructionSites = options.constructionSites || [];
  const controller = {
    id: `controller:${name}` as Id<StructureController>,
    my: true,
    level: options.level ?? 5,
    ticksToDowngrade: 20_000,
    pos: createPos(name, 25, 25),
  } as StructureController;

  const room = {
    name,
    memory: roomMemory,
    controller,
    storage: options.storage,
    find: jest.fn((type: FindConstant) => {
      if (type === FIND_STRUCTURES) return structures;
      if (type === FIND_MY_STRUCTURES) return myStructures;
      if (type === FIND_CONSTRUCTION_SITES) return constructionSites;
      if (type === FIND_MY_CREEPS) {
        return Object.values(Game.creeps).filter((creep) => creep.room.name === name);
      }
      return [];
    }),
  } as unknown as Room;

  (controller as StructureController & { room: Room }).room = room;
  Game.rooms[name] = room;
  return room;
}

function createConstructionSite(
  id: string,
  room: Room,
  x: number,
  y: number,
  overrides: Partial<ConstructionSite> = {},
): ConstructionSite {
  return {
    id: id as Id<ConstructionSite>,
    room,
    pos: createPos(room.name, x, y),
    structureType: STRUCTURE_EXTENSION,
    progress: 0,
    progressTotal: 3_000,
    ...overrides,
  } as ConstructionSite;
}

describe("workerTaskPool legacy dispatch characterization", () => {
  let objects: Record<string, RoomObject>;

  function resetDispatchScenario(): void {
    delete (global as RuntimeGlobal).__runtimeServices;
    clearCreepAssignmentStateForTest();
    clearWorkerTaskBoardForTest();
    Game.rooms = {};
    Game.creeps = {};
    Memory.rooms = {};
    Memory.data = {} as Memory["data"];
    (global as RuntimeGlobal).RoomPosition = MockRoomPosition;
    (isDefenseMode as jest.Mock).mockReturnValue(false);
    (getSafeZone as jest.Mock).mockReturnValue(new Set<number>());
    objects = {};
    (Game as Game & { getObjectById: Game["getObjectById"] }).getObjectById = jest.fn(
      (id: string) => objects[id] || null,
    ) as unknown as Game["getObjectById"];
  }

  beforeEach(resetDispatchScenario);

  function configure(configName: string, role: RoleName, roomName: string): void {
    getCreepConfigService().upsert(configName, role, [], roomName);
  }

  function addCandidate(
    roomName: string,
    id: string,
    targetId: string,
    x: number,
    y: number,
    overrides: Partial<WorkerTask> = {},
  ): WorkerTask {
    objects[targetId] = createTarget(targetId, roomName, x, y);
    return publishTask(createTask(id, roomName, targetId, overrides));
  }

  it("无路工地仅对失败工人暂停 50 tick，其它工人可接手且到期重试", () => {
    Game.time = cadenceTick(100);
    const worker = createCreep("blocked-worker", "W1N1");
    const other = createCreep("other-worker", "W1N1");
    Game.creeps = { [worker.name]: worker, [other.name]: other };
    const task = addCandidate("W1N1", "build:blocked", "blocked", 20, 20);
    expect(assignWorkerTask(worker)).toBe(task);
    deferUnreachableWorkerTask(worker, task);
    expect(task.assignedCreeps).not.toContain(worker.name);
    for (const tick of [101, 120, 149]) {
      Game.time = cadenceTick(tick);
      expect(assignWorkerTask(worker)).toBeNull();
    }
    expect(assignWorkerTask(other)).toBe(task);
    releaseWorkerTask(other);
    Game.time = cadenceTick(150);
    expect(assignWorkerTask(worker)).toBe(task);
  });

  it("routes ordinary workers to config home, colonizers to their physical room, and missing configs to the physical room", () => {
    configure("ordinary-config", "worker", "W1N1");
    configure("colonizer-config", "colonizerWorker", "W1N1");
    configure("cross-shard-config", "crossShardColonizerWorker", "W1N1");

    const homeTask = addCandidate("W1N1", "build:home", "home-target", 20, 20);
    const colonizerTask = addCandidate("W2N2", "build:colonizer", "colonizer-target", 20, 20);
    const crossShardTask = addCandidate("W3N3", "build:cross-shard", "cross-shard-target", 20, 20);
    const fallbackTask = addCandidate("W4N4", "build:fallback", "fallback-target", 20, 20);

    const ordinary = createCreep("Ordinary", "W9N9", 25, 25, "ordinary-config");
    const colonizer = createCreep("Colonizer", "W2N2", 25, 25, "colonizer-config");
    const crossShard = createCreep("CrossShard", "W3N3", 25, 25, "cross-shard-config");
    const fallback = createCreep("Fallback", "W4N4", 25, 25, "missing-config");
    Game.creeps = {
      [ordinary.name]: ordinary,
      [colonizer.name]: colonizer,
      [crossShard.name]: crossShard,
      [fallback.name]: fallback,
    };

    expect(assignWorkerTask(ordinary)).toBe(homeTask);
    expect(assignWorkerTask(colonizer)).toBe(colonizerTask);
    expect(assignWorkerTask(crossShard)).toBe(crossShardTask);
    expect(assignWorkerTask(fallback)).toBe(fallbackTask);
    expect(getAssignedWorkerTaskId(ordinary.name)).toBe(homeTask.id);
    expect(getAssignedWorkerTaskId(colonizer.name)).toBe(colonizerTask.id);
    expect(getAssignedWorkerTaskId(crossShard.name)).toBe(crossShardTask.id);
    expect(getAssignedWorkerTaskId(fallback.name)).toBe(fallbackTask.id);

    resetDispatchScenario();
    const sticky = createCreep("Sticky", "W5N5", 25, 25);
    const existing = createCreep("Existing", "W5N5", 25, 25);
    const newcomer = createCreep("Newcomer", "W5N5", 25, 25);
    Game.creeps = {
      [sticky.name]: sticky,
      [existing.name]: existing,
      [newcomer.name]: newcomer,
    };
    ensureCreepAssignmentState(sticky.name).taskId = "build:sticky";
    ensureCreepAssignmentState(existing.name).taskId = "build:sticky";
    const stickyTask = addCandidate(
      "W5N5",
      "build:sticky",
      "sticky-target",
      30,
      30,
      { priority: 1, maxAssignees: 1, assignedCreeps: [existing.name] },
    );
    addCandidate("W5N5", "build:better", "better-target", 25, 26, { priority: 900 });

    expect(assignWorkerTask(sticky)).toBe(stickyTask);
    expect(stickyTask.assignedCreeps).toEqual([existing.name, sticky.name]);
    releaseWorkerTask(existing);
    releaseWorkerTask(sticky);
    delete getWorkerTasksByRoom("W5N5")["build:better"];
    ensureCreepAssignmentState(existing.name).taskId = stickyTask.id;
    stickyTask.assignedCreeps = [existing.name];
    expect(assignWorkerTask(newcomer)).toBeNull();
    expect(getAssignedWorkerTaskId(newcomer.name)).toBeUndefined();

    resetDispatchScenario();
    const defended = createCreep("Defended", "W6N6", 25, 25);
    Game.creeps[defended.name] = defended;
    const outside = addCandidate(
      "W6N6",
      "build:outside",
      "outside-target",
      10,
      10,
      { priority: 900, assignedCreeps: [defended.name] },
    );
    const inside = addCandidate(
      "W6N6",
      "build:inside",
      "inside-target",
      20,
      20,
      { priority: 100 },
    );
    ensureCreepAssignmentState(defended.name).taskId = outside.id;
    (isDefenseMode as jest.Mock).mockReturnValue(true);
    (getSafeZone as jest.Mock).mockReturnValue(new Set([20 * 50 + 20]));

    expect(isWorkerTaskSafeForCreep(defended, outside)).toBe(false);
    expect(isWorkerTaskSafeForCreep(defended, inside)).toBe(true);
    expect(assignWorkerTask(defended)).toBe(inside);
    expect(outside.assignedCreeps).toEqual([]);
    expect(inside.assignedCreeps).toEqual([defended.name]);
    expect(getAssignedWorkerTaskId(defended.name)).toBe(inside.id);
  });
});

describe("workerTaskPool legacy refresh and cleanup characterization", () => {
  let objects: Record<string, RoomObject>;

  function resetRefreshScenario(): void {
    delete (global as RuntimeGlobal).__runtimeServices;
    clearCreepAssignmentStateForTest();
    clearWorkerTaskBoardForTest();
    Game.rooms = {};
    Game.creeps = {};
    Memory.rooms = {};
    Memory.data = {} as Memory["data"];
    (global as RuntimeGlobal).RoomPosition = MockRoomPosition;
    (isDefenseMode as jest.Mock).mockReturnValue(false);
    (getSafeZone as jest.Mock).mockReturnValue(new Set<number>());
    objects = {};
    (Game as Game & { getObjectById: Game["getObjectById"] }).getObjectById = jest.fn(
      (id: string) => objects[id] || null,
    ) as unknown as Game["getObjectById"];
  }

  beforeEach(resetRefreshScenario);

  function registerRoomTargets(room: Room): void {
    if (room.controller) {
      objects[room.controller.id] = room.controller;
    }
    for (const structure of room.find(FIND_STRUCTURES)) {
      objects[structure.id] = structure;
    }
    for (const site of room.find(FIND_CONSTRUCTION_SITES)) {
      objects[site.id] = site;
    }
  }

  it("图11第25651 tick，双矿回款且墙体稳固时把在岗修理工转去升级", () => {
    const structures: Structure[] = [];
    const room = createOwnedRoom("E13S17", { level: 3, structures, myStructures: structures });
    Object.assign(room.controller!, { id: "8d66e075407b05daffcbc9f1", pos: createPos(room.name, 36, 21) });
    Object.assign(room, { energyAvailable: 102, energyCapacityAvailable: 800 });
    const walls = [
      ["ab6a0903a51ec8d", 93501, 47, 19],
      ["a2ba09079dc2db2", 94101, 47, 20],
      ["20e809080806252", 91501, 47, 21],
      ["5ac5091007a9d00", 82901, 47, 22],
      ["394009103e48357", 84101, 47, 23],
      ["db60091562518a5", 83201, 41, 7],
      ["49910915e2fa92b", 83801, 42, 7],
      ["563a091b74da8d7", 85901, 42, 6],
      ["fe57091c2ddcc21", 83501, 20, 48],
      ["8d9f09228d75168", 93701, 3, 19],
      ["a18a09228d7d1af", 85001, 4, 19],
      ["42dc09296f1272b", 103101, 6, 19],
      ["99c30929b251e8b", 77301, 5, 19],
      ["7e5b0930fbfcb5d", 83401, 7, 11],
      ["9e310930fbff91c", 81601, 8, 11],
      ["0cd10933d36a9de", 108601, 33, 19],
      ["1e3e0934193003e", 115601, 31, 20],
      ["cd6a093cc1a2f46", 85601, 33, 21],
      ["214b093cf7d11e2", 77201, 32, 19],
      ["e1be094101eb82c", 107201, 34, 22],
    ] as const;
    for (const [id, hits, x, y] of walls) {
      structures.push({ id, room, my: true, hits, hitsMax: 1_000_000, pos: createPos(room.name, x, y),
        structureType: STRUCTURE_RAMPART } as StructureRampart);
    }
    const tower = { id: "386f07c9d6739d6", room, my: true, pos: createPos(room.name, 4, 23),
      structureType: STRUCTURE_TOWER, store: { energy: 790 }, isActive: () => true };
    structures.push(tower as unknown as StructureTower);
    registerRoomTargets(room);

    Game.time = 25651;
    Game.gcl = { level: 1, progress: 163355, progressTotal: 1000000 };
    Memory.cfg = { ...Memory.cfg, remoteMining: { earlyRooms: [room.name] } };
    const mine = { sourceRoom: room.name, targetRoom: "E13S16", sourceIds: ["92489553d4356657fd9da42a", "92046d866d32c424ba56022e"] as Id<Source>[],
      status: "active" as const, assignedAt: 60, updatedAt: 303, lastHomeUnloadAt: 25593 };
    Memory.data.remoteMining = { E13S16: mine };
    const crew = [
      ["worker-24228", 33, 21, 0],
      ["worker-24519", 9, 21, 1],
      ["worker-24656", 35, 21, 2],
      ["worker-25189", 34, 20, 3],
    ] as const;
    for (const [name, x, y, slot] of crew) {
      Game.creeps[name] = createCreep(name, room.name, x, y, room.name + ":worker:" + slot);
    }
    const actor = Game.creeps["worker-24519"];
    const wall = objects["42dc09296f1272b"] as StructureRampart;
    const repair = publishTask(createTask("repair:" + wall.id, room.name, wall.id, {
      type: "repair", repairMode: "normal", priority: 320, repairTargetHits: 126301, maxAssignees: 1,
      assignedCreeps: [actor.name],
    }));
    const upgrade = publishTask(createTask("upgrade:" + room.controller!.id, room.name, room.controller!.id, {
      type: "upgrade", priority: 300, maxAssignees: 4, assignedCreeps: ["worker-24228", "worker-25189", "worker-24656"],
    }));
    for (const task of [repair, upgrade]) {
      for (const name of task.assignedCreeps) ensureCreepAssignmentState(name).taskId = task.id;
    }
    expect(assignWorkerTask(actor)?.id).toBe(repair.id);
    refreshWorkerTasks();
    expect(assignWorkerTask(actor)?.id).toBe(upgrade.id);
    expect(getDesiredWorkerCount(room)).toBe(4);

    const nextChoice = () => {
      releaseWorkerTask(actor);
      Game.time += 3;
      refreshWorkerTasks();
      return assignWorkerTask(actor)?.type;
    };
    Object.assign(mine, { lastHomeUnloadAt: Game.time - CREEP_LIFE_TIME - 1 });
    expect(nextChoice()).toBe("repair");
    Object.assign(mine, { lastHomeUnloadAt: Game.time, status: "suspended" });
    expect(nextChoice()).toBe("repair");
    Object.assign(mine, { status: "active" });
    Object.assign(mine, { lastDefenseThreatAt: Game.time });
    expect(nextChoice()).toBe("repair");
    Object.assign(mine, { lastDefenseThreatAt: undefined });
    tower.store.energy = 0;
    expect(nextChoice()).toBe("repair");
    tower.store.energy = 790;
    Object.assign(wall, { hits: 49_000 });
    expect(nextChoice()).toBe("repair");
    (isDefenseMode as jest.Mock).mockReturnValue(true);
    Object.assign(wall, { hits: 103_101 });
    expect(nextChoice()).toBe("repair");
    (isDefenseMode as jest.Mock).mockReturnValue(false);
    expect(nextChoice()).toBe("upgrade");
    deferUnreachableWorkerTask(actor, upgrade);
    expect(assignWorkerTask(actor)?.type).toBe("repair");
  });

  it("honors refresh cadence and stable identity across reset while cleaning dead ownership", () => {
    resetRefreshScenario();
    Game.time = cadenceTick(3);
    const cadenceSites: ConstructionSite[] = [];
    const cadenceRoom = createOwnedRoom("W1N1", {
      level: 5,
      constructionSites: cadenceSites,
    });
    const cadenceSite = createConstructionSite("cadence-site", cadenceRoom, 20, 20);
    cadenceSites.push(cadenceSite);
    registerRoomTargets(cadenceRoom);
    refreshWorkerTasks();
    expect(getWorkerTasksByRoom(cadenceRoom.name)["build:cadence-site"]).toBeDefined();

    clearWorkerTaskBoardForTest();
    delete (global as RuntimeGlobal).__runtimeServices;
    Game.time = cadenceTick(4);
    refreshWorkerTasks();
    expect((global as RuntimeGlobal).__workerTaskBoard).toBeUndefined();
    expect(peekWorkerTaskBoard()).toEqual({});
    Game.time = cadenceTick(6);
    refreshWorkerTasks();
    expect(getWorkerTasksByRoom(cadenceRoom.name)["build:cadence-site"]).toMatchObject({
      id: "build:cadence-site",
      updatedAt: cadenceTick(6),
    });

    resetRefreshScenario();
    Game.time = cadenceTick(3);
    const stableSites: ConstructionSite[] = [];
    const stableRoom = createOwnedRoom("W2N2", {
      level: 5,
      constructionSites: stableSites,
    });
    const stableSite = createConstructionSite("stable-site", stableRoom, 20, 20, {
      progress: 500,
      progressTotal: 3_000,
    });
    stableSites.push(stableSite);
    registerRoomTargets(stableRoom);
    refreshWorkerTasks();
    const original = getWorkerTasksByRoom(stableRoom.name)["build:stable-site"];
    const creep = createCreep("Worker", stableRoom.name);
    Game.creeps[creep.name] = creep;
    ensureCreepAssignmentState(creep.name).taskId = original.id;
    original.assignedCreeps = [creep.name];
    (stableSite as ConstructionSite & { progress: number }).progress = 1_500;
    Game.time = cadenceTick(6);
    refreshWorkerTasks();
    const refreshed = getWorkerTasksByRoom(stableRoom.name)[original.id];
    expect(refreshed).toBe(original);
    expect(refreshed).toMatchObject({ requiredWork: 1_500, updatedAt: cadenceTick(6) });
    expect(refreshed.assignedCreeps).toEqual([creep.name]);
    expect(getAssignedWorkerTaskId(creep.name)).toBe(original.id);

    resetRefreshScenario();
    Game.time = cadenceTick(3);
    const cleanupSites: ConstructionSite[] = [];
    const cleanupRoom = createOwnedRoom("W3N3", { constructionSites: cleanupSites });
    const cleanupSite = createConstructionSite("cleanup-site", cleanupRoom, 20, 20);
    cleanupSites.push(cleanupSite);
    registerRoomTargets(cleanupRoom);
    refreshWorkerTasks();
    const cleanupTask = getWorkerTasksByRoom(cleanupRoom.name)["build:cleanup-site"];
    cleanupTask.assignedCreeps = ["DeadWorker"];
    ensureCreepAssignmentState("DeadWorker").taskId = cleanupTask.id;
    getWorkerTasksByRoom("W9N9")["build:abandoned"] = createTask(
      "build:abandoned",
      "W9N9",
      "missing-target",
    );
    Game.time = cadenceTick(6);
    refreshWorkerTasks();
    expect(cleanupTask.assignedCreeps).toEqual([]);
    expect(getCreepAssignmentState("DeadWorker")?.taskId).toBe(cleanupTask.id);
    expect(cleanupWorkerTaskBoard(new Set([cleanupRoom.name]))).toBe(1);
    expect(peekWorkerTaskBoard()).toEqual({
      [cleanupRoom.name]: expect.objectContaining({ [cleanupTask.id]: cleanupTask }),
    });
    expect(pruneDeadCreepAssignmentState()).toBe(1);
    expect(getCreepAssignmentState("DeadWorker")).toBeUndefined();
  });
});
