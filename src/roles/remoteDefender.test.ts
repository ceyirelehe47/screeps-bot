jest.mock("@/roles/shared", () => ({
  moveToTarget: jest.fn(() => OK),
  moveToTargetRoom: jest.fn(() => OK),
}));

jest.mock("@/runtime/cpuPhaseProfiler", () => ({
  measureCreepDecision: (fn: () => any) => fn(),
  measureCreepIntent: (fn: () => any) => fn(),
}));

import { remoteDefenderRole } from "@/roles/remoteDefender";
import { clearCreepMovementStateForTest } from "@/movement/creepState";
import { moveToTarget, moveToTargetRoom } from "@/roles/shared";
import { createMockPowerBankCreep, MockPos } from "@mock/powerBank";
import type { RemoteMiningTask, RemoteDefenseReason } from "@/runtime/remoteMining";

const SOURCE_ROOM = "W1N1";
const TARGET_ROOM = "W2N1";
const CONFIG_NAME = `${SOURCE_ROOM}:remoteMine:${TARGET_ROOM}:defender:0`;

function makeCreep(overrides: {
  x?: number;
  y?: number;
  roomName?: string;
  hits?: number;
  hitsMax?: number;
  body?: Array<{ type: BodyPartConstant; hits: number }>;
  memory?: Record<string, unknown>;
} = {}) {
  const body = overrides.body ?? [
    ...Array.from({ length: 5 }, () => ({ type: RANGED_ATTACK as BodyPartConstant, hits: 100 })),
    ...Array.from({ length: 3 }, () => ({ type: HEAL as BodyPartConstant, hits: 100 })),
    ...Array.from({ length: 8 }, () => ({ type: MOVE as BodyPartConstant, hits: 100 })),
  ];
  const hitsMax = overrides.hitsMax ?? body.reduce((s, p) => s + p.hits, 0);
  return createMockPowerBankCreep("remoteDefender", {
    x: overrides.x ?? 25,
    y: overrides.y ?? 25,
    roomName: overrides.roomName ?? TARGET_ROOM,
    hits: overrides.hits ?? hitsMax,
    hitsMax,
    body,
    memory: {
      role: "remoteDefender",
      configName: CONFIG_NAME,
      ...overrides.memory,
    },
  });
}

function makeHostile(overrides: {
  id?: string;
  name?: string;
  x?: number;
  y?: number;
  username?: string;
  body?: Array<{ type: BodyPartConstant; hits: number }>;
} = {}) {
  const x = overrides.x ?? 25;
  const y = overrides.y ?? 25;
  const body = overrides.body ?? [
    { type: ATTACK as BodyPartConstant, hits: 100 },
    { type: MOVE as BodyPartConstant, hits: 100 },
  ];
  return {
    id: (overrides.id ?? overrides.name ?? "hostile-0") as Id<Creep>,
    name: overrides.name ?? "hostile-0",
    pos: new MockPos(x, y, TARGET_ROOM) as unknown as RoomPosition,
    room: { name: TARGET_ROOM } as Room,
    body,
    hits: body.reduce((s, p) => s + p.hits, 0),
    hitsMax: body.reduce((s, p) => s + p.hits, 0),
    owner: { username: overrides.username ?? "Invader" },
    my: false,
    getActiveBodyparts: jest.fn((part: BodyPartConstant) => body.filter((p) => p.type === part && p.hits > 0).length),
  } as unknown as Creep;
}


function makeHostileStructure(overrides: {
  id?: string;
  type?: StructureConstant;
  x?: number;
  y?: number;
  username?: string;
  level?: number;
} = {}): Structure {
  const structureType = overrides.type ?? STRUCTURE_INVADER_CORE;
  return {
    id: (overrides.id ?? `structure-${structureType}`) as Id<Structure>,
    structureType,
    pos: new MockPos(overrides.x ?? 27, overrides.y ?? 25, TARGET_ROOM) as unknown as RoomPosition,
    room: { name: TARGET_ROOM } as Room,
    owner: { username: overrides.username ?? (structureType === STRUCTURE_INVADER_CORE ? "Invader" : "Player1") },
    hits: 100_000,
    hitsMax: 100_000,
    level: overrides.level ?? 0,
  } as unknown as Structure;
}

function setupTask(defenseReason?: RemoteDefenseReason): RemoteMiningTask {
  return {
    sourceRoom: SOURCE_ROOM,
    targetRoom: TARGET_ROOM,
    status: defenseReason ? "defending" : "active",
    sourceIds: ["source-0", "source-1"],
    assignedAt: 100,
    updatedAt: 100,
    defenseReason,
  };
}

function setupMemory(task?: RemoteMiningTask) {
  if (!Memory.data) (Memory as any).data = {};
  if (!Memory.data.remoteMining) Memory.data.remoteMining = {};
  if (task) {
    Memory.data.remoteMining[TARGET_ROOM] = task;
  }
}

describe("remoteDefenderRole", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearCreepMovementStateForTest();
    Game.time = 100;
    Memory.cfg = {};
    (Memory as any).data = {};
    (global as any).RoomPosition = MockPos;
    setupMemory(setupTask("npc_invader"));
  });

  describe("combat actions", () => {
    it.each([RANGED_ATTACK, WORK, HEAL])("三格射击同时跟进，连续追击 %s 不漏掉隔帧攻击", part => {
      setupMemory(setupTask());
      Memory.cfg = { remoteMining: { guardedRooms: { [TARGET_ROOM]: { sourceRoom:SOURCE_ROOM,enemyUsername:"TooAngel" } } } };
      const guard = makeCreep({x:31,y:34});
      const foe = makeHostile({username:"TooAngel",x:31,y:31,body:[{type:part,hits:100},{type:MOVE,hits:100}]});
      guard.room.find = jest.fn((kind:number) => kind === FIND_HOSTILE_CREEPS ? [foe] : []) as unknown as Room["find"];
      const role = remoteDefenderRole(TARGET_ROOM);
      for (let i=0;i<5;i++) {
        role.target(guard);
        expect(guard.rangedAttack).toHaveBeenCalledTimes(i+1);
        expect(moveToTarget).toHaveBeenCalledTimes(i+1);
        expect(moveToTarget).toHaveBeenLastCalledWith(guard,foe,2,expect.objectContaining({maxRooms:1,avoidExitTiles:true}));
        // 双方同速向东北移动。每帧都用更新后的目标坐标重新做决策。
        guard.pos = new MockPos(32+i,33-i,TARGET_ROOM) as unknown as RoomPosition;
        foe.pos = new MockPos(32+i,30-i,TARGET_ROOM) as unknown as RoomPosition;
        Game.time++;
      }
      expect(guard.rangedMassAttack).not.toHaveBeenCalled();
    });

    it("两格内维持射击，疲劳时不寻路，低血时优先撤回", () => {
      const guard = makeCreep(), foe = makeHostile({x:27,body:[{type:RANGED_ATTACK,hits:100}]});
      guard.room.find = jest.fn((kind:number)=>kind===FIND_HOSTILE_CREEPS?[foe]:[]) as unknown as Room["find"];
      const role = remoteDefenderRole(TARGET_ROOM);
      role.target(guard);
      Game.time++; foe.pos = new MockPos(28,25,TARGET_ROOM) as unknown as RoomPosition;
      guard.fatigue = 2; role.target(guard);
      expect(guard.rangedAttack).toHaveBeenCalledTimes(2);
      expect(moveToTarget).not.toHaveBeenCalled();
      Game.time++; guard.fatigue = 0; guard.hits = 400; role.target(guard);
      expect(guard.heal).toHaveBeenCalledWith(guard);
      expect(moveToTargetRoom).toHaveBeenCalledWith(guard,SOURCE_ROOM,undefined,expect.anything());
      expect(moveToTarget).not.toHaveBeenCalled();
    });

    it("近战敌人保持三格时不贴近，确认远离后可边打边追，换人或缺帧不沿用方向", () => {
      const guard = makeCreep();
      let foe = makeHostile({x:28});
      Object.assign(foe,{fatigue:0});
      guard.room.find = jest.fn((kind:number)=>kind===FIND_HOSTILE_CREEPS?[foe]:[]) as unknown as Room["find"];
      const role = remoteDefenderRole(TARGET_ROOM);
      role.target(guard); Game.time++; role.target(guard);
      expect(moveToTarget).not.toHaveBeenCalled();
      Game.time++;
      guard.pos = new MockPos(26,25,TARGET_ROOM) as unknown as RoomPosition;
      foe.pos = new MockPos(29,25,TARGET_ROOM) as unknown as RoomPosition;
      role.target(guard);
      expect(moveToTarget).toHaveBeenCalledWith(guard,foe,2,expect.anything());
      Game.time++;
      guard.pos = new MockPos(27,25,TARGET_ROOM) as unknown as RoomPosition;
      foe = Object.assign(makeHostile({x:30,id:"other"}),{fatigue:0});
      role.target(guard);
      Game.time+=2;
      guard.pos = new MockPos(28,25,TARGET_ROOM) as unknown as RoomPosition;
      foe.pos = new MockPos(31,25,TARGET_ROOM) as unknown as RoomPosition;
      role.target(guard);
      expect(moveToTarget).toHaveBeenCalledTimes(1);
      expect(guard.rangedAttack).toHaveBeenCalledTimes(5);
    });
    it("采矿恢复后继续前往同一外矿并在两矿之间待命，停止指令后按原逻辑回家", () => {
      const task = setupTask();
      task.containerPositions = { a:{x:31,y:24,roomName:TARGET_ROOM}, b:{x:45,y:44,roomName:TARGET_ROOM} };
      setupMemory(task);
      Memory.cfg = { remoteMining: { guardedRooms: { [TARGET_ROOM]: { sourceRoom: SOURCE_ROOM, enemyUsername: "TooAngel" } } } };
      const role = remoteDefenderRole(TARGET_ROOM);
      const next = makeCreep({ roomName: SOURCE_ROOM });
      role.target(next);
      expect(moveToTargetRoom).toHaveBeenCalledWith(next, TARGET_ROOM, undefined, expect.anything());
      const guard = makeCreep({ hits: 1500, hitsMax: 1600 });
      guard.room.find = jest.fn(() => []) as unknown as Room["find"];
      role.target(guard);
      expect(guard.heal).toHaveBeenCalledWith(guard);
      expect(moveToTarget).toHaveBeenCalledWith(guard, expect.objectContaining({ x:38, y:34 }), 3, expect.objectContaining({ maxRooms:1 }));
      delete Memory.cfg.remoteMining!.guardedRooms;
      role.target(guard);
      expect(moveToTargetRoom).toHaveBeenLastCalledWith(guard, SOURCE_ROOM, undefined, expect.anything());
    });
    it("点名防守只处理指定玩家和 Invader，混有第三方时不群攻", () => {
      setupMemory(setupTask());
      Memory.cfg = { remoteMining: { guardedRooms: { [TARGET_ROOM]: { sourceRoom: SOURCE_ROOM, enemyUsername: "TooAngel" } } } };
      const guard = makeCreep();
      const foe = makeHostile({ username:"TooAngel", x:27 });
      const third = makeHostile({ username:"other", x:26 });
      const invader = makeHostile({ username:"Invader", x:28 });
      const hostiles = [third,foe,invader,makeHostile({ username:"TooAngel", x:28 })];
      guard.room.find = jest.fn((kind: number) => kind === FIND_HOSTILE_CREEPS ? hostiles : []) as unknown as Room["find"];
      remoteDefenderRole(TARGET_ROOM).target(guard);
      expect(guard.rangedAttack).toHaveBeenCalledWith(foe);
      expect(guard.rangedMassAttack).not.toHaveBeenCalled();
    });

    it("uses rangedAttack on single target when fewer than 3 hostiles in range", () => {
      const hostile = makeHostile({
        id: "h0", username: "Invader", x: 26, y: 25,
      });

      const creep = makeCreep();
      (creep.room as any).find = jest.fn((type: number) => {
        if (type === FIND_HOSTILE_CREEPS) return [hostile];
        return [];
      });

      const role = remoteDefenderRole(TARGET_ROOM);
      role.target(creep);

      expect(creep.rangedAttack).toHaveBeenCalledWith(hostile);
      expect(creep.rangedMassAttack).not.toHaveBeenCalled();
    });

    it("uses single-target ranged attack on the Invader Core and ignores player structures", () => {
      setupMemory(setupTask("npc_invader_core"));
      const core = makeHostileStructure({ id: "core-0", x: 27, y: 25 }) as StructureInvaderCore;
      const playerTower = makeHostileStructure({
        id: "player-tower", type: STRUCTURE_TOWER, x: 26, y: 25, username: "Player1",
      });
      const structures = [playerTower, core];
      const creep = makeCreep();
      (creep.room as any).find = jest.fn((type: number, opts?: { filter?: (target: any) => boolean }) => {
        if (type === FIND_HOSTILE_CREEPS) return [];
        if (type === FIND_HOSTILE_STRUCTURES) {
          return opts?.filter ? structures.filter(opts.filter) : structures;
        }
        return [];
      });

      remoteDefenderRole(TARGET_ROOM).target(creep);

      expect(creep.rangedAttack).toHaveBeenCalledWith(core);
      expect(moveToTarget).not.toHaveBeenCalled();
      expect(creep.rangedAttack).not.toHaveBeenCalledWith(playerTower);
      expect(creep.rangedMassAttack).not.toHaveBeenCalled();
    });

    it("近战拆迁体贴近 L0 Invader Core 使用 attack 单点拆除，不误伤玩家建筑", () => {
      setupMemory(setupTask("npc_invader_core"));
      const core = makeHostileStructure({ id: "core-0", x: 26, y: 25 }) as StructureInvaderCore;
      const creep = makeCreep({
        body: [
          ...Array.from({ length: 10 }, () => ({ type: ATTACK as BodyPartConstant, hits: 100 })),
          ...Array.from({ length: 10 }, () => ({ type: MOVE as BodyPartConstant, hits: 100 })),
        ],
      });
      creep.attack = jest.fn(() => OK);
      (creep.room as any).find = jest.fn((type: number, opts?: { filter?: (target: any) => boolean }) => {
        if (type === FIND_HOSTILE_STRUCTURES) {
          const all = [core];
          return opts?.filter ? all.filter(opts.filter) : all;
        }
        return [];
      });

      remoteDefenderRole(TARGET_ROOM).target(creep);
      expect(creep.attack).toHaveBeenCalledWith(core);
      expect(creep.rangedMassAttack).not.toHaveBeenCalled();
    });

    it("母房疗伤未满 90% 时原地自疗不重进战场，避免跨房边界乒乓", () => {
      const creep = makeCreep({ roomName: SOURCE_ROOM, hits: 800, hitsMax: 1600 });
      const role = remoteDefenderRole(TARGET_ROOM);
      role.target(creep);
      expect(creep.heal).toHaveBeenCalledWith(creep);
      expect(moveToTargetRoom).not.toHaveBeenCalled();

      creep.hits = 1500;
      role.target(creep);
      expect(moveToTargetRoom).toHaveBeenCalledWith(creep, TARGET_ROOM, undefined, expect.anything());
    });

    it("集火敌方治疗兵时同时风筝贴身近战敌人，且避开墙体格", () => {
      const creep = makeCreep({ x: 25, y: 25 });
      const healer = makeHostile({
        id: "healer-0", x: 27, y: 25,
        body: [{ type: HEAL, hits: 100 }, { type: MOVE, hits: 100 }],
      });
      const melee = makeHostile({
        id: "melee-0", x: 26, y: 25,
        body: [{ type: ATTACK, hits: 100 }, { type: MOVE, hits: 100 }],
      });
      (creep.room as any).find = jest.fn((type: number) => type === FIND_HOSTILE_CREEPS ? [healer, melee] : []);
      // 把正西 (24,25) 设为墙，逼迫风筝改走非墙格
      (creep.room as any).getTerrain = jest.fn(() => ({
        get: (x: number, y: number) => (x === 24 && y === 25 ? TERRAIN_MASK_WALL : 0),
      }));

      remoteDefenderRole(TARGET_ROOM).target(creep);
      expect(creep.rangedAttack).toHaveBeenCalledWith(healer);
      expect(creep.move).toHaveBeenCalled();
      expect((creep.move as jest.Mock).mock.calls[0][0]).not.toBe(LEFT);
    });
  });
});
