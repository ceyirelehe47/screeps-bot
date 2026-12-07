jest.mock("@/runtime/depositDiscovery", () => ({ recordDepositDiscovery: jest.fn() }), { virtual: true });

import { isPowerBankSearchRoom } from "@/runtime/powerBankConstants";
import { runPowerBankObserver, hasPowerBankObserverCoverage, requestPowerBankObservation,
  requestCombatObservation, requestDepositObservation, requestRemoteObservation } from "@/runtime/powerBankObserver";
import { recordDepositDiscovery } from "@/runtime/depositDiscovery";
import { registerRuntimeServices } from "@/runtime/runtimeServices";
import * as search from "@/runtime/powerBankSearch";

// 性能反例可独立回放旧版源码；只有其它选中的新 API 用例才会实际访问此成员。
const candidateSearch = search as typeof search & { getPowerBankSearchCandidates: typeof search.getPowerBankSearchRooms };

function createRoom(name: string, owned = true): Room {
  return {
    name,
    controller: owned ? { my: true, level: 8 } : undefined,
    find: jest.fn(() => []),
  } as unknown as Room;
}

function addObserver(room: Room): StructureObserver {
  const observer = {
    id: room.name + "-observer",
    structureType: STRUCTURE_OBSERVER,
    room,
    pos: { x: 10, y: 10, roomName: room.name },
    isActive: () => true,
    observeRoom: jest.fn(() => OK),
  } as unknown as StructureObserver;
  (room.find as jest.Mock).mockImplementation((kind: FindConstant) =>
    kind === FIND_MY_STRUCTURES || kind === FIND_STRUCTURES ? [observer] : []);
  Game.rooms[room.name] = room;
  return observer;
}

function nativeCoordinateDistance(from: string, to: string): number {
  const coordinates = (name: string): [number, number] => {
    const match = /^([EW])(\d+)([NS])(\d+)$/.exec(name)!;
    return [match[1] === "E" ? Number(match[2]) : -Number(match[2]) - 1,
      match[3] === "S" ? Number(match[4]) : -Number(match[4]) - 1];
  };
  const left = coordinates(from), right = coordinates(to);
  return Math.max(Math.abs(left[0] - right[0]), Math.abs(left[1] - right[1]));
}

function create117RoomSearch(addCoverage = true) {
  const origins = ["E1N57", "E3N54", "E3N59", "E4N57", "E4N58", "E5N59", "E6N59", "E7N57", "E7N58", "W1N57"];
  for (const name of origins) Game.rooms[name] = createRoom(name);
  Game.map.getWorldSize = jest.fn(() => 122);
  Game.map.getRoomLinearDistance = jest.fn(nativeCoordinateDistance);
  const closed = new Set<string>();
  const status = jest.fn((name: string) => ({ status: closed.has(name) ? "closed" as const : "normal" as const, timestamp: null }));
  Game.map.getRoomStatus = status;
  // 明确放置三座原生活跃范围为 10 的 Observer；不从线上未知位置推断覆盖。
  const observers = addCoverage ? ["E3N54", "E7N57", "W1N57"].map(name => addObserver(Game.rooms[name])) : [];
  // 用旧版也存在的完整 API 暖几何输入，再在下一 tick 独立计数。
  Game.time--;
  const candidates = search.getPowerBankSearchRooms();
  Game.time++;
  status.mockClear();
  expect(candidates).toHaveLength(117);
  return { candidates, observers, closed, status };
}

function coolSearchRooms(candidates: readonly string[]): void {
  Memory.runtime!.powerBankObserver = { patrolIndex: 0, updatedAt: Game.time, coveredRooms: [], lastObservedRooms: [],
    patrolNextScanAt: Object.fromEntries(candidates.map(name => [name, Game.time + 500])) };
}

describe("PowerBank Observer 动态扫描", () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(() => {
    jest.clearAllMocks();
    delete (global as typeof global & { __runtimeServices?: unknown }).__runtimeServices;
    Game.time = 100;
    Game.rooms = {};
    Game.spawns = {};
    Memory.data = {};
    Memory.runtime = {};
    Game.map = {
      ...Game.map,
      getRoomLinearDistance: jest.fn(() => 1),
      getWorldSize: jest.fn(() => 202),
      getRoomStatus: jest.fn(() => ({ status: "normal", timestamp: null })),
      getRoomTerrain: jest.fn(() => ({ get: jest.fn(() => 0) })),
    } as unknown as GameMap;
    registerRuntimeServices();
  });

  it("低储备时只给绑定驻军的战役补视野，一帧最多两房，重复请求不重复占用观察器", () => {
    const observers = ["E1N57", "E3N59", "E4N58"].map(n => addObserver(createRoom(n)));
    const targets = ["E2N54", "E3N53", "E3N57"];
    const old = Memory.cfg, cpu = Game.cpu;
    try {
      Game.cpu = { ...cpu, bucket: 3000 };
      Memory.cfg = {warGarrisons: Object.fromEntries(targets.map(n => [n, {
        sourceRoom: "E3N54", warSourceRoom: "E1N57", warCreatedAt: 50, enemyUsername: "enemy",
      }]))};
      for (const n of ["E2N55", targets[0], ...targets]) expect(requestCombatObservation(n)).toBe(true);
      expect(observers.flatMap(o => (o.observeRoom as jest.Mock).mock.calls.flat())).toEqual(targets.slice(0,2));
      Game.time++;
      Game.cpu.bucket = 5000;
      requestCombatObservation(targets[2]);
      expect(observers[2].observeRoom).not.toHaveBeenCalled();
    } finally { Game.cpu = cpu; Memory.cfg = old; }
  });

  it("四类请求共享同帧活跃结构与可达查询，保留独立队列及单次意图", () => {
    const observer = addObserver(createRoom("E3N59"));
    const active = jest.spyOn(observer, "isActive");
    for (const request of [requestPowerBankObservation, requestCombatObservation, requestDepositObservation, requestRemoteObservation]) {
      expect(request("E10N60")).toBe(true);
    }
    const runtime = Memory.runtime!.powerBankObserver!;
    expect([runtime.requestedRooms?.E10N60, runtime.combatRequestedRooms?.E10N60,
      runtime.depositRequestedRooms?.E10N60, runtime.remoteRequestedRooms?.E10N60].every((value) => value !== undefined)).toBe(true);
    runPowerBankObserver();
    runPowerBankObserver();
    const reachabilityQueries = (Game.map.getRoomLinearDistance as jest.Mock).mock.calls.filter(([, to]) => to === "E10N60").length;
    console.log(JSON.stringify({ kind: "observerSharedQueryBudget", activeQueries: active.mock.calls.length, reachabilityQueries,
      publishedRooms: (observer.observeRoom as jest.Mock).mock.calls.map(([room]) => room) }));
    expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    expect(observer.observeRoom).toHaveBeenCalledWith("E10N60");
    expect(active).toHaveBeenCalledTimes(1);
    expect(reachabilityQueries).toBe(1);
  });

  it("同tick重建服务与下一tick均使Observer查询快照失效", () => {
    const observer = addObserver(createRoom("E3N59"));
    const active = jest.spyOn(observer, "isActive");
    expect(requestCombatObservation("E10N60")).toBe(true);
    (Game.map.getRoomLinearDistance as jest.Mock).mockReturnValue(11);
    delete (global as typeof global & { __runtimeServices?: unknown }).__runtimeServices;
    registerRuntimeServices();
    expect(requestCombatObservation("E10N60")).toBe(false);
    expect(active).toHaveBeenCalledTimes(2);
    (Game.map.getRoomLinearDistance as jest.Mock).mockReturnValue(1);
    Game.time++;
    expect(requestCombatObservation("E10N60")).toBe(true);
    expect(active).toHaveBeenCalledTimes(3);
  });

  it("同tick替换Game世界对象会重读可达性，不沿用旧世界的距离", () => {
    const observer = addObserver(createRoom("E3N59"));
    const active = jest.spyOn(observer, "isActive");
    expect(requestCombatObservation("E10N60")).toBe(true);
    (global as typeof global & { Game: Game }).Game = { ...Game, map: { ...Game.map, getRoomLinearDistance: jest.fn(() => 11) } };
    expect(requestCombatObservation("E10N60")).toBe(false);
    expect(active).toHaveBeenCalledTimes(2);
  });

  it("轮巡自动生成的高速房，不限原固定十房", () => {
    const observer = addObserver(createRoom("E3N59"));
    runPowerBankObserver();
    Game.time += 1;
    runPowerBankObserver();
    const calls = (observer.observeRoom as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).not.toBe(calls[1][0]);
    expect(calls.every(([roomName]) => isPowerBankSearchRoom(roomName))).toBe(true);
    expect(calls.some(([roomName]) => !/^E[0-9]N60$/.test(roomName))).toBe(true);
    expect(Memory.runtime?.powerBankObserver?.lastObservedRooms).toEqual([calls[1][0]]);
  });

  it("每房各自每 500 tick 轮巡，不是每 500 tick 只扫一间", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59", "E10N60"]);
    const observer = addObserver(createRoom("E3N59"));
    runPowerBankObserver();
    Game.time = 101; runPowerBankObserver();
    expect((observer.observeRoom as jest.Mock).mock.calls.map(([name]) => name)).toEqual(["E0N59", "E10N60"]);
    for (const tick of [102, 598, 599]) { Game.time = tick; runPowerBankObserver(); }
    expect(observer.observeRoom).toHaveBeenCalledTimes(2);
    Game.time = 600; runPowerBankObserver();
    Game.time = 601; runPowerBankObserver();
    expect((observer.observeRoom as jest.Mock).mock.calls.map(([name]) => name)).toEqual(["E0N59", "E10N60", "E0N59", "E10N60"]);
  });

  it("多 Observer 去重，尚未到期时全部空闲，不持续重复巡逻", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59", "E10N60"]);
    const observers = [addObserver(createRoom("E3N59")), addObserver(createRoom("E4N58"))];
    runPowerBankObserver();
    for (const observer of observers) expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    Game.time = 599; runPowerBankObserver();
    for (const observer of observers) expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    Game.time = 600; runPowerBankObserver();
    for (const observer of observers) expect(observer.observeRoom).toHaveBeenCalledTimes(2);
    expect(new Set(Memory.runtime!.powerBankObserver!.lastObservedRooms).size).toBe(2);
  });

  it("现役 Bank 显式复看不等 500 tick，并推迟相同房间的重复普通搜索", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59"]);
    const observer = addObserver(createRoom("E3N59"));
    runPowerBankObserver();
    Game.time = 110;
    expect(requestPowerBankObservation("E0N59")).toBe(true);
    runPowerBankObserver();
    expect(observer.observeRoom).toHaveBeenCalledTimes(2);
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt?.E0N59).toBe(610);
    Game.time = 600; runPowerBankObserver();
    expect(observer.observeRoom).toHaveBeenCalledTimes(2);
  });

  it("搜索未到期时，预留巡逻的唯一可达 Observer 仍接 combat 请求", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59"]);
    const first = addObserver(createRoom("E3N59"));
    const second = addObserver(createRoom("E4N58"));
    Memory.runtime!.powerBankObserver = { patrolIndex: 0, updatedAt: 100, coveredRooms: [], lastObservedRooms: [], patrolNextScanAt: { E0N59: 600 } };
    (Game.map.getRoomLinearDistance as jest.Mock).mockImplementation((from: string, to: string) => to === "E2N54" && from !== first.room.name ? 11 : 1);
    expect(requestCombatObservation("E2N54")).toBe(true);
    runPowerBankObserver();
    expect(first.observeRoom).toHaveBeenCalledWith("E2N54");
    expect(second.observeRoom).not.toHaveBeenCalled();
  });

  it("原生观察失败不开始 500 tick 冷却，轮转后仍可重试", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59", "E10N60"]);
    const observer = addObserver(createRoom("E3N59"));
    (observer.observeRoom as jest.Mock).mockReturnValueOnce(ERR_INVALID_ARGS);
    runPowerBankObserver();
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt?.E0N59).toBeUndefined();
    Game.time++; runPowerBankObserver();
    Game.time++; runPowerBankObserver();
    expect((observer.observeRoom as jest.Mock).mock.calls.map(([name]) => name)).toEqual(["E0N59", "E10N60", "E0N59"]);
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt?.E0N59).toBe(602);
  });

  it("扫描日期跨服务重建保留，失效或不再属于候选的日期清理", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59"]);
    const observer = addObserver(createRoom("E3N59"));
    runPowerBankObserver();
    const state = Memory.runtime!.powerBankObserver!;
    state.patrolNextScanAt!.E50N50 = 600;
    delete (global as typeof global & { __runtimeServices?: unknown }).__runtimeServices;
    registerRuntimeServices();
    Game.time = 599; runPowerBankObserver();
    expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    expect(state.patrolNextScanAt!.E50N50).toBeUndefined();
    state.patrolNextScanAt!.E0N59 = 10000;
    Game.time = 600; runPowerBankObserver();
    expect(observer.observeRoom).toHaveBeenCalledTimes(2);
  });

  it("自然视野已经扫到 Bank 时不再发布同房的普通观察", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59", "E10N60"]);
    const observer = addObserver(createRoom("E3N59"));
    const visible = createRoom("E0N59", false);
    const bank = { id: "pb-natural", structureType: STRUCTURE_POWER_BANK, pos: { x: 25, y: 25, roomName: visible.name }, hits: 2000000, power: 3000, ticksToDecay: 4000 };
    (visible.find as jest.Mock).mockImplementation((kind: FindConstant) => kind === FIND_STRUCTURES ? [bank] : []);
    Game.rooms[visible.name] = visible;
    runPowerBankObserver();
    expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    expect(observer.observeRoom).toHaveBeenCalledWith("E10N60");
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt?.E0N59).toBe(600);
    expect(Memory.data?.powerBankHarvest?.["pb-natural"]).toMatchObject({ status: "discovered", targetRoom: visible.name });
  });

  it("覆盖判定包含其它来源周边，不能用自可达集合自证", () => {
    addObserver(createRoom("E3N59"));
    const remote = createRoom("E43N45");
    Game.rooms[remote.name] = remote;
    (Game.map.getRoomLinearDistance as jest.Mock).mockImplementation((from: string, to: string) =>
      from === "E3N59" && to === "E40N40" ? 40 : 1);
    expect(hasPowerBankObserverCoverage()).toBe(false);
    addObserver(remote);
    Game.time += 1;
    expect(hasPowerBankObserverCoverage()).toBe(true);
  });

  it("调度和覆盖读取共享私有本帧结果，Memory 中的列表改写不能污染覆盖证明", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59", "E10N60"]);
    const observer = addObserver(createRoom("E3N59"));
    expect(hasPowerBankObserverCoverage()).toBe(true);
    runPowerBankObserver();
    const reads = (Game.map.getRoomLinearDistance as jest.Mock).mock.calls.length;
    Memory.runtime!.powerBankObserver!.coveredRooms.splice(0);
    expect(hasPowerBankObserverCoverage()).toBe(true);
    expect(Game.map.getRoomLinearDistance).toHaveBeenCalledTimes(reads);
    expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    Game.time++;
    (Game.map.getRoomLinearDistance as jest.Mock).mockReturnValue(11);
    expect(hasPowerBankObserverCoverage()).toBe(false);
  });

  it("同 tick 替换来源 Room 与 Observer 后重建覆盖和活跃结构查询", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59"]);
    const old = addObserver(createRoom("E3N59"));
    expect(hasPowerBankObserverCoverage()).toBe(true);
    const replacement = addObserver(createRoom("E3N59"));
    Object.assign(replacement, { id: "replacement-observer" });
    runPowerBankObserver();
    expect(old.observeRoom).not.toHaveBeenCalled();
    expect(replacement.observeRoom).toHaveBeenCalledWith("E0N59");
    expect(hasPowerBankObserverCoverage()).toBe(true);
  });

  it("同 tick 的来源归属丢失不沿用旧 Observer 证明", () => {
    jest.spyOn(candidateSearch, "getPowerBankSearchCandidates").mockReturnValue(["E0N59"]);
    const observer = addObserver(createRoom("E3N59"));
    expect(hasPowerBankObserverCoverage()).toBe(true);
    Object.assign(observer.room.controller!, { my: false });
    expect(hasPowerBankObserverCoverage()).toBe(false);
    expect(requestCombatObservation("E2N54")).toBe(false);
  });

  it("复看请求不覆盖当前意图，下次调度优先发布观察", () => {
    const observer = addObserver(createRoom("E3N59"));
    runPowerBankObserver();
    expect(requestPowerBankObservation("E10N60")).toBe(true);
    expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    Game.time += 1;
    runPowerBankObserver();
    expect(observer.observeRoom).toHaveBeenLastCalledWith("E10N60");
    expect(Memory.runtime?.powerBankObserver?.requestedRooms?.E10N60).toBeUndefined();
  });

  it("多个Observer同tick不重复观察同一个房间", () => {
    const first = addObserver(createRoom("E3N59"));
    const second = addObserver(createRoom("E4N58"));
    requestPowerBankObservation("E10N60");
    runPowerBankObserver();
    const rooms = [...(first.observeRoom as jest.Mock).mock.calls, ...(second.observeRoom as jest.Mock).mock.calls].map(([name]) => name);
    expect(rooms).toHaveLength(2);
    expect(new Set(rooms).size).toBe(2);
  });

  it("失败的普通观察会继续轮转", () => {
    const observer = addObserver(createRoom("E3N59"));
    (observer.observeRoom as jest.Mock).mockReturnValueOnce(ERR_INVALID_ARGS).mockReturnValue(OK);
    runPowerBankObserver();
    expect(Memory.runtime?.powerBankObserver?.lastObservedRooms).toEqual([]);
    Game.time += 1;
    runPowerBankObserver();
    expect((observer.observeRoom as jest.Mock).mock.calls[0][0]).not.toBe((observer.observeRoom as jest.Mock).mock.calls[1][0]);
  });

  it("看见固定名单之外的真实Bank仍创建发现记录", () => {
    const room = createRoom("E20N7", false);
    const bank = { id: "pb-dynamic", structureType: STRUCTURE_POWER_BANK, pos: { x: 25, y: 25, roomName: room.name },
      hits: 2000000, power: 3000, ticksToDecay: 4000 };
    (room.find as jest.Mock).mockImplementation((kind: FindConstant) => kind === FIND_STRUCTURES ? [bank] : []);
    Game.rooms[room.name] = room;
    runPowerBankObserver();
    expect(Memory.data?.powerBankHarvest?.["pb-dynamic"]).toMatchObject({ status: "discovered", targetRoom: "E20N7" });
  });

  it("同名可见Room替换后扫描新Bank，不把旧上下文当成空房", () => {
    const old = createRoom("E20N7", false); Game.rooms[old.name] = old;
    runPowerBankObserver();
    const room = createRoom("E20N7", false);
    const bank = { id: "pb-replaced", structureType: STRUCTURE_POWER_BANK, pos: { x: 25, y: 25, roomName: room.name }, hits: 2000000, power: 3000, ticksToDecay: 4000 };
    (room.find as jest.Mock).mockImplementation((kind: FindConstant) => kind === FIND_STRUCTURES ? [bank] : []);
    Game.rooms[room.name] = room;
    runPowerBankObserver();
    expect(Memory.data?.powerBankHarvest?.["pb-replaced"]).toMatchObject({ status: "discovered", targetRoom: room.name });
  });

  it("高速房的敌方战斗能力仍记录危险，不因巡逻范围豁免", () => {
    const room = createRoom("E10N60", false);
    const enemy = { getActiveBodyparts: jest.fn((part: BodyPartConstant) => part === ATTACK ? 1 : 0) };
    (room.find as jest.Mock).mockImplementation((kind: FindConstant) => kind === FIND_HOSTILE_CREEPS ? [enemy] : []);
    Game.rooms[room.name] = room;
    runPowerBankObserver();
    expect(Memory.runtime?.transitDangerRooms?.E10N60).toBe(600);
  });

  it("没有可用Observer或超过范围不接受复看请求", () => {
    expect(requestPowerBankObservation("E10N60")).toBe(false);
    addObserver(createRoom("E3N59"));
    (Game.map.getRoomLinearDistance as jest.Mock).mockReturnValue(11);
    expect(requestPowerBankObservation("E10N60")).toBe(false);
    expect(requestPowerBankObservation("E3N59")).toBe(false);
  });

  it("可见高速房登记 Deposit，非高速房不进入 Deposit 扫描", () => {
    const highway = createRoom("E20N7", false);
    const nonHighway = createRoom("E3N59", false);
    const deposit = { id: "deposit-dynamic", pos: { x: 20, y: 20, roomName: highway.name } } as unknown as Deposit;
    const ignored = { id: "deposit-non-highway", pos: { x: 20, y: 20, roomName: nonHighway.name } } as unknown as Deposit;
    (highway.find as jest.Mock).mockImplementation((kind: FindConstant) => kind === FIND_DEPOSITS ? [deposit] : []);
    (nonHighway.find as jest.Mock).mockImplementation((kind: FindConstant) => kind === FIND_DEPOSITS ? [ignored] : []);
    Game.rooms = { [highway.name]: highway, [nonHighway.name]: nonHighway };
    runPowerBankObserver();
    expect(recordDepositDiscovery).toHaveBeenCalledTimes(1);
    expect(recordDepositDiscovery).toHaveBeenCalledWith(deposit);
  });

  it("只有原生已验证的距离跨 tick 复用，Game/map 重建不重复查；边界与所有权仍新鲜", () => {
    const observer = addObserver(createRoom("E3N59"));
    const firstDistance = jest.fn(() => 7);
    Game.map.getRoomLinearDistance = firstDistance;
    expect(requestCombatObservation("E10N60")).toBe(true);
    expect(firstDistance).toHaveBeenCalledTimes(1);
    const nextDistance = jest.fn(() => 7);
    (global as typeof global & { Game: Game }).Game = { ...Game, time: Game.time + 1,
      map: { ...Game.map, getRoomLinearDistance: nextDistance } };
    expect(requestCombatObservation("E10N60")).toBe(true);
    expect(nextDistance).not.toHaveBeenCalled();
    Game.time++;
    Game.map.getWorldSize = () => 204;
    expect(requestCombatObservation("E10N60")).toBe(true);
    expect(nextDistance).toHaveBeenCalledTimes(1);
    Game.time++;
    observer.room.controller!.my = false;
    expect(requestCombatObservation("E10N60")).toBe(false);
  });

  it.each([
    ["combat", requestCombatObservation, "E2N55"],
    ["deposit", requestDepositObservation, "E0N59"],
    ["remote", requestRemoteObservation, "E6N57"],
  ] as const)("%s 显式请求为已有视野继续安排下一 tick 观察", (_kind, request, target) => {
    const observer = addObserver(createRoom("E3N59"));
    Game.rooms[target] = createRoom(target, false);
    expect(request(target)).toBe(true);
    expect(observer.observeRoom).not.toHaveBeenCalled();
    runPowerBankObserver();
    expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    expect(observer.observeRoom).toHaveBeenCalledWith(target);
  });

  it("八个 Observer 的 combat 至多三格、remote 至多一格，同时服务 PB/Deposit 并保留巡逻", () => {
    const observers = Array.from({ length: 8 }, (_, index) => addObserver(createRoom(`E${index + 3}N59`)));
    const combat = ["E2N55", "E3N55", "E4N55", "E5N55", "E6N55"];
    const pb = ["E0N59", "E10N60"];
    const deposits = ["E0N58", "E0N56"];
    const remote = ["E6N57", "E6N58"];
    for (const room of combat) expect(requestCombatObservation(room)).toBe(true);
    for (const room of pb) expect(requestPowerBankObservation(room)).toBe(true);
    for (const room of deposits) expect(requestDepositObservation(room)).toBe(true);
    for (const room of remote) expect(requestRemoteObservation(room)).toBe(true);
    runPowerBankObserver();
    const rooms = observers.map((observer) => {
      expect(observer.observeRoom).toHaveBeenCalledTimes(1);
      return (observer.observeRoom as jest.Mock).mock.calls[0][0] as string;
    });
    expect(new Set(rooms).size).toBe(8);
    expect(rooms.filter((room) => combat.includes(room))).toHaveLength(3);
    expect(rooms.filter((room) => remote.includes(room))).toHaveLength(1);
    expect(rooms.some((room) => pb.includes(room))).toBe(true);
    expect(rooms.some((room) => deposits.includes(room))).toBe(true);
    const requested = [...combat, ...pb, ...deposits, ...remote];
    expect(rooms.some((room) => !requested.includes(room) && isPowerBankSearchRoom(room))).toBe(true);
  });

  it.each([5, 8])("%i 个异质覆盖 Observer 保留 Deposit 唯一覆盖者，不被持续 combat 请求占用", (count) => {
    Game.time = 101;
    const observers = Array.from({ length: count }, (_, index) => {
      const observer = addObserver(createRoom(`E${index + 3}N59`));
      Object.assign(observer, { id: `coverage-${index}` });
      return observer;
    });
    const exclusive = observers[0];
    const deposit = "E0N58";
    const combat = ["E2N55", "E3N55", "E4N55", "E5N55", "E6N55"];
    const powerBank = "E10N60";
    const remote = ["E6N57", "E6N58"];
    const requested = [...combat, powerBank, deposit, ...remote];
    (Game.map.getRoomLinearDistance as jest.Mock).mockImplementation((from: string, to: string) =>
      to === deposit && from !== exclusive.room.name ? 11 : 1);

    // 包含独占者轮到普通巡逻的 tick；其余 tick 必须直接服务真实可达请求。
    for (let tick = 0; tick <= count; tick += 1) {
      for (const observer of observers) (observer.observeRoom as jest.Mock).mockClear();
      for (const room of combat) expect(requestCombatObservation(room)).toBe(true);
      expect(requestPowerBankObservation(powerBank)).toBe(true);
      expect(requestDepositObservation(deposit)).toBe(true);
      for (const room of remote) expect(requestRemoteObservation(room)).toBe(true);
      const patrolObserver = observers[Game.time % count];

      runPowerBankObserver();

      const observed = observers.map((observer) => {
        expect(observer.observeRoom).toHaveBeenCalledTimes(1);
        return (observer.observeRoom as jest.Mock).mock.calls[0][0] as string;
      });
      expect(new Set(observed).size).toBe(count);
      expect(observed.filter((room) => combat.includes(room)).length).toBeLessThanOrEqual(3);
      expect(observed.filter((room) => remote.includes(room)).length).toBeLessThanOrEqual(1);
      const patrolled = (patrolObserver.observeRoom as jest.Mock).mock.calls[0][0] as string;
      expect(isPowerBankSearchRoom(patrolled)).toBe(true);
      expect(requested).not.toContain(patrolled);
      if (patrolObserver !== exclusive) {
        expect(exclusive.observeRoom).toHaveBeenCalledWith(deposit);
        expect(observed).toContain(powerBank);
        expect(observed.some((room) => remote.includes(room))).toBe(true);
      }
      // observeRoom OK 是次 tick 观察意图；不能把排队/发布当作当前真实视野。
      expect(Game.rooms[deposit]).toBeUndefined();
      Game.time += 1;
    }
  });

  it("跨四类同房请求只观察一次，并一次清除已完成请求", () => {
    const observers = [addObserver(createRoom("E3N59")), addObserver(createRoom("E4N58")),
      addObserver(createRoom("E5N59")), addObserver(createRoom("E6N59"))];
    const target = "E10N60";
    for (const request of [requestCombatObservation, requestPowerBankObservation, requestDepositObservation, requestRemoteObservation]) {
      expect(request(target)).toBe(true);
    }
    runPowerBankObserver();
    const rooms = observers.flatMap((observer) => (observer.observeRoom as jest.Mock).mock.calls.map(([room]) => room));
    expect(rooms.filter((room) => room === target)).toHaveLength(1);
    expect(new Set(rooms).size).toBe(rooms.length);
    const state = Memory.runtime!.powerBankObserver!;
    for (const field of ["requestedRooms", "combatRequestedRooms", "depositRequestedRooms", "remoteRequestedRooms"] as const) {
      expect(state[field]?.[target]).toBeUndefined();
    }
  });

  it("同 tick 再调度不覆盖已发布意图，角色的新请求留给下一 tick", () => {
    const observers = [addObserver(createRoom("E3N59")), addObserver(createRoom("E4N58"))];
    runPowerBankObserver();
    const observed = [...Memory.runtime!.powerBankObserver!.lastObservedRooms];
    expect(requestCombatObservation("E2N55")).toBe(true);
    runPowerBankObserver();
    for (const observer of observers) expect(observer.observeRoom).toHaveBeenCalledTimes(1);
    expect(Memory.runtime!.powerBankObserver!.lastObservedRooms).toEqual(observed);
    expect(Memory.runtime!.powerBankObserver!.combatRequestedRooms?.E2N55).toBe(100);
    Game.time += 1;
    runPowerBankObserver();
    for (const observer of observers) expect(observer.observeRoom).toHaveBeenCalledTimes(2);
    expect(Memory.runtime!.powerBankObserver!.lastObservedRooms).toContain("E2N55");
  });

  it.each([1, 2])("%i 个 Observer 连续四类请求下公平轮转且保留普通巡逻", (count) => {
    const observers = Array.from({ length: count }, (_, index) => addObserver(createRoom(`E${index + 3}N59`)));
    const targets = ["E2N55", "E0N59", "E0N58", "E6N57"];
    const requests = [requestCombatObservation, requestPowerBankObservation, requestDepositObservation, requestRemoteObservation];
    for (let tick = 0; tick < 5; tick += 1) {
      for (let index = 0; index < requests.length; index += 1) expect(requests[index](targets[index])).toBe(true);
      runPowerBankObserver();
      Game.time += 1;
    }
    const rooms = observers.flatMap((observer) => (observer.observeRoom as jest.Mock).mock.calls.map(([room]) => room as string));
    expect(rooms).toHaveLength(count * 5);
    for (const target of targets) expect(rooms).toContain(target);
    expect(rooms.some((room) => !targets.includes(room) && isPowerBankSearchRoom(room))).toBe(true);
  });

  it("四队列共享 64 请求上限，过期请求清理后恢复容量", () => {
    addObserver(createRoom("E3N59"));
    for (let index = 1; index <= 40; index += 1) expect(requestCombatObservation(`E${index}S1`)).toBe(true);
    for (let index = 41; index <= 50; index += 1) expect(requestRemoteObservation(`E${index}S1`)).toBe(true);
    for (let index = 1; index <= 14; index += 1) expect(requestDepositObservation(`E0S${index}`)).toBe(true);
    expect(requestPowerBankObservation("E0S20")).toBe(false);
    expect(requestCombatObservation("E2S2")).toBe(false);
    expect(requestCombatObservation("E1S1")).toBe(true);
    Game.time += 26;
    expect(requestPowerBankObservation("E0S20")).toBe(true);
    const state = Memory.runtime!.powerBankObserver!;
    const total = [state.requestedRooms, state.combatRequestedRooms, state.depositRequestedRooms, state.remoteRequestedRooms]
      .reduce((sum, table) => sum + Object.keys(table ?? {}).length, 0);
    expect(total).toBe(1);
  });

  it("117 房真实几何目录在连续冷却 tick 不全量读取状态，覆盖仅需一个开放见证", () => {
    const { candidates, observers, status } = create117RoomSearch();
    expect(candidates.every(name => observers.some(observer => nativeCoordinateDistance(observer.room.name, name) <= 10))).toBe(true);
    coolSearchRooms(candidates);
    for (let index = 0; index < 4; index += 1) {
      Game.time = 100 + index;
      runPowerBankObserver();
      // 调度阶段没有 due/请求，不能把旧的每帧 117 次查询挪到其它阶段。
      expect(status).toHaveBeenCalledTimes(index);
      expect(Memory.runtime!.powerBankObserver!.coveredRooms).toEqual(candidates);
      expect(hasPowerBankObserverCoverage()).toBe(true);
      expect(hasPowerBankObserverCoverage()).toBe(true);
      expect(status).toHaveBeenCalledTimes(index + 1);
    }
    for (const observer of observers) expect(observer.observeRoom).not.toHaveBeenCalled();
  });

  it("117 房目录的 closed due 房不发布意图或新建冷却，重开后才观察且保留成功冷却", () => {
    const { candidates, observers, closed, status } = create117RoomSearch();
    coolSearchRooms(candidates);
    const target = candidates[0];
    delete Memory.runtime!.powerBankObserver!.patrolNextScanAt![target];
    closed.add(target);
    runPowerBankObserver();
    expect(status.mock.calls.map(([name]) => name)).toEqual([target]);
    for (const observer of observers) expect(observer.observeRoom).not.toHaveBeenCalled();
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt![target]).toBeUndefined();

    Game.time++;
    closed.delete(target);
    runPowerBankObserver();
    expect(observers.flatMap(observer => (observer.observeRoom as jest.Mock).mock.calls.map(([name]) => name))).toEqual([target]);
    expect(status).toHaveBeenCalledTimes(2);
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt![target]).toBe(601);
    // 成功观察后的固定 500 tick 冷却不因中途关闭、再打开而被取消。
    for (const isClosed of [true, false]) {
      Game.time++;
      if (isClosed) closed.add(target); else closed.delete(target);
      runPowerBankObserver();
      expect(status).toHaveBeenCalledTimes(2);
      expect(observers.flatMap(observer => (observer.observeRoom as jest.Mock).mock.calls)).toHaveLength(1);
      expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt![target]).toBe(601);
    }
  });

  it("优先请求只核验可选房状态，关闭房保留请求且不挤占开放 combat 意图", () => {
    const { candidates, observers, closed, status } = create117RoomSearch();
    coolSearchRooms(candidates);
    const target = candidates[0], combat = "E3N53";
    closed.add(target);
    for (const request of [requestPowerBankObservation, requestDepositObservation, requestRemoteObservation]) expect(request(target)).toBe(true);
    expect(requestCombatObservation(combat)).toBe(true);
    runPowerBankObserver();
    expect(observers.flatMap(observer => (observer.observeRoom as jest.Mock).mock.calls.map(([name]) => name))).toEqual([combat]);
    expect(new Set(status.mock.calls.map(([name]) => name))).toEqual(new Set([target, combat]));
    expect(status).toHaveBeenCalledTimes(2);
    expect(Memory.runtime!.powerBankObserver!.requestedRooms?.[target]).toBe(100);
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt![target]).toBe(600);
    Game.time++;
    closed.delete(target);
    runPowerBankObserver();
    expect(observers.flatMap(observer => (observer.observeRoom as jest.Mock).mock.calls.map(([name]) => name))).toEqual([combat, target]);
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt![target]).toBe(601);
  });

  it("真实独占覆盖的优先分支跳过 closed 请求，继续服务同一 Observer 的开放请求", () => {
    Game.map.getRoomLinearDistance = jest.fn(nativeCoordinateDistance);
    const observers = ["E0S0", "E20S0", "E40S0"].map(name => addObserver(createRoom(name)));
    coolSearchRooms(candidateSearch.getPowerBankSearchCandidates());
    const closed = "E0S1", open = "E1S0";
    const status = jest.fn((name: string) => ({ status: name === closed ? "closed" as const : "normal" as const, timestamp: null }));
    Game.map.getRoomStatus = status;
    expect(nativeCoordinateDistance(observers[0].room.name, open)).toBeLessThanOrEqual(10);
    expect(observers.slice(1).every(observer => nativeCoordinateDistance(observer.room.name, open) > 10)).toBe(true);
    expect(requestDepositObservation(closed)).toBe(true);
    expect(requestDepositObservation(open)).toBe(true);
    runPowerBankObserver();
    expect(observers[0].observeRoom).toHaveBeenCalledWith(open);
    for (const observer of observers.slice(1)) expect(observer.observeRoom).not.toHaveBeenCalled();
    expect(status.mock.calls.map(([name]) => name)).toEqual([closed, open]);
    expect(Memory.runtime!.powerBankObserver!.depositRequestedRooms).toEqual({ [closed]: 100 });
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt![closed]).toBe(600);
  });

  it("没有 Observer 不读状态，全 closed 目录仍无覆盖证明且不发布观察", () => {
    const { candidates, closed, status } = create117RoomSearch(false);
    runPowerBankObserver();
    expect(hasPowerBankObserverCoverage()).toBe(false);
    expect(status).not.toHaveBeenCalled();
    const observers = ["E3N54", "E7N57", "W1N57"].map(name => addObserver(Game.rooms[name]));
    for (const name of candidates) closed.add(name);
    Game.time++;
    runPowerBankObserver();
    expect(hasPowerBankObserverCoverage()).toBe(false);
    expect(status).toHaveBeenCalledTimes(117);
    expect(Memory.runtime!.powerBankObserver!.coveredRooms).toEqual(candidates);
    expect(Memory.runtime!.powerBankObserver!.patrolNextScanAt).toEqual({});
    for (const observer of observers) expect(observer.observeRoom).not.toHaveBeenCalled();
  });

  it("真实距离下只核验盲区与开放见证，下一 tick Observer 停用和 closed 变化立即影响覆盖", () => {
    const { candidates, observers, closed, status } = create117RoomSearch();
    expect(hasPowerBankObserverCoverage()).toBe(true);
    expect(status).toHaveBeenCalledTimes(1);
    const north = observers[0];
    Object.assign(north, { isActive: () => false });
    Game.time++;
    const blind = candidates.filter(name => !observers.slice(1).some(observer => nativeCoordinateDistance(observer.room.name, name) <= 10));
    expect(blind.length).toBeGreaterThan(0);
    for (const name of blind) closed.add(name);
    expect(hasPowerBankObserverCoverage()).toBe(true);
    expect(status).toHaveBeenCalledTimes(blind.length + 2);
    Game.time++;
    closed.delete(blind[0]);
    expect(hasPowerBankObserverCoverage()).toBe(false);
    expect(status).toHaveBeenCalledTimes(blind.length + 3);
    Game.time++;
    Object.assign(north, { isActive: () => true });
    expect(hasPowerBankObserverCoverage()).toBe(true);
    expect(status).toHaveBeenCalledTimes(blind.length + 4);
  });

  it("同 tick 来源 RCL 与所有权变化更新几何盲区，不能沿用已有覆盖证明", () => {
    const { status } = create117RoomSearch();
    const remote = createRoom("E43N45");
    Object.assign(remote.controller!, { level: 5 });
    Game.rooms[remote.name] = remote;
    expect(hasPowerBankObserverCoverage()).toBe(true);
    expect(status).toHaveBeenCalledTimes(1);
    Object.assign(remote.controller!, { level: 6 });
    expect(candidateSearch.getPowerBankSearchCandidates()).toContain("E40N40");
    expect(hasPowerBankObserverCoverage()).toBe(false);
    Object.assign(remote.controller!, { my: false });
    expect(candidateSearch.getPowerBankSearchCandidates()).not.toContain("E40N40");
    expect(hasPowerBankObserverCoverage()).toBe(true);
  });

  it.each([
    [requestCombatObservation, "E2N55"],
    [requestDepositObservation, "E0N59"],
    [requestRemoteObservation, "E6N57"],
  ] as const)("新请求无覆盖或非法房名时返回 false（%s）", (request, target) => {
    expect(request(target)).toBe(false);
    addObserver(createRoom("E3N59"));
    (Game.map.getRoomLinearDistance as jest.Mock).mockReturnValue(11);
    expect(request(target)).toBe(false);
    (Game.map.getRoomLinearDistance as jest.Mock).mockReturnValue(1);
    for (const invalid of ["sim", "E01N57", "E101N57"]) expect(request(invalid)).toBe(false);
    expect(requestDepositObservation("E3N59")).toBe(false);
  });
});
