jest.mock("@/roles/shared", () => ({
  getCurrentScoutRoute: jest.fn(() => undefined),
  moveToTargetRoom: jest.fn(() => OK),
}));

import { scoutRole } from "@/roles/scout";
import { moveOffExit } from "@/movement/traffic";
jest.mock("@/movement/traffic", () => ({ ...jest.requireActual("@/movement/traffic"), moveOffExit: jest.fn() }));

const {
  getCurrentScoutRoute,
  moveToTargetRoom,
} = jest.requireMock("@/roles/shared") as {
  getCurrentScoutRoute: jest.Mock;
  moveToTargetRoom: jest.Mock;
};

class MockRoomPosition {
  constructor(
    public x: number,
    public y: number,
    public roomName: string,
  ) {}
}

describe("scoutRole", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Memory.data = {};
    getCurrentScoutRoute.mockReturnValue(undefined);
    Object.assign(global, {
      RoomPosition: MockRoomPosition,
    });
  });

  it("废弃外矿立即退役本任务的侦察兵，途中和边界都不再尝试跨房", () => {
    const sourceRoom = "E3N54", targetRoom = "E4N54";
    Memory.data = { remoteMining: { [targetRoom]: { sourceRoom, targetRoom, status: "abandoned",
      sourceIds: [], assignedAt: 1, updatedAt: 2, abandonedReason: "not_dual_source" } } };
    const scout = { name: "scout-1", room: { name: sourceRoom }, pos: new MockRoomPosition(49, 26, sourceRoom),
      memory: { configName: "E3N54:remoteMine:E4N54:scout" }, suicide: jest.fn(() => OK) } as unknown as Creep;
    scoutRole(targetRoom).source?.(scout);
    expect(scout.suicide).toHaveBeenCalledTimes(1);
    expect(scout.memory.configName).toBeUndefined();
    expect(moveToTargetRoom).not.toHaveBeenCalled();
    const other = { ...scout, memory: { configName: "different-scout" }, suicide: jest.fn() } as unknown as Creep;
    scoutRole(targetRoom).source?.(other);
    expect(other.suicide).not.toHaveBeenCalled();
    expect(moveToTargetRoom).toHaveBeenCalledTimes(1);
  });

  it("抵达目标房边缘后主动内移，暂停外矿的视野仍保留", () => {
    const targetRoom = "W2N57";
    Memory.data = { remoteMining: { [targetRoom]: { sourceRoom: "W1N57", targetRoom, status: "suspended",
      sourceIds: [], assignedAt: 1, updatedAt: 2 } } };
    const scout = { room: { name: targetRoom }, pos: new MockRoomPosition(0, 26, targetRoom),
      memory: {}, suicide: jest.fn() } as unknown as Creep;
    scoutRole(targetRoom).source?.(scout);
    expect(moveOffExit).toHaveBeenCalledWith(scout);
    scout.pos = new MockRoomPosition(1, 26, targetRoom) as RoomPosition;
    scoutRole(targetRoom).source?.(scout);
    expect(moveOffExit).toHaveBeenCalledTimes(1);
    expect(moveToTargetRoom).not.toHaveBeenCalled();
    expect(scout.suicide).not.toHaveBeenCalled();
  });

  it("keeps using fixed room routing when a scout route is available", () => {
    const creep = {
      room: { name: "W1N1" },
      memory: {},
      pos: {},
      suicide: jest.fn(),
    } as unknown as Creep;
    getCurrentScoutRoute.mockReturnValue("W1N1|W1N2");

    scoutRole("W1N2").source?.(creep);

    expect(moveToTargetRoom).toHaveBeenCalledWith(creep, "W1N2", "W1N1|W1N2", {
      plainCost: 2,
      swampCost: 10,
      reusePath: 5,
      profile: "travel",
    });
  });

  describe("suspended remote mining keep-alive", () => {

    it("stays alive to preserve vision during Invader Core clearance", () => {
      const creep = {
        room: { name: "W2N57" },
        memory: {},
        pos: { x: 25, y: 25, roomName: "W2N57" },
        suicide: jest.fn(),
      } as unknown as Creep;

      Memory.data = {
        remoteMining: {
          "W2N57": {
            sourceRoom: "W1N57",
            targetRoom: "W2N57",
            status: "defending",
            sourceIds: ["source-0", "source-1"],
            assignedAt: 50,
            updatedAt: 100,
            defenseReason: "npc_invader_core",
          } satisfies import("@/runtime/remoteMining").RemoteMiningTask,
        },
      };

      scoutRole("W2N57").source?.(creep);

      expect(creep.suicide).not.toHaveBeenCalled();
      expect(moveToTargetRoom).not.toHaveBeenCalled();
    });
  });
});
