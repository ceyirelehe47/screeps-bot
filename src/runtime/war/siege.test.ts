import * as observation from "./observation";
import { shouldUseSiege, limitReinforcementBoosts, needsSiegeSuccessor, refreshSiegeApproach, runSiegeCampaign } from "./siege";
import { processTask } from "./process";
import type { WarTask } from "./store";
import { getBoostPartType } from "../boostParts";
import { reinforcementBody, assembleSiegeWings, SIEGE_BODIES, SIEGE_BOOSTS, SIEGE_SLOTS } from "./siegeRoster";
import { siegeSiteResponder, siegeUnitRole } from "@/roles/siegeUnit";
import { createMockStore, MockPos } from "@mock/powerBank";

const order: WarTask = {
  targetRoom: "E3N2",
  sourceRoom: "E1N2",
  squad: "t3Duo",
  status: "staging",
  reason: "manual",
  attempts: 1,
  createdAt: 1,
  updatedAt: 1,
  autoTactic: true,
  oneShot: false,
};

function target(towers: number, shield: boolean): Room {
  const spawn = { structureType: STRUCTURE_SPAWN, pos: { x: 25, y: 25 } };
  return {
    controller: { owner: { username: "opponent" }, level: 8 },
    find: (type: FindConstant) =>
      type === FIND_HOSTILE_SPAWNS
        ? [spawn]
        : Array.from({ length: towers }, () => ({ structureType: STRUCTURE_TOWER })),
    lookForAt: () => (shield ? [{ structureType: STRUCTURE_RAMPART }] : []),
  } as unknown as Room;
}

beforeEach(() => {
  Game.rooms[order.sourceRoom] = {
    storage: { store: createMockStore({ energy: 500000 }) },
    energyCapacityAvailable: 12900,
    find: () => Array.from({ length: 10 }, () => ({ structureType: STRUCTURE_LAB })),
  } as unknown as Room;
});

it("只为持续进攻有塔且 Spawn 有掩体的玩家房自动选择攻坚编组", () => {
  expect(shouldUseSiege(order, target(6, true))).toBe(true);
  expect(shouldUseSiege({ ...order, oneShot: true }, target(6, true))).toBe(false);
  expect(shouldUseSiege({ ...order, autoTactic: undefined }, target(6, true))).toBe(false);
  expect(shouldUseSiege(order, target(2, true))).toBe(false);
  expect(shouldUseSiege(order, target(6, false))).toBe(false);
  expect(shouldUseSiege(order, undefined)).toBe(false);
  const activeGeneration = { id: 1, phase: "deployed", createdAt: 1, boostTaskId: "current",
    configNames: { meleeAttacker: "red", healer: "green" } } as const;
  expect(shouldUseSiege({ ...order, activeGeneration }, target(6, true))).toBe(false);
  expect(shouldUseSiege({ ...order, reason: "npc_reservation" }, target(6, true))).toBe(false);
  Game.rooms[order.sourceRoom].energyCapacityAvailable = 5600;
  expect(shouldUseSiege(order, target(6, true))).toBe(false);
});

it("每个四人单元有两名拆墙兵与两名护卫，所有 50 个部件均有对应 T3", () => {
  for (const wing of [SIEGE_SLOTS.slice(0, 4), SIEGE_SLOTS.slice(4, 8), SIEGE_SLOTS.slice(8)]) {
    expect([wing[1], wing[3]]).toEqual(["escort", "escort"]);
    expect(["breacher", "ranger"]).toContain(wing[2]);
    expect(["breacher", "ranger"]).toContain(wing[0]);
    for (const job of wing) {
      const body = SIEGE_BODIES[job];
      expect(body).toHaveLength(50);
      expect(new Set(SIEGE_BOOSTS[job].map(getBoostPartType))).toEqual(new Set(body));
      expect(body.filter((part) => part === MOVE)).toHaveLength(10);
    }
  }
});

it("首次齐射尚未获得治疗时，两轮六塔近距伤害仍能由前排装甲吸收", () => {
  const volley = 6 * TOWER_POWER_ATTACK;
  const armor = SIEGE_BODIES.breacher.filter((p) => p === TOUGH).length * 100;
  expect(armor).toBeGreaterThanOrEqual(2 * volley * BOOSTS.tough.XGHO2.damage);
  const medicArmor = SIEGE_BODIES.escort.filter((p) => p === TOUGH).length * 100;
  const remainingArmor = medicArmor - volley * BOOSTS.tough.XGHO2.damage;
  const secondHit =
    volley - Math.min(volley, remainingArmor / BOOSTS.tough.XGHO2.damage) * (1 - BOOSTS.tough.XGHO2.damage);
  const healing = 2 * SIEGE_BODIES.escort.filter((p) => p === HEAL).length * HEAL_POWER * BOOSTS.heal.XLHO2.heal;
  expect(healing).toBeGreaterThanOrEqual(secondHit);
});

it("出生序号不齐时，按中场实到兵力组队；阵亡的拆墙兵由到场同类增援替补", () => {
  const staging = "E2N2";
  const task: WarTask = { ...order, squad: "siege" };
  const soldier = (job: "breacher" | "escort", index: number) =>
    ({
      name: job + index,
      room: { name: staging },
      pos: new MockPos(45, 25, staging),
      memory: { ready: true, roleArgs: ["", "", "", "", "", String(index)] },
      getActiveBodyparts: (part: BodyPartConstant) => (job === "breacher" && part === WORK ? 17 : 0),
    }) as unknown as Creep;
  const soldiers = [soldier("breacher", 4), soldier("escort", 1), soldier("breacher", 2), soldier("escort", 7)];
  const trailing = soldiers[2];
  Object.assign(trailing, {pos: new MockPos(2, 25, staging)});
  assembleSiegeWings(task, soldiers, staging);
  expect(task.siegeWings?.[0]).toBeUndefined();
  expect(soldiers.every(c => c.memory._siegeSlot === undefined)).toBe(true);
  Object.assign(trailing, {pos: new MockPos(44, 25, staging)});
  assembleSiegeWings(task, soldiers, staging);
  expect(task.siegeWings?.[0]).toBe(true);
  expect(soldiers.map((c) => c.memory._siegeSlot)).toEqual([0, 1, 2, 3]);
  const replacement = soldier("breacher", 6);
  assembleSiegeWings(task, [...soldiers.slice(1), replacement], staging);
  expect(replacement.memory._siegeSlot).toBe(0);
});

it("剩矿只能供应一部分补兵时，保留可用装甲与能调入的治疗矿", () => {
  const armor = RESOURCE_CATALYZED_GHODIUM_ALKALIDE;
  const heal = RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE;
  const work = RESOURCE_CATALYZED_ZYNTHIUM_ACID;
  const amounts = new Map<ResourceConstant, number>([[armor, 3500], [heal, 1800], [work, 510]]);
  const unavailable = limitReinforcementBoosts(amounts, r => r === armor ? 2461 : 0, r => r === heal);
  expect(unavailable).toEqual([work]);
  expect([...amounts]).toEqual([[armor, 2460], [heal, 1800]]);
});

it("远射翼在三格外两兵合计每 tick 可打掉 1680 点，拆墙翼保留近身输出", () => {
  expect(SIEGE_SLOTS.slice(0,4)).toEqual(["ranger", "escort", "breacher", "escort"]);
  const shots = SIEGE_BODIES.ranger.filter(p => p === RANGED_ATTACK).length;
  expect(2 * shots * RANGED_ATTACK_POWER * BOOSTS.ranged_attack.XKHO2.rangedAttack).toBe(1680);
  expect(SIEGE_BODIES.breacher.filter(p => p === WORK).length).toBeGreaterThan(shots / 2);
});

it("留出孵化、强化和四房行军时间，同一远征槽最多只提前补一人", () => {
  const task: WarTask = { ...order, siegeLaunched: true, routeRooms: ["E1N2","E2N2","E3N2","E4N2","E5N2"], targetRoom: "E5N2" };
  const veteran = { room: { name: task.targetRoom }, ticksToLive: 400 } as Creep;
  const next = { room: { name: task.sourceRoom }, spawning: true } as Creep;
  expect(needsSiegeSuccessor(task, [veteran], 150, 200000)).toBe(true);
  expect(needsSiegeSuccessor(task, [veteran, next], 150, 200000)).toBe(false);
  expect(needsSiegeSuccessor(task, [veteran], 150, 140000)).toBe(false);
  expect(needsSiegeSuccessor({ ...task, oneShot: true }, [veteran], 150, 200000)).toBe(false);
});

it("无装甲矿的后续部队仍有五十节，远射和医疗部件增加且能正常孵化",()=>{
  for(const job of ["ranger","escort","breacher"] as const){
    const next=reinforcementBody(job,0,12900);
    expect(next).toHaveLength(50);expect(next).not.toContain(TOUGH);
    expect(reinforcementBody(job,3000,12900)).toBe(SIEGE_BODIES[job]);
  }
});

it("孵化中的 50 节增援即使超过 100 tick 没有实验室也不进入战争回收", () => {
  const creep = {spawning:true, name:"guard-relief", room:{name:order.sourceRoom}, memory:{
    configName: order.sourceRoom + ":war:" + order.targetRoom + ":siegeUnit:0",
  }} as unknown as Creep;
  const actor = siegeUnitRole(order.targetRoom,"", "siege", RESOURCE_CATALYZED_GHODIUM_ALKALIDE);
  for (const t of [500, 601, 649]) {
    Game.time=t;
    expect(actor.prepare!(creep)).toBe(false);
  }
  expect(creep.memory.configName).toBeDefined();
  expect(creep.memory._warDetached).toBeUndefined();
});

it("寿命将尽时提前送医疗兵到目标房，老兵离场后才把战斗槽交给接班兵", () => {
  const staging = "E2N2";
  const task: WarTask = {...order,squad:"siege",siegeLaunched:true,siegeWings:{0:true}};
  const vet = {room:{name:task.targetRoom}, ticksToLive:120, memory:{_siegeSlot:1,ready:true},
    getActiveBodyparts:()=>0} as unknown as Creep;
  const reserve = {room:{name:staging},pos:new MockPos(45,25,staging),ticksToLive:1200,
    memory:{ready:true},getActiveBodyparts:()=>0} as unknown as Creep;
  assembleSiegeWings(task,[vet,reserve],staging);
  expect(reserve.memory._siegeReliefSlot).toBe(1);
  expect(reserve.memory._siegeSlot).toBeUndefined();
  Object.assign(reserve,{room:{name:task.targetRoom}});
  assembleSiegeWings(task,[reserve],staging);
  expect(reserve.memory._siegeSlot).toBe(1);
  expect(reserve.memory._siegeReliefSlot).toBeUndefined();
});

it("集结房出现两名重装远程兵时自动换线，手填路线保持约定", () => {
  const staging="E2N2", flank="E3N3";
  const guard={owner:{username:"opponent"}, getActiveBodyparts:(p:BodyPartConstant) => p===RANGED_ATTACK ? 18 : 0} as Creep;
  const old = Game.rooms[staging];
  Game.rooms[staging] = {name:staging, find:()=>[guard,guard]} as unknown as Room;
  const bypass=[order.sourceRoom,"E1N3","E2N3",flank,order.targetRoom];
  const map=jest.spyOn(observation,"defaultWarMapRoute").mockReturnValue({rooms:bypass,trace:{hops:4,avoided:{[staging]:"contested_transit"},policy:"map_combat"}});
  try {
    const task:WarTask={...order,squad:"siege",routeOrigin:"manual",routeRooms:[order.sourceRoom,staging,order.targetRoom],siegeStagingRoom:staging};
    refreshSiegeApproach(task);
    expect(map).not.toHaveBeenCalled();
    task.routeOrigin="map";
    refreshSiegeApproach(task);
    expect(task.routeRooms).toEqual(bypass);
    expect(task.siegeStagingRoom).toBe(flank);
    expect(task.siegeAvoidUntil?.[staging]).toBeGreaterThan(Game.time);
  } finally { map.mockRestore(); if (old) Game.rooms[staging]=old; else delete Game.rooms[staging]; }
});

it("反复重放的空 Spawn 工地无人施工时不追，有施工能力时只派最近一个攻击手", () => {
  const site = {pos:new MockPos(40,40,"E2N54"),progress:0} as unknown as ConstructionSite;
  const unit = (slot:number,x:number,work:number) => ({pos:new MockPos(x,40,"E2N54"),
    memory:{role:"siegeUnit",_siegeSlot:slot,roleArgs:["E2N54","","campaign"]},
    getActiveBodyparts:() => work}) as unknown as Creep;
  const units = [unit(1,39,0),unit(0,22,1),unit(4,30,17),unit(2,30,17)];
  const enemy:Creep[] = [], spawns:StructureSpawn[] = [];
  const room = {find:(kind:FindConstant) => kind===FIND_MY_CREEPS?units:kind===FIND_HOSTILE_CREEPS?enemy:spawns} as unknown as Room;
  expect(siegeSiteResponder(room,site,"campaign")).toBeUndefined();
  enemy.push(unit(0,33,1));
  expect(siegeSiteResponder(room,site,"campaign")).toBe(units[3]);
  expect(siegeSiteResponder(room,site,"another")).toBeUndefined();
  enemy.length = 0; Object.assign(site,{progress:125});
  expect(siegeSiteResponder(room,site,"campaign")).toBeUndefined();
  enemy.push(unit(0,33,0));
  expect(siegeSiteResponder(room,site,"campaign")).toBeUndefined();
  enemy.push(unit(0,33,1));
  expect(siegeSiteResponder(room,site,"campaign")).toBe(units[3]);
  spawns.push({} as StructureSpawn);
  expect(siegeSiteResponder(room,site,"campaign")).toBeUndefined();
});

it("目标房开启安全模式时，即使仍有敌方 Spawn，围城与双人队也立即停产并释放强化实验室", () => {
  const safeTarget = "E2N54";
  const home = order.sourceRoom;
  const oldTarget = Game.rooms[safeTarget];
  const oldHome = Game.rooms[home];
  const oldSpawns = Game.spawns;
  const g = global as unknown as { Memory: Memory };
  const oldMem = g.Memory;
  try {
    g.Memory = {
      data: {
        creepConfigs: {
          [`${home}:war:${safeTarget}:siegeUnit:0`]: { role: "siegeUnit", roomName: home, args: [safeTarget] },
        },
        war: {},
      },
      runtime: {
        powerBankBoost: {
          [`war:${home}:${safeTarget}`]: {
            taskId: `war:${home}:${safeTarget}`,
            sourceRoomName: home,
            labs: { lab1: { labId: "lab1", compound: RESOURCE_CATALYZED_GHODIUM_ALKALIDE } },
          },
        },
      },
      cfg: {},
      creeps: {},
    } as unknown as Memory;
    const spawn = { name: "Spawn1", room: { name: home }, memory: { spawnList: [`${home}:war:${safeTarget}:siegeUnit:0`] } } as unknown as StructureSpawn;
    Game.spawns = { Spawn1: spawn };
    Game.rooms[home] = {
      name: home,
      controller: { my: true, level: 8 },
      storage: { store: createMockStore({ energy: 300000 }) },
      energyCapacityAvailable: 12900,
      find: (kind: FindConstant) => kind === FIND_MY_SPAWNS ? [spawn] : [],
    } as unknown as Room;
    Game.rooms[safeTarget] = {
      name: safeTarget,
      controller: { owner: { username: "opponent" }, level: 8, safeMode: 18000 },
      find: (kind: FindConstant) => kind === FIND_HOSTILE_SPAWNS ? [{ structureType: STRUCTURE_SPAWN }] : [],
    } as unknown as Room;

    const siegeTask: WarTask = {
      ...order,
      targetRoom: safeTarget,
      squad: "siege",
      status: "staging",
      boostLabs: ["lab1"],
      boostStatus: "preparing",
    };
    runSiegeCampaign(siegeTask);
    expect(siegeTask.failReason).toBe("target_safe_mode");
    expect(siegeTask.order).toBe("confirm");
    expect(siegeTask.boostLabs).toEqual([]);
    expect(Memory.runtime?.powerBankBoost?.[`war:${home}:${safeTarget}`]).toBeUndefined();
    expect(spawn.memory.spawnList).toEqual([]);

    const duoTask: WarTask = {
      ...order,
      targetRoom: safeTarget,
      squad: "t3Duo",
      status: "clearing",
      boostLabs: ["lab2"],
    };
    processTask(duoTask);
    expect(duoTask.failReason).toBe("target_safe_mode");
    expect(duoTask.order).toBe("confirm");
    expect(duoTask.boostLabs).toEqual([]);
  } finally {
    if (oldTarget) Game.rooms[safeTarget] = oldTarget; else delete Game.rooms[safeTarget];
    if (oldHome) Game.rooms[home] = oldHome; else delete Game.rooms[home];
    Game.spawns = oldSpawns;
    g.Memory = oldMem;
  }
});

it("无驻军绑定时敌方 Spawn 已清零但仍有敌塔，不提前进入 100 tick 完工倒计时", () => {
  const g = global as unknown as { Memory: Memory };
  const targetName = "E8N8";
  const oldTarget = Game.rooms[targetName];
  const oldMem = g.Memory;
  try {
    g.Memory = { data: { war: {} }, runtime: {}, cfg: {}, creeps: {} } as unknown as Memory;
    const hostileStructures: Array<{ structureType: StructureConstant }> = [{ structureType: STRUCTURE_TOWER }];
    Game.rooms[targetName] = {
      name: targetName,
      controller: { owner: { username: "opponent" }, level: 8 },
      find: (kind: FindConstant) => {
        if (kind === FIND_HOSTILE_SPAWNS) return [];
        if (kind === FIND_HOSTILE_STRUCTURES) return hostileStructures;
        return [];
      },
    } as unknown as Room;

    const siegeTask: WarTask = {
      ...order,
      targetRoom: targetName,
      squad: "siege",
      status: "clearing",
      siegeWingCount: 2,
      siegeLaunched: true,
    };
    runSiegeCampaign(siegeTask);
    expect(siegeTask.order).toBe("engage");
    expect(siegeTask.clearSince).toBeUndefined();

    hostileStructures.length = 0;
    runSiegeCampaign(siegeTask);
    expect(siegeTask.order).toBe("confirm");
    expect(siegeTask.clearSince).toBe(Game.time);
  } finally {
    if (oldTarget) Game.rooms[targetName] = oldTarget; else delete Game.rooms[targetName];
    g.Memory = oldMem;
  }
});
