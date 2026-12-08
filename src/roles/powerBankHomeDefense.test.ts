import { createMockPowerBankCreep, MockPos } from "@mock/powerBank";
import { getPlayerHostiles, isDefenseMode } from "@/runtime/defenseMode";
import { getSafeZone } from "@/runtime/safeZone";
import { getBoundaryRamparts } from "@/runtime/safeZoneHelpers";
import { moveToTarget, moveToTargetRoom } from "./shared";
import { powerBankAttackerRole } from "./powerBankAttacker";
import { powerBankHealerRole } from "./powerBankHealer";
import { assistPowerBankDefense } from "./powerBankHomeDefense";
import { coordinatePowerBankPairMovement, type PowerBankPairContext } from "./powerBankCombatPair";

jest.mock("@/runtime/defenseMode", () => ({ isDefenseMode: jest.fn(), getPlayerHostiles: jest.fn() }));
jest.mock("@/runtime/safeZone", () => ({ getSafeZone: jest.fn() }));
jest.mock("@/runtime/safeZoneHelpers", () => ({
  ...jest.requireActual("@/runtime/safeZoneHelpers"), getBoundaryRamparts: jest.fn(),
}));
jest.mock("@/roles/shared", () => ({ moveToTarget: jest.fn(), moveToTargetRoom: jest.fn(), clearMovementState: jest.fn() }));

const home = "W1N57", target = "E0N56";
function scene() {
  jest.clearAllMocks();
  Game.time++;
  const task = { id: "bank", sourceRoom: home, targetRoom: target, status: "renewing", activeGeneration: 0 } as PowerBankHarvestTask;
  Memory.data = { powerBankHarvest: { bank: task } };
  Memory.runtime = {};
  const attacker = createMockPowerBankCreep("powerBankAttacker", { roomName: home, x: 20, y: 20, hits: 3200, hitsMax: 4000 });
  const healer = createMockPowerBankCreep("powerBankHealer", { roomName: home, x: 18, y: 20 });
  const intruder = createMockPowerBankCreep("invader", { roomName: home, x: 21, y: 20 });
  const members = [attacker, healer];
  const room = { name: home, controller: { my: true }, find: (kind: FindConstant) => kind === FIND_MY_CREEPS ? members : [] } as unknown as Room;
  Game.rooms = { [home]: room };
  for (const c of members) {
    c.room = room;
    Object.assign(c.memory, { taskId: task.id, pairGeneration: 0, configName: home + ":powerbank:" + c.name });
  }
  const zone = new Set([18,19,20,21].map(x => x * 50 + 20));
  jest.mocked(getSafeZone).mockReturnValue(zone);
  jest.mocked(isDefenseMode).mockReturnValue(true);
  jest.mocked(getPlayerHostiles).mockReturnValue([intruder]);
  jest.mocked(getBoundaryRamparts).mockReturnValue([]);
  return { task, attacker, healer, intruder, members, zone };
}

it("搭档尚未出生时近战也能就地拦截，不解绑任务或消耗本房防御强化", () => {
  const { attacker, intruder, members } = scene();
  members.pop();
  const previous = { ...attacker.memory };
  powerBankAttackerRole(target).source!(attacker);
  expect(attacker.attack).toHaveBeenCalledWith(intruder);
  expect(attacker.memory).toEqual(previous);
  expect(attacker.suicide).not.toHaveBeenCalled();
  expect(moveToTargetRoom).not.toHaveBeenCalled();
});

it("在安全区边界协防时只走己方 rampart，不占用专职 Lab", () => {
  const { attacker, intruder, zone } = scene();
  intruder.pos = new MockPos(26,20,home) as unknown as RoomPosition;
  const rampart = { id: "wall", my:true, pos:new MockPos(21,20,home) } as unknown as StructureRampart;
  jest.mocked(getBoundaryRamparts).mockReturnValue([rampart]);
  Memory.cfg = { homeDefense: { rooms: { [home]: { boostLabId: "def-lab" } } } } as unknown as ScreepsMemoryConfig;
  const lab = { my:true,room:attacker.room,boostCreep:jest.fn() };
  const previous = Game.getObjectById;
  Game.getObjectById = jest.fn(() => lab) as unknown as Game["getObjectById"];
  try {
    powerBankAttackerRole(target).target(attacker);
    expect(lab.boostCreep).not.toHaveBeenCalled();
    expect(moveToTarget).toHaveBeenCalledWith(attacker,rampart.pos,0,expect.objectContaining({ maxRooms:1, costCallback:expect.any(Function) }));
    expect(getBoundaryRamparts).toHaveBeenCalledWith(attacker.room,zone);
    expect(attacker.attack).not.toHaveBeenCalled();
  } finally { Game.getObjectById = previous; }
});

it("治疗在三格内远疗并跟随原搭档，贴身改用近疗，解警后交还任务", () => {
  const { task, attacker, healer } = scene();
  task.status = "boosting";
  powerBankHealerRole(target).target(healer);
  expect(healer.rangedHeal).toHaveBeenCalledWith(attacker);
  expect(moveToTarget).toHaveBeenCalledWith(healer,attacker,1,expect.objectContaining({ maxRooms:1 }));
  healer.pos = new MockPos(19,20,home) as unknown as RoomPosition;
  powerBankHealerRole(target).source!(healer);
  expect(healer.heal).toHaveBeenCalledWith(attacker);
  jest.mocked(isDefenseMode).mockReturnValue(false);
  expect(assistPowerBankDefense(healer,task)).toBe(false);
  expect(healer.memory).toMatchObject({taskId:task.id,pairGeneration:0});
});

it("旧代、孵化中和外房成员不能接管协防，跨界搭档也不能覆盖留守者的移动", () => {
  const { task, attacker, healer } = scene();
  task.status = "travelling";
  Object.assign(attacker, {spawning:true});
  expect(assistPowerBankDefense(attacker,task)).toBe(false);
  Object.assign(attacker, {spawning:false});
  Object.assign(attacker.memory,{pairGeneration:2});
  expect(assistPowerBankDefense(attacker,task)).toBe(false);
  Object.assign(attacker.memory,{pairGeneration:0});
  healer.room = {name:target} as Room;
  expect(assistPowerBankDefense(healer,task)).toBe(false);
  coordinatePowerBankPairMovement({attacker,healer,task,stage:"travelling",combatReady:true,reinforcement:false} as PowerBankPairContext);
  expect(moveToTargetRoom).not.toHaveBeenCalled();
  expect(moveToTarget).not.toHaveBeenCalled();
});
