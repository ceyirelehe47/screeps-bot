jest.mock("@/runtime/resourceControlReadModel", () => ({
  collectResourceControlSnapshots: jest.fn(),
}));
jest.mock("@/runtime/resourceControlRoomConfig", () => ({
  resolveRoomConfig: jest.fn(),
}));

import {
  clearCarrierTaskBoardForTest,
  replaceCarrierTasksForProducerRoom,
} from "@/runtime/carrierTaskBoard";
import {
  clearCreepAssignmentStateForTest,
  ensureCreepAssignmentState,
} from "@/runtime/creepAssignmentState";
import {
  createCarrierDispatchRef,
  encodeCarrierDispatchStepKey,
} from "@/runtime/dispatchOwnership/ref";
import {
  collectLiveMarketSaleProtectionLedger,
} from "@/runtime/marketSaleProtectionAdapter";
import { getMarketProtectionEntryKey } from "@/runtime/marketSaleProtection";
import {
  resolveMarketSaleAutomationConfig,
  type MarketSaleAutomationConfig,
} from "@/runtime/marketSaleConfig";
import { resolveRoomConfig } from "@/runtime/resourceControlRoomConfig";
import {
  beginHubProtectionAttempt,
  buildCommittedHubProtectionSnapshot,
  publishCommittedHubProtectionSnapshot,
  type HubRuntimeProtectionExtension,
} from "@/runtime/hubProtectionSnapshot";

const ROOM = "W1N1";
const TICK = 1_000;
const mockedResolveRoomConfig = resolveRoomConfig as jest.MockedFunction<
  typeof resolveRoomConfig
>;

function createStore(
  resources: Partial<Record<ResourceConstant, number>>,
): StoreDefinition {
  return {
    ...resources,
    getUsedCapacity(resource?: ResourceConstant) {
      if (resource) return resources[resource] || 0;
      return Object.values(resources).reduce(
        (sum, amount) => sum + (amount || 0),
        0,
      );
    },
    getFreeCapacity() {
      return 300_000;
    },
    getCapacity() {
      return 300_000;
    },
  } as unknown as StoreDefinition;
}

function createRoom(
  name: string,
  storageResources: Partial<Record<ResourceConstant, number>>,
  terminalResources: Partial<Record<ResourceConstant, number>>,
  withFactory = false,
): Room {
  const factory = withFactory
    ? ({
        id: `${name}-factory`,
        structureType: STRUCTURE_FACTORY,
        level: 0,
        cooldown: 0,
        store: createStore({}),
      } as unknown as StructureFactory)
    : undefined;
  return {
    name,
    controller: { my: true, level: 8 } as StructureController,
    storage: {
      id: `${name}-storage`,
      structureType: STRUCTURE_STORAGE,
      store: createStore(storageResources),
    } as unknown as StructureStorage,
    terminal: {
      id: `${name}-terminal`,
      structureType: STRUCTURE_TERMINAL,
      cooldown: 0,
      store: createStore(terminalResources),
    } as unknown as StructureTerminal,
    find(type: FindConstant) {
      if (type === FIND_MY_STRUCTURES) {
        return factory ? [factory] : [];
      }
      return [];
    },
  } as unknown as Room;
}

function config(
  forecast: Partial<Record<ResourceConstant, number>>,
): MarketSaleAutomationConfig {
  const resolved = resolveMarketSaleAutomationConfig({
    mode: "shadow",
    configRevision: "test-r1",
    sellResources: [RESOURCE_KEANIUM],
    hardFloor: { [RESOURCE_KEANIUM]: 1 },
    forecastBuffer: {
      [RESOURCE_KEANIUM]: 100,
      ...forecast,
    },
    minDealAmount: 100,
    makerBatchAmount: 100,
    creditReserve: 0,
  });
  resolved.forecastBuffer = { ...forecast };
  return resolved;
}

function mockFloors(
  floorsByRoom: Record<string, Partial<Record<ResourceConstant, number>>>,
): void {
  mockedResolveRoomConfig.mockImplementation((roomName: string) =>
    ({
      mineralFloor: floorsByRoom[roomName] ?? {},
      mineralExportStart: { ...(floorsByRoom[roomName] ?? {}) },
    }) as ReturnType<typeof resolveRoomConfig>,
  );
}

function catalystConfig(): MarketSaleAutomationConfig {
  const resolved = config({ X: 1_000 });
  resolved.sellResources = [RESOURCE_CATALYST];
  return resolved;
}

function commitCurrentHubProtection(
  planMode: "distributed" | "fallback" | "blocked" = "distributed",
): void {
  const cfg = Memory.cfg?.hub;
  const runtime = Memory.runtime?.hub;
  if (!cfg || !runtime) throw new Error("Hub test fixture is incomplete");
  const extended = runtime as typeof runtime & HubRuntimeProtectionExtension;
  const attempt = beginHubProtectionAttempt(extended, cfg, Game.time);
  const snapshot = buildCommittedHubProtectionSnapshot({
    revision: attempt.attemptRevision,
    configIncarnation: attempt.configIncarnation,
    tick: Game.time,
    expiresAt: Game.time + Math.max(1, cfg.planInterval || 50),
    config: cfg,
    runtime,
    synthesisRooms: Memory.cfg?.synthesisControl?.rooms ?? {},
    transferTasks: Memory.data?.resourceControl?.tasks ?? {},
    planMode,
  });
  publishCommittedHubProtectionSnapshot(extended, attempt, snapshot);
}

beforeEach(() => {
  clearCarrierTaskBoardForTest();
  clearCreepAssignmentStateForTest();
  mockedResolveRoomConfig.mockReset();
  Game.time = TICK;
  Game.rooms = {};
  Game.creeps = {};
  (Game as unknown as { market: Partial<Market> }).market = {
    orders: {},
  };
  Memory.cfg = {
    resourceControl: {
      capacityBalancing: {
        automaticTaskNoProgressTtl: 5_000,
      },
    },
  };
  Memory.runtime = {
    resourceControl: {
      updatedAt: TICK,
      rooms: {},
      lastActions: [],
      lastMarketActions: [],
    },
  };
  Memory.data = {
    resourceControl: {
      tasks: {},
    },
  };
});

describe("collectLiveMarketSaleProtectionLedger", () => {

  it("持续围城为五种强化预留原矿，终止后释放", () => {
    Game.rooms[ROOM] = createRoom(ROOM, { X: 30_000 }, { X: 1_000 });
    mockFloors({ [ROOM]: { X: 0 } });
    Memory.data!.war = { W2N2: {
      targetRoom: "W2N2", sourceRoom: ROOM, status: "staging", reason: "manual", squad: "siege",
      oneShot: false, attempts: 1, createdAt: 1, updatedAt: 1,
    } };
    const demand = () => collectLiveMarketSaleProtectionLedger(catalystConfig(), undefined, {
      candidates: [{ roomName: ROOM, resource: RESOURCE_CATALYST }],
    }).entries[getMarketProtectionEntryKey(ROOM, RESOURCE_CATALYST)].boostWar;
    expect(demand()).toBe(15_000);
    Memory.data!.war.W2N2.status = "done";
    expect(demand()).toBe(0);
  });

  it("PB 未准入发现目录不阻塞原矿出售，已分配 Boost 仍完整保护", () => {
    Game.rooms[ROOM] = createRoom(ROOM, { X: 30_000 }, { X: 1_000 });
    mockFloors({ [ROOM]: { X: 0 } });
    Memory.data!.powerBankHarvest = {
      discovery: { id: "discovery", status: "discovered", sourceRoom: "", targetRoom: "W0N1" } as PowerBankHarvestTask,
    };
    Memory.runtime!.powerBankBoost = {
      existing: { taskId: "existing", sourceRoomName: ROOM,
        labs: { tough: { labId: "boost-lab", compound: RESOURCE_CATALYZED_GHODIUM_ALKALIDE } } },
    };
    const ledger = collectLiveMarketSaleProtectionLedger(catalystConfig(), undefined, {
      candidates: [{ roomName: ROOM, resource: RESOURCE_CATALYST }],
    });
    const entry = ledger.entries[getMarketProtectionEntryKey(ROOM, RESOURCE_CATALYST)];
    expect(entry.issues).toEqual([]);
    expect(entry.boostWar).toBe(3_000);
  });

  it("PB 准入后的来源和 tier 立即进入原矿保护", () => {
    Game.rooms[ROOM] = createRoom(ROOM, { X: 30_000 }, { X: 1_000 });
    mockFloors({ [ROOM]: { X: 0 } });
    Memory.data!.powerBankHarvest = {
      admitted: { id: "admitted", status: "preparing_boosts", sourceRoom: ROOM, targetRoom: "W0N1", tier: 8 } as PowerBankHarvestTask,
    };
    const ledger = collectLiveMarketSaleProtectionLedger(catalystConfig(), undefined, {
      candidates: [{ roomName: ROOM, resource: RESOURCE_CATALYST }],
    });
    const entry = ledger.entries[getMarketProtectionEntryKey(ROOM, RESOURCE_CATALYST)];
    expect(entry.issues).toEqual([]);
    expect(entry.boostWar).toBe(6_000);
  });

  it.each([
    { status: "preparing_boosts", sourceRoom: "", targetRoom: "W0N1" },
    { status: "discovered", sourceRoom: ROOM, targetRoom: "W0N1" },
    { status: "discovered", sourceRoom: "", targetRoom: "invalid" },
    { status: "discovered", sourceRoom: "", targetRoom: "W0N1", tier: 8 },
  ])("PB 半填或损坏任务仍阻止出售：%p", partial => {
    Game.rooms[ROOM] = createRoom(ROOM, { X: 30_000 }, { X: 1_000 });
    mockFloors({ [ROOM]: { X: 0 } });
    Memory.data!.powerBankHarvest = { invalid: { id: "invalid", ...partial } as PowerBankHarvestTask };
    const ledger = collectLiveMarketSaleProtectionLedger(catalystConfig(), undefined, {
      candidates: [{ roomName: ROOM, resource: RESOURCE_CATALYST }],
    });
    expect(ledger.entries[getMarketProtectionEntryKey(ROOM, RESOURCE_CATALYST)].issues)
      .toContainEqual(expect.objectContaining({ code: "protection_stale", sourceKind: "boost" }));
  });

  it("OH 专用五万与 T3 周转生产目标分别进入 committed 保护", () => {
    Game.rooms[ROOM] = createRoom(ROOM, { OH: 70000, XGHO2: 30000 }, {}, true);
    mockFloors({ [ROOM]: {} });
    Memory.cfg!.hub = { enabled: true, hubRoomName: ROOM, hubReservePerCompound: 20000,
      hubOnlyReservePerCompound: 50000, targetCompounds: [RESOURCE_HYDROXIDE, RESOURCE_CATALYZED_GHODIUM_ALKALIDE] };
    Memory.runtime!.hub = { updatedAt: TICK, distributedSynthesis: { dispatchAssignments: [], routeDecisions: [], allocationLedger: {} } };
    commitCurrentHubProtection("fallback");
    const ledger = collectLiveMarketSaleProtectionLedger(config({}), undefined, {
      candidates: [{ roomName: ROOM, resource: RESOURCE_HYDROXIDE }, { roomName: ROOM, resource: RESOURCE_CATALYZED_GHODIUM_ALKALIDE }],
    });
    expect(ledger.entries[getMarketProtectionEntryKey(ROOM, RESOURCE_HYDROXIDE)].sourceContributions)
      .toContainEqual(expect.objectContaining({ stableKey: `hub:target:${ROOM}:OH`, amount: 50000, bucket: "absoluteTarget" }));
    expect(ledger.entries[getMarketProtectionEntryKey(ROOM, RESOURCE_CATALYZED_GHODIUM_ALKALIDE)].sourceContributions)
      .toContainEqual(expect.objectContaining({ stableKey: `hub:target:${ROOM}:XGHO2`, amount: 20000, bucket: "absoluteTarget" }));
  });

  it.each([
    ["H", "reductant", 100],
    ["purifier", "X", 500],
    ["battery", "energy", 600],
    ["energy", "battery", 50],
  ] as const)("HUB 的 %s 单批保护不递归进入压缩/解压循环", (product, component, amount) => {
    Game.rooms[ROOM] = createRoom(ROOM, { [component]: 300000 }, { [component]: 1000 }, true);
    mockedResolveRoomConfig.mockReturnValue({ energyFloor: 0, energyTarget: 0, energyExportStart: 0,
      terminalEnergyReserve: 0, transferBatchSize: 100, mineralFloor: { [component]: 0 }, mineralExportStart: {} });
    Memory.cfg!.factoryControl = { enabled: true, rooms: { [ROOM]: {
      enabled: true, managedBy: "hubFactoryPlanner", targets: [{ resource: product, targetAmount: 500000 }],
    } } };
    Memory.runtime!.factoryControl = { updatedAt: TICK, rooms: { [ROOM]: { stage: "loading", activeTarget: product, lastTransitionAt: TICK } } };
    const ledger = collectLiveMarketSaleProtectionLedger(config({ [component]: 0 }), undefined, {
      candidates: [{ roomName: ROOM, resource: component }],
    });
    const entry = ledger.entries[getMarketProtectionEntryKey(ROOM, component)];
    expect(entry.issues.some(issue => issue.sourceKind === "factoryComponents")).toBe(false);
    expect(entry.consumptiveDemand).toBe(amount);
  });

  it("keeps accepted cargo bound to its full producer ref after board deletion", () => {
    const displacedRoom = "W9N9";
    Game.rooms[ROOM] = createRoom(
      ROOM,
      { [RESOURCE_KEANIUM]: 5_000 },
      { [RESOURCE_KEANIUM]: 5_000 },
    );
    mockFloors({ [ROOM]: { [RESOURCE_KEANIUM]: 0 } });

    const taskId = "shared:task->id";
    const stepId = "shared:step\\\"id";
    const producerA = "producer:a->legacy";
    const producerB = "producer->b:replacement";
    const refA = createCarrierDispatchRef(producerA, ROOM, taskId);
    const refB = createCarrierDispatchRef(producerB, ROOM, taskId);
    expect(refA).toBeDefined();
    expect(refB).toBeDefined();
    if (!refA || !refB) return;

    const draft = (amount: number) => ({
      id: taskId,
      type: "factory_supply" as const,
      priority: 100,
      steps: [{
        id: stepId,
        resource: RESOURCE_KEANIUM,
        fromKind: "terminal" as const,
        toKind: "factory" as const,
        fromId: `${ROOM}:terminal`,
        toId: `${ROOM}:factory`,
        amount,
      }],
    });

    replaceCarrierTasksForProducerRoom(producerA, ROOM, [draft(300)]);
    const carrier = {
      name: "carrier-with-accepted-cargo",
      room: createRoom(displacedRoom, {}, {}),
      store: createStore({ [RESOURCE_KEANIUM]: 300 }),
    } as unknown as Creep;
    Game.creeps[carrier.name] = carrier;
    Object.assign(ensureCreepAssignmentState(carrier.name), {
      // The actor may already be sticky-bound elsewhere; accepted provenance
      // remains independently authoritative until the carried cargo lands.
      synthesisCarrierTaskId: "current-b-task",
      synthesisCarrierPendingTaskRef: refA,
      synthesisCarrierPendingStepId: stepId,
      synthesisCarrierPendingResource: RESOURCE_KEANIUM,
    });

    replaceCarrierTasksForProducerRoom(producerA, ROOM, []);
    replaceCarrierTasksForProducerRoom(producerB, ROOM, [draft(500)]);

    const ledger = collectLiveMarketSaleProtectionLedger(
      config({ [RESOURCE_KEANIUM]: 0 }),
      undefined,
      {
        candidates: [{ roomName: ROOM, resource: RESOURCE_KEANIUM }],
      },
    );
    const entry = ledger.entries[
      getMarketProtectionEntryKey(ROOM, RESOURCE_KEANIUM)
    ];
    const carrierContributions = entry.sourceContributions.filter(
      (contribution) => contribution.bucket === "carrierOrInFlight",
    );

    expect(carrierContributions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        stableKey: encodeCarrierDispatchStepKey(refA, stepId),
        amount: 300,
      }),
      expect.objectContaining({
        stableKey: encodeCarrierDispatchStepKey(refB, stepId),
        amount: 500,
      }),
    ]));
    expect(carrierContributions).toHaveLength(2);
    expect(entry.carrierOrInFlight).toBe(800);
  });

  it("deduplicates matching Synthesis and Hub dispatch plans while keeping different products separate", () => {
    const secondRoom = "W2N2";
    Game.rooms[ROOM] = createRoom(ROOM, {}, {});
    Game.rooms[secondRoom] = createRoom(
      secondRoom,
      { [RESOURCE_KEANIUM]: 5_000 },
      { [RESOURCE_KEANIUM]: 5_000 },
    );
    mockFloors({
      [ROOM]: {},
      [secondRoom]: { [RESOURCE_KEANIUM]: 0 },
    });
    Memory.cfg!.synthesisControl = {
      enabled: true,
      rooms: {
        [secondRoom]: {
          enabled: true,
        },
      },
    };
    Memory.runtime!.synthesisControl = {
      updatedAt: TICK,
      generatedTaskCount: 0,
      failedTaskCount: 0,
      successfulRunCount: 0,
      lastActions: [],
      bindings: {},
      rooms: {
        [secondRoom]: {
          stage: "synthesizing",
          activeProduct: RESOURCE_KEANIUM_HYDRIDE,
          reagentA: RESOURCE_KEANIUM,
          reagentB: RESOURCE_HYDROGEN,
          targetAmount: 400,
          batchSize: 400,
          reagentLabIds: [],
          productLabIds: [],
          successfulRuns: 0,
          pendingTasks: 0,
          lastTransitionAt: TICK,
        },
      },
    };
    Memory.cfg!.hub = {
      enabled: true,
      hubRoomName: ROOM,
      planInterval: 200,
      targetCompounds: [],
    };
    Memory.runtime!.hub = {
      updatedAt: TICK,
      needsPlan: false,
      distributedSynthesis: {
        allocationLedger: {
          K: {
            resource: RESOURCE_KEANIUM,
            totalAmount: 5_000,
            roomCommitments: { [secondRoom]: 5_000 },
          },
        },
        dispatchAssignments: [
          {
            roomName: secondRoom,
            product: RESOURCE_KEANIUM_HYDRIDE,
            targetAmount: 400,
            isHubRoom: false,
          },
          {
            roomName: secondRoom,
            product: RESOURCE_KEANIUM_OXIDE,
            targetAmount: 300,
            isHubRoom: false,
          },
        ],
      },
    };
    commitCurrentHubProtection();

    const ledger = collectLiveMarketSaleProtectionLedger(
      config({ [RESOURCE_KEANIUM]: 100 }),
      undefined,
      {
        candidates: [
          { roomName: secondRoom, resource: RESOURCE_KEANIUM },
        ],
      },
    );
    const keanium =
      ledger.entries[getMarketProtectionEntryKey(secondRoom, RESOURCE_KEANIUM)];
    const productionContributions = keanium.sourceContributions.filter(
      (contribution) => contribution.bucket === "consumptiveDemand",
    );

    expect(keanium.blocked).toBe(false);
    expect(keanium.productionDemand).toBe(700);
    expect(productionContributions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stableKey: `synthesis:plan:${secondRoom}:${RESOURCE_KEANIUM_HYDRIDE}:reagent:${RESOURCE_KEANIUM}`,
          amount: 400,
          sourceKinds: ["synthesisActive", "hub"],
        }),
        expect.objectContaining({
          stableKey: `synthesis:plan:${secondRoom}:${RESOURCE_KEANIUM_OXIDE}:reagent:${RESOURCE_KEANIUM}`,
          amount: 300,
          sourceKinds: ["hub"],
        }),
      ]),
    );
    expect(productionContributions).toHaveLength(2);
  });
});
