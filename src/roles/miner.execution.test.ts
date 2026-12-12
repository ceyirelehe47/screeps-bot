import { minerRole } from "./miner";
import { resetCreepExecutionForTest, runCreepStep } from "@/runtime/creepExecution";
import { createMockPowerBankCreep, createMockStore, MockPos } from "@mock/powerBank";
import { shouldPauseEnergyExtraction } from "@/runtime/energyInflowGuard";
import { getSourceAdjacentLink } from "@/runtime/sourceLink";
import { clearPickupReservationStoreForTest, getPickupReservationClaimAmount, reservePickupTarget } from "@/runtime/energyPickupReservation";
jest.mock("@/runtime/sourceWorkPosition", () => ({ getPlannedSourceContainerPos: () => null }));
jest.mock("@/runtime/sourceLink", () => ({ getSourceAdjacentLink: jest.fn(() => null) }));
jest.mock("@/runtime/energyInflowGuard", () => ({ shouldPauseEnergyExtraction: jest.fn(() => false) }));
jest.mock("@/runtime/cpuPhaseProfiler", () => ({ measureCreepIntent: (fn: () => unknown) => fn() }));
jest.mock("@/roles/shared", () => ({ moveToTarget: jest.fn() }));

beforeEach(() => {
  clearPickupReservationStoreForTest();
  jest.mocked(shouldPauseEnergyExtraction).mockReturnValue(false);
  jest.mocked(getSourceAdjacentLink).mockReturnValue(null);
});

function depletedSource() {
  Game.time++;
  resetCreepExecutionForTest();
  const creep = createMockPowerBankCreep("miner", { name: "mine", x: 36, y: 6, roomName: "E4N57", carryCapacity: 400 });
  creep.store = createMockStore({ energy: 100 }, 400) as Creep["store"];
  creep.harvest = jest.fn(() => OK);
  const source = { id: "source", energy: 0, pos: new MockPos(37, 7, "E4N57") } as unknown as Source;
  source.pos.findInRange = jest.fn(() => []) as RoomPosition["findInRange"];
  const pile = { id: "overflow", resourceType: RESOURCE_ENERGY, amount: 500, pos: creep.pos } as Resource;
  creep.pos.lookFor = jest.fn(() => [pile]) as unknown as RoomPosition["lookFor"];
  const link = { id: "sender", pos: new MockPos(36, 7, "E4N57"), store: createMockStore({ energy: 400 }, 800) } as unknown as StructureLink;
  Game.getObjectById = jest.fn(() => source) as unknown as typeof Game.getObjectById;
  Game.creeps = { [creep.name]: creep };
  jest.mocked(getSourceAdjacentLink).mockReturnValue(link);
  return { creep, source, pile, link, role: minerRole("source") };
}

it("矿枯竭时原地收回溢出，实际满载后解除预约并送入相邻 Link", () => {
  const { creep, pile, link, role } = depletedSource();
  expect(runCreepStep(creep, role, "source").kind).toBe("continue");
  expect(creep.harvest).not.toHaveBeenCalled();
  expect(creep.pickup).toHaveBeenCalledWith(pile);
  expect(getPickupReservationClaimAmount(creep)).toBe(300);
  expect(creep.transfer).not.toHaveBeenCalled();
  Game.time++;
  creep.store = createMockStore({ energy: 400 }, 400) as Creep["store"];
  expect(runCreepStep(creep, role, "source").kind).toBe("transition");
  expect(getPickupReservationClaimAmount(creep)).toBe(0);
  expect(runCreepStep(creep, role, "target").kind).toBe("transition");
  expect(creep.transfer).toHaveBeenCalledWith(link, RESOURCE_ENERGY);
});

it.each(["满链", "远链", "无链", "已预约", "非能量", "小堆", "暂停"])("矿工不会在%s时误取脚下资源", reason => {
  const { creep, pile, link, role } = depletedSource();
  if (reason === "满链") Object.assign(link, { store: createMockStore({ energy: 401 }, 800) });
  if (reason === "远链") Object.assign(link, { pos: new MockPos(37, 8, "E4N57") });
  if (reason === "无链") jest.mocked(getSourceAdjacentLink).mockReturnValue(null);
  if (reason === "已预约") {
    const carrier = createMockPowerBankCreep("carrier", { name: "carrier", roomName: "E4N57", carryCapacity: 400 });
    Game.creeps[carrier.name] = carrier;
    expect(reservePickupTarget(carrier, pile, 400)).toBe(true);
  }
  if (reason === "非能量") Object.assign(pile, { resourceType: RESOURCE_POWER });
  if (reason === "小堆") Object.assign(pile, { amount: 299 });
  if (reason === "暂停") jest.mocked(shouldPauseEnergyExtraction).mockReturnValue(true);
  runCreepStep(creep, role, "source");
  expect(creep.pickup).not.toHaveBeenCalled();
  expect(creep.harvest).not.toHaveBeenCalled();
  expect(getPickupReservationClaimAmount(creep)).toBe(0);
});

it("拾取失败当场释放，矿点恢复后照常采集", () => {
  const { creep, source, role } = depletedSource();
  jest.mocked(creep.pickup).mockReturnValue(ERR_INVALID_TARGET);
  runCreepStep(creep, role, "source");
  expect(creep.pickup).toHaveBeenCalledTimes(1);
  expect(getPickupReservationClaimAmount(creep)).toBe(0);
  Game.time++;
  Object.assign(source, { energy: 3000 });
  runCreepStep(creep, role, "source");
  expect(creep.harvest).toHaveBeenCalledWith(source);
});

it("reuses an actual miner harvest while rechecking the stop policy and next-tick cargo capacity", () => {
  resetCreepExecutionForTest(); Game.time++;
  const findInRange = jest.fn(() => []);
  const source = { id: "source", energy: 1000, pos: { x: 10, y: 10, roomName: "W1N1", findInRange } } as unknown as Source;
  Game.getObjectById = jest.fn(() => source) as typeof Game.getObjectById;
  const creep = createMockPowerBankCreep("miner", { x: 10, y: 11, roomName: "W1N1", body: [{ type: WORK, hits: 100 }, { type: CARRY, hits: 100 }, { type: MOVE, hits: 100 }] });
  creep.harvest = jest.fn(() => OK);
  creep.store = createMockStore({}) as Creep["store"];
  const role = minerRole("source");
  runCreepStep(creep, role, "source");
  expect(creep.harvest).toHaveBeenCalledTimes(1); expect(findInRange).toHaveBeenCalledTimes(1);
  Game.time++; creep.pos = new MockPos(10, 11, "W1N1") as unknown as RoomPosition;
  runCreepStep(creep, role, "source");
  expect(creep.harvest).toHaveBeenCalledTimes(2); expect(findInRange).toHaveBeenCalledTimes(1);
  (shouldPauseEnergyExtraction as jest.Mock).mockReturnValue(true);
  Game.time++; runCreepStep(creep, role, "source");
  expect(creep.harvest).toHaveBeenCalledTimes(2);
  expect(findInRange).toHaveBeenCalledTimes(2);
});

it.each([true, false])("源矿 link 消失且矿工满载时先卸货再采集（有容器=%s）", hasContainer => {
  Game.time++;
  const creep = createMockPowerBankCreep("miner", { x: 10, y: 11, roomName: "W1N1" });
  const source = { id: "source", pos: new MockPos(10, 10, "W1N1") } as unknown as Source;
  source.pos.findInRange = jest.fn(() => []) as RoomPosition["findInRange"];
  const container = { structureType: STRUCTURE_CONTAINER, store: createMockStore({}) } as StructureContainer;
  creep.pos.findInRange = jest.fn(() => hasContainer ? [container] : []) as RoomPosition["findInRange"];
  creep.store = createMockStore({ [RESOURCE_ENERGY]: 50 }, 50) as Creep["store"];
  creep.harvest = jest.fn(() => OK); creep.transfer = jest.fn(() => OK); creep.drop = jest.fn(() => OK);
  Game.getObjectById = jest.fn(() => source) as typeof Game.getObjectById;
  jest.mocked(shouldPauseEnergyExtraction).mockReturnValue(true);
  const role = minerRole("source");
  expect(role.source!(creep)).toBe(true);
  expect(creep.harvest).not.toHaveBeenCalled();
  expect(role.target(creep)).toBe(true);
  if (hasContainer) expect(creep.transfer).toHaveBeenCalledWith(container, RESOURCE_ENERGY);
  else expect(creep.drop).toHaveBeenCalledWith(RESOURCE_ENERGY);
});
