import {
  assessRemoteThreat,
  buildInvaderCoreBusterBody,
  buildThreatScaledDefenderBody,
} from "@/runtime/remoteDefensePolicy";
import { buildDistanceSizedRemoteCarrierBody, resolveRemoteMiningBody } from "@/runtime/remoteBodyPolicy";
import type { RemoteMiningTask } from "@/runtime/remoteMining";
import { registerRuntimeServices } from "@/runtime/runtimeServices";

function makeRoom(name: string, energyCapacityAvailable: number, level = 8, opts: {
  hostileCreeps?: Creep[];
  hostileStructures?: Structure[];
  sites?: ConstructionSite[];
} = {}): Room {
  return {
    name,
    energyCapacityAvailable,
    controller: { my: true, level } as StructureController,
    find: jest.fn((kind: FindConstant) => {
      if (kind === FIND_HOSTILE_CREEPS) return opts.hostileCreeps ?? [];
      if (kind === FIND_HOSTILE_STRUCTURES) return opts.hostileStructures ?? [];
      if (kind === FIND_CONSTRUCTION_SITES) return opts.sites ?? [];
      return [];
    }),
  } as unknown as Room;
}

function makeInvader(parts: BodyPartConstant[], hits = 1000): Creep {
  const body = parts.map(type => ({ type, hits: 100 }));
  return {
    owner: { username: "Invader" },
    hits,
    hitsMax: body.length * 100,
    body,
    getActiveBodyparts: (part: BodyPartConstant) => parts.filter(p => p === part).length,
  } as unknown as Creep;
}

function bodyCost(body: BodyPartConstant[]): number {
  return body.reduce((sum, part) => sum + BODYPART_COST[part], 0);
}

describe("remoteDefensePolicy & remoteBodyPolicy", () => {
  beforeEach(() => {
    delete (global as unknown as { __runtimeServices?: unknown }).__runtimeServices;
    registerRuntimeServices(undefined);
    Game.time = 1000;
    Game.rooms = {};
    Game.creeps = {};
    Game.spawns = {};
    Memory.cfg = {};
    Memory.data = {};
  });

  it("单个小 Invader 仅出轻量防御体，不浪费 5800e 满编兵", () => {
    const home = makeRoom("E1N57", 12900, 8);
    const smallInvader = makeInvader([TOUGH, TOUGH, ATTACK, ATTACK, ATTACK, MOVE, MOVE, MOVE]);
    const target = makeRoom("E1N58", 0, 0, { hostileCreeps: [smallInvader] });
    Game.rooms = { E1N57: home, E1N58: target };
    const task: RemoteMiningTask = {
      sourceRoom: "E1N57",
      targetRoom: "E1N58",
      status: "defending",
      defenseReason: "npc_invader",
      sourceIds: ["s1", "s2"],
      assignedAt: 1,
      updatedAt: 1,
    };
    Memory.data = { remoteMining: { E1N58: task } };

    const assessment = assessRemoteThreat(target, task);
    expect(assessment.mode).toBe("invader_raid");
    expect(assessment.needsReinforcement).toBe(false);

    const body = resolveRemoteMiningBody(home, "E1N57:remoteMine:E1N58:defender:0", {
      role: "remoteDefender",
      args: ["E1N58"],
      roomName: "E1N57",
    });
    expect(body).not.toBeNull();
    expect(body!.filter(p => p === RANGED_ATTACK)).toHaveLength(4);
    expect(body!.filter(p => p === HEAL)).toHaveLength(2);
    expect(body!.filter(p => p === MOVE)).toHaveLength(6);
    expect(body![body!.length - 1]).toBe(HEAL);
    expect(bodyCost(body!)).toBe(1400);
  });

  it("强力双奶 Invader 小队触发 needsReinforcement 并拉满火力", () => {
    const home = makeRoom("E1N57", 12900, 8);
    const healer1 = makeInvader([...Array(6).fill(HEAL), ...Array(6).fill(MOVE)], 1200);
    const healer2 = makeInvader([...Array(6).fill(HEAL), ...Array(6).fill(MOVE)], 1200);
    const ranged = makeInvader([...Array(8).fill(RANGED_ATTACK), ...Array(8).fill(MOVE)], 1600);
    const target = makeRoom("E1N58", 0, 0, { hostileCreeps: [healer1, healer2, ranged] });
    Game.rooms = { E1N57: home, E1N58: target };
    const task: RemoteMiningTask = {
      sourceRoom: "E1N57",
      targetRoom: "E1N58",
      status: "defending",
      defenseReason: "npc_invader",
      sourceIds: ["s1", "s2"],
      assignedAt: 1,
      updatedAt: 1,
    };

    const assessment = assessRemoteThreat(target, task);
    expect(assessment.mode).toBe("invader_raid");
    expect(assessment.hasStrongHealer).toBe(true);
    expect(assessment.needsReinforcement).toBe(true);

    const body = buildThreatScaledDefenderBody(12900, assessment);
    expect(body).toHaveLength(50);
    expect(bodyCost(body)).toBeLessThanOrEqual(12900);
  });

  it("仅存在 L0 Invader Core 时生成廉价近战拆迁体，RCL4 也能出 10A10M", () => {
    const core = { structureType: STRUCTURE_INVADER_CORE, level: 0 } as StructureInvaderCore;
    const target = makeRoom("E1N58", 0, 0, { hostileStructures: [core] });
    const homeRcl4 = makeRoom("E1N57", 1300, 4);
    Game.rooms = { E1N57: homeRcl4, E1N58: target };
    const task: RemoteMiningTask = {
      sourceRoom: "E1N57",
      targetRoom: "E1N58",
      status: "defending",
      defenseReason: "npc_invader_core",
      sourceIds: ["s1", "s2"],
      assignedAt: 1,
      updatedAt: 1,
    };
    Memory.data = { remoteMining: { E1N58: task } };

    const assessment = assessRemoteThreat(target, task);
    expect(assessment.mode).toBe("core_only");

    const rcl4Body = resolveRemoteMiningBody(homeRcl4, "E1N57:remoteMine:E1N58:defender:0", {
      role: "remoteDefender",
      args: ["E1N58"],
      roomName: "E1N57",
    })!;
    expect(rcl4Body.filter(p => p === ATTACK)).toHaveLength(10);
    expect(rcl4Body.filter(p => p === MOVE)).toHaveLength(10);
    expect(bodyCost(rcl4Body)).toBe(1300);

    const rcl8Body = buildInvaderCoreBusterBody(12900);
    expect(rcl8Body.filter(p => p === ATTACK)).toHaveLength(16);
    expect(rcl8Body.filter(p => p === MOVE)).toHaveLength(16);
    expect(bodyCost(rcl8Body)).toBe(2080);
  });

  it("按运距缩放 carrier、矿工带 1 CARRY、纯维护 worker 切轻量体、reserver 升至 6C6M", () => {
    const home = makeRoom("E1N57", 12900, 8);
    const targetNoSites = makeRoom("E1N58", 0, 0, { sites: [] });
    Game.rooms = { E1N57: home, E1N58: targetNoSites };
    Memory.data = {
      remoteMining: {
        E1N58: {
          sourceRoom: "E1N57",
          targetRoom: "E1N58",
          status: "active",
          sourceIds: ["near", "far"],
          sourceDistances: { near: 35, far: 80 },
          assignedAt: 1,
          updatedAt: 1,
        },
      },
    };

    const harvester = resolveRemoteMiningBody(home, "E1N57:remoteMine:E1N58:harvester:near", {
      role: "colonizerHarvester",
      args: ["E1N58", "near"],
      roomName: "E1N57",
    })!;
    expect(harvester.filter(p => p === WORK)).toHaveLength(6);
    expect(harvester.filter(p => p === CARRY)).toHaveLength(1);
    expect(harvester.filter(p => p === MOVE)).toHaveLength(3);

    const nearCarrier = resolveRemoteMiningBody(home, "E1N57:remoteMine:E1N58:carrier:0", {
      role: "remoteMiningCarrier",
      args: ["E1N58", "near"],
      roomName: "E1N57",
    })!;
    expect(nearCarrier.filter(p => p === CARRY)).toHaveLength(18);
    expect(nearCarrier.filter(p => p === MOVE)).toHaveLength(9);
    expect(bodyCost(nearCarrier)).toBe(1350);

    const farCarrier = buildDistanceSizedRemoteCarrierBody(12900, 80, 10)!;
    expect(farCarrier.filter(p => p === CARRY)).toHaveLength(33);
    expect(farCarrier.filter(p => p === MOVE)).toHaveLength(17);

    const maintWorker = resolveRemoteMiningBody(home, "E1N57:remoteMine:E1N58:worker:0", {
      role: "remoteWorker",
      args: ["E1N58"],
      roomName: "E1N57",
    })!;
    expect(maintWorker.filter(p => p === WORK)).toHaveLength(3);
    expect(maintWorker.filter(p => p === CARRY)).toHaveLength(6);
    expect(maintWorker.filter(p => p === MOVE)).toHaveLength(5);
    expect(bodyCost(maintWorker)).toBe(850);

    const targetWithSites = makeRoom("E1N58", 0, 0, {
      sites: [{ my: true, structureType: STRUCTURE_CONTAINER } as ConstructionSite],
    });
    Game.rooms.E1N58 = targetWithSites;
    expect(resolveRemoteMiningBody(home, "E1N57:remoteMine:E1N58:worker:0", {
      role: "remoteWorker",
      args: ["E1N58"],
      roomName: "E1N57",
    })).toBeNull();

    const reserver = resolveRemoteMiningBody(home, "E1N57:remoteMine:E1N58:reserver:0", {
      role: "remoteMiningReserver",
      args: ["E1N58"],
      roomName: "E1N57",
    })!;
    expect(reserver.filter(p => p === CLAIM)).toHaveLength(6);
    expect(reserver.filter(p => p === MOVE)).toHaveLength(6);
  });
});
