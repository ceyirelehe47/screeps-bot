import { bootstrapRooms } from "@/runtime/bootstrap";
import { getCreepConfigService } from "@/runtime/runtimeServices";

type RuntimeGlobal = typeof global & {
  __runtimeServices?: unknown;
};

function resetRuntimeServices(): void {
  delete (global as RuntimeGlobal).__runtimeServices;
}

function createSource(id: string, roomName: string, hasLink = false): Source {
  return {
    id,
    room: { name: roomName } as Room,
    pos: {
      findInRange: () => (hasLink ? ([{ structureType: STRUCTURE_LINK, isActive: () => true, pos: { x: 11, y: 10, roomName, getRangeTo: () => 1 } }] as unknown as StructureLink[]) : []),
      findClosestByRange: (targets: StructureLink[]) => targets[0] || null,
    } as unknown as RoomPosition,
  } as Source;
}

function createMineral(
  id: string,
  options: { hasExtractor?: boolean; hasContainer?: boolean; amount?: number; mineralType?: MineralConstant } = {},
): Mineral {
  const structures: Structure[] = [];
  if (options.hasExtractor) structures.push({ structureType: STRUCTURE_EXTRACTOR } as StructureExtractor);
  if (options.hasContainer) structures.push({ structureType: STRUCTURE_CONTAINER } as StructureContainer);
  return {
    id,
    mineralAmount: options.amount ?? 1000,
    mineralType: options.mineralType ?? RESOURCE_UTRIUM,
    pos: { findInRange: () => structures } as unknown as RoomPosition,
  } as Mineral;
}

function createRoom(options: {
  name?: string;
  level?: number;
  sources?: Source[];
  minerals?: Mineral[];
  constructionCount?: number;
  structures?: Structure[];
  constructionSites?: ConstructionSite[];
} = {}): Room {
  const name = options.name ?? "W1N1";
  const memory = {} as RoomMemory;
  Memory.rooms[name] = memory;
  const sources = options.sources ?? [];
  const minerals = options.minerals ?? [];
  const structures = options.structures ?? [];
  const constructionSites = options.constructionSites ?? Array.from(
    { length: options.constructionCount ?? 0 },
    (_, index) => ({ id: `site-${index}` }),
  ) as ConstructionSite[];
  return {
    name,
    memory,
    controller: { my: true, level: options.level ?? 5 } as StructureController,
    find(type: FindConstant) {
      if (type === FIND_SOURCES) return sources;
      if (type === FIND_CONSTRUCTION_SITES) return constructionSites;
      if (type === FIND_STRUCTURES) return structures;
      if (type === FIND_MINERALS) return minerals;
      return [];
    },
  } as Room;
}

function createSpawn(room: Room, queue: string[] = []): StructureSpawn {
  return { room, memory: { spawnList: [...queue] } } as unknown as StructureSpawn;
}

function createOwnedStructure(structureType: StructureConstant): Structure {
  return { structureType, my: true } as unknown as Structure;
}

function createConstructionSite(structureType: BuildableStructureConstant): ConstructionSite {
  return { structureType, my: true } as ConstructionSite;
}

function createRoomPlannerEntry(layout: Record<string, { x: number; y: number }[]>) {
  return { layout, timestamp: "test-plan", savedAt: Game.time };
}

describe("bootstrapRooms", () => {
  beforeEach(() => {
    resetRuntimeServices();
    Game.time += 1;
  });

  it("upserts exact managed payloads and removes stale source queue entries", () => {
    const room = createRoom({
      sources: [createSource("source-a", "W1N1"), createSource("source-b", "W1N1", true)],
      minerals: [createMineral("mineral-a", { hasExtractor: true, hasContainer: true, amount: 2000 })],
    });
    const spawn = createSpawn(room, [
      "W1N1:harvester:old",
      "W1N1:miner:source-b",
      "W1N1:mineralHarvester:old",
      "manual:keep",
    ]);
    Game.rooms[room.name] = room;
    Game.spawns.Spawn1 = spawn;

    bootstrapRooms();

    expect(getCreepConfigService().get("W1N1:harvester:source-a")).toEqual({
      role: "harvester",
      args: ["source-a"],
      roomName: "W1N1",
    });
    expect(getCreepConfigService().get("W1N1:miner:source-b")).toEqual({
      role: "miner",
      args: ["source-b"],
      roomName: "W1N1",
    });
    expect(getCreepConfigService().get("W1N1:mineralHarvester:mineral-a")).toEqual({
      role: "mineralHarvester",
      args: ["mineral-a"],
      roomName: "W1N1",
    });
    expect(getCreepConfigService().get("W1N1:carrier:0")?.roomName).toBe("W1N1");
    expect(getCreepConfigService().get("W1N1:worker:0")?.roomName).toBe("W1N1");
    expect(spawn.memory.spawnList).toEqual(["W1N1:miner:source-b", "manual:keep"]);
  });

  it("orphans a live surplus worker, clears every queue, then deletes it after the creep is gone", () => {
    const room = createRoom({ name: "W8N8", level: 8, constructionCount: 20 });
    const spawnA = createSpawn(room, ["W8N8:worker:1", "manual:keep-a"]);
    const spawnB = createSpawn(room, ["manual:keep-b", "W8N8:worker:1"]);
    Game.rooms[room.name] = room;
    Game.spawns.Spawn1 = spawnA;
    Game.spawns.Spawn2 = spawnB;
    Memory.data = {
      creepConfigs: {
        "W8N8:worker:0": { role: "worker", args: [], roomName: "W8N8" },
        "W8N8:worker:1": { role: "worker", args: [], roomName: "W8N8" },
      },
    } as Memory["data"];
    Game.creeps.workerLive = {
      name: "workerLive",
      room,
      memory: { role: "worker", configName: "W8N8:worker:1" },
      suicide: jest.fn(() => OK),
    } as unknown as Creep;

    bootstrapRooms();

    expect(getCreepConfigService().get("W8N8:worker:0")?.roomName).toBe("W8N8");
    expect(getCreepConfigService().get("W8N8:worker:1")?.roomName).toBeUndefined();
    expect(spawnA.memory.spawnList).toEqual(["manual:keep-a"]);
    expect(spawnB.memory.spawnList).toEqual(["manual:keep-b"]);
    expect(Game.creeps.workerLive.suicide).not.toHaveBeenCalled();

    delete Game.creeps.workerLive;
    Game.time += 1;
    bootstrapRooms();
    expect(getCreepConfigService().get("W8N8:worker:1")).toBeUndefined();
  });

  it("orphans a live mineral harvester and clears its replacement queue when storage is under capacity pressure", () => {
    const room = createRoom({
      minerals: [createMineral("mineral-x", {
        hasExtractor: true,
        hasContainer: true,
        mineralType: RESOURCE_CATALYST,
      })],
    });
    room.storage = {
      store: { getUsedCapacity: () => 2_942_223, getFreeCapacity: () => 99_999 },
    } as unknown as StructureStorage;
    const configName = "W1N1:mineralHarvester:mineral-x";
    const spawn = createSpawn(room, [configName, "manual:keep"]);
    Game.rooms[room.name] = room;
    Game.spawns.Spawn1 = spawn;
    Memory.data = {
      creepConfigs: {
        [configName]: { role: "mineralHarvester", args: ["mineral-x"], roomName: room.name },
      },
    } as Memory["data"];
    Game.creeps.mineralLive = {
      name: "mineralLive",
      room,
      memory: { role: "mineralHarvester", configName },
    } as unknown as Creep;

    bootstrapRooms();

    expect(getCreepConfigService().get(configName)?.roomName).toBeUndefined();
    expect(spawn.memory.spawnList).toEqual(["manual:keep"]);

    delete Game.creeps.mineralLive;
    Game.time += 1;
    bootstrapRooms();
    expect(getCreepConfigService().get(configName)).toBeUndefined();
  });

  it("fails closed for reserved room types while RESERVE flags retain one maintenance worker", () => {
    Memory.cfg = { rooms: { W1N1: { type: "reserved" } } };
    const reservedRoom = createRoom({ name: "W1N1", sources: [createSource("reserved-source", "W1N1")] });
    const reserveFlagRoom = createRoom({
      name: "W5N5",
      level: 5,
      sources: [createSource("source-a", "W5N5")],
      constructionCount: 20,
    });
    reserveFlagRoom.memory.workerConstructionTier = 3;
    Game.rooms = { W1N1: reservedRoom, W5N5: reserveFlagRoom };
    Game.spawns.Spawn1 = createSpawn(reservedRoom);
    const reserveSpawn = createSpawn(reserveFlagRoom, ["W5N5:worker:0", "manual:keep"]);
    Game.spawns.Spawn2 = reserveSpawn;
    Game.flags.RESERVE_W5N5 = {
      name: "RESERVE_W5N5",
      pos: { roomName: reserveFlagRoom.name } as RoomPosition,
    } as Flag;
    Memory.data = {
      creepConfigs: {
        "W5N5:worker:0": { role: "worker", args: [], roomName: reserveFlagRoom.name },
      },
    } as Memory["data"];
    Game.creeps.workerLive = {
      name: "workerLive",
      room: reserveFlagRoom,
      memory: { role: "worker", configName: "W5N5:worker:0" },
      suicide: jest.fn(() => OK),
    } as unknown as Creep;

    bootstrapRooms();

    expect(getCreepConfigService().get("W1N1:harvester:reserved-source")).toBeUndefined();
    expect(getCreepConfigService().get("W5N5:worker:0")?.roomName).toBe("W5N5");
    expect(getCreepConfigService().get("W5N5:harvester:source-a")?.roomName).toBe("W5N5");
    expect(getCreepConfigService().get("W5N5:carrier:0")?.roomName).toBe("W5N5");
    expect(reserveSpawn.memory.spawnList).toEqual(["W5N5:worker:0", "manual:keep"]);
    expect(Game.creeps.workerLive.suicide).not.toHaveBeenCalled();
  });

  it("keeps colony source assistance until the planned RCL3 extension boundary is complete", () => {
    Game.rooms.W9N9 = createRoom({ name: "W9N9", level: 8 });
    const structures = Array.from({ length: 9 }, () => createOwnedStructure(STRUCTURE_EXTENSION));
    const constructionSites = [createConstructionSite(STRUCTURE_EXTENSION)];
    const room = createRoom({
      name: "W1N1",
      level: 3,
      sources: [createSource("source-a", "W1N1")],
      structures,
      constructionSites,
    });
    Game.rooms[room.name] = room;
    Game.spawns.Spawn1 = createSpawn(room);
    Memory.data = {
      colonization: {
        W1N1: {
          targetRoom: "W1N1",
          sourceRoom: "W9N9",
          status: "managed",
          flagName: "CL",
          planReady: true,
          claimCompleted: true,
          scoutSafe: true,
          dangerousRooms: [],
          createdAt: Game.time,
          updatedAt: Game.time,
        },
      },
      roomPlanner: {
        W1N1: createRoomPlannerEntry({
          [STRUCTURE_EXTENSION]: Array.from({ length: 10 }, (_, index) => ({ x: 10 + index, y: 10 })),
        }),
      },
    } as unknown as Memory["data"];

    bootstrapRooms();
    expect(getCreepConfigService().get("W1N1:harvester:source-a")).toBeUndefined();

    structures.push(createOwnedStructure(STRUCTURE_EXTENSION));
    constructionSites.splice(0);
    Game.time += 1;
    bootstrapRooms();
    expect(getCreepConfigService().get("W1N1:harvester:source-a")).toMatchObject({
      role: "harvester",
      args: ["source-a"],
      roomName: "W1N1",
    });
  });
  it("skips unchanged reconciliation but repairs owner revision changes and newly accepted queues", () => {
    const room = createRoom({ sources: [createSource("source-a", "W1N1")] });
    Game.rooms[room.name] = room;
    const spawn = createSpawn(room); Game.spawns.Spawn1 = spawn;
    bootstrapRooms();
    const service = getCreepConfigService();
    const spy = jest.spyOn(service, "upsert");
    Game.time++;
    bootstrapRooms();
    expect(spy).not.toHaveBeenCalled();
    service.remove("W1N1:harvester:source-a");
    bootstrapRooms();
    expect(service.get("W1N1:harvester:source-a")).toBeDefined();
    spy.mockRestore();
  });

  it("忽略非本地岗位的成员轮换，同时识别本地解绑工人的消失和同前缀异房", () => {
    const room = createRoom({ name: "E1N5", level: 8 });
    Game.rooms[room.name] = room;
    const service = getCreepConfigService();
    const remote = "E1N5:remoteMine:E1N6:worker:0";
    const retired = "E1N5:worker:2";
    const neighbor = "E1N50:worker:2";
    service.set(remote, { role: "remoteWorker", roomName: room.name, args: ["E1N6"] });
    service.set(retired, { role: "worker", args: [] });
    service.set(neighbor, { role: "worker", args: [], roomName: room.name });
    Game.creeps.old = { name: "old", room, memory: { role: "worker", configName: retired } } as Creep;
    bootstrapRooms();
    const spy = jest.spyOn(service, "upsert");
    Game.time++;
    Game.creeps.other = { name: "other", room, memory: { role: "remoteWorker", configName: remote } } as Creep;
    bootstrapRooms();
    expect(spy).not.toHaveBeenCalled();
    expect(service.get(retired)).toBeDefined();
    Game.time++;
    delete Game.creeps.old;
    bootstrapRooms();
    expect(spy).toHaveBeenCalled();
    expect(service.get(retired)).toBeUndefined();
    expect(service.get(neighbor)).toBeDefined();
    expect(service.get(remote)).toBeDefined();
    spy.mockRestore();
  });

  it("同帧按各房新快照清理旧岗位，保留采矿交接并按角色处理在岗单位", () => {
    const a = createRoom({ name: "E1N5", level: 8 });
    const b = createRoom({ name: "E1N50", level: 8 });
    Game.rooms = { [a.name]: a, [b.name]: b };
    const service = getCreepConfigService();
    const roles = ["harvester", "miner", "mineralHarvester", "worker", "carrier"] as const;
    for (const role of roles) {
      const key = `${b.name}:${role}:9`;
      service.set(key, { roomName: b.name, role, args: [] });
      Game.creeps[role] = { name: role, room: b, memory: { role, configName: key } } as Creep;
    }
    bootstrapRooms();
    expect(service.get("E1N5:worker:0")?.roomName).toBe(a.name);
    expect(service.get("E1N50:worker:0")?.roomName).toBe(b.name);
    expect(service.get("E1N50:miner:9")?.roomName).toBe(b.name);
    expect(service.get("E1N50:harvester:9")?.roomName).toBe(b.name);
    expect(service.get("E1N50:worker:9")).toEqual({ role: "worker", args: [] });
    expect(service.get("E1N50:mineralHarvester:9")).toEqual({ role: "mineralHarvester", args: [] });
    expect(service.get("E1N50:carrier:9")).toBeUndefined();
    service.set("E1N50:worker:8", { roomName: b.name, role: "worker", args: [] });
    bootstrapRooms();
    expect(service.get("E1N50:worker:8")).toBeUndefined();
    Game.creeps = {};
    Game.time++;
    bootstrapRooms();
    for (const role of roles) expect(service.get(`${b.name}:${role}:9`)).toBeUndefined();
  });

  it("continues later rooms after a workforce input fails, then retries the failed room", () => {
    const bad = createRoom({ name: "W1N1", sources: [createSource("a", "W1N1")] });
    const good = createRoom({ name: "W2N2", sources: [createSource("b", "W2N2")] });
    const original = bad.find;
    bad.find = jest.fn(() => { throw new Error("broken room input"); });
    Game.rooms[bad.name] = bad; Game.rooms[good.name] = good;
    bootstrapRooms();
    expect(getCreepConfigService().get("W2N2:harvester:b")).toBeDefined();
    expect(getCreepConfigService().get("W1N1:harvester:a")).toBeUndefined();
    bad.find = original; Game.time++;
    bootstrapRooms();
    expect(getCreepConfigService().get("W1N1:harvester:a")).toBeDefined();
  });

});
