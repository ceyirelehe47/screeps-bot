jest.mock("@/runtime/warControl", () => ({
  getWarStatus: jest.fn(),
  releaseWarTaskOwner: jest.fn(),
  startWarPatrol: jest.fn(),
  startWarRoom: jest.fn(),
  stopWarRoom: jest.fn(),
}));

import { startWarCommand, stopColonization } from "@/runtime/console/operationsCommands";
import { releaseWarTaskOwner, startWarRoom } from "@/runtime/warControl";

it("控制台区分默认单次、自动持续和手动围城，不改变显式双人任务", () => {
  jest.mocked(startWarRoom).mockReturnValue("ok");
  for (const [squad, oneShot, expected] of [
    [undefined, true, "t3Duo"], [undefined, false, undefined], ["siege", false, "siege"], ["t3Duo", false, "t3Duo"],
  ] as const) {
    startWarCommand("E3N57", "E1N57", squad, undefined, oneShot);
    expect(startWarRoom).toHaveBeenLastCalledWith("E3N57", "E1N57", expect.objectContaining({ squad: expected, oneShot }));
  }
});

describe("operations War owner cleanup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Memory.data = {
      war: {
        W2N2: {
          targetRoom: "W2N2",
          sourceRoom: "W1N1",
          status: "clearing",
          reason: "npc_reservation",
          attempts: 1,
          createdAt: Game.time,
          updatedAt: Game.time,
        },
      },
    } as Memory["data"];
    (releaseWarTaskOwner as jest.Mock).mockReturnValue({
      ok: true,
      targetRoom: "W2N2",
      removedTask: true,
      removedConfigs: 2,
      removedQueuedTasks: 3,
      cancelledSpawns: 1,
      suicidedCreeps: 2,
      releasedBoosts: false,
    });
  });

  it("delegates War cleanup to the exact owner gateway and preserves aggregate counts", () => {
    const result = stopColonization("W2N2");

    expect(releaseWarTaskOwner).toHaveBeenCalledWith("W2N2", { suicide: true });
    expect(result).toEqual({
      ok: true,
      scope: "room",
      targetRoom: "W2N2",
      stoppedColonizationRooms: [],
      stoppedCrossShardTasks: [],
      stoppedWarRooms: ["W2N2"],
      removedConfigs: 2,
      removedQueuedTasks: 3,
      cancelledSpawns: 1,
      suicidedCreeps: 2,
    });
  });
});
