jest.mock("@/runtime/defenseMode", () => ({
  isDefenseMode: jest.fn(() => false),
  isOffensiveWarCreep: jest.fn(() => false),
}));

jest.mock("@/runtime/safeZone", () => ({
  getSafeZone: jest.fn(() => new Set()),
}));

import { getEnergyStoreTarget, pickupEnergyFromPreferredTarget } from "@/roles/energyTargets";
import { clearCreepAssignmentStateForTest } from "@/runtime/creepAssignmentState";
import { clearPickupReservationStoreForTest, getAvailablePickupEnergy, getPickupReservationClaimAmount, reservePickupTarget } from "@/runtime/energyPickupReservation";
import { isDefenseMode } from "@/runtime/defenseMode";
import { getSafeZone } from "@/runtime/safeZone";
import { resetPowerCreepControlCacheForTest } from "@/runtime/powerCreepControl";
import { clearSpawnActiveCacheForTest } from "@/runtime/tickContext";

jest.mock("@/runtime/roomPlannerConstruction", () => ({
  getProtoStorageContainer: jest.fn(() => null),
  getProtoControllerLinkContainer: jest.fn(() => null),
}));

const { getProtoStorageContainer, getProtoControllerLinkContainer } = jest.requireMock("@/runtime/roomPlannerConstruction") as {
  getProtoStorageContainer: jest.Mock;
  getProtoControllerLinkContainer: jest.Mock;
};

type RuntimeGlobal = typeof global & {
  __runtimeServices?: unknown;
};

function resetRuntimeServices(): void {
  delete (global as RuntimeGlobal).__runtimeServices;
}

function createStore(used: number, capacity: number) {
  return {
    getUsedCapacity: (resource?: ResourceConstant) => (resource === undefined || resource === RESOURCE_ENERGY ? used : 0),
    getFreeCapacity: (resource?: ResourceConstant) => (resource === undefined || resource === RESOURCE_ENERGY ? capacity - used : 0),
    getCapacity: (resource?: ResourceConstant) => (resource === undefined || resource === RESOURCE_ENERGY ? capacity : 0),
  };
}

function createPos(x: number, roomName = "W1N1"): RoomPosition {
  return {
    x,
    y: 25,
    roomName,
    getRangeTo: (target: RoomPosition) => Math.abs(x - target.x),
  } as unknown as RoomPosition;
}

function createRoom(options: {
  name?: string;
  myStructures?: Structure<StructureConstant>[];
  structures?: Structure<StructureConstant>[];
  dropped?: Resource[];
  sites?: ConstructionSite[];
  tombstones?: Tombstone[];
  ruins?: Ruin[];
  storage?: StructureStorage | null;
  terminal?: StructureTerminal | null;
  controller?: StructureController | null;
} = {}): Room {
  const name = options.name ?? "W1N1";
  const memory = {} as RoomMemory;
  Memory.rooms[name] = memory;

  return {
    name,
    memory,
    controller: options.controller ?? null,
    storage: options.storage ?? null,
    terminal: options.terminal ?? null,
    find(type: FindConstant) {
      if (type === FIND_MY_STRUCTURES) {
        return options.myStructures ?? [];
      }

      if (type === FIND_STRUCTURES) {
        return options.structures ?? [];
      }

      if (type === FIND_DROPPED_RESOURCES) {
        return options.dropped ?? [];
      }

      if (type === FIND_CONSTRUCTION_SITES) {
        return options.sites ?? [];
      }

      if (type === FIND_TOMBSTONES) {
        return options.tombstones ?? [];
      }

      if (type === FIND_RUINS) {
        return options.ruins ?? [];
      }

      return [];
    },
  } as Room;
}

function createCreep(room: Room): Creep {
  return {
    name: "Worker1",
    room,
    memory: {},
    pos: createPos(25, room.name),
    store: {
      getCapacity: () => 50,
      getFreeCapacity: () => 50,
      getUsedCapacity: () => 0,
    } as StoreDefinition,
    pickup: jest.fn(() => OK),
    withdraw: jest.fn(() => OK),
  } as unknown as Creep;
}

describe("energyTargets", () => {
  beforeEach(() => {
    clearCreepAssignmentStateForTest();
    clearPickupReservationStoreForTest();
    resetRuntimeServices();
    Game.time += 1;
    (isDefenseMode as jest.Mock).mockReturnValue(false);
    (getSafeZone as jest.Mock).mockReturnValue(new Set());
    Game.flags = {};
    getProtoStorageContainer.mockReset();
    getProtoStorageContainer.mockReturnValue(null);
    getProtoControllerLinkContainer.mockReset();
    getProtoControllerLinkContainer.mockReturnValue(null);
    (Game as Game & { powerCreeps: Record<string, PowerCreep> }).powerCreeps = {};
    resetPowerCreepControlCacheForTest();
    clearSpawnActiveCacheForTest();
  });

  describe("控制器旁工人的末次补给", () => {
    function setup(ttl = 8, options: { site?: boolean; drop?: boolean } = {}) {
      const name = "E4N57";
      const storage = { id: "storage", structureType: STRUCTURE_STORAGE, pos: createPos(24, name),
        store: createStore(800, 1000000) } as unknown as StructureStorage;
      const pile = { id: "pile", pos: createPos(25, name), resourceType: RESOURCE_ENERGY, amount: 800 } as Resource;
      const room = createRoom({ name, structures: [storage], storage, dropped: options.drop ? [pile] : [],
        sites: options.site ? [{ my: true } as ConstructionSite] : [],
        controller: { my: true, level: 7, pos: createPos(27, name) } as StructureController });
      Game.rooms[name] = room;
      const worker = createCreep(room);
      Object.assign(worker, { memory: { role: "worker", configName: "E4N57:worker:0" }, ticksToLive: ttl,
        getActiveBodyparts: (part: BodyPartConstant) => part === WORK ? 16 : 0, store: createStore(0, 800) });
      const other = createCreep(room);
      Object.assign(other, { name: "other" });
      Game.creeps = { [worker.name]: worker, [other.name]: other };
      return { room, storage, pile, worker, other };
    }

    it.each([[8, 112], [2, 16], [50, 784]])("剩余 %i tick 时只预约和提取后续能消耗的 %i", (ttl, amount) => {
      const { worker, storage, other } = setup(ttl);
      expect(pickupEnergyFromPreferredTarget(worker).picked).toBe(true);
      expect(worker.withdraw).toHaveBeenCalledWith(storage, RESOURCE_ENERGY, amount);
      expect(getPickupReservationClaimAmount(worker, storage.id)).toBe(amount);
      expect(getAvailablePickupEnergy(other, storage)).toBe(800 - amount);
    });

    it("已有预约也缩减到本次上限，临终一帧直接释放", () => {
      const { worker, storage, other } = setup();
      expect(reservePickupTarget(worker, storage, 800)).toBe(true);
      const original = Game.getObjectById;
      try {
        Game.getObjectById = jest.fn(() => storage) as unknown as Game["getObjectById"];
        pickupEnergyFromPreferredTarget(worker);
        expect(worker.withdraw).toHaveBeenCalledWith(storage, RESOURCE_ENERGY, 112);
        worker.ticksToLive = 1;
        expect(pickupEnergyFromPreferredTarget(worker).picked).toBe(false);
        expect(worker.withdraw).toHaveBeenCalledTimes(1);
        expect(getAvailablePickupEnergy(other, storage)).toBe(800);
      } finally {
        Game.getObjectById = original;
      }
    });

    it("实际余量小于临终上限时继续尊重其他单位的预约", () => {
      const { worker, storage, other } = setup();
      reservePickupTarget(other, storage, 741);
      pickupEnergyFromPreferredTarget(worker);
      expect(worker.withdraw).toHaveBeenCalledWith(storage, RESOURCE_ENERGY, 59);
    });

    it("WORK 已全部损坏时不占用补给", () => {
      const { worker, storage, other } = setup();
      Object.assign(worker, { getActiveBodyparts: () => 0 });
      expect(pickupEnergyFromPreferredTarget(worker).picked).toBe(false);
      expect(worker.withdraw).not.toHaveBeenCalled();
      expect(getAvailablePickupEnergy(other, storage)).toBe(800);
    });

    it("掉落物无法指定数量，保留按实际容量预约和拾取", () => {
      const { worker, pile } = setup(8, { drop: true });
      pickupEnergyFromPreferredTarget(worker);
      expect(worker.pickup).toHaveBeenCalledWith(pile);
      expect(getPickupReservationClaimAmount(worker, pile.id)).toBe(800);
    });

    it.each(["工地", "远离控制器", "跨房岗位", "其他角色", "足够寿命", "未知寿命"])("%s 时保留原取能量", kind => {
      const { worker, storage } = setup(kind === "足够寿命" ? 51 : 8, { site: kind === "工地" });
      if (kind === "远离控制器") Object.assign(worker.room.controller!, { pos: createPos(40, worker.room.name) });
      if (kind === "跨房岗位") worker.memory.configName = "E3N54:worker:0";
      if (kind === "其他角色") worker.memory.role = "upgrader";
      if (kind === "未知寿命") worker.ticksToLive = undefined;
      pickupEnergyFromPreferredTarget(worker);
      expect(worker.withdraw).toHaveBeenCalledWith(storage, RESOURCE_ENERGY);
    });
  });

  it.each([
    { stored: 799, reserved: 0, distance: 2, linkFirst: true },
    { stored: 776, reserved: 0, distance: 1, linkFirst: true },
    { stored: 775, reserved: 0, distance: 1, linkFirst: false },
    { stored: 799, reserved: 40, distance: 1, linkFirst: false },
    { stored: 799, reserved: 23, distance: 1, linkFirst: true },
  ])("控制器旁优先就地疏通接收 Link，库存 $stored，已预约 $reserved", ({stored, reserved, distance, linkFirst}) => {
    const name = "E4N57";
    const storage = { id: "storage", structureType: STRUCTURE_STORAGE, pos: createPos(25 - distance, name),
      store: createStore(29505, 1000000) } as unknown as StructureStorage;
    const link = { id: "link", structureType: STRUCTURE_LINK, pos: createPos(26, name),
      store: createStore(stored, 800) } as unknown as StructureLink;
    const room = createRoom({ name, structures: [storage, link], storage,
      controller: { my: true, level: 7, pos: createPos(27, name) } as StructureController });
    Object.assign(link, { room });
    Game.rooms[name] = room;
    const worker = createCreep(room);
    Object.assign(worker, { name: "worker", memory: { role: "worker" }, pos: createPos(25, name), store: createStore(0, 800) });
    const other = createCreep(room);
    Game.creeps = { [worker.name]: worker, [other.name]: other };
    if (reserved) expect(reservePickupTarget(other, link, reserved)).toBe(true);
    expect(pickupEnergyFromPreferredTarget(worker).picked).toBe(true);
    if (linkFirst && reserved) expect(worker.withdraw).toHaveBeenCalledWith(link, RESOURCE_ENERGY, stored - reserved);
    else expect(worker.withdraw).toHaveBeenCalledWith(linkFirst ? link : storage, RESOURCE_ENERGY);
  });

  it.each(["非工人", "远离控制器", "链在远处", "已有相邻掉落", "非接收链"])("接收链不会覆盖原有选择：%s", scenario => {
    const name = "E4N57";
    const storage = { id: "storage", structureType: STRUCTURE_STORAGE, pos: createPos(24, name),
      store: createStore(30000, 1000000) } as unknown as StructureStorage;
    const link = { id: "link", structureType: STRUCTURE_LINK, pos: createPos(scenario === "链在远处" ? 27 : 26, name),
      store: createStore(799, 800) } as unknown as StructureLink;
    const pile = { id: "drop", amount: 900, resourceType: RESOURCE_ENERGY, pos: createPos(24, name) } as Resource;
    const room = createRoom({ name, structures: [storage, link], storage,
      dropped: scenario === "已有相邻掉落" ? [pile] : [],
      controller: { my: true, level: 7, pos: createPos(scenario === "远离控制器" ? 40 : scenario === "非接收链" ? 22 : 27, name) } as StructureController });
    if (scenario === "非接收链") Object.assign(storage, { pos: createPos(23, name) });
    Object.assign(link, { room });
    Game.rooms[name] = room;
    const worker = createCreep(room);
    Object.assign(worker, { memory: { role: scenario === "非工人" ? "upgrader" : "worker" },
      pos: createPos(25, name), store: createStore(0, 800) });
    Game.creeps = { [worker.name]: worker };
    pickupEnergyFromPreferredTarget(worker);
    if (scenario === "已有相邻掉落") expect(worker.pickup).toHaveBeenCalledWith(pile);
    else expect(worker.withdraw).toHaveBeenCalledWith(storage, RESOURCE_ENERGY);
  });

  it.each([0, 245, 250])("控制器旁按可领取的余量决定是否回仓，已有预约 %i", reserved => {
    // 图 10 第 49824 tick。有 250 能量的箱子就在工人旁，而仓库取满要走 19 tick。
    const name = "E13S13";
    const pos = (x: number, y: number): RoomPosition => ({
      x, y, roomName: name, getRangeTo: (p: RoomPosition) => Math.max(Math.abs(x - p.x), Math.abs(y - p.y)),
    } as RoomPosition);
    const box = { id: "2bdab5dfca773d8", structureType: STRUCTURE_CONTAINER, pos: pos(34, 10),
      store: createStore(250, 2000) } as unknown as StructureContainer;
    const storage = { id: "c44cbb99eb2a5ec", structureType: STRUCTURE_STORAGE, pos: pos(21, 29),
      store: createStore(69295, 1000000) } as unknown as StructureStorage;
    const nearMine = { id: "03c0b78a959ab83", structureType: STRUCTURE_CONTAINER, pos: pos(24, 37),
      store: createStore(1310, 2000) } as unknown as StructureContainer;
    const farMine = { id: "af9fb79229d6c8f", structureType: STRUCTURE_CONTAINER, pos: pos(14, 34),
      store: createStore(420, 2000) } as unknown as StructureContainer;
    const room = createRoom({ name, structures: [box, nearMine, farMine, storage], storage,
      controller: { my: true, level: 4, pos: pos(35, 9) } as StructureController });
    Game.rooms[name] = room;
    const worker = createCreep(room);
    Object.assign(worker, {name: "worker-48385", memory: {role: "worker"}, pos: pos(33, 10), store: createStore(0, 300)});
    const other = createCreep(room);
    Game.creeps = { [worker.name]: worker, [other.name]: other };
    getProtoControllerLinkContainer.mockReturnValue(box);
    Game.time = 49824;
    if (reserved) expect(reservePickupTarget(other, box, reserved)).toBe(true);
    pickupEnergyFromPreferredTarget(worker);
    expect(worker.withdraw).toHaveBeenCalledWith(reserved ? storage : box, RESOURCE_ENERGY);
  });

  it.each([50, 40])("容器有 50 能量且已预约 %i 时，仅领取可用量或改取小堆", reserved => {
    const container = { id: "container", structureType: STRUCTURE_CONTAINER, pos: createPos(25), store: createStore(50, 2000) } as unknown as StructureContainer;
    const pile = { id: "pile", resourceType: RESOURCE_ENERGY, amount: 8, pos: createPos(26) } as Resource;
    const room = createRoom({ structures: [container], dropped: [pile] });
    Game.rooms[room.name] = room;
    const worker = createCreep(room);
    const other = createCreep(room); other.name = "other";
    Game.creeps = { [worker.name]: worker, other };
    expect(reservePickupTarget(other, container, reserved)).toBe(true);
    expect(pickupEnergyFromPreferredTarget(worker).picked).toBe(true);
    if (reserved === 50) expect(worker.pickup).toHaveBeenCalledWith(pile);
    else expect(worker.withdraw).toHaveBeenCalledWith(container, RESOURCE_ENERGY, 10);
  });

  it.each([20, 50])("地面能量已有 40 预约时，剩余容量为 %i 的单位只取允许的资源堆", free => {
    const shared = { id: "shared", resourceType: RESOURCE_ENERGY, amount: 60, pos: createPos(25) } as Resource;
    const fallback = { id: "fallback", resourceType: RESOURCE_ENERGY, amount: 8, pos: createPos(26) } as Resource;
    const room = createRoom({ dropped: [shared, fallback] });
    Game.rooms[room.name] = room;
    const worker = createCreep(room); worker.store = createStore(0, free) as StoreDefinition;
    const other = createCreep(room); other.name = "other"; other.store = createStore(0, 40) as StoreDefinition;
    Game.creeps = { [worker.name]: worker, other };
    expect(reservePickupTarget(other, shared, 40)).toBe(true);
    expect(pickupEnergyFromPreferredTarget(worker).picked).toBe(true);
    expect(worker.pickup).toHaveBeenCalledWith(free === 20 ? shared : fallback);
  });

  it("Storage 满时改选有空位的 Terminal，两者满时不返回满结构", () => {
    const storage = { id: "full-storage", structureType: STRUCTURE_STORAGE, pos: createPos(25), store: createStore(1000, 1000) } as unknown as StructureStorage;
    const terminal = { id: "available-terminal", structureType: STRUCTURE_TERMINAL, pos: createPos(26), store: createStore(0, 1000) } as unknown as StructureTerminal;
    const room = createRoom({ storage, terminal }); Game.rooms[room.name] = room;
    const creep = createCreep(room);
    expect(getEnergyStoreTarget(creep)).toBe(terminal);
    terminal.store = createStore(1000, 1000) as StoreDefinition;
    expect(getEnergyStoreTarget(creep)).toBeNull();
  });

  it("没有 PC 时八级房只有 Spawn 缺能不触发搬运，缺能的 Extension 仍可选", () => {
    const name = "W4N4";
    const spawn = { id: "empty", structureType: STRUCTURE_SPAWN, pos: createPos(25,name), store: createStore(0,300) };
    const extension = { id: "ext", structureType: STRUCTURE_EXTENSION, pos: createPos(20,name), store: createStore(200,200) };
    const room = createRoom({ name, controller: { my:true,level:8 } as StructureController,
      myStructures: [spawn,extension] as unknown as Structure[] });
    room.energyCapacityAvailable = 12900;
    Game.rooms[name] = room;
    const creep = createCreep(room);
    expect(getEnergyStoreTarget(creep)).toBeNull();
    extension.store = createStore(0,200);
    expect(getEnergyStoreTarget(creep)).toBe(extension);
    room.energyCapacityAvailable = 300;
    expect(getEnergyStoreTarget(creep)).toBe(spawn);
  });

  it("绑定扩展技能的 PC 尚未出生或房间未启用 Power 也不派 carrier 补能", () => {
    const roomName = "W2N2";
    const spawn = {
      id: "dynamic-spawn",
      structureType: STRUCTURE_SPAWN,
      pos: createPos(3, roomName),
      store: createStore(0, 300),
    } as unknown as StructureSpawn;
    const extension = {
      id: "dynamic-extension",
      structureType: STRUCTURE_EXTENSION,
      pos: createPos(4, roomName),
      store: createStore(0, 50),
    } as unknown as StructureExtension;
    const powerSpawn = {
      id: "dynamic-power-spawn",
      structureType: STRUCTURE_POWER_SPAWN,
      pos: createPos(2, roomName),
      store: createStore(0, 5_000),
    } as unknown as StructurePowerSpawn;
    const controller = {
      my: true,
      level: 8,
      isPowerEnabled: false,
    } as StructureController;
    const room = createRoom({
      name: roomName,
      controller,
      myStructures: [
        spawn as unknown as Structure<StructureConstant>,
        extension as unknown as Structure<StructureConstant>,
        powerSpawn as unknown as Structure<StructureConstant>,
      ],
    });
    Game.rooms[room.name] = room;
    room.energyCapacityAvailable = 12_900;
    const powerCreep = {
      name: "not-hardcoded",
      memory: { homeRoom: room.name },
      powers: {
        [PWR_OPERATE_EXTENSION]: { level: 1, cooldown: 0 },
      },
    } as unknown as PowerCreep;
    (Game as Game & { powerCreeps: Record<string, PowerCreep> }).powerCreeps = {
      [powerCreep.name]: powerCreep,
    };

    expect(getEnergyStoreTarget(createCreep(room))).toBeNull();
  });

  it("绑定扩展技能后无需当帧使用意图，解绑后按房间等级恢复供能", () => {
    const roomName = "W3N3";
    const spawn = {
      id: "controlled-spawn",
      structureType: STRUCTURE_SPAWN,
      pos: createPos(3, roomName),
      store: createStore(0, 300),
    } as unknown as StructureSpawn;
    const extension = {
      id: "controlled-extension",
      structureType: STRUCTURE_EXTENSION,
      pos: createPos(4, roomName),
      store: createStore(0, 50),
    } as unknown as StructureExtension;
    const powerSpawn = {
      id: "controlled-power-spawn",
      structureType: STRUCTURE_POWER_SPAWN,
      pos: createPos(2, roomName),
      store: createStore(0, 5_000),
    } as unknown as StructurePowerSpawn;
    const storage = {
      id: "controlled-storage",
      structureType: STRUCTURE_STORAGE,
      pos: createPos(10, roomName),
      store: createStore(100_000, 1_000_000),
    } as unknown as StructureStorage;
    const controller = {
      my: true,
      level: 8,
      isPowerEnabled: true,
    } as StructureController;
    const room = createRoom({
      name: roomName,
      controller,
      storage,
      myStructures: [
        spawn as unknown as Structure<StructureConstant>,
        extension as unknown as Structure<StructureConstant>,
        powerSpawn as unknown as Structure<StructureConstant>,
      ],
    });
    Game.rooms[room.name] = room;
    room.energyCapacityAvailable = 12_900;
    const powerCreep = {
      name: "healthy-controller",
      memory: { homeRoom: room.name, lastControlTick: Game.time },
      room,
      ticksToLive: 1_000,
      powers: {
        [PWR_OPERATE_EXTENSION]: { level: 1, cooldown: 0 },
      },
    } as unknown as PowerCreep;
    (Game as Game & { powerCreeps: Record<string, PowerCreep> }).powerCreeps = {
      [powerCreep.name]: powerCreep,
    };

    expect(getEnergyStoreTarget(createCreep(room))).toBe(storage);
    delete powerCreep.powers[PWR_OPERATE_EXTENSION];
    powerSpawn.store = createStore(5000,5000) as unknown as StructurePowerSpawn["store"];
    Game.time++;
    expect(getEnergyStoreTarget(createCreep(room))?.id).toBe(extension.id);
    extension.store = createStore(50, 50) as unknown as StructureExtension["store"];
    expect(getEnergyStoreTarget(createCreep(room))?.id).toBe(storage.id);
    Object.assign(room.controller!, { level: 7 });
    room.energyCapacityAvailable = 5_600;
    expect(getEnergyStoreTarget(createCreep(room))?.id).toBe(spawn.id);
  });
});
