jest.mock("@/roles/shared", () => ({ clearMovementState: jest.fn(), moveToTarget: jest.fn(() => OK), moveToTargetRoom: jest.fn(() => OK) }));
jest.mock("@/runtime/powerBankObserver", () => ({ requestCombatObservation: jest.fn(() => true) }));
jest.mock("@/runtime/cpuPhaseProfiler", () => ({
  ...jest.requireActual("@/runtime/cpuPhaseProfiler"), measureCreepIntent: (fn: () => unknown) => fn(), measureCreepDecision: (fn: () => unknown) => fn() }));
jest.mock("@/movement/traffic", () => ({ ...jest.requireActual("@/movement/traffic"), moveOffExit: jest.fn(() => OK) }));

import { towerDrainSustain } from "@/roles/towerDrainSustain";
import { activeDrainTactic, rememberDrainWall, constrainTowerDrainBreachPath, runTowerDrainPair, towerDrainPairRange, towerDrainMovementPolicy, type TowerDrainPairState } from "@/roles/towerDrainPair";
import { setupPathFinderGlobal } from "@mock/movement";
import { meleeAttackerRole } from "@/roles/meleeAttacker";
import * as meleeModule from "@/roles/meleeAttacker";
import { healerRole } from "@/roles/healer";
import { createMockPowerBankCreep, createMockStore, MockPos } from "@mock/powerBank";
import { clearWarGeometryForTest } from "@/roles/warGeometry";
import { issueMove } from "@/movement/traffic";

const TARGET = "E3N57";
const RETREAT = "E2N57";
const RED_CONFIG = "E1N57:war:E3N57:g1:meleeAttacker:0";
const GREEN_CONFIG = "E1N57:war:E3N57:g1:healer:0";
const { moveToTarget, moveToTargetRoom } = jest.requireMock("@/roles/shared") as { moveToTarget: jest.Mock; moveToTargetRoom: jest.Mock };
const { requestCombatObservation } = jest.requireMock("@/runtime/powerBankObserver") as { requestCombatObservation: jest.Mock };
const { moveOffExit } = jest.requireMock("@/movement/traffic") as { moveOffExit: jest.Mock };

function room(name: string, structures: Structure[] = [], hostiles: Creep[] = []): Room {
  return {
    name,
    controller: { my: false, owner: { username: "npc" } },
    find: jest.fn((type: FindConstant, opts?: { filter?: (value: Structure) => boolean }) => {
      const values = type === FIND_STRUCTURES || type === FIND_HOSTILE_STRUCTURES ? structures : type === FIND_HOSTILE_CREEPS ? hostiles : [];
      return opts?.filter ? values.filter(opts.filter) : values;
    }),
  } as unknown as Room;
}

function tower(name: string, energy = 1000, x = 20, y = 25): StructureTower {
  return { id: name, structureType: STRUCTURE_TOWER, pos: new MockPos(x, y, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: energy }) } as unknown as StructureTower;
}

function carrier(x = 25, y = 25, energy = 0): Creep {
  return { body: [{ type: CARRY, hits: 100 }, { type: MOVE, hits: 100 }], pos: new MockPos(x, y, TARGET),
    store: createMockStore({ [RESOURCE_ENERGY]: energy }) } as unknown as Creep;
}

function state(phase: TowerDrainPairState["phase"] = "draining"): TowerDrainPairState {
  return { targetRoom: TARGET, retreatRoom: RETREAT, exitDirection: LEFT, attackerEntry: { x: 0, y: 25 }, healerEntry: { x: 0, y: 26 }, phase };
}

function pair(outside = false, structures: Structure[] = [tower("tower")], hostiles: Creep[] = []): { attacker: Creep; healer: Creep; target: Room } {
  const target = room(TARGET, structures, hostiles);
  const safe = room(RETREAT);
  Game.rooms = { [TARGET]: target, [RETREAT]: safe };
  const parts = (type: BodyPartConstant, count: number): Array<{ type: BodyPartConstant; hits: number }> => Array.from({ length: count }, () => ({ type, hits: 100 }));
  const attacker = createMockPowerBankCreep("meleeAttacker", { name: "red", roomName: outside ? RETREAT : TARGET, x: outside ? 48 : 0, y: 25, body: [...parts(ATTACK, 25), ...parts(MOVE, 25)], memory: { configName: RED_CONFIG, _warPartnerConfigName: GREEN_CONFIG, _warTowerDrain: state(outside ? "approach" : "draining") } });
  const healer = createMockPowerBankCreep("healer", { name: "green", roomName: outside ? RETREAT : TARGET, x: outside ? 48 : 0, y: 26, body: [...parts(HEAL, 20), ...parts(MOVE, 25), ...parts(HEAL, 5)], memory: { configName: GREEN_CONFIG, _warPartnerConfigName: RED_CONFIG, _warTowerDrain: state(outside ? "approach" : "draining") } });
  attacker.room = outside ? safe : target;
  healer.room = outside ? safe : target;
  Game.creeps = { red: attacker, green: healer };
  return { attacker, healer, target };
}

function t3Pair(outside = false, structures: Structure[] = [tower("tower")], hostiles: Creep[] = []) {
  const result = pair(outside, structures, hostiles);
  const parts = (type: BodyPartConstant, count: number, boost: ResourceConstant): BodyPartDefinition[] =>
    Array.from({ length: count }, () => ({ type, hits: 100, boost } as BodyPartDefinition));
  result.attacker.body.splice(0, result.attacker.body.length,
    ...parts(TOUGH, 10, RESOURCE_CATALYZED_GHODIUM_ALKALIDE), ...parts(ATTACK, 30, RESOURCE_CATALYZED_UTRIUM_ACID), ...parts(MOVE, 10, RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE));
  result.healer.body.splice(0, result.healer.body.length,
    ...parts(TOUGH, 10, RESOURCE_CATALYZED_GHODIUM_ALKALIDE), ...parts(HEAL, 20, RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE), ...parts(MOVE, 8, RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE));
  result.attacker.hits = result.attacker.hitsMax = 5000;
  result.healer.hits = result.healer.hitsMax = 3800;
  return result;
}

/** 仅模拟越界整步丢弃→边缘迁房及帧末坐标反馈；不包含完整碰撞或疲劳生成。
 * 官方规则：https://github.com/screeps/engine/blob/a90d26fc9eb943147799e65d0bf9d4d0d79a2722/src/processor/intents/creeps/move.js#L24-L40
 */
function deferredBorderFrame(actors: Creep[]): () => void {
  const pending = new Map<Creep, DirectionConstant>();
  const offsets: Record<number, [number, number]> = { 1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1] };
  for (const actor of actors) {
    actor.move = jest.fn((direction: DirectionConstant) => { pending.set(actor, direction); return OK; }) as unknown as Creep["move"];
    actor.cancelOrder = jest.fn((method: string) => { if (method === "move") pending.delete(actor); return OK; }) as Creep["cancelOrder"];
  }
  moveToTarget.mockImplementation((actor: Creep, target: RoomPosition | { pos: RoomPosition }) => {
    const destination = "pos" in target ? target.pos : target;
    const direction = actor.pos.getDirectionTo(destination);
    return direction ? issueMove(actor, direction) : OK;
  });
  return () => {
    const positions = actors.map((actor) => {
      const direction = pending.get(actor);
      const [dx, dy] = direction && actor.fatigue === 0 && actor.getActiveBodyparts(MOVE) > 0 ? offsets[direction] : [0, 0];
      const rawX = actor.pos.x + dx, rawY = actor.pos.y + dy;
      const outside = rawX < 0 || rawX > 49 || rawY < 0 || rawY > 49;
      let x = outside ? actor.pos.x : rawX;
      const y = outside ? actor.pos.y : rawY;
      let roomName = actor.room.name;
      if (x === 49 && roomName === RETREAT) { roomName = TARGET; x = 0; }
      else if (x === 0 && roomName === TARGET) { roomName = RETREAT; x = 49; }
      return { actor, x, y, roomName };
    });
    for (const { actor, x, y, roomName } of positions) {
      actor.pos = new MockPos(x, y, roomName) as unknown as RoomPosition;
      actor.room = Game.rooms[roomName];
    }
    pending.clear();
    Game.time++;
  };
}

describe("towerDrainDuo 公共战术门", () => {
  beforeEach(() => {
    setupPathFinderGlobal();
    clearWarGeometryForTest();
    jest.clearAllMocks();
    moveToTarget.mockImplementation(() => OK);
    Object.assign(global, { RoomPosition: MockPos });
    Game.map = { describeExits: jest.fn((name: string) => name === TARGET ? { [LEFT]: RETREAT } : name === RETREAT ? { [RIGHT]: TARGET } : {}), getRoomTerrain: jest.fn(() => ({ get: jest.fn(() => 0) })) } as unknown as GameMap;
  });

  it.each([false,true])("南侧边线横向连通时优先能斜穿单格缺口的入口，已锁厚墙=%s", locked => {
    // W2N58：旧入口 34/35 能沿 48 行绕到目标。只有 45/44 能避开第一排横移，
    // 由红先从 45,48 斜穿 46,47，绿随后进入原格。
    const walls = Array.from({length:48},(_,i)=>i+1).filter(x=>x!==46).map(x=>({
      id:"wall-"+x,structureType:STRUCTURE_WALL,hits:800000,pos:new MockPos(x,47,TARGET),
    } as unknown as StructureWall));
    const {attacker,healer} = t3Pair(!locked,[...walls,tower("core",500,34,35)]);
    const south = "E3N56";
    Game.rooms[south] = room(south);
    Game.map.describeExits = (n:string) => n === TARGET ? { [BOTTOM]:south } : { [TOP]:TARGET };
    Game.map.getRoomTerrain = (n:string) => ({ get:(x:number,y:number) =>
      y === (n===TARGET?49:0) && (x<33 || x>45) ? TERRAIN_MASK_WALL : 0 } as ReturnType<GameMap["getRoomTerrain"]>);
    const stage = () => {
      attacker.room = healer.room = Game.rooms[south];
      attacker.pos = new MockPos(34,1,south) as unknown as RoomPosition;
      healer.pos = new MockPos(35,1,south) as unknown as RoomPosition;
    };
    const s = attacker.memory._warTowerDrain!;
    Object.assign(s, { strictT3:true, exitDirection:BOTTOM, retreatRoom:south, phase:locked?"breaching":"approach" });
    if (locked) {
      attacker.pos = new MockPos(33,48,TARGET) as unknown as RoomPosition;
      healer.pos = new MockPos(34,48,TARGET) as unknown as RoomPosition;
      Object.assign(s, {attackerEntry:{x:34,y:49},healerEntry:{x:35,y:49}});
      const wall = walls.find(o=>o.pos.x===32)!;
      attacker.memory._warBreachTargetId = wall.id;
      rememberDrainWall(attacker,wall);
      expect(runTowerDrainPair(attacker,TARGET,GREEN_CONFIG,true)).toBe(true);
      expect(s.reselectRequested).toBe(true);
      expect(s.wallGap).toBeUndefined();
      expect(attacker.memory._warBreachTargetId).toBeUndefined();
      expect(attacker.attack).not.toHaveBeenCalled();
      Game.time++;
    } else {
      delete s.attackerEntry; delete s.healerEntry;
    }
    stage();
    runTowerDrainPair(attacker,TARGET,GREEN_CONFIG,true);
    expect(s.attackerEntry).toEqual({x:45,y:49});
    expect(s.healerEntry).toEqual({x:44,y:49});
  });

  it.each([true,false])("斜穿墙角时锁定同格新墙，踩过工地后两人确认进房才转常规 T3，治疗先行=%s", greenFirst => {
    const stone = (x:number,y:number,hits:number,id:string) => ({
      id, structureType: STRUCTURE_WALL, pos: new MockPos(x,y,TARGET), hits,
    }) as unknown as StructureWall;
    const wall = stone(2,2,1,"old");
    const structures: Structure[] = [wall,stone(2,3,2000000,"side"),stone(3,2,2000000,"top"),tower("far",1000,28,20)];
    const { attacker, healer, target } = t3Pair(false,structures);
    const north = "E3N58";
    Game.rooms[north] = room(north);
    Game.map.describeExits = (name: string) => name === TARGET ? { [TOP]: north } : { [BOTTOM]: TARGET };
    const site = { structureType:STRUCTURE_WALL, pos:wall.pos, progress:0, progressTotal:1 };
    const find = target.find;
    target.find = ((type: FindConstant) => type === FIND_HOSTILE_CONSTRUCTION_SITES && !structures.includes(wall)
      ? [site] : find(type)) as Room["find"];
    attacker.pos = new MockPos(3,1,TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(4,1,TARGET) as unknown as RoomPosition;
    Object.assign(attacker.memory._warTowerDrain!, {strictT3:true, phase:"breaching", exitDirection:TOP, retreatRoom:north,
      attackerEntry:{x:3,y:0}, healerEntry:{x:4,y:0}});
    const advance = deferredBorderFrame([attacker,healer]);
    const frame = () => {
      for (const c of greenFirst ? [healer,attacker] : [attacker,healer]) {
        expect(runTowerDrainPair(c,TARGET,c === healer ? RED_CONFIG : GREEN_CONFIG,true)).toBe(true);
      }
      advance();
    };
    rememberDrainWall(attacker,wall);
    structures[0] = stone(2,2,1,"rebuilt");
    frame();
    expect(attacker.attack).toHaveBeenCalledWith(structures[0]);
    expect(attacker.pos.x).toBe(3);
    structures.shift();
    frame();
    expect([attacker.pos.x,attacker.pos.y,healer.pos.x,healer.pos.y]).toEqual([2,2,3,1]);
    expect(activeDrainTactic(attacker,"t3TowerDrainDuo")).toBe("t3TowerDrainDuo");
    frame();
    expect([attacker.pos.x,attacker.pos.y,healer.pos.x,healer.pos.y]).toEqual([3,3,2,2]);
    expect(activeDrainTactic(healer,"t3TowerDrainDuo")).toBeUndefined();
    expect(activeDrainTactic(attacker,"t3TowerDrainDuo")).toBeUndefined();
    attacker.hits = 3000;
    expect(activeDrainTactic(healer,"t3TowerDrainDuo")).toBe("t3TowerDrainDuo");
  });

  it.each([true, false])("搭档仍在生成时保持 partner_missing 等待/撤回，当前为攻击兵=%s", red => {
    const { attacker, healer } = pair(true, []);
    const actor = red ? attacker : healer;
    const partner = red ? healer : attacker; partner.spawning = true;
    runTowerDrainPair(actor, TARGET, red ? GREEN_CONFIG : RED_CONFIG);
    expect(actor.memory._warTowerDrain?.blocker).toBe("partner_missing");
    expect(actor.memory._warTowerDrain?.phase).toBe("retreating");
    expect(attacker.attack).not.toHaveBeenCalled();
  });

  it("同配置的生成中替补不能遮住已就绪搭档", () => {
    const { attacker, healer } = pair(true, []);
    const forming = { ...healer, name: "forming", spawning: true } as Creep;
    Game.creeps = { red: attacker, forming, green: healer };
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    expect(attacker.memory._warTowerDrain?.blocker).not.toBe("partner_missing");
  });

  it("T3能持续承伤时两人立即走进内圈，无需等最后一座塔清空", () => {
    const { attacker, healer } = t3Pair(false, [tower("last-shot", 10)]);
    meleeAttackerRole(TARGET, "", "", "", GREEN_CONFIG, "t3TowerDrainDuo").target(attacker);
    healerRole(TARGET, "", "", "", RED_CONFIG, "t3TowerDrainDuo").target(healer);
    expect(attacker.attack).not.toHaveBeenCalled();
    expect(moveToTarget).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain).toMatchObject({ phase: "breaching", strictT3: true, healingPower: 960 });
    expect(attacker.move).toHaveBeenCalledWith(RIGHT);
    expect(healer.move).toHaveBeenCalledWith(RIGHT);
    expect(healer.heal).toHaveBeenCalledWith(attacker);
  });

  it.each(["approach", "recovering"] as const)("真实T3八MOVE治疗在%s阶段满血可入房", phase => {
    const { attacker, healer } = t3Pair(true);
    attacker.memory._warTowerDrain!.phase = phase;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true);
    runTowerDrainPair(healer, TARGET, RED_CONFIG, true);
    expect(attacker.move).toHaveBeenCalledWith(RIGHT);
    expect(healer.move).toHaveBeenCalledWith(RIGHT);
  });

  it.each([true, false])("六塔持续集火，TOUGH 局部受损时保持在房内并治疗，绿先行=%s", greenFirst => {
    const towers = Array.from({ length: 6 }, (_, i) => tower("far-" + i, 1000, 28, 15 + i));
    const { attacker, healer } = t3Pair(false, towers);
    const advance = deferredBorderFrame([attacker, healer]);
    for (let tick = 0; tick < 8; tick++) {
      for (const actor of greenFirst ? [healer, attacker] : [attacker, healer]) {
        const used = runTowerDrainPair(actor, TARGET, actor === healer ? RED_CONFIG : GREEN_CONFIG, true);
        expect(used).toBe(tick === 0);
      }
      expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
      advance();
      for (const member of [attacker, healer]) {
        expect(member.room.name).toBe(TARGET);
        expect(member.pos.x).toBe(1);
      }
      // 实服见到 216 掉血：两节已空，第三节部分受损。模拟后续每帧治疗与新受击。
      healer.body[0].hits = healer.body[1].hits = 0;
      healer.body[2].hits = 84;
      healer.hits = 3584;
    }
    expect(healer.heal).toHaveBeenLastCalledWith(healer);
  });

  it("六塔补满后内侧合计约 1230 原始伤害，治疗可覆盖最坏的集中穿透", () => {
    const towers = [12, 17, 19, 19, 19, 20].map((x, i) => tower("refill-" + i, 1000, x, i === 0 ? 3 : 25 + i));
    // 复现入口内侧只有一格宽的通道；墙后的格子不是治疗者可能的落点。
    const walls = Array.from({ length: 8 }, (_, i) => ({
      id: "barrier-" + i, structureType: STRUCTURE_WALL, pos: new MockPos(2, 22 + i, TARGET),
    } as unknown as StructureWall));
    const { attacker, healer } = t3Pair(false, [...towers, ...walls]);
    const sustain = towerDrainSustain(attacker, healer, 960);
    expect(sustain.sustainable(1230)).toBe(true);
    expect(sustain.sustainable(1350)).toBe(false);
    expect(sustain.exitSafe(1230, 3, true, 1000)).toBe(true);
    expect(towerDrainSustain(attacker, healer, 600).sustainable(1230)).toBe(false);
    const advance = deferredBorderFrame([attacker, healer]);
    for (const actor of [attacker, healer]) runTowerDrainPair(actor, TARGET, actor === healer ? RED_CONFIG : GREEN_CONFIG, true);
    advance();
    expect([attacker.pos.x, healer.pos.x]).toEqual([1, 1]);
    healer.hits -= 370;
    healer.body.slice(0, 4).forEach((part, i) => { part.hits = i === 3 ? 30 : 0; });
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(false);
    expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
  });

  it.each([false, true])("维修工临时堵住通道远端时继续原地作业，实体封死才重选入口，绿先行=%s", greenFirst => {
    // 将北侧入口旋转为左侧。维修工占用终端前最后一个可达格，队员身旁仍有可拆屏障。
    const block = (x: number, y: number): StructureWall => ({
      id: "wall-" + x + "-" + y, structureType: STRUCTURE_WALL, pos: new MockPos(x, y, TARGET),
    } as unknown as StructureWall);
    const walls = [block(1, 24), ...Array.from({ length: 10 }, (_, i) => block(2, 24 + i))];
    const terminal = { id: "core", structureType: STRUCTURE_TERMINAL, pos: new MockPos(2, 34, TARGET) } as unknown as StructureTerminal;
    const repairer = carrier(1, 34);
    const structures = [...walls, terminal, tower("far", 1000, 24, 33)];
    const { attacker, healer } = t3Pair(false, structures, [repairer]);
    attacker.pos = new MockPos(1, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(1, 26, TARGET) as unknown as RoomPosition;
    attacker.memory._warTowerDrain = state("breaching");
    const run = () => (greenFirst ? [healer, attacker] : [attacker, healer]).map(actor =>
      runTowerDrainPair(actor, TARGET, actor === healer ? RED_CONFIG : GREEN_CONFIG, true));
    expect(run()).toEqual([false, false]);
    Game.time++;
    repairer.pos = new MockPos(1, 33, TARGET) as unknown as RoomPosition;
    expect(run()).toEqual([false, false]);
    expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
    expect(attacker.memory._warTowerDrain?.reselectRequested).toBeFalsy();
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    Game.time++;
    repairer.pos = new MockPos(1, 34, TARGET) as unknown as RoomPosition;
    structures.push(block(1, 33));
    expect(run()).toEqual([true, true]);
    expect(attacker.memory._warTowerDrain).toMatchObject({ phase: "retreating", reselectRequested: true });
  });

  it("真实角色在有能量的塔下攻击相邻目标，按缺血量选治疗对象且不被二次覆盖", () => {
    const near = tower("adjacent", 1000, 6, 25);
    Object.assign(near, { hits: 3000, hitsMax: 3000 });
    const { attacker, healer } = t3Pair(false, [near]);
    attacker.pos = new MockPos(5, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(5, 26, TARGET) as unknown as RoomPosition;
    attacker.body[0].hits = 0; attacker.body[1].hits = 80; attacker.hits = 4880;
    healer.body[0].hits = 0; healer.hits = 3700;
    meleeAttackerRole(TARGET, "", "", "", GREEN_CONFIG, "t3TowerDrainDuo").target(attacker);
    healerRole(TARGET, "", "", "", RED_CONFIG, "t3TowerDrainDuo").target(healer);
    expect(attacker.attack).toHaveBeenCalledWith(near);
    expect(healer.heal).toHaveBeenLastCalledWith(attacker);
    expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
  });

  it("不能把治疗额度分别用在两人身上，缺少前置装甲、脱队或超过持续预算均拒绝", () => {
    const { attacker, healer } = t3Pair();
    expect(towerDrainSustain(attacker, healer, 960).sustainable(1050)).toBe(true);
    expect(towerDrainSustain(attacker, healer, 200).sustainable(900)).toBe(false);
    expect(towerDrainSustain(attacker, healer, 960).sustainable(2700)).toBe(false);
    expect(towerDrainSustain(attacker, healer, 960).exitSafe(900, 20, false, 1000)).toBe(false);
    expect(towerDrainSustain(attacker, healer, 960).exitSafe(900, 20, true, 1000)).toBe(true);
    healer.pos = new MockPos(0, 27, TARGET) as unknown as RoomPosition;
    expect(towerDrainSustain(attacker, healer, 960).sustainable(390)).toBe(false);
    healer.pos = new MockPos(0, 26, TARGET) as unknown as RoomPosition;
    delete attacker.body[0].boost;
    expect(towerDrainSustain(attacker, healer, 960).sustainable(390)).toBe(false);
  });

  it("装甲余量不足时仍然撤回，移动矩阵禁止走入不能持续承伤的格子", () => {
    const { attacker, healer } = t3Pair(false, Array.from({length: 6}, (_,i) => tower("t"+i, 1000, 26, 22+i)));
    attacker.memory._warTowerDrain = { ...state("breaching"), strictT3: true };
    const matrix = new PathFinder.CostMatrix();
    constrainTowerDrainBreachPath(attacker, TARGET, matrix);
    expect(matrix.get(1, 25)).not.toBe(255);
    expect(matrix.get(0, 25)).toBe(255);
    expect(matrix.get(23, 25)).toBe(255);
    attacker.pos = new MockPos(1, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(1, 26, TARGET) as unknown as RoomPosition;
    for (const part of attacker.body.slice(0, 8)) part.hits = 0;
    attacker.hits -= 800;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(true);
    expect(attacker.memory._warTowerDrain).toMatchObject({ phase: "retreating", blocker: "tough_broken" });
    expect(attacker.move).toHaveBeenCalled();
  });

  function meleeGuard(x: number, y: number): Creep {
    const guard = carrier(x, y);
    guard.fatigue = 0;
    guard.body = [ATTACK, MOVE].flatMap(type =>
      Array.from({ length: 25 }, () => ({ type, hits: 100 } as BodyPartDefinition)));
    return guard;
  }

  it.each([true, false])("同一个近战威胁两格只算一次，T3 近身治疗下持续留在房内，绿先行=%s", greenFirst => {
    const guard = meleeGuard(1, 27);
    const { attacker, healer } = t3Pair(false, [tower("far", 1000, 14, 24)], [guard]);
    const advance = deferredBorderFrame([attacker, healer]);
    for (let tick = 0; tick < 9; tick++) {
      if (tick) {
        // 实服一轮 360 塔伤和一次 750 近攻，两人分别损失 63 和 270。
        attacker.hits = 4937;
        attacker.body[0].hits = 37;
        healer.hits = 3530;
        healer.body[0].hits = healer.body[1].hits = 0;
        healer.body[2].hits = 30;
      }
      for (const actor of greenFirst ? [healer, attacker] : [attacker, healer]) {
        expect(runTowerDrainPair(actor, TARGET, actor === healer ? RED_CONFIG : GREEN_CONFIG, true)).toBe(tick === 0);
      }
      advance();
      expect([attacker.pos.x, healer.pos.x]).toEqual([1, 1]);
      expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
    }
    expect(healer.heal).toHaveBeenLastCalledWith(healer);
    const matrix = constrainTowerDrainBreachPath(attacker, TARGET, new PathFinder.CostMatrix());
    expect(matrix.get(1, 25)).not.toBe(255);
  });

  it("两座塔约 630 原始伤害叠加一名近战时，只在可一步退回处按实际装甲逐轮复核", () => {
    const guard = meleeGuard(1, 28);
    const { attacker, healer } = t3Pair(false, [tower("a", 1000, 12, 25), tower("b", 1000, 19, 26)], [guard]);
    attacker.pos = new MockPos(1, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(1, 26, TARGET) as unknown as RoomPosition;
    attacker.hits = 4856;
    attacker.body[0].hits = 0; attacker.body[1].hits = 56;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(false);
    expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
    attacker.pos = new MockPos(2, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(2, 26, TARGET) as unknown as RoomPosition;
    Game.time++;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(true);
    expect(attacker.memory._warTowerDrain).toMatchObject({ phase: "retreating", blocker: "hostile_pressure" });
  });

  it("四塔补能后 841 塔伤叠加 750 近战，连续分火时不重复预扣本轮", () => {
    const towers = [17, 19, 19, 22].map((x, i) => tower("live-" + i, 1000, x, 22 + i));
    const { attacker, healer } = t3Pair(false, towers, [meleeGuard(1, 27)]);
    attacker.pos = new MockPos(1, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(1, 26, TARGET) as unknown as RoomPosition;
    const wound = (c: Creep, missing: number) => {
      c.hits = c.hitsMax - missing;
      c.body.slice(0, 10).forEach((p, i) => { p.hits = Math.max(0, Math.min(100, 100 + i * 100 - missing)); });
    };
    for (let tick = 0; tick < 12; tick++) {
      wound(attacker, tick % 2 ? 414 : 207);
      wound(healer, 270);
      expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(false);
      expect(runTowerDrainPair(healer, TARGET, RED_CONFIG, true)).toBe(false);
      expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
      expect(healer.heal).toHaveBeenLastCalledWith(tick % 2 ? attacker : healer);
      Game.time++;
    }
    healer.fatigue = 2;
    expect(towerDrainSustain(attacker, healer, 960).canHoldExit(1591, 1000)).toBe(false);
  });

  it("两名近战分别计入，近距离远程范围伤害也不能只计一次", () => {
    for (const ranged of [false, true]) {
      const second = meleeGuard(2, 26);
      if (ranged) second.body = Array.from({ length: 40 }, () => ({type: RANGED_ATTACK, hits: 100}));
      const { attacker, healer } = t3Pair(false, [tower("far", 1000, 14, 24)], [meleeGuard(1, 27), second]);
      attacker.pos = new MockPos(1, 25, TARGET) as unknown as RoomPosition;
      healer.pos = new MockPos(1, 26, TARGET) as unknown as RoomPosition;
      expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(true);
      expect(attacker.memory._warTowerDrain?.blocker).toBe("hostile_pressure");
      Game.time++;
    }
  });

  it("边界安全但向内一步不安全时留在源房，危险解除后连续三帧都安全才跨房", () => {
    const guards = [meleeGuard(3, 25), meleeGuard(3, 26)];
    const { attacker, healer } = t3Pair(true, [tower("far", 1000, 14, 24)], guards);
    const advance = deferredBorderFrame([attacker, healer]);
    for (let tick = 0; tick < 7; tick++) {
      for (let i = 0; i < 2; i++) guards[i].pos = new MockPos(tick === 0 || tick === 3 ? 3 : 12, 25 + i, TARGET) as unknown as RoomPosition;
      for (const actor of [attacker, healer]) runTowerDrainPair(actor, TARGET, actor === healer ? RED_CONFIG : GREEN_CONFIG, true);
      if (tick === 0 || tick === 3) expect(attacker.memory._warTowerDrain?.blocker).toBe("exit_inward_blocked");
      advance();
      for (const actor of [attacker, healer]) expect(actor.room.name).toBe(tick < 6 ? RETREAT : TARGET);
    }
  });

  it("近身承伤预算不足、断联或退路余血不足都不能强行驻留", () => {
    const { attacker, healer } = t3Pair();
    const budget = towerDrainSustain(attacker, healer, 960);
    expect(budget.canHoldExit(1381, 1000)).toBe(true);
    expect(budget.canHoldExit(1381, 3000)).toBe(false);
    expect(budget.canHoldExit(1860, 1000)).toBe(false);
    expect(towerDrainSustain(attacker, healer, 300).canHoldExit(1381, 1000)).toBe(false);
    attacker.hits -= 600;
    expect(towerDrainSustain(attacker, healer, 960).canHoldExit(1381, 1000)).toBe(false);
    attacker.hits = attacker.hitsMax;
    healer.pos = new MockPos(0, 29, TARGET) as unknown as RoomPosition;
    expect(towerDrainSustain(attacker, healer, 960).canHoldExit(1381, 1000)).toBe(false);
  });

  it("两名UH2O近战下一步可贴身时，装甲完整也提前撤退", () => {
    const defenders = [carrier(6, 25), carrier(6, 26)];
    for (const defender of defenders) {
      defender.fatigue = 0;
      defender.body = [...Array.from({ length: 25 }, () => ({ type: ATTACK, hits: 100, boost: RESOURCE_UTRIUM_ACID })), { type: MOVE, hits: 100 }];
    }
    const { attacker, healer } = t3Pair(false, [], defenders);
    attacker.pos = new MockPos(4, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(4, 26, TARGET) as unknown as RoomPosition;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(true);
    expect(attacker.memory._warTowerDrain).toMatchObject({ phase: "retreating", blocker: "hostile_pressure" });
    expect(attacker.attack).not.toHaveBeenCalled();
  });

  it("出口附近新增两名强化近战时拒绝T3入场，不等跨房受击再撤退", () => {
    const defenders = [carrier(2, 25), carrier(2, 26)];
    for (const defender of defenders) {
      defender.fatigue = 0;
      defender.body = [...Array.from({ length: 25 }, () => ({ type: ATTACK, hits: 100, boost: RESOURCE_UTRIUM_ACID })), { type: MOVE, hits: 100 }];
    }
    const { attacker, healer } = t3Pair(true, [], defenders);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true);
    runTowerDrainPair(healer, TARGET, RED_CONFIG, true);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain).toMatchObject({ phase: "recovering", blocker: "entry_damage_or_healing" });
  });

  it("T3行进矩阵拒绝下一步会进入两个强化近战攻击范围的格子", () => {
    const defenders = [carrier(6, 25), carrier(6, 26)];
    for (const defender of defenders) {
      defender.fatigue = 0;
      defender.body = [...Array.from({ length: 25 }, () => ({ type: ATTACK, hits: 100, boost: RESOURCE_UTRIUM_ACID })), { type: MOVE, hits: 100 }];
    }
    const { attacker } = t3Pair(false, [], defenders);
    attacker.memory._warTowerDrain = { ...state("breaching"), strictT3: true };
    const cells = new Map<string, number>();
    const matrix = { set: (x: number, y: number, value: number) => cells.set(`${x}:${y}`, value), get: (x: number, y: number) => cells.get(`${x}:${y}`) ?? 0 } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, matrix);
    expect(matrix.get(4, 25)).toBe(0xff);
    expect(matrix.get(2, 25)).not.toBe(0xff);
  });

  it("空塔且队伍完整时解除耗塔门进入近战阶段", () => {
    const { attacker } = t3Pair(false, [tower("empty", 0)]);
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(true);
    expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
    expect(attacker.move).toHaveBeenCalled();
  });

  it("跨房49/0实际相邻，含E/W及N/S原点边界", () => {
    expect(towerDrainPairRange(new MockPos(49, 25, RETREAT) as unknown as RoomPosition, new MockPos(0, 26, TARGET) as unknown as RoomPosition)).toBe(1);
    expect(towerDrainPairRange(new MockPos(49, 49, "W0N0") as unknown as RoomPosition, new MockPos(0, 0, "E0S0") as unknown as RoomPosition)).toBe(1);
    expect(towerDrainPairRange(new MockPos(49, 25, RETREAT) as unknown as RoomPosition, new MockPos(49, 25, TARGET) as unknown as RoomPosition)).toBe(50);
  });

  it("在边界耗有能量的塔，两个真实role都不追目标、不破墙、不moveOffExit", () => {
    const { attacker, healer } = pair(false, [tower("one"), tower("two"), tower("three")]);
    meleeAttackerRole(TARGET, "", "", "", GREEN_CONFIG, "towerDrainDuo").target(attacker);
    healerRole(TARGET, "", "", "", RED_CONFIG, "towerDrainDuo").target(healer);
    expect(attacker.attack).not.toHaveBeenCalled();
    expect(attacker.move).not.toHaveBeenCalled();
    expect(moveToTarget).not.toHaveBeenCalled();
    expect(moveOffExit).not.toHaveBeenCalled();
    expect(healer.heal).toHaveBeenCalledWith(attacker);
    expect(requestCombatObservation).toHaveBeenCalledTimes(2);
  });

  it("无fresh目标视野时双方都不盲入", () => {
    const { attacker, healer } = pair(true);
    delete Game.rooms[TARGET];
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain?.blocker).toBe("target_not_visible");
  });

  it("红先到最后邻房而绿仍在前一房时，耗塔门把绿交回跨房路线", () => {
    const { attacker, healer } = pair(true);
    delete attacker.memory._warTowerDrain;
    delete healer.memory._warTowerDrain;
    attacker.pos = new MockPos(0, 25, RETREAT) as unknown as RoomPosition;
    const previous = room("E1N57");
    Game.rooms.E1N57 = previous;
    healer.room = previous;
    healer.pos = new MockPos(49, 26, "E1N57") as unknown as RoomPosition;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(false);
    healerRole(TARGET, "E2N57", "", "", RED_CONFIG, "towerDrainDuo").source?.(healer);
    expect(moveToTargetRoom).toHaveBeenCalledWith(healer, RETREAT, undefined, expect.any(Object));
    expect(attacker.memory._warTowerDrain?.phase).toBe("approach");
  });

  it.each([TOP_LEFT, BOTTOM_LEFT])("适配器丢弃越界斜步%s的整个移动，再从原边界坐标迁房", direction => {
    const { attacker } = pair();
    const originalY = attacker.pos.y;
    const commit = deferredBorderFrame([attacker]);
    attacker.move(direction);
    commit();
    expect(attacker.room.name).toBe(RETREAT);
    expect([attacker.pos.x, attacker.pos.y]).toEqual([49, originalY]);
  });

  it.each([false, true])("实际48→0迁房前在48双人排位，绿先执行=%s", (greenFirst) => {
    const { attacker, healer } = pair(true);
    healer.pos = new MockPos(47, 26, RETREAT) as unknown as RoomPosition;
    const commit = deferredBorderFrame([attacker, healer]);
    const run = (): void => {
      for (const actor of greenFirst ? [healer, attacker] : [attacker, healer]) runTowerDrainPair(actor, TARGET, actor === attacker ? GREEN_CONFIG : RED_CONFIG);
    };
    run();
    expect(attacker.move).not.toHaveBeenCalled();
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([RETREAT, RETREAT]);
    expect([attacker.pos.x, healer.pos.x]).toEqual([48, 48]);
    run();
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([TARGET, TARGET]);
    expect([attacker.pos.x, healer.pos.x]).toEqual([0, 0]);
  });

  it("source49不能hold：受伤的双人退回48治疗而不自动再入", () => {
    const { attacker, healer } = pair();
    const commit = deferredBorderFrame([attacker, healer]);
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([RETREAT, RETREAT]);
    expect([attacker.pos.x, healer.pos.x]).toEqual([49, 49]);
    attacker.hits = 4900;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([RETREAT, RETREAT]);
    expect([attacker.pos.x, healer.pos.x]).toEqual([48, 48]);
  });

  it("半队已进0时双方先退回48重排，不在两房间互换", () => {
    const { attacker, healer } = pair();
    healer.pos = new MockPos(48, 26, RETREAT) as unknown as RoomPosition;
    healer.room = Game.rooms[RETREAT];
    const commit = deferredBorderFrame([attacker, healer]);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    expect(healer.move).not.toHaveBeenCalledWith(RIGHT);
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([RETREAT, RETREAT]);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    commit();
    expect([attacker.pos.x, healer.pos.x]).toEqual([48, 48]);
    expect([attacker.room.name, healer.room.name]).toEqual([RETREAT, RETREAT]);
  });

  it.each([48, 49])("入口同时证明source attempted49和staging48可站：source%d整列被墙挡时拒绝", (blockedX) => {
    const { attacker, healer } = pair(true);
    delete attacker.memory._warTowerDrain?.attackerEntry;
    delete attacker.memory._warTowerDrain?.healerEntry;
    Game.map.getRoomTerrain = jest.fn((roomName: string) => ({ get: jest.fn((x: number) => roomName === RETREAT && x === blockedX ? TERRAIN_MASK_WALL : 0) })) as unknown as GameMap["getRoomTerrain"];
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    expect(attacker.memory._warTowerDrain?.blocker).toBe("no_safe_exit");
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    expect(moveToTarget).not.toHaveBeenCalled();
  });

  it.each([false, true])("空塔后两人一起从target0内移，绿先执行=%s不会追旧0弹回", (greenFirst) => {
    const { attacker, healer } = pair(false, [tower("empty", 0)]);
    const commit = deferredBorderFrame([attacker, healer]);
    for (const actor of greenFirst ? [healer, attacker] : [attacker, healer]) expect(runTowerDrainPair(actor, TARGET, actor === attacker ? GREEN_CONFIG : RED_CONFIG)).toBe(true);
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([TARGET, TARGET]);
    expect([attacker.pos.x, healer.pos.x]).toEqual([1, 1]);
    expect(towerDrainPairRange(attacker.pos, healer.pos)).toBe(1);
  });

  it.each([false, true])("所有敌塔已拆除时允许从沼泽入口进入，绿先执行=%s", (greenFirst) => {
    const { attacker, healer } = pair(false, []);
    Game.map.getRoomTerrain = jest.fn(() => ({ get: (x: number) => x === 1 ? TERRAIN_MASK_SWAMP : 0 })) as GameMap["getRoomTerrain"];
    const commit = deferredBorderFrame([attacker, healer]);
    for (const actor of greenFirst ? [healer, attacker] : [attacker, healer]) runTowerDrainPair(actor, TARGET, actor === attacker ? GREEN_CONFIG : RED_CONFIG);
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([TARGET, TARGET]);
    expect([attacker.pos.x, healer.pos.x]).toEqual([1, 1]);
    expect(attacker.memory._warTowerDrain?.blocker).toBeUndefined();
  });

  it.each([false, true])("E3N57三塔9/3/1能量、载能carrier距最近塔6格时，绿先执行=%s也同步离开边界", (greenFirst) => {
    const storage = { structureType: STRUCTURE_STORAGE, pos: new MockPos(22, 26, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1971 }) } as unknown as StructureStorage;
    const threats = [tower("a", 9, 24, 28), tower("b", 3, 14, 6), tower("c", 1, 13, 8), storage];
    const { attacker, healer } = pair(false, threats, [carrier(18, 27, 40)]);
    attacker.pos = new MockPos(0, 28, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(0, 29, TARGET) as unknown as RoomPosition;
    attacker.memory._warTowerDrain = { ...state(), attackerEntry: { x: 0, y: 28 }, healerEntry: { x: 0, y: 29 } };
    const commit = deferredBorderFrame([attacker, healer]);
    for (const actor of greenFirst ? [healer, attacker] : [attacker, healer]) {
      if (actor === attacker) meleeAttackerRole(TARGET, "", "", "", GREEN_CONFIG, "towerDrainDuo").target(actor);
      else healerRole(TARGET, "", "", "", RED_CONFIG, "towerDrainDuo").target(actor);
    }
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([TARGET, TARGET]);
    expect([attacker.pos.x, healer.pos.x]).toEqual([1, 1]);
    expect(attacker.memory._warTowerDrain?.healingPower).toBe(300);
    threats.slice(0, 3).forEach((tower) => (tower as StructureTower).store[RESOURCE_ENERGY] = 1000);
    for (const actor of [attacker, healer]) runTowerDrainPair(actor, TARGET, actor === attacker ? GREEN_CONFIG : RED_CONFIG);
    expect(attacker.memory._warTowerDrain?.phase).toBe("retreating");
    commit();
    expect([attacker.room.name, healer.room.name]).toEqual([RETREAT, RETREAT]);
  });

  it("一座有能量塔落点伤害低于300治疗时推进；等于治疗则不推进", () => {
    const { attacker, healer } = pair(false, [tower("one", 1000, 25, 25)]);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).toHaveBeenCalledWith(RIGHT);
    expect(healer.move).toHaveBeenCalledWith(RIGHT);
    const equal = pair(false, [tower("one", 1000, 25, 25), tower("two", 1000, 25, 25)]);
    runTowerDrainPair(equal.attacker, TARGET, GREEN_CONFIG);
    expect(equal.attacker.move).not.toHaveBeenCalled();
  });

  it("治疗按当前活HEAL和强化读取，同tick部件失效会关闭原先可推进的格", () => {
    const { attacker, healer } = pair(false, [tower("one", 1000, 25, 25), tower("two", 1000, 25, 25)]);
    for (const part of healer.body) if (part.type === HEAL) part.boost = "LHO2";
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(true);
    expect(attacker.move).toHaveBeenCalledWith(RIGHT);
    for (const part of healer.body) if (part.type === HEAL) part.hits = 0;
    attacker.move = jest.fn(() => OK);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    expect(attacker.memory._warTowerDrain?.phase).toBe("retreating");
    expect(attacker.move).toHaveBeenCalledWith(LEFT);
  });

  it("库存和远处搬运者不阻止空塔房深入，近旁实际送能和塔补能仍重新收紧", () => {
    const stock = { structureType: STRUCTURE_STORAGE, pos: new MockPos(22, 26, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1971 }) } as unknown as StructureStorage;
    const towers = [tower("a", 9, 24, 28), tower("b", 3, 14, 6), tower("c", 1, 13, 8)];
    const { attacker } = pair(false, [...towers, stock], [carrier(18, 27, 50)]);
    attacker.memory._warTowerDrain = state("breaching");
    const first = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, first);
    expect(first.set).not.toHaveBeenCalledWith(20, 25, 255);
    towers.forEach((tower) => tower.store[RESOURCE_ENERGY] = 1000);
    const second = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, second);
    expect(second.set).toHaveBeenCalledWith(20, 25, 255);
  });

  it("稳定约束跨 tick 复用；同 tick 塔补能和身体变化换 key，已取得的下一步门仍重新读取", () => {
    const stock = { structureType: STRUCTURE_STORAGE, pos: new MockPos(22, 26, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1971 }) } as unknown as StructureStorage;
    const towers = [tower("cache-a", 9, 24, 28), tower("cache-b", 3, 14, 6), tower("cache-c", 1, 13, 8)];
    const { attacker, healer } = pair(false, [...towers, stock], [carrier(18, 27, 50)]);
    attacker.memory._warTowerDrain = state("breaching");
    const initial = towerDrainMovementPolicy(attacker);
    const step = new MockPos(20, 25, TARGET) as unknown as RoomPosition;
    expect(initial.canMoveStep!(step)).toBe(true);
    Game.time++;
    expect(towerDrainMovementPolicy(attacker).cacheKey).toBe(initial.cacheKey);
    towers.forEach(actor => { actor.store[RESOURCE_ENERGY] = 1000; });
    const refilled = towerDrainMovementPolicy(attacker);
    expect(refilled.cacheKey).not.toBe(initial.cacheKey);
    expect(initial.canMoveStep!(step)).toBe(false);
    healer.body.find(part => part.type === HEAL)!.hits = 0;
    expect(towerDrainMovementPolicy(attacker).cacheKey).not.toBe(refilled.cacheKey);
  });

  it("坐标相邻却无实际地图出口时清除旧入口，继续路线而非永久等待不存在的双格出口", () => {
    const { attacker, healer } = pair(true);
    Game.map.describeExits = jest.fn(() => ({}));
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(false);
    expect(runTowerDrainPair(healer, TARGET, RED_CONFIG)).toBe(false);
    expect(attacker.memory._warTowerDrain?.retreatRoom).toBeUndefined();
    expect(attacker.memory._warTowerDrain?.blocker).toBeUndefined();
    expect(attacker.memory._warTowerDrain?.phase).toBe("approach");
  });

  it("高血比例仍不足承受fresh6塔两轮时拒绝入房", () => {
    const towers = Array.from({ length: 6 }, (_, index) => tower(`tower${index}`, 1000, 1, 25));
    const { attacker, healer } = pair(true, towers);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain?.blocker).toBe("entry_damage_or_healing");
  });

  it("六空塔旁有实际带能搬运者时，不能按零伤害放行危险入口", () => {
    const towers = Array.from({ length: 6 }, (_, index) => tower(`empty${index}`, 0, 1, 25));
    const storage = { id: "stock", structureType: STRUCTURE_STORAGE, pos: new MockPos(30, 30, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1000 }) } as unknown as StructureStorage;
    const { attacker, healer } = pair(true, [...towers, storage], [carrier(1, 26, 50)]);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain?.blocker).toBe("entry_damage_or_healing");
  });

  it("两轮后只剩绿尾部HEAL或少量MOVE时不入房，保住持续退房所需MOVE", () => {
    const towers = Array.from({ length: 6 }, (_, index) => tower(`tower${index}`, 1000, 14, 25));
    const { attacker, healer } = pair(true, towers);
    // 1980*2后只余1040；连续平地退房还须保留尾部5HEAL和5MOVE的1000余量。
    // 再加operateTower的小幅增伤，仍能存活却不足保持移动的入口必须拒绝。
    for (const threat of towers) threat.effects = [{ effect: PWR_OPERATE_TOWER, power: PWR_OPERATE_TOWER, level: 1, ticksRemaining: 20 }];
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain?.blocker).toBe("entry_damage_or_healing");
  });

  it("入口选塔伤较低的成对可通行格，而非沿途直接盲穿", () => {
    const { attacker, healer } = pair(true, [tower("near-entry", 1000, 1, 25)]);
    delete attacker.memory._warTowerDrain?.attackerEntry;
    delete attacker.memory._warTowerDrain?.healerEntry;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(moveToTarget).toHaveBeenCalled();
    expect(Math.abs((attacker.memory._warTowerDrain?.attackerEntry?.y ?? 25) - 25)).toBeGreaterThanOrEqual(20);
    expect(attacker.memory._warTowerDrain?.healerEntry?.y).toBe((attacker.memory._warTowerDrain?.attackerEntry?.y ?? 0) + 1);
    expect(healer.room.name).toBe(RETREAT);
  });

  it("红血低于低阈值时直接退邻房，绿同步退，不被旧formation推回敌房", () => {
    const { attacker, healer } = pair();
    attacker.hits = 3700;
    meleeAttackerRole(TARGET, "", "", "", GREEN_CONFIG, "towerDrainDuo").target(attacker);
    healerRole(TARGET, "", "", "", RED_CONFIG, "towerDrainDuo").target(healer);
    expect(attacker.move).toHaveBeenCalledWith(LEFT);
    expect(healer.move).toHaveBeenCalledWith(LEFT);
    expect(attacker.attack).not.toHaveBeenCalled();
    expect(moveOffExit).not.toHaveBeenCalled();
  });

  it("新塔伤超过退出预算时，即使高于75%也退房", () => {
    const { attacker } = pair(false, Array.from({ length: 6 }, (_, index) => tower(`tower${index}`, 1000, 1, 25)));
    attacker.hits = 4900;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    expect(attacker.move).toHaveBeenCalledWith(LEFT);
    expect(attacker.memory._warTowerDrain?.phase).toBe("retreating");
  });

  it("绿的HEAL全部失效时立即退出并自疗", () => {
    const { attacker, healer } = pair();
    healer.hits = 4900;
    for (const part of healer.body) if (part.type === HEAL) part.hits = 0;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).toHaveBeenCalledWith(LEFT);
    expect(healer.move).toHaveBeenCalledWith(LEFT);
    expect(healer.heal).toHaveBeenCalledWith(healer);
  });

  it("塔空但绿有疲劳时不推进，双人仍保持", () => {
    const { attacker, healer } = pair(false, [tower("empty", 0)]);
    healer.fatigue = 10;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(true);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain?.blocker).toBe("pair_fatigued");
  });

  it("近身撤退一员疲劳时同时等待并治疗，不预支未来已经分离的治疗", () => {
    const { attacker, healer } = pair(false, [tower("one", 1000, 25, 25)]);
    attacker.pos = new MockPos(3, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(3, 26, TARGET) as unknown as RoomPosition;
    attacker.hits = 3700;
    healer.fatigue = 4;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(healer.move).not.toHaveBeenCalled();
    expect(healer.heal).toHaveBeenCalledWith(attacker);
    healer.fatigue = 0;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).toHaveBeenCalled();
    expect(healer.move).toHaveBeenCalled();
  });

  it("跨边界撤退不会对另一房治疗或误判远离后重新进房", () => {
    const { attacker, healer } = pair();
    attacker.hits = 3700;
    healer.pos = new MockPos(49, 26, RETREAT) as unknown as RoomPosition;
    healer.room = Game.rooms[RETREAT];
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).toHaveBeenCalledWith(LEFT);
    expect(healer.move).not.toHaveBeenCalledWith(RIGHT);
    expect(healer.heal).not.toHaveBeenCalledWith(attacker);
    expect(healer.rangedHeal).not.toHaveBeenCalled();
  });

  it("两人退出后恢复不到满血不再进，满血及体力恢复后才再进", () => {
    const { attacker, healer } = pair(true);
    attacker.memory._warTowerDrain = state("recovering");
    attacker.hits = 4900;
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).not.toHaveBeenCalledWith(RIGHT);
    expect(healer.heal).toHaveBeenCalledWith(attacker);
    attacker.hits = 5000;
    jest.clearAllMocks();
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    runTowerDrainPair(healer, TARGET, RED_CONFIG);
    expect(attacker.move).toHaveBeenCalledWith(RIGHT);
    expect(healer.move).toHaveBeenCalledWith(RIGHT);
  });

  it("丢失搭档或detach只退避，旧第6参数不能恢复攻击", () => {
    const { attacker, healer } = pair();
    delete Game.creeps.green;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(true);
    expect(attacker.move).toHaveBeenCalledWith(LEFT);
    attacker.memory._warDetached = true;
    Game.creeps.green = healer;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(true);
    expect(attacker.attack).not.toHaveBeenCalled();
  });

  it("目标被我方接管后不攻击其墙", () => {
    const { attacker, target } = pair(false, []);
    target.controller!.my = true;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(true);
    expect(attacker.attack).not.toHaveBeenCalled();
    expect(attacker.memory._warTowerDrain?.blocker).toBe("target_owned");
  });

  it("每次fresh判断塔不能开火后才放行原破墙逻辑，补能立刻撤退", () => {
    const empty = tower("empty", TOWER_ENERGY_COST - 1, 3, 25);
    const { attacker, healer } = pair(false, [empty]);
    attacker.pos = new MockPos(1, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(1, 26, TARGET) as unknown as RoomPosition;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(false);
    expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
    empty.store[RESOURCE_ENERGY] = TOWER_ENERGY_COST;
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(true);
    expect(attacker.move).toHaveBeenCalledWith(LEFT);
    expect(runTowerDrainPair(healer, TARGET, RED_CONFIG)).toBe(true);
    expect(healer.move).toHaveBeenCalledWith(LEFT);
  });

  it("破墙移动在近旁搬运者可填塔时保留退出距离预算；实际供能消失后重新开放", () => {
    const towers = Array.from({ length: 6 }, (_, index) => tower(`tower${index}`, 0, 25, 25));
    const storage = { id: "enemy-storage", structureType: STRUCTURE_STORAGE, pos: new MockPos(25, 20, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1000 }) } as unknown as StructureStorage;
    const { attacker } = pair(false, [...towers, storage], [carrier(25, 25, 50)]);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    const first = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, first);
    expect(first.set).toHaveBeenCalledWith(10, 25, 255);
    for (const actor of Game.rooms[TARGET].find(FIND_HOSTILE_CREEPS)) actor.store[RESOURCE_ENERGY] = 0;
    storage.store[RESOURCE_ENERGY] = 0;
    towers.forEach((tower) => tower.store[RESOURCE_ENERGY] = 0);
    const second = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, second);
    expect(second.set).not.toHaveBeenCalledWith(10, 25, 255);
  });

  it("整房破墙矩阵同时保留浅格和封锁深格，身体查询次数保持常量上限", () => {
    const storage = { id: "stock", structureType: STRUCTURE_STORAGE, pos: new MockPos(30, 30, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1000 }) } as unknown as StructureStorage;
    const { attacker, healer } = pair(false, [tower("empty", 0, 25, 25), storage], [carrier(25, 25, 50)]);
    attacker.memory._warTowerDrain = state("breaching");
    const redQueries = jest.spyOn(attacker, "getActiveBodyparts");
    const greenQueries = jest.spyOn(healer, "getActiveBodyparts");
    const evaluate = () => {
      const cells = new Uint8Array(2500);
      const matrix = { set: (x: number, y: number, value: number) => { cells[x * 50 + y] = value; } } as unknown as CostMatrix;
      constrainTowerDrainBreachPath(attacker, TARGET, matrix);
      return cells;
    };
    const healthy = evaluate();
    expect(healthy[1 * 50 + 25]).toBe(0);
    expect(healthy[20 * 50 + 25]).toBe(255);
    expect(redQueries.mock.calls.length).toBeLessThanOrEqual(8);
    expect(greenQueries.mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("死亡主部件仍占平地重量，红25主已毁仅20MOVE与受损绿的近路也不能假称一tick一格", () => {
    const storage = { id: "stock", structureType: STRUCTURE_STORAGE, pos: new MockPos(30, 30, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1000 }) } as unknown as StructureStorage;
    const { attacker, healer } = pair(false, [tower("empty", 0, 25, 25), storage], [carrier(25, 25, 50)]);
    for (let index = 0; index < 30; index++) attacker.body[index].hits = 0;
    for (let index = 0; index < 30; index++) healer.body[index].hits = 0;
    attacker.hits = healer.hits = 2000;
    expect(attacker.getActiveBodyparts(MOVE)).toBe(20);
    expect(healer.getActiveBodyparts(MOVE)).toBe(15);
    attacker.memory._warTowerDrain = state("breaching");
    const matrix = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, matrix);
    expect(matrix.set).toHaveBeenCalledWith(1, 25, 255);
  });

  it("铺路沼泽属于现成通道，保留道路可走并继续封住裸沼泽", () => {
    const road = { structureType: STRUCTURE_ROAD, pos: new MockPos(2, 25, TARGET) } as unknown as StructureRoad;
    const { attacker } = pair(false, [tower("live", 1000), road]);
    attacker.memory._warTowerDrain = state("breaching");
    Game.map.getRoomTerrain = jest.fn(() => ({ get: (x: number) => x === 2 || x === 3 ? TERRAIN_MASK_SWAMP : 0 })) as GameMap["getRoomTerrain"];
    const matrix = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, matrix);
    expect(matrix.set).not.toHaveBeenCalledWith(2, 25, 255);
    expect(matrix.set).toHaveBeenCalledWith(3, 25, 255);
  });

  it("空塔仍有载能补给时禁走无道路沼泽，不隐藏多轮MOVE疲劳", () => {
    const storage = { structureType: STRUCTURE_STORAGE, pos: new MockPos(20, 20, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1000 }) } as unknown as StructureStorage;
    const { attacker } = pair(false, [tower("empty", 0), storage], [carrier(20, 24, 50)]);
    Game.map.getRoomTerrain = jest.fn(() => ({ get: jest.fn((x: number, y: number) => x === 1 && y === 25 ? TERRAIN_MASK_SWAMP : 0) })) as unknown as GameMap["getRoomTerrain"];
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    const matrix = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, matrix);
    expect(matrix.set).toHaveBeenCalledWith(1, 25, 255);
  });

  it("已知墙绕行的实际退路长于几何range时拒绝深入，并按BFS首步退出", () => {
    const structures: Structure[] = [tower("empty", 0, 25, 25), tower("empty2", 0, 25, 25), { id: "stock", structureType: STRUCTURE_STORAGE, pos: new MockPos(30, 30, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1000 }) } as unknown as StructureStorage];
    const { attacker, healer } = pair(false, structures, [carrier(25, 25, 50)]);
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    const initial = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, initial);
    expect(initial.set).not.toHaveBeenCalledWith(2, 25, 255);
    for (let y = 0; y < 48; y++) structures.push({ id: `wall${y}`, structureType: STRUCTURE_WALL, pos: new MockPos(1, y, TARGET) } as unknown as StructureWall);
    const blocked = { set: jest.fn() } as unknown as CostMatrix;
    constrainTowerDrainBreachPath(attacker, TARGET, blocked);
    expect(blocked.set).toHaveBeenCalledWith(2, 25, 255);
    attacker.pos = new MockPos(2, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(2, 26, TARGET) as unknown as RoomPosition;
    (attacker.move as jest.Mock).mockClear();
    runTowerDrainPair(attacker, TARGET, GREEN_CONFIG);
    expect(attacker.memory._warTowerDrain?.phase).toBe("retreating");
    expect(attacker.move).toHaveBeenCalledTimes(1);
    expect([BOTTOM, BOTTOM_RIGHT]).toContain((attacker.move as jest.Mock).mock.calls[0]?.[0]);
    expect(attacker.move).not.toHaveBeenCalledWith(LEFT);
  });

  it("真实红球目标路径不能借通用出口moveOffExit越过第一步安全门", () => {
    const towers = Array.from({ length: 6 }, (_, index) => tower(`empty${index}`, 0, 15, 25));
    const storage = { id: "stock", structureType: STRUCTURE_STORAGE, pos: new MockPos(25, 20, TARGET), store: createMockStore({ [RESOURCE_ENERGY]: 1000 }) } as unknown as StructureStorage;
    const spawn = { id: "target-spawn", structureType: STRUCTURE_SPAWN, pos: new MockPos(25, 25, TARGET), store: createMockStore() } as unknown as StructureSpawn;
    const { attacker } = pair(false, [...towers, storage, spawn], [carrier(15, 26, 50)]);
    attacker.attack = jest.fn(() => ERR_NOT_IN_RANGE);
    meleeAttackerRole(TARGET, "", "", "", GREEN_CONFIG, "towerDrainDuo").target(attacker);
    expect(attacker.attack).not.toHaveBeenCalled();
    expect(attacker.move).not.toHaveBeenCalledWith(RIGHT);
    expect(moveToTarget).not.toHaveBeenCalled();
    expect(moveOffExit).not.toHaveBeenCalled();
  });

  it("绿球新模式不等待旧counterstrike准备，直接跟随已经安全移动的红球", () => {
    const { attacker, healer, target } = pair(false, []);
    // 原生 Controller 必有位置；跟随安全检查按原生 lookAt 读取真实格子内容。
    Object.assign(target.controller!, { structureType: STRUCTURE_CONTROLLER, pos: new MockPos(40, 40, TARGET) });
    target.lookAt = jest.fn((x: number, y: number) => {
      const terrain = Game.map.getRoomTerrain(TARGET).get(x, y);
      const at = (object: { pos: RoomPosition }): boolean => object.pos.x === x && object.pos.y === y;
      return [
        { type: LOOK_TERRAIN, terrain: terrain === TERRAIN_MASK_WALL ? "wall" : terrain === TERRAIN_MASK_SWAMP ? "swamp" : "plain" },
        ...[target.controller!, ...target.find(FIND_STRUCTURES)].filter(at).map(structure => ({ type: LOOK_STRUCTURES, structure })),
        ...[...Object.values(Game.creeps).filter(creep => creep.room.name === TARGET), ...target.find(FIND_HOSTILE_CREEPS)]
          .filter(at).map(creep => ({ type: LOOK_CREEPS, creep })),
      ];
    }) as unknown as Room["lookAt"];
    attacker.pos = new MockPos(2, 25, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(1, 26, TARGET) as unknown as RoomPosition;
    const commit = deferredBorderFrame([attacker, healer]);
    attacker.memory._warMoveIntentAt = Game.time;
    issueMove(attacker, RIGHT);
    const hold = jest.spyOn(meleeModule, "shouldWarHealerHoldForCounterstrike").mockReturnValue(true);
    try {
      healerRole(TARGET, "", "", "", RED_CONFIG, "towerDrainDuo").target(healer);
      expect(hold).not.toHaveBeenCalled();
      commit();
      expect([attacker.pos.x, attacker.pos.y, healer.pos.x, healer.pos.y]).toEqual([3, 25, 2, 25]);
      expect(towerDrainPairRange(attacker.pos, healer.pos)).toBe(1);
    } finally { hold.mockRestore(); }
  });

  it("绿先执行导致红移动后临时相距两格时，红等待绿追上，不把全队拉回入口", () => {
    const { attacker, healer } = pair(false, []);
    attacker.memory._warTowerDrain = state("breaching");
    attacker.pos = new MockPos(1, 24, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(0, 26, TARGET) as unknown as RoomPosition;
    const commit = deferredBorderFrame([attacker, healer]);
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(true);
    expect(attacker.move).not.toHaveBeenCalled();
    expect(runTowerDrainPair(healer, TARGET, RED_CONFIG)).toBe(true);
    commit();
    expect([attacker.pos.x, attacker.pos.y, healer.pos.x, healer.pos.y]).toEqual([1, 24, 1, 25]);
    expect(towerDrainPairRange(attacker.pos, healer.pos)).toBe(1);
    expect(attacker.memory._warTowerDrain?.phase).toBe("breaching");
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG)).toBe(false);
    expect(runTowerDrainPair(healer, TARGET, RED_CONFIG)).toBe(false);
  });

  it("红绿的source入口先消费耗塔门并拒绝立即切换工作阶段", () => {
    const { attacker, healer } = pair(false, [tower("one"), tower("two"), tower("three")]);
    expect(meleeAttackerRole(TARGET, "", "", "", GREEN_CONFIG, "towerDrainDuo").source?.(attacker)).toBe(false);
    expect(healerRole(TARGET, "", "", "", RED_CONFIG, "towerDrainDuo").source?.(healer)).toBe(false);
    expect(attacker.attack).not.toHaveBeenCalled();
    expect(moveToTargetRoom).not.toHaveBeenCalled();
  });

  it("开放房内 T3 稳住 15 tick 且全部在火塔贴脸齐射与守军总伤仍可持续扛住时，自动切入常规 T3 突击；6 座满能塔不误切", () => {
    const lowThreatTowers = [
      tower("live1", 800, 20, 12),
      tower("live2", 600, 35, 30),
      tower("empty1", 0, 32, 30),
      tower("empty2", 0, 34, 31),
    ];
    const { attacker, healer } = t3Pair(false, lowThreatTowers);
    attacker.pos = new MockPos(3, 1, TARGET) as unknown as RoomPosition;
    healer.pos = new MockPos(4, 1, TARGET) as unknown as RoomPosition;
    attacker.memory._warTowerDrain = {
      ...state("breaching"),
      strictT3: true,
      attackerEntry: { x: 3, y: 0 },
      healerEntry: { x: 4, y: 0 },
      exitDirection: TOP,
      enteredAt: Game.time - 20,
    };
    healer.memory._warTowerDrain = { ...attacker.memory._warTowerDrain };
    expect(runTowerDrainPair(attacker, TARGET, GREEN_CONFIG, true)).toBe(false);
    expect(attacker.memory._warTowerDrain?.assault).toBe(true);
    expect(activeDrainTactic(attacker, "t3TowerDrainDuo")).toBeUndefined();

    const fullSixTowers = Array.from({ length: 6 }, (_, i) => tower(`full${i}`, 1000, 30, 15 + i));
    const heavy = t3Pair(false, fullSixTowers);
    heavy.attacker.pos = new MockPos(3, 1, TARGET) as unknown as RoomPosition;
    heavy.healer.pos = new MockPos(4, 1, TARGET) as unknown as RoomPosition;
    heavy.attacker.memory._warTowerDrain = {
      ...state("breaching"),
      strictT3: true,
      attackerEntry: { x: 3, y: 0 },
      healerEntry: { x: 4, y: 0 },
      exitDirection: TOP,
      enteredAt: Game.time - 20,
    };
    heavy.healer.memory._warTowerDrain = { ...heavy.attacker.memory._warTowerDrain };
    runTowerDrainPair(heavy.attacker, TARGET, GREEN_CONFIG, true);
    expect(heavy.attacker.memory._warTowerDrain?.assault).toBeUndefined();
  });
});
