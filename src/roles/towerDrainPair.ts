import { towerDrainSustain } from "@/roles/towerDrainSustain";
import { blockRoomExits } from "@/movement/matrixLayers";
import { parseEncodedRouteRooms } from "@/movement/common";
import { issueMove, registerSquadMovement, getMoveIntentReceipt, cancelMoveIntent } from "@/movement/traffic";
import { warGeometry, warTerrain, warTerrainVersion } from "@/roles/warGeometry";
import { warBoostPending, warPartner, warSquad } from "@/roles/warPartner";
import {
  getHostileTowers as activeTowers,
  getHostileTowerThreats as towerThreats,
  getRefillableHostileTowers as refillableTowers,
  towerAttackPowerAt as towerPowerAt,
  type TowerThreat,
} from "@/runtime/combatTowerThreat";
import { clearMovementState, moveToTarget } from "@/roles/shared";
import { isWalkableConstructionSite, isWalkableStructure } from "@/movement/common";
import { measureCreepIntent, measureCreepDecision, measureSampledCpuPhase } from "@/runtime/cpuPhaseProfiler";
import { damageAfterTough, effectivePower } from "@/runtime/powerBankCapability";
import { requestCombatObservation } from "@/runtime/powerBankObserver";
import { getTickContextService } from "@/runtime/runtimeServices";
import { isRebuildStructureRelevant } from "@/runtime/warRebuildScope";
import type { MoveToTargetOptions } from "@/movement/types";

export interface TowerDrainPairState {
  targetRoom: string;
  phase: "approach" | "draining" | "retreating" | "recovering" | "breaching";
  retreatRoom?: string;
  exitDirection?: DirectionConstant;
  attackerEntry?: { x: number; y: number };
  healerEntry?: { x: number; y: number };
  blocker?: string;
  towerEnergy?: number;
  attackerDamage?: number;
  healerDamage?: number;
  enteredAt?: number;
  healingPower?: number;
  strictT3?: true;
  reselectRequested?: true;
  entrySelectedAt?: number;
  /** 危险撤回后在源房内侧连续确认安全，两个角色共用同一时间戳。 */
  entrySafeSince?: number;
  wallGap?: { x: number; y: number; until: number };
  assault?: true;
}

const MOVE_OPTIONS = { profile: "formation", plainCost: 2, swampCost: 8, reusePath: 3, maxRooms: 1, ignoreCreeps: false, avoidExitTiles: false } as const;
const RETREAT_RATIO = 0.75;
const plainSwamps = new WeakMap<Uint8Array, number[]>();
// 退路预算至少保留1000HP，并按可能受损后的真实MOVE/HEAL重算。
const DAMAGE_RESERVE = 1000;

type DrainMemory = CreepMemory & { _warTowerDrain?: TowerDrainPairState };

function plainOnlyMatrix(roomName: string, matrix: CostMatrix, force = false): CostMatrix {
  const visible = Game.rooms[roomName];
  if (!force && visible && refillableTowers(visible).length === 0) return matrix;
  const visibleGeometry = visible ? warGeometry(visible, true) : undefined;
  let tiles = visibleGeometry?.swampTiles;
  if (!tiles) {
    const terrain = warTerrain(roomName);
    tiles = plainSwamps.get(terrain);
    if (!tiles) { tiles = []; for (let i = 0; i < 2500; i++) if (terrain[i] === TERRAIN_MASK_SWAMP) tiles.push(i); plainSwamps.set(terrain, tiles); }
  }
  for (const at of tiles) matrix.set(Math.floor(at / 50), at % 50, 0xff);
  return matrix;
}

function roomCoordinate(roomName: string): { x: number; y: number } | null {
  const match = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
  if (!match) return null;
  return {
    x: match[1] === "E" ? Number(match[2]) : -Number(match[2]) - 1,
    y: match[3] === "S" ? Number(match[4]) : -Number(match[4]) - 1,
  };
}

/** 跨边界的 49/0 两格实际相邻，不能直接拿单房坐标的 range 比较。 */
export function towerDrainPairRange(left: RoomPosition, right: RoomPosition): number {
  const a = roomCoordinate(left.roomName);
  const b = roomCoordinate(right.roomName);
  if (!a || !b) return Infinity;
  return Math.max(Math.abs(a.x * 50 + left.x - b.x * 50 - right.x), Math.abs(a.y * 50 + left.y - b.y * 50 - right.y));
}

function directionToRoom(from: string, to: string): DirectionConstant | undefined {
  const a = roomCoordinate(from); const b = roomCoordinate(to);
  if (!a || !b) return undefined;
  const candidate = a.x === b.x && a.y - 1 === b.y ? TOP : a.x + 1 === b.x && a.y === b.y ? RIGHT
    : a.x === b.x && a.y + 1 === b.y ? BOTTOM : a.x - 1 === b.x && a.y === b.y ? LEFT : undefined;
  if (!candidate || Game.map.describeExits(from)?.[candidate] !== to || Game.map.describeExits(to)?.[opposite(candidate) as TOP | RIGHT | BOTTOM | LEFT] !== from) return undefined;
  return candidate;
}

function opposite(direction: DirectionConstant): DirectionConstant {
  return (((direction + 3) % 8) + 1) as DirectionConstant;
}

function range(left: { x: number; y: number }, right: { x: number; y: number }): number {
  return Math.max(Math.abs(left.x - right.x), Math.abs(left.y - right.y));
}

function borderTile(direction: DirectionConstant, coordinate: number): { x: number; y: number } {
  if (direction === LEFT) return { x: 0, y: coordinate };
  if (direction === RIGHT) return { x: 49, y: coordinate };
  if (direction === TOP) return { x: coordinate, y: 0 };
  return { x: coordinate, y: 49 };
}

function outsideTile(tile: { x: number; y: number }, direction: DirectionConstant, interior = false): { x: number; y: number } {
  if (direction === LEFT) return { x: interior ? 48 : 49, y: tile.y };
  if (direction === RIGHT) return { x: interior ? 1 : 0, y: tile.y };
  if (direction === TOP) return { x: tile.x, y: interior ? 48 : 49 };
  return { x: tile.x, y: interior ? 1 : 0 };
}

/** 每次门控读取新鲜守军快照，矩阵逐格复用已折算的部件火力。 */
function hostileDamageModel(room: Room) {
  const hostiles = getTickContextService().getRoomContext(room)?.getHostileCreeps() ?? room.find(FIND_HOSTILE_CREEPS);
  const threats = hostiles.map(hostile => {
    const canStep = hostile.fatigue === 0 && hostile.body.some(part => part.type === MOVE && part.hits > 0);
    let melee = 0; let ranged = 0;
    for (const part of hostile.body) {
      if (part.hits <= 0) continue;
      const boosts = part.boost ? (BOOSTS[part.type] as Record<string, { attack?: number; rangedAttack?: number }>)[part.boost] : undefined;
      if (part.type === ATTACK) melee += ATTACK_POWER * (boosts?.attack ?? 1);
      if (part.type === RANGED_ATTACK) ranged += RANGED_ATTACK_POWER * (boosts?.rangedAttack ?? 1);
    }
    return { pos: hostile.pos, melee, ranged, step: canStep ? 1 : 0 };
  }).filter(t => t.melee || t.ranged);
  // 每名守军的近攻每轮只能打一个目标。远攻取单点和范围攻击中较高的总伤害。
  const splash = (d: number) => d <= 1 ? 1 : d === 2 ? 0.4 : d === 3 ? 0.1 : 0;
  return (tile: EntryTile, other?: EntryTile): number => {
    let sum = 0;
    for (const t of threats) {
      const a = range(tile, t.pos) - t.step;
      const b = other ? range(other, t.pos) - t.step : Infinity;
      const nearest = Math.min(a, b);
      if (nearest <= 1) sum += t.melee;
      if (nearest <= 3) sum += Math.ceil(t.ranged * Math.max(1, splash(a) + splash(b)));
    }
    return sum;
  };
}

function fullActiveBody(creep: Creep, type: BodyPartConstant): boolean {
  const count = creep.body.filter(part => part.type === type).length;
  return count > 0 && creep.getActiveBodyparts(type) === count;
}

function armorBroken(creep: Creep): boolean {
  return creep.body.some(part => part.type === TOUGH && part.hits <= 0);
}

function damageAt(towers: StructureTower[], tile: { x: number; y: number }): number {
  return towers.reduce((sum, tower) => sum + (tower.store.getUsedCapacity(RESOURCE_ENERGY) >= TOWER_ENERGY_COST ? towerPowerAt(tower, tile) : 0), 0);
}

const UNREACHABLE = 0xffff;

type ExitPaths = { distances: Uint16Array; next: Uint16Array; worstDamage: Float64Array; peaks: Float64Array[] };
const towerDamageMaps = new Map<string, Float64Array>();
function towerDamageKey(tower: StructureTower): string { return `${tower.id}:${tower.pos.roomName}:${tower.pos.x}:${tower.pos.y}:${tower.effects?.filter(e => e.effect === PWR_OPERATE_TOWER && e.ticksRemaining > 0).map(e => e.effect === PWR_OPERATE_TOWER ? e.level ?? 1 : undefined).join("|")}`; }
function towerDamageMap(tower: StructureTower): Float64Array {
  const key = towerDamageKey(tower); const old = towerDamageMaps.get(key); if (old) return old;
  const values = new Float64Array(2500);
  for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) values[x * 50 + y] = towerPowerAt(tower, { x, y });
  if (towerDamageMaps.size >= 32) towerDamageMaps.delete(towerDamageMaps.keys().next().value!);
  towerDamageMaps.set(key, values); return values;
}
const exitFrames = new WeakMap<Game, { tick: number; paths: Map<string, ExitPaths> }>();
function exitPaths(room: Room, state: TowerDrainPairState, entry: { x: number; y: number }, towers: StructureTower[]): ExitPaths {
  let exitMemo = exitFrames.get(Game);
  if (!exitMemo || exitMemo.tick !== Game.time) { exitMemo = { tick: Game.time, paths: new Map() }; exitFrames.set(Game, exitMemo); }
  const hostiles = getTickContextService().getRoomContext(room)?.getHostileCreeps() ?? room.find(FIND_HOSTILE_CREEPS);
  const key = `${room.name}:${warGeometry(room, true).signature}:${state.exitDirection}:${state.strictT3}:${entry.x}:${entry.y}:${towers.map(towerDamageKey).join(";")}:${hostiles.map(c => `${c.id}:${c.pos.x}:${c.pos.y}`).join(";")}`;
  const old = exitMemo.paths.get(key); if (old) return old;
  const value = measureSampledCpuPhase("war.exitPaths", () => measureCreepDecision(() => computeExitPaths(room, state, entry, towers)));
  if (exitMemo.paths.size >= 32) exitMemo.paths.delete(exitMemo.paths.keys().next().value!);
  exitMemo.paths.set(key, value); return value;
}
function computeExitPaths(room: Room, state: TowerDrainPairState, entry: { x: number; y: number }, towers: StructureTower[]): ExitPaths {
  const distances = new Uint16Array(2500).fill(UNREACHABLE);
  const next = new Uint16Array(2500).fill(UNREACHABLE);
  const worstDamage = new Float64Array(2500);
  const tileDamage = new Float64Array(2500).fill(-1);
  const peaks = towers.map(() => new Float64Array(2500));
  const perTower = towers.map(towerDamageMap);
  const geometry = warGeometry(room);
  const blocked = geometry.blocked.slice();
  const allowSwamps = towers.length === 0 && !state.strictT3;
  const index = (x: number, y: number): number => x * 50 + y;
  const damage = (x: number, y: number): number => {
    const at = index(x, y);
    if (tileDamage[at] < 0) tileDamage[at] = towers.reduce((sum, tower, i) => {
      return sum + perTower[i][at];
    }, 0);
    return tileDamage[at];
  };
  if (!allowSwamps) for (const at of geometry.swampTiles) blocked[at] = 1;
  for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) {
    const atExit = x === 0 || x === 49 || y === 0 || y === 49;
    const onReturnSide = state.exitDirection === LEFT ? x === 0 : state.exitDirection === RIGHT ? x === 49 : state.exitDirection === TOP ? y === 0 : y === 49;
    if (atExit && (!onReturnSide || x === 0 && y === 0 || x === 49 && y === 49 || x === 0 && y === 49 || x === 49 && y === 0)) blocked[index(x, y)] = 1;
  }
  const hostiles = getTickContextService().getRoomContext(room)?.getHostileCreeps() ?? room.find(FIND_HOSTILE_CREEPS);
  for (const hostile of hostiles) blocked[index(hostile.pos.x, hostile.pos.y)] = 1;
  const queue = new Uint16Array(2500);
  const start = index(entry.x, entry.y);
  if (blocked[start]) return { distances, next, worstDamage, peaks };
  let read = 0;
  let write = 1;
  queue[0] = start;
  distances[start] = 0;
  worstDamage[start] = damage(entry.x, entry.y);
  for (let i = 0; i < towers.length; i++) peaks[i][start] = perTower[i][start];
  while (read < write) {
    const current = queue[read++];
    const x = Math.floor(current / 50);
    const y = current % 50;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      if ((!dx && !dy) || x + dx < 0 || x + dx > 49 || y + dy < 0 || y + dy > 49) continue;
      const candidate = index(x + dx, y + dy);
      if (blocked[candidate]) continue;
      if (distances[candidate] !== UNREACHABLE && distances[candidate] !== distances[current] + 1) continue;
      const worst = Math.max(worstDamage[current], damage(x + dx, y + dy));
      if (distances[candidate] === UNREACHABLE) {
        distances[candidate] = distances[current] + 1;
        worstDamage[candidate] = worst;
        next[candidate] = current;
        for (let i = 0; i < towers.length; i++) peaks[i][candidate] = Math.max(peaks[i][current], perTower[i][candidate]);
        queue[write++] = candidate;
      } else if (worst < worstDamage[candidate]) {
        worstDamage[candidate] = worst;
        next[candidate] = current;
        for (let i = 0; i < towers.length; i++) peaks[i][candidate] = Math.max(peaks[i][current], perTower[i][candidate]);
      }
    }
  }
  return { distances, next, worstDamage, peaks };
}

/** 两条BFS退路逐格仍在近身治疗距离内才抵扣治疗；不假定绕墙后还能治疗。 */
function createLinkedExitProof(redPaths: ReturnType<typeof exitPaths>, greenPaths: ReturnType<typeof exitPaths>) {
  const cache = new Map<number, boolean>();
  return (redAt: number, greenAt: number): boolean => {
    const visited: number[] = [];
    let linked = false;
    for (let steps = 0; steps < 2500; steps++) {
      const key = redAt * 2500 + greenAt;
      const known = cache.get(key); if (known !== undefined) { linked = known; break; }
      visited.push(key);
      if (Math.max(Math.abs(Math.floor(redAt / 50) - Math.floor(greenAt / 50)), Math.abs(redAt % 50 - greenAt % 50)) > 1) break;
      const r = redPaths.distances[redAt]; const g = greenPaths.distances[greenAt];
      if (r === UNREACHABLE || g === UNREACHABLE) break;
      if (r === 0 || g === 0) { linked = Math.max(r, g) <= 1; break; }
      redAt = redPaths.next[redAt]; greenAt = greenPaths.next[greenAt];
    }
    for (const key of visited) cache.set(key, linked);
    return linked;
  };
}

/** 每次调用创建身体/塔快照；同tick补能、疲劳、堵路仍重新读取。 */
export function constrainTowerDrainBreachPath(creep: Creep, roomName: string, matrix: CostMatrix): CostMatrix {
  const state = (creep.memory as DrainMemory)._warTowerDrain;
  const room = Game.rooms[roomName];
  if (!state || state.phase !== "breaching" || state.targetRoom !== roomName || !state.attackerEntry || !room) return matrix;
  // 在房内推进时避免误踩出口。主动撤离使用独立的退路。
  if (state.strictT3) blockRoomExits(matrix);
  plainOnlyMatrix(roomName, matrix, state.strictT3 === true);
  const partner = warPartner(creep);
  if (!partner) return matrix;
  const attacker = creep.memory.role === "meleeAttacker" ? creep : partner;
  const healer = creep.memory.role === "healer" ? creep : partner;
  const threats = towerThreats(room).filter((threat) => Number.isFinite(threat.refillAt));
  const redPaths = exitPaths(room, state, state.attackerEntry, threats.map((threat) => threat.tower));
  const greenPaths = exitPaths(room, state, state.healerEntry ?? state.attackerEntry, threats.map((threat) => threat.tower));
  const heal = bodyModel(healer).heal(healer.hits);
  const sustain = state.strictT3 ? towerDrainSustain(attacker, healer, heal) : undefined;
  const evaluate = createPairExitEvaluator(attacker, healer, threats, sustain);
  const linkedExit = createLinkedExitProof(redPaths, greenPaths);
  const hostileDamage = state.strictT3 ? hostileDamageModel(room) : undefined;
  const pressure = hostileDamage && new Float64Array(2500).fill(-1);
  const pressureAt = (x: number, y: number) => {
    if (!pressure || !hostileDamage) return 0;
    const at = x * 50 + y;
    if (pressure[at] < 0) pressure[at] = hostileDamage({ x, y });
    return pressure[at];
  };
  for (let x = 1; x < 49; x++) for (let y = 1; y < 49; y++) {
    const at = x * 50 + y;
    const redSteps = redPaths.distances[at];
    if (redSteps === UNREACHABLE) { matrix.set(x, y, 0xff); continue; }
    const hostile = pressureAt(x, y);
    let guardPressure = hostile;
    let greenSteps = 0;
    const peak = threats.map((_, i) => redPaths.peaks[i][at]);
    let greenReachable = false;
    let linked = true;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const gx = x + dx; const gy = y + dy;
      if (gx < 0 || gx > 49 || gy < 0 || gy > 49) continue;
      const greenAt = gx * 50 + gy;
      if (greenPaths.distances[greenAt] === UNREACHABLE) continue;
      greenReachable = true;
      if (hostileDamage && greenAt !== at) {
        const green = pressureAt(gx, gy);
        if (green) guardPressure = Math.max(guardPressure, hostile ? hostileDamage({ x, y }, { x: gx, y: gy }) : green);
      }
      linked = linked && linkedExit(at, greenAt);
      greenSteps = Math.max(greenSteps, greenPaths.distances[greenAt]);
      for (let i = 0; i < threats.length; i++) peak[i] = Math.max(peak[i], greenPaths.peaks[i][greenAt]);
    }
    const incoming = threats.reduce((sum, threat, i) => sum + (threat.live || sustain ? peak[i] : 0), 0);
    const combined = incoming + guardPressure;
    const tooHot = sustain && combined > 0
      ? !sustain.sustainable(combined)
      : incoming > 0 && incoming >= heal;
    if (!greenReachable || tooHot || !evaluate(redSteps, greenSteps, peak, linked)) matrix.set(x, y, 0xff);
  }
  return matrix;
}

interface ConstraintLayer { at: number; blocked: readonly number[]; matrix: CostMatrix }
const constraintLayers = new Map<string, ConstraintLayer>();
function constraintLayer(creep: Creep, roomName: string, plain: boolean): { key: string; layer: ConstraintLayer } {
  const state = (creep.memory as DrainMemory)._warTowerDrain, room = Game.rooms[roomName];
  const needsConstraint = plain || !!state && state.phase === "breaching" && state.targetRoom === roomName && !!state.attackerEntry;
  const partner = needsConstraint ? warPartner(creep) : undefined;
  const body = (actor: Creep | null | undefined) => actor ? [actor.name, actor.memory.role, actor.room.name,
    actor.hits, actor.hitsMax, actor.fatigue, actor.body.map(part => [part.type, part.hits, part.boost])] : null;
  const threats = room && needsConstraint ? towerThreats(room).filter(threat => Number.isFinite(threat.refillAt)) : [];
  // 自身坐标只影响能否近身互疗；用该布尔事实，允许队伍正常前进时复用同一约束。
  const linked = !!partner && partner.room.name === creep.room.name && towerDrainPairRange(creep.pos, partner.pos) <= 1;
  const key = JSON.stringify(["towerDrain", roomName, plain, state?.phase, state?.targetRoom, state?.strictT3,
    state?.exitDirection, state?.attackerEntry, state?.healerEntry, needsConstraint ? body(creep) : null, body(partner), linked,
    room && needsConstraint && warGeometry(room, true).signature,
    threats.map(threat => [towerDamageKey(threat.tower), threat.live, threat.refillAt]),
    needsConstraint && (room ? (getTickContextService().getRoomContext(room)?.getHostileCreeps() ?? room.find(FIND_HOSTILE_CREEPS)) : undefined)?.map(actor => [actor.id, actor.pos.x, actor.pos.y, actor.fatigue,
      actor.body.map(part => [part.type, part.hits, part.boost])]),
  ]);
  const old = constraintLayers.get(key);
  if (old && old.at <= Game.time && Game.time - old.at < 5) return { key, layer: old };
  const matrix = new PathFinder.CostMatrix();
  if (plain) plainOnlyMatrix(roomName, matrix);
  constrainTowerDrainBreachPath(creep, roomName, matrix);
  const blocked: number[] = [];
  for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) if (matrix.get(x, y) >= 255) blocked.push(x * 50 + y);
  if (constraintLayers.size >= 16) constraintLayers.delete(constraintLayers.keys().next().value!);
  const layer = { at: Game.time, matrix, blocked };
  constraintLayers.set(key, layer);
  return { key, layer };
}

/** 跨 tick 复用稳定退路约束；身体、塔、守军或几何变化后换 key，实际下一步再次核对。 */
export function towerDrainMovementPolicy(creep: Creep, plain = false): Pick<MoveToTargetOptions, "cacheKey" | "costCallback" | "canMoveStep"> {
  const initial = constraintLayer(creep, creep.room.name, plain);
  return {
    cacheKey: initial.key,
    costCallback: (roomName, matrix) => {
      const { layer } = constraintLayer(creep, roomName, plain);
      for (const at of layer.blocked) matrix.set(Math.floor(at / 50), at % 50, 255);
      return matrix;
    },
    canMoveStep: position => constraintLayer(creep, position.roomName, plain).layer.matrix.get(position.x, position.y) < 255,
  };
}

/** 通用moveTo在出口会先moveOffExit再执行costCallback；新模式首步必须直接受本门约束。 */
export function moveTowerDrainBorderAttack(creep: Creep, target: RoomPosition, workRange: number): ScreepsReturnCode | undefined {
  const state = (creep.memory as DrainMemory)._warTowerDrain;
  if (!state || state.phase !== "breaching" || creep.room.name !== state.targetRoom || target.roomName !== state.targetRoom || !(creep.pos.x === 0 || creep.pos.x === 49 || creep.pos.y === 0 || creep.pos.y === 49)) return undefined;
  if (range(creep.pos, target) <= workRange) return OK;
  if (creep.fatigue > 0) return ERR_TIRED;
  const costs = new Map<number, number>();
  const matrix = { set: (x: number, y: number, value: number) => costs.set(x * 50 + y, value), get: (x: number, y: number) => costs.get(x * 50 + y) ?? 0 } as unknown as CostMatrix;
  constrainTowerDrainBreachPath(creep, state.targetRoom, matrix);
  let selected: { x: number; y: number } | undefined;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const tile = { x: creep.pos.x + dx, y: creep.pos.y + dy };
    if ((!dx && !dy) || tile.x < 1 || tile.x > 48 || tile.y < 1 || tile.y > 48 || matrix.get(tile.x, tile.y) === 0xff || !walkable(state.targetRoom, tile, Game.rooms[state.targetRoom])) continue;
    if (!selected || range(tile, target) < range(selected, target)) selected = tile;
  }
  if (!selected) return ERR_NO_PATH;
  const direction = creep.pos.getDirectionTo(new RoomPosition(selected.x, selected.y, state.targetRoom));
  if (!direction) return ERR_NO_PATH;
  clearMovementState(creep);
  return issueMove(creep, direction);
}

function walkable(roomName: string, tile: { x: number; y: number }, room: Room | undefined): boolean {
  const terrain = Game.map.getRoomTerrain(roomName).get(tile.x, tile.y);
  const roomContext = room ? getTickContextService().getRoomContext(room) : null;
  if (terrain !== 0 && !(terrain === TERRAIN_MASK_SWAMP && room && (refillableTowers(room).length === 0 || (roomContext?.getStructuresByType(STRUCTURE_ROAD) ?? room.find(FIND_STRUCTURES)).some((s) => s.structureType === STRUCTURE_ROAD && s.pos.x === tile.x && s.pos.y === tile.y)))) return false;
  if (!room) return true;
  const blocked = (roomContext?.getStructures() ?? room.find(FIND_STRUCTURES)).some((structure) => structure.pos.x === tile.x && structure.pos.y === tile.y && !isWalkableStructure(structure));
  const natural = (roomContext?.getSources() ?? room.find(FIND_SOURCES)).some((s) => s.pos.x === tile.x && s.pos.y === tile.y)
    || (roomContext?.getMinerals() ?? room.find(FIND_MINERALS)).some((s) => s.pos.x === tile.x && s.pos.y === tile.y)
    || (roomContext?.getDeposits() ?? room.find(FIND_DEPOSITS)).some((s) => s.pos.x === tile.x && s.pos.y === tile.y);
  return !blocked && !natural && !(roomContext?.getHostileCreeps() ?? room.find(FIND_HOSTILE_CREEPS)).some((creep) => creep.pos.x === tile.x && creep.pos.y === tile.y);
}

type EntryTile = { x: number; y: number };
interface EntryCandidate { attacker: EntryTile; healer: EntryTile; score: number; open: boolean; safe: boolean; gap?: EntryTile }

function entryTerrain(roomName: string): Uint8Array { return warTerrain(roomName); }

/** 内区连通性只作入口选择依据，不缓存或代替塔伤、身体和执行矩阵许可。 */
const entryGraphs = new Map<string, { canStand(tile: EntryTile): boolean; component(tile: EntryTile): number }>();
function entryRoomGraph(roomName: string, room: Room | undefined, forcePlain = false, ignoreCreeps = false,
  excludeRim?: DirectionConstant) {
  const structuresKey = room ? warGeometry(room, true).signature : "unseen";
  const plain = forcePlain || !!room && refillableTowers(room).length > 0;
  const sites = room?.find(FIND_CONSTRUCTION_SITES) ?? [];
  const hostiles = ignoreCreeps ? [] : room?.find(FIND_HOSTILE_CREEPS) ?? [];
  const key = `${warTerrainVersion(roomName)}:${roomName}:${structuresKey}:${plain}:${room?.controller?.pos?.x}:${room?.controller?.pos?.y}:${sites.filter(s => s.my && !isWalkableConstructionSite(s)).map(s => `${s.pos.x}:${s.pos.y}`).sort().join("|")}:${hostiles.map(c => `${c.pos.x}:${c.pos.y}`).sort().join("|")}`;
  const cacheKey = excludeRim ? key + ":inner:" + excludeRim : key;
  const old = entryGraphs.get(cacheKey); if (old) return old;
  const terrain = entryTerrain(roomName);
  const structures = room ? warGeometry(room).structures : [];
  const roads = new Set(structures.filter(s => s.structureType === STRUCTURE_ROAD).map(s => s.pos.x * 50 + s.pos.y));
  const allowSwamps = !forcePlain && (!room || refillableTowers(room).length === 0);
  const passable = new Uint8Array(2500);
  for (let x = 0; x < 50; x++) for (let y = 0; y < 50; y++) {
    const value = terrain[x * 50 + y];
    if (value === 0 || value === TERRAIN_MASK_SWAMP && (allowSwamps || roads.has(x * 50 + y))) passable[x * 50 + y] = 1;
  }
  for (const structure of structures) if (structure.structureType === STRUCTURE_PORTAL || !isWalkableStructure(structure)) passable[structure.pos.x * 50 + structure.pos.y] = 0;
  if (room?.controller?.pos) passable[room.controller.pos.x * 50 + room.controller.pos.y] = 0;
  if (room) for (const site of room.find(FIND_CONSTRUCTION_SITES)) if (site.my && !isWalkableConstructionSite(site)) passable[site.pos.x * 50 + site.pos.y] = 0;
  if (room) for (const object of [...room.find(FIND_SOURCES), ...room.find(FIND_MINERALS), ...room.find(FIND_DEPOSITS), ...hostiles]) {
    passable[object.pos.x * 50 + object.pos.y] = 0;
  }
  // 入口内侧第一排可能横跨整段出口。仅在验证直接入口时剔除这一排，
  // 避免一处斜角缺口让隔着十几格厚墙的入口也被判为可直接深入。
  if (excludeRim) for (let i = 1; i <= 48; i++) {
    const at = excludeRim === LEFT ? 50 + i : excludeRim === RIGHT ? 48 * 50 + i
      : i * 50 + (excludeRim === TOP ? 1 : 48);
    passable[at] = 0;
  }
  const components = new Uint16Array(2500);
  const queue = new Uint16Array(2500);
  let component = 0;
  // 0/49帧末会迁房，不能把边界当作绕开死袋的横向通道。
  for (let x = 1; x < 49; x++) for (let y = 1; y < 49; y++) {
    const start = x * 50 + y;
    if (!passable[start] || components[start]) continue;
    components[start] = ++component;
    let read = 0; let write = 1; queue[0] = start;
    while (read < write) {
      const current = queue[read++]; const cx = Math.floor(current / 50); const cy = current % 50;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const nx = cx + dx; const ny = cy + dy;
        if ((!dx && !dy) || nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
        const at = nx * 50 + ny;
        if (!passable[at] || components[at]) continue;
        components[at] = component; queue[write++] = at;
      }
    }
  }
  const result = {
    canStand: (tile: EntryTile): boolean => tile.x >= 0 && tile.x < 50 && tile.y >= 0 && tile.y < 50 && passable[tile.x * 50 + tile.y] === 1,
    component: (tile: EntryTile): number => tile.x >= 1 && tile.x <= 48 && tile.y >= 1 && tile.y <= 48 ? components[tile.x * 50 + tile.y] : 0,
  };
  if (entryGraphs.size >= 32) entryGraphs.delete(entryGraphs.keys().next().value!);
  entryGraphs.set(cacheKey, result); return result;
}

function evaluateEntries(state: TowerDrainPairState, attacker: Creep, healer: Creep, room: Room, confirmTopology = false) {
  const direction = state.exitDirection!;
  const sourceName = state.retreatRoom!;
  const target = entryRoomGraph(room.name, room, state.strictT3 === true, confirmTopology);
  const task = Memory.data?.war?.[room.name];
  const ignored = task && attacker.memory.configName?.startsWith(`${task.sourceRoom}:war:${task.targetRoom}:`) ? task.rebuildIgnoreStructureIds : undefined;
  const coreTypes: StructureConstant[] = [STRUCTURE_SPAWN, STRUCTURE_TOWER, STRUCTURE_STORAGE, STRUCTURE_TERMINAL, STRUCTURE_INVADER_CORE];
  const hostileStructures = room.find(FIND_HOSTILE_STRUCTURES);
  const structures = hostileStructures.filter(s => s.structureType !== STRUCTURE_RAMPART
    && s.structureType !== STRUCTURE_CONTROLLER && s.structureType !== STRUCTURE_KEEPER_LAIR && isRebuildStructureRelevant(s, ignored));
  const cores = structures.filter(s => coreTypes.includes(s.structureType));
  const ramparts = hostileStructures.filter(s => s.structureType === STRUCTURE_RAMPART && isRebuildStructureRelevant(s, ignored));
  // 核心清完后仍须能抵达合法清场目标；中性墙不成为独立目标。
  const objectives: Array<{ pos: RoomPosition }> = cores.length ? cores : structures.length ? structures
    : ramparts.length ? ramparts : room.find(FIND_HOSTILE_CREEPS).filter(hostile => hostile.owner?.username !== "Source Keeper");
  const openComponents = new Set<number>();
  for (const objective of objectives) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const component = target.component({ x: objective.pos.x + dx, y: objective.pos.y + dy });
    if (component) openComponents.add(component);
  }
  const inward = opposite(direction);
  const offsets: Record<number, [number, number]> = { 1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1] };
  // 双人同步离开边界后，攻击手可先穿单格，治疗跟进原格。这里只证明有路，
  // 入口仍需通过动态连通、承伤和撤退检查，执行时再核实占位。
  const inner = state.strictT3 && !confirmTopology && cores.length
    ? entryRoomGraph(room.name, room, true, true, direction) : undefined;
  const coreComponents = new Set<number>();
  if (inner) for (const core of cores) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const component = inner.component({ x: core.pos.x + dx, y: core.pos.y + dy });
    if (component) coreComponents.add(component);
  }
  const directGap = (red: EntryTile, green: EntryTile): EntryTile | undefined => {
    if (!inner || !coreComponents.size) return;
    const [dx, dy] = offsets[inward];
    if (![red, green].every(p => target.canStand({x:p.x + dx, y:p.y + dy}))) return;
    for (const side of [0, -1, 1]) {
      const p = { x: red.x + 2 * dx + side * dy, y: red.y + 2 * dy + side * dx };
      if (target.canStand(p) && coreComponents.has(inner.component(p))) return p;
    }
  };
  const pairOpen = (red: EntryTile, green: EntryTile): boolean => [inward, ((inward + 6) % 8 + 1) as DirectionConstant, (inward % 8 + 1) as DirectionConstant].some(step => {
    const [dx, dy] = offsets[step];
    return [red, green].every(tile => openComponents.has(target.component({ x: tile.x + dx, y: tile.y + dy })));
  });
  const currentOpen = attacker.room.name === room.name && healer.room.name === room.name
    && (openComponents.has(target.component(attacker.pos)) && openComponents.has(target.component(healer.pos)) || pairOpen(attacker.pos, healer.pos));
  // 静态复核只回答现有入口是否真的封死，不可据此选择新入口或放行移动。
  if (confirmTopology) return { best: undefined, currentOpen };
  const source = entryRoomGraph(sourceName, Game.rooms[sourceName]);
  const anchor = (member: Creep, entry: EntryTile | undefined): EntryTile | undefined => member.room.name === sourceName
    ? { x: Math.max(1, Math.min(48, member.pos.x)), y: Math.max(1, Math.min(48, member.pos.y)) }
    : entry && outsideTile(entry, direction, true);
  const anchors = [anchor(attacker, state.attackerEntry), anchor(healer, state.healerEntry)];
  const towers = refillableTowers(room);
  const hostileDamage = state.strictT3 ? hostileDamageModel(room) : undefined;
  const healing = bodyModel(healer).heal(healer.hits);
  let best: EntryCandidate | undefined;
  const priority = (c: EntryCandidate) => c.open && c.safe ? (c.gap ? 2 : 1) : 0;
  for (let coordinate = 1; coordinate < 48; coordinate++) {
    let red = borderTile(direction, coordinate);
    let green = borderTile(direction, coordinate + 1);
    if (![red, green].every(tile => target.canStand(tile) && source.canStand(outsideTile(tile, direction)) && source.canStand(outsideTile(tile, direction, true)))) continue;
    const sourceComponent = source.component(outsideTile(red, direction, true));
    if (!sourceComponent || source.component(outsideTile(green, direction, true)) !== sourceComponent
      || anchors.some(tile => tile && source.component(tile) !== sourceComponent)) continue;
    let gap = directGap(red, green);
    if (!gap && inner) {
      gap = directGap(green, red);
      if (gap) [red, green] = [green, red];
    }
    const worst = Math.max(towers.reduce((sum, tower) => sum + towerPowerAt(tower, red), 0), towers.reduce((sum, tower) => sum + towerPowerAt(tower, green), 0));
    if (hostileDamage && Math.max(damageAfterTough(attacker.body, worst + hostileDamage(red)),
      damageAfterTough(healer.body, worst + hostileDamage(green))) > healing) continue;
    const travel = attacker.room.name === sourceName && healer.room.name === sourceName
      ? range(attacker.pos, outsideTile(red, direction, true)) + range(healer.pos, outsideTile(green, direction, true)) : 0;
    const score = worst * 1000 + travel;
    const candidate = { attacker: red, healer: green, score, gap, open: pairOpen(red, green), safe: worst * 2 + DAMAGE_RESERVE < Math.min(attacker.hits, healer.hits) };
    if (!best || priority(candidate) > priority(best) || priority(candidate) === priority(best) && score < best.score) best = candidate;
  }
  return { best, currentOpen, currentGap: state.attackerEntry && state.healerEntry && directGap(state.attackerEntry, state.healerEntry) };
}

function chooseEntry(state: TowerDrainPairState, attacker: Creep, healer: Creep, room: Room, evaluation = evaluateEntries(state, attacker, healer, room)): boolean {
  const best = evaluation.best;
  if (!best) return false;
  if (state.attackerEntry && state.healerEntry && (range(state.attackerEntry, best.attacker) > 0 || range(state.healerEntry, best.healer) > 0)) state.entrySelectedAt = Game.time;
  state.attackerEntry = best.attacker;
  state.healerEntry = best.healer;
  return true;
}

function move(creep: Creep, tile: { x: number; y: number }, roomName: string, avoidExitTiles = false): void {
  if (creep.room.name !== roomName || range(creep.pos, tile) === 0 || creep.fatigue > 0) return;
  clearMovementState(creep);
  moveToTarget(creep, new RoomPosition(tile.x, tile.y, roomName), 0, avoidExitTiles ? { ...MOVE_OPTIONS, avoidExitTiles: true } : MOVE_OPTIONS);
}

function moveAcross(creep: Creep, direction: DirectionConstant): void {
  if (creep.fatigue > 0 || creep.getActiveBodyparts(MOVE) <= 0) return;
  clearMovementState(creep);
  issueMove(creep, direction);
}

/** Engine按hits从身体尾端回填；部分存活的HEAL/MOVE仍完整生效。 */
function bodyModel(creep: Creep) {
  const moves = new Float64Array(creep.body.length + 1);
  const heals = new Float64Array(creep.body.length + 1);
  for (let living = 1; living <= creep.body.length; living++) {
    const part = creep.body[creep.body.length - living];
    const boost = part.boost ? (BOOSTS[part.type] as Record<string, { fatigue?: number; heal?: number }>)[part.boost] : undefined;
    moves[living] = moves[living - 1] + (part.type === MOVE && part.hits > 0 ? boost?.fatigue ?? 1 : 0);
    heals[living] = heals[living - 1] + (part.type === HEAL && part.hits > 0 ? HEAL_POWER * (boost?.heal ?? 1) : 0);
  }
  const weight = creep.body.filter((part) => part.type !== MOVE && part.type !== CARRY).length;
  const alive = (hits: number): number => Math.max(0, Math.min(creep.body.length, Math.ceil(hits / 100)));
  return { moves: (hits: number) => moves[alive(hits)], heal: (hits: number) => heals[alive(hits)],
    cadence: (hits: number) => moves[alive(hits)] > 0 ? Math.max(1, Math.ceil(weight / moves[alive(hits)])) : Infinity };
}

/**
 * 总缺血S的保守递推：等长身体、近身治疗较伤者，至少治疗min(H,S/2)。
 * 每座塔一轮只可攻击一个成员，按两条已知退路上的较高伤害计入S。
 * 将S全压到任一成员，取得MOVE/HEAL下界；最后两轮跨房不抵扣治疗。
 */
function createPairExitEvaluator(attacker: Creep, healer: Creep, threats: TowerThreat[],
  sustain?: ReturnType<typeof towerDrainSustain>) {
  const red = bodyModel(attacker); const green = bodyModel(healer);
  const initial = attacker.hitsMax - attacker.hits + healer.hitsMax - healer.hits;
  const canHeal = attacker.room.name === healer.room.name && towerDrainPairRange(attacker.pos, healer.pos) <= 1 && attacker.hitsMax === healer.hitsMax;
  const cache = new Map<string, boolean>();
  return (redSteps: number, greenSteps: number, peak: number[], linked: boolean): boolean => {
    if (redSteps === UNREACHABLE || greenSteps === UNREACHABLE) return false;
    const key = `${redSteps}:${greenSteps}:${linked}:${peak.join(',')}`;
    const known = cache.get(key); if (known !== undefined) return known;
    const exposure = (redHits: number, greenHits: number): { horizon: number; crossWait: number } => {
      const cadence = Math.max(red.cadence(redHits), green.cadence(greenHits));
      const wait = Math.max(Math.ceil(attacker.fatigue / Math.max(1, 2 * red.moves(redHits))), Math.ceil(healer.fatigue / Math.max(1, 2 * green.moves(greenHits))));
      const crossWait = Math.max(2, 2 * cadence);
      return { horizon: wait + Math.max(redSteps, greenSteps) * cadence + crossWait, crossWait };
    };
    let { horizon, crossWait } = exposure(attacker.hits, healer.hits);
    if (sustain && horizon <= 1500 && sustain.exitSafe(peak.reduce((a, b) => a + b, 0), horizon, linked, DAMAGE_RESERVE)) {
      cache.set(key, true);
      return true;
    }
    let safe = false;
    for (let revision = 0; revision < 52 && horizon <= 1500; revision++) {
      let deficit = initial; let worst = initial; let failed = false;
      for (let tick = 0; tick < horizon; tick++) {
        const incoming = threats.reduce((sum, threat, i) => sum + (tick >= threat.refillAt ? peak[i] : 0), 0);
        const healing = canHeal && linked && tick < horizon - crossWait ? green.heal(Math.min(healer.hits, healer.hitsMax - worst)) : 0;
        deficit = Math.max(0, deficit - Math.min(healing, deficit / 2)) + incoming;
        worst = Math.max(worst, deficit);
        if (Math.min(attacker.hitsMax, healer.hitsMax) - worst <= DAMAGE_RESERVE) { failed = true; break; }
      }
      if (failed) break;
      const redHits = Math.min(attacker.hits, attacker.hitsMax - worst);
      const greenHits = Math.min(healer.hits, healer.hitsMax - worst);
      const nextExposure = exposure(redHits, greenHits);
      const next = nextExposure.horizon;
      if (next <= horizon) { safe = true; break; }
      horizon = next; crossWait = nextExposure.crossWait;
    }
    cache.set(key, safe); return safe;
  };
}

function pairExitSafe(attacker: Creep, healer: Creep, state: TowerDrainPairState,
  sustain?: ReturnType<typeof towerDrainSustain>, landing?: readonly [EntryTile, EntryTile]): boolean {
  const room = Game.rooms[state.targetRoom];
  if (!room || !state.attackerEntry || !state.healerEntry) return false;
  const threats = towerThreats(room).filter((threat) => Number.isFinite(threat.refillAt));
  const redPaths = exitPaths(room, state, state.attackerEntry, threats.map((threat) => threat.tower));
  const greenPaths = exitPaths(room, state, state.healerEntry, threats.map((threat) => threat.tower));
  const redAt = landing?.[0] ?? (attacker.room.name === state.targetRoom ? attacker.pos : state.attackerEntry);
  const greenAt = landing?.[1] ?? (healer.room.name === state.targetRoom ? healer.pos : state.healerEntry);
  const r = redAt.x * 50 + redAt.y; const g = greenAt.x * 50 + greenAt.y;
  return createPairExitEvaluator(attacker, healer, threats, sustain)(redPaths.distances[r], greenPaths.distances[g], threats.map((_, i) => Math.max(redPaths.peaks[i][r], greenPaths.peaks[i][g])), createLinkedExitProof(redPaths, greenPaths)(r, g));
}

function healPair(healer: Creep, attacker: Creep, strictT3: boolean): void {
  const sameRoom = healer.room.name === attacker.room.name;
  const healSelf = strictT3 ? healer.hitsMax - healer.hits >= attacker.hitsMax - attacker.hits
    : healer.hits / healer.hitsMax <= attacker.hits / attacker.hitsMax;
  const target = healer.hits < healer.hitsMax && (!sameRoom || healSelf) ? healer : attacker;
  if (target === healer) {
    measureCreepIntent(() => healer.heal(healer));
  } else if (sameRoom && range(healer.pos, attacker.pos) <= 1) {
    measureCreepIntent(() => healer.heal(attacker));
  } else if (sameRoom && range(healer.pos, attacker.pos) <= 3) {
    measureCreepIntent(() => healer.rangedHeal(attacker));
  }
}

function publish(state: TowerDrainPairState, attacker: Creep, healer?: Creep): void {
  (attacker.memory as DrainMemory)._warTowerDrain = state;
  if (healer) (healer.memory as DrainMemory)._warTowerDrain = { ...state };
}

function withdraw(creep: Creep, state: TowerDrainPairState, entry: { x: number; y: number } | undefined): void {
  // 新鲜威胁把推进改为撤退时，明确撤销本成员持有的动作后重新规划。
  const receipt = getMoveIntentReceipt(creep);
  if (receipt && !cancelMoveIntent(creep, receipt)) { state.blocker = "retreat_cancel_failed"; return; }

  if (!entry || !state.retreatRoom || !state.exitDirection) { state.blocker = "missing_exit"; return; }
  if (creep.room.name === state.targetRoom) {
    const partner = warPartner(creep);
    if (partner?.room.name === state.targetRoom && towerDrainPairRange(creep.pos, partner.pos) <= 1 && (creep.fatigue > 0 || partner.fatigue > 0)) return;
    if (!walkable(state.targetRoom, entry, Game.rooms[state.targetRoom])) { state.blocker = "exit_blocked"; return; }
    if (range(creep.pos, entry) === 0) moveAcross(creep, state.exitDirection);
    else advanceAlongExit(creep, state, entry);
  } else if (creep.room.name === state.retreatRoom) {
    move(creep, outsideTile(entry, state.exitDirection, true), state.retreatRoom, true);
  } else state.blocker = "unexpected_retreat_room";
}

function advanceAlongExit(creep: Creep, state: TowerDrainPairState, entry: { x: number; y: number }): void {
  const room = Game.rooms[state.targetRoom];
  if (!room) { state.blocker = "missing_exit_vision"; return; }
  const paths = exitPaths(room, state, entry, refillableTowers(room));
  const next = paths.next[creep.pos.x * 50 + creep.pos.y];
  if (next === UNREACHABLE) { state.blocker = "exit_no_path"; return; }
  const direction = creep.pos.getDirectionTo(new RoomPosition(Math.floor(next / 50), next % 50, room.name));
  if (direction) moveAcross(creep, direction);
}

type PairPressure = (red: EntryTile, green: EntryTile) => { safe: boolean; guards: number };

/** 入场预检和实际首步使用同一对确定的落点。通用寻路矩阵仍按多种可能的跟随位置保守估算。 */
function inwardStep(attacker: Creep, healer: Creep, state: TowerDrainPairState, red: EntryTile, green: EntryTile,
  pressure?: PairPressure, sustain?: ReturnType<typeof towerDrainSustain>): DirectionConstant | undefined {
  const inward = opposite(state.exitDirection!);
  const deltas: Record<number, [number, number]> = { 1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1] };
  const costs = new Map<number, number>();
  const matrix = { set: (x: number, y: number, value: number) => costs.set(x * 50 + y, value), get: (x: number, y: number) => costs.get(x * 50 + y) ?? 0 } as unknown as CostMatrix;
  if (!pressure) constrainTowerDrainBreachPath(attacker, state.targetRoom, matrix);
  for (const direction of [inward, ((inward + 6) % 8 + 1) as DirectionConstant, (inward % 8 + 1) as DirectionConstant]) {
    const [dx, dy] = deltas[direction];
    const destinations: [EntryTile, EntryTile] = [{ x: red.x + dx, y: red.y + dy }, { x: green.x + dx, y: green.y + dy }];
    if (!destinations.every(tile => tile.x >= 1 && tile.x <= 48 && tile.y >= 1 && tile.y <= 48
      && matrix.get(tile.x, tile.y) !== 0xff && walkable(state.targetRoom, tile, Game.rooms[state.targetRoom]))) continue;
    if (pressure && (!pressure(...destinations).safe || !pairExitSafe(attacker, healer, state, sustain, destinations))) continue;
    return direction;
  }
  return undefined;
}

function inwardDepth(side: DirectionConstant, p: EntryTile): number {
  return side === LEFT ? p.x : side === RIGHT ? 49 - p.x : side === TOP ? p.y : 49 - p.y;
}

/** 只记录本队实际打过的入口墙坐标。重建会更换 ID，不能靠旧结构 ID 找回缺口。 */
export function rememberDrainWall(creep: Creep, wall: Structure): void {
  const state = creep.memory._warTowerDrain;
  if (!state?.strictT3 || state.phase !== "breaching" || !state.exitDirection ||
      state.targetRoom !== creep.room.name || wall.structureType !== STRUCTURE_WALL ||
      !creep.pos.isNearTo(wall.pos) || inwardDepth(state.exitDirection, wall.pos) > 4 ||
      inwardDepth(state.exitDirection, wall.pos) <= inwardDepth(state.exitDirection, creep.pos)) return;
  state.wallGap = { x: wall.pos.x, y: wall.pos.y, until: Game.time + 12 };
}

/** 两人实际越过同一道墙才切换为本代常规 T3 进攻。失联、低血或离房仍由耗塔状态机接管。 */
export function activeDrainTactic(creep: Creep, configured?: string): string | undefined {
  const state = creep.memory._warTowerDrain;
  if (configured !== "t3TowerDrainDuo" || !state?.strictT3 || !(state.wallGap || state.assault)) return configured;
  const partner = warPartner(creep);
  if (!partner || creep.room.name !== state.targetRoom || partner.room.name !== state.targetRoom ||
      !creep.pos.isNearTo(partner.pos) || [creep,partner].some(c => c.hits <= c.hitsMax * RETREAT_RATIO)) {
    delete state.assault;
    delete state.wallGap;
    return configured;
  }
  if (state.assault) return undefined;
  const gap = state.wallGap!, side = state.exitDirection;
  const [red,green] = creep.memory.role === "meleeAttacker" ? [creep,partner] : [partner,creep];
  if (!side || Game.time > gap.until || range(green.pos,gap) !== 0 || !range(red.pos,gap) ||
      inwardDepth(side,red.pos) <= inwardDepth(side,gap)) return configured;
  state.assault = true;
  delete state.wallGap;
  publish(state,red,green);
  return undefined;
}

/** 单格缺口不能用并排行军判定。攻击手可斜穿，治疗只跟到攻击手腾出的原格。 */
function followWallGap(creep: Creep, red: Creep, green: Creep, state: TowerDrainPairState, pressure: PairPressure): boolean {
  const room = red.room, side = state.exitDirection!;
  const depth = (p: EntryTile) => inwardDepth(side,p);
  if (state.wallGap && (state.wallGap.until < Game.time || range(state.wallGap,red.pos) > 1)) delete state.wallGap;
  if (!state.wallGap && depth(red.pos) <= 3 && room.controller?.owner && !room.controller.my) {
    const site = room.find(FIND_HOSTILE_CONSTRUCTION_SITES).find(s => s.structureType === STRUCTURE_WALL &&
      range(s.pos,red.pos) === 1 && depth(s.pos) > depth(red.pos));
    const rebuilt = site ?? room.find(FIND_STRUCTURES).find(s => s.structureType === STRUCTURE_WALL && s.hits === 1 &&
      range(s.pos,red.pos) === 1 && depth(s.pos) > depth(red.pos));
    if (rebuilt) state.wallGap = { x: rebuilt.pos.x, y: rebuilt.pos.y, until: Game.time + 12 };
  }
  const gap = state.wallGap;
  if (!gap || room.controller?.safeMode) return false;
  const barriers = room.find(FIND_STRUCTURES).filter(s => range(s.pos,gap) === 0 && !isWalkableStructure(s));
  if (barriers.length) {
    if (barriers.length !== 1 || barriers[0].structureType !== STRUCTURE_WALL || !red.pos.isNearTo(barriers[0].pos)) return false;
    if (creep === red && measureCreepIntent(() => red.attack(barriers[0])) === OK) gap.until = Game.time + 12;
    return true;
  }
  const inside = range(red.pos,gap) === 0;
  const choices: EntryTile[] = [];
  if (!inside) choices.push(gap);
  else {
    for (let x = gap.x - 1; x <= gap.x + 1; x++) for (let y = gap.y - 1; y <= gap.y + 1; y++) {
      if (depth({x,y}) > depth(gap)) choices.push({x,y});
    }
    choices.sort((a,b) => Math.abs(25-a.x)+Math.abs(25-a.y)-Math.abs(25-b.x)-Math.abs(25-b.y));
  }
  const others = [...room.find(FIND_CREEPS), ...room.find(FIND_POWER_CREEPS)];
  const next = choices.find(p => p.x > 0 && p.x < 49 && p.y > 0 && p.y < 49 &&
    walkable(room.name,p,room) && !others.some(c => c.pos && range(c.pos,p) === 0) && pressure(p,red.pos).safe);
  if (!next) return false;
  const at = creep === red ? next : red.pos;
  moveAcross(creep,creep.pos.getDirectionTo(new RoomPosition(at.x,at.y,room.name)));
  return true;
}

function leaveBreachExit(creep: Creep, attacker: Creep, healer: Creep, state: TowerDrainPairState,
  pressure?: PairPressure, sustain?: ReturnType<typeof towerDrainSustain>): boolean {
  const atEdge = (member: Creep): boolean => member.pos.x === 0 || member.pos.x === 49 || member.pos.y === 0 || member.pos.y === 49;
  if (!atEdge(attacker) && !atEdge(healer)) return false;
  const direction = inwardStep(attacker, healer, state, attacker.pos, healer.pos, pressure, sustain);
  if (direction !== undefined) {
    // 绿追红旧 0/49 会被引擎送回邻房，必须同步离开边界。
    moveAcross(creep, direction);
    state.blocker = undefined;
  } else {
    state.blocker = "exit_inward_blocked";
    if (state.strictT3) state.entrySafeSince = 0;
  }
  return true;
}

/**
 * 新模式独立在原 formation/破墙逻辑之前消费本 tick。
 * fresh 视野、塔能量、双方身体与体力每次重读；此前空塔不是继续破墙的证据。
 */
export function runTowerDrainPair(creep: Creep, targetRoom: string, partnerConfigName: string, strictT3 = false): boolean {
  requestCombatObservation(targetRoom);
  const red = creep.memory.role === "meleeAttacker";
  const partner = warPartner(creep, red ? "healer" : "meleeAttacker", partnerConfigName, true);
  if (partner && warBoostPending(partner)) return true;
  const attacker = red ? creep : partner;
  const healer = red ? partner : creep;
  let state = (attacker?.memory as DrainMemory | undefined)?._warTowerDrain ?? (creep.memory as DrainMemory)._warTowerDrain;
  if (!state || state.targetRoom !== targetRoom) state = { targetRoom, phase: "approach" };
  if (strictT3) state.strictT3 = true;
  else delete state.strictT3;
  if (!attacker || !healer || attacker.memory._warDetached || healer.memory._warDetached || partner?.memory._warPartnerConfigName !== creep.memory.configName) {
    state.phase = "retreating";
    state.blocker = "partner_missing";
    (creep.memory as DrainMemory)._warTowerDrain = state;
    if (!red && creep.hits < creep.hitsMax) measureCreepIntent(() => creep.heal(creep));
    withdraw(creep, state, red ? state.attackerEntry : state.healerEntry);
    return true;
  }
  const squad = warSquad(attacker, healer);
  if (squad) registerSquadMovement(squad);
  const room = Game.rooms[targetRoom];
  if (room?.controller?.my) { state.blocker = "target_owned"; publish(state, attacker, healer); return true; }
  if (creep === healer) healPair(healer, attacker, strictT3);
  if (state.retreatRoom && directionToRoom(targetRoom, state.retreatRoom) === undefined) {
    delete state.retreatRoom; delete state.exitDirection; delete state.attackerEntry; delete state.healerEntry;
    delete state.reselectRequested; delete state.entrySelectedAt;
    state.phase = "approach"; state.blocker = undefined;
  }
  const route = parseEncodedRouteRooms(attacker.memory.roleArgs?.[1]);
  const plannedIngress = route[route.length - 1] === targetRoom ? route[route.length - 2] : undefined;
  const outsideMember = [attacker, healer].find(member => member.room.name !== targetRoom
    && (!plannedIngress || member.room.name === plannedIngress) && directionToRoom(targetRoom, member.room.name));
  if (!state.retreatRoom && outsideMember) {
    state.retreatRoom = outsideMember.room.name;
    state.exitDirection = directionToRoom(targetRoom, state.retreatRoom);
  }
  if (!state.retreatRoom && attacker.room.name !== targetRoom) {
    // 尚在路上：原双人 travel 继续负责途经房。
    state.phase = "approach"; state.blocker = undefined;
    publish(state, attacker, healer);
    return false;
  }
  if (!state.retreatRoom || !state.exitDirection) { state.blocker = "missing_exit"; publish(state, attacker, healer); return true; }
  const bothOutside = attacker.room.name === state.retreatRoom && healer.room.name === state.retreatRoom;
  const bothInside = attacker.room.name === targetRoom && healer.room.name === targetRoom;
  const memberInside = attacker.room.name === targetRoom || healer.room.name === targetRoom;
  let entryEvaluation: ReturnType<typeof evaluateEntries> | undefined;
  const readEntries = () => entryEvaluation ?? (entryEvaluation = evaluateEntries(state, attacker, healer, room!));
  if (memberInside) state.enteredAt ??= Game.time;
  if (!bothOutside && !memberInside && state.enteredAt === undefined) {
    // 红先到最后邻房时，绿仍须沿原 route 追上，不能因已记退房房间而停在前一房。
    state.phase = "approach";
    publish(state, attacker, healer);
    return false;
  }
  if (room && (!state.attackerEntry || !state.healerEntry)) chooseEntry(state, attacker, healer, room, readEntries());
  if (!state.attackerEntry || !state.healerEntry) { state.blocker = room ? "no_safe_exit" : "target_not_visible"; publish(state, attacker, healer); return true; }
  // 单人跨房成功或被挡后先全队退回1/48重排；补跨会与另一人的边缘自动退出互换房间。
  if (memberInside && !bothInside) state.phase = "retreating";
  const towers = room ? activeTowers(room) : [];
  state.towerEnergy = towers.reduce((sum, tower) => sum + tower.store.getUsedCapacity(RESOURCE_ENERGY), 0);
  state.attackerDamage = room ? damageAt(towers, attacker.room.name === targetRoom ? attacker.pos : state.attackerEntry) : undefined;
  state.healerDamage = room ? damageAt(towers, healer.room.name === targetRoom ? healer.pos : state.healerEntry) : undefined;
  const healPower = bodyModel(healer).heal(healer.hits);
  const hostileDamage = strictT3 && room ? hostileDamageModel(room) : undefined;
  const sustain = strictT3 ? towerDrainSustain(attacker, healer, healPower) : undefined;
  const potential = room ? refillableTowers(room) : [];
  const pressure: PairPressure | undefined = sustain && hostileDamage ? (red, green) => {
    const towers = potential.reduce((sum, tower) => sum + Math.max(towerPowerAt(tower, red), towerPowerAt(tower, green)), 0);
    const guards = hostileDamage(red, green);
    const combined = towers + guards;
    const safe = !combined || sustain.sustainable(combined) || (guards > 0 &&
      range(red, state.attackerEntry!) <= 1 && range(green, state.healerEntry!) <= 1 &&
      sustain.sustainable(towers) && sustain.canHoldExit(combined, DAMAGE_RESERVE));
    return { safe, guards };
  } : undefined;
  const here = bothInside ? pressure?.(attacker.pos, healer.pos) : undefined;
  const canSustain = here?.safe === true;
  const hostilePressure = !!here?.guards && !canSustain;
  const brokenArmor = strictT3 && !canSustain && (armorBroken(attacker) || armorBroken(healer));
  const unsafe = brokenArmor || here?.safe === false || attacker.getActiveBodyparts(MOVE) <= 0 || healer.getActiveBodyparts(MOVE) <= 0 || healer.getActiveBodyparts(HEAL) <= 0
    || attacker.hits <= attacker.hitsMax * RETREAT_RATIO || healer.hits <= healer.hitsMax * RETREAT_RATIO
    || !pairExitSafe(attacker, healer, state, sustain);
  if (!bothOutside && (unsafe || !room)) {
    state.phase = "retreating";
    if (strictT3 && memberInside) state.entrySafeSince = 0;
  }
  if (bothInside && !unsafe && (attacker.fatigue > 0 || healer.fatigue > 0) && state.phase !== "retreating") {
    state.blocker = "pair_fatigued";
    publish(state, attacker, healer);
    return true;
  }
  // 源房横向换入口也可能穿沼泽；双方已离边后，一员疲劳时不能让另一员继续走散。
  if (bothOutside && [attacker, healer].every(member => member.pos.x > 0 && member.pos.x < 49 && member.pos.y > 0 && member.pos.y < 49)
    && (attacker.fatigue > 0 || healer.fatigue > 0)) {
    state.blocker = "pair_fatigued";
    publish(state, attacker, healer);
    return true;
  }
  // 两个role共享同帧状态；重选当tick都不跨房，下一tick按新入口重算完整安全门。
  if (state.entrySelectedAt === Game.time) {
    state.blocker = "entry_reselected";
    publish(state, attacker, healer);
    return true;
  }
  if (state.reselectRequested) {
    state.phase = bothOutside ? "recovering" : "retreating";
    const staged = bothOutside && range(attacker.pos, outsideTile(state.attackerEntry, state.exitDirection, true)) === 0
      && range(healer.pos, outsideTile(state.healerEntry, state.exitDirection, true)) === 0;
    const recovered = attacker.hits === attacker.hitsMax && healer.hits === healer.hitsMax
      && fullActiveBody(attacker, ATTACK) && fullActiveBody(attacker, MOVE) && fullActiveBody(healer, HEAL) && fullActiveBody(healer, MOVE)
      && attacker.fatigue === 0 && healer.fatigue === 0;
    if (!staged || !recovered || !room) {
      state.blocker = "entry_reselection_retreat";
      withdraw(creep, state, creep === attacker ? state.attackerEntry : state.healerEntry);
      publish(state, attacker, healer);
      return true;
    }
    const evaluation = readEntries();
    if (!evaluation.best?.safe) {
      state.blocker = "no_safe_exit";
      publish(state, attacker, healer);
      return true;
    }
    // 开放替代消失时仍可选择安全的必要突破入口，但不能拿旧许可重入。
    chooseEntry(state, attacker, healer, room, evaluation);
    delete state.reselectRequested;
    state.phase = "approach";
    state.blocker = state.entrySelectedAt === Game.time ? "entry_reselected" : undefined;
    publish(state, attacker, healer);
    return true;
  }
  if (state.phase === "retreating" || state.phase === "recovering") {
    state.phase = bothOutside ? "recovering" : "retreating";
    const recovered = bothOutside && attacker.hits === attacker.hitsMax && healer.hits === healer.hitsMax && fullActiveBody(attacker, MOVE) && fullActiveBody(healer, MOVE) && fullActiveBody(healer, HEAL) && attacker.fatigue === 0 && healer.fatigue === 0;
    if (!recovered) {
      state.blocker = hostilePressure ? "hostile_pressure" : brokenArmor ? "tough_broken" : unsafe ? "healing_or_body" : undefined;
      withdraw(creep, state, creep === attacker ? state.attackerEntry : state.healerEntry);
      publish(state, attacker, healer);
      return true;
    }
    state.phase = "approach";
  }
  if (!room) { state.blocker = "target_not_visible"; withdraw(creep, state, creep === attacker ? state.attackerEntry : state.healerEntry); publish(state, attacker, healer); return true; }
  const canFire = towers.some((tower) => tower.store.getUsedCapacity(RESOURCE_ENERGY) >= TOWER_ENERGY_COST);
  state.healingPower = bodyModel(healer).heal(healer.hits);
  const canAdvance = strictT3 ? canSustain || (!canFire && potential.length === 0) : !canFire || Math.max(state.attackerDamage ?? Infinity, state.healerDamage ?? Infinity) < state.healingPower;
  if (canAdvance && bothInside && !unsafe) {
    // 只在旧入口附近检查死袋；各候选共享本次两房连通图，不逐入口运行寻路。
    if (range(attacker.pos, state.attackerEntry) <= 2 && range(healer.pos, state.healerEntry) <= 2) {
      const evaluation = readEntries();
      // 沿边相通不等于当前站位可以穿墙。只有旧墙还在、改道比继续拆更快时，
      // 才打破旧锁定。1 血重建墙和刚打开的缺口仍使用原来的连续斜穿逻辑。
      const gap = state.wallGap;
      const oldWall = strictT3 && canSustain && gap && gap.until >= Game.time &&
        range(gap, attacker.pos) === 1 && evaluation.best?.gap && evaluation.best.safe && evaluation.best.open
        ? room.find(FIND_STRUCTURES).find(s => s.structureType === STRUCTURE_WALL && range(s.pos, gap) === 0) : undefined;
      let detour = false;
      if (oldWall && evaluation.best) {
        const travel = range(state.attackerEntry, evaluation.best.attacker) + 6;
        if (oldWall.hits > effectivePower(attacker.body, ATTACK) * travel) {
          const nearby = evaluation.currentGap;
          if (nearby && range(attacker.pos, nearby) === 1 && pressure?.(nearby, attacker.pos).safe) {
            state.wallGap = { ...nearby, until: Game.time + 12 };
            delete attacker.memory._warBreachTargetId;
          } else if (!nearby && range(state.attackerEntry, evaluation.best.attacker) > 1) {
            detour = true;
            delete state.wallGap;
            delete attacker.memory._warBreachTargetId;
          }
        }
      }
      // 远处移动中的维修工可能短暂截断单格通道。可持续承伤时，只有固定障碍也封死才换入口。
      if (detour || (!evaluation.currentOpen && evaluation.best?.open && evaluation.best.safe
        && (!strictT3 || !canSustain || !evaluateEntries(state, attacker, healer, room, true).currentOpen))) {
        state.reselectRequested = true;
        state.phase = "retreating";
        state.blocker = "entry_reselection_retreat";
        withdraw(creep, state, creep === attacker ? state.attackerEntry : state.healerEntry);
        publish(state, attacker, healer);
        return true;
      }
    }
    state.phase = "breaching";
    if (towerDrainPairRange(attacker.pos, healer.pos) > 1) {
      state.blocker = "pair_regrouping";
      publish(state, attacker, healer);
      if (creep === healer) {
        const borderMove = moveTowerDrainBorderAttack(healer, attacker.pos, 1);
        if (borderMove === undefined) moveToTarget(healer, attacker, 1, { ...MOVE_OPTIONS, ...towerDrainMovementPolicy(healer, true) });
      }
      publish(state, attacker, healer);
      return true;
    }
    if (leaveBreachExit(creep, attacker, healer, state, pressure, sustain)) { publish(state, attacker, healer); return true; }
    if (strictT3 && pressure && followWallGap(creep, attacker, healer, state, pressure)) {
      delete state.blocker;
      publish(state, attacker, healer);
      return true;
    }
    // 开放地形或塔已被耗至低威胁（全部可补能塔贴脸齐射 + 房内敌军总火力仍可永动扛住）时，
    // 解除出口耗塔锁，直接转入本代常规 T3 突击（若后续受损/失联会由 activeDrainTactic 自动回退）。
    if (strictT3 && sustain && !state.wallGap && !brokenArmor
        && state.enteredAt !== undefined && Game.time - state.enteredAt >= 15) {
      const closeTowerRaw = potential.reduce((sum, tower) => sum + towerPowerAt(tower, tower.pos), 0);
      const roomHostileRaw = room.find(FIND_HOSTILE_CREEPS).reduce((sum, hostile) => {
        if (hostile.owner.username === "Source Keeper") return sum;
        let power = 0;
        for (const part of hostile.body ?? []) {
          if (part.hits <= 0) continue;
          const boost = part.boost ? (BOOSTS[part.type] as Record<string, { attack?: number; rangedAttack?: number }>)[part.boost] : undefined;
          if (part.type === ATTACK) power += ATTACK_POWER * (boost?.attack ?? 1);
          else if (part.type === RANGED_ATTACK) power += RANGED_ATTACK_POWER * (boost?.rangedAttack ?? 1);
        }
        return sum + power;
      }, 0);
      if (sustain.sustainable(closeTowerRaw + roomHostileRaw)) {
        state.assault = true;
      }
    }
    state.blocker = undefined;
    publish(state, attacker, healer);
    return false;
  }
  if (state.phase === "breaching" && !canAdvance) state.phase = "retreating";
  if (state.phase === "retreating") {
    withdraw(creep, state, creep === attacker ? state.attackerEntry : state.healerEntry);
    publish(state, attacker, healer);
    return true;
  }
  const entry = creep === attacker ? state.attackerEntry : state.healerEntry;
  if (bothOutside) {
    if (![state.attackerEntry, state.healerEntry].every((tile) => walkable(targetRoom, tile, room)
      && walkable(state.retreatRoom!, outsideTile(tile, state.exitDirection!), Game.rooms[state.retreatRoom!])
      && walkable(state.retreatRoom!, outsideTile(tile, state.exitDirection!, true), Game.rooms[state.retreatRoom!]))) {
      if (!chooseEntry(state, attacker, healer, room, readEntries())) { state.blocker = "no_safe_exit"; publish(state, attacker, healer); return true; }
      // 新入口的动态伤害要下一次按新坐标完整重算；本次不发送穿房意图。
      state.blocker = "entry_reselected";
      publish(state, attacker, healer);
      return true;
    }
    // 入房也预留两轮受击；没有 fresh 目标视野时绝不盲穿出口。
    const admissionDamage = Math.max(potential.reduce((sum, tower) => sum + towerPowerAt(tower, state.attackerEntry!), 0), potential.reduce((sum, tower) => sum + towerPowerAt(tower, state.healerEntry!), 0));
    // 两人尚未到源房集结点时仍要允许靠拢，不能因当前互疗距离而把改道当成危险。
    const entryUnsafe = !!pressure && towerDrainPairRange(attacker.pos, healer.pos) <= 1
      && !pressure(state.attackerEntry, state.healerEntry).safe;
    if (entryUnsafe || attacker.hits < attacker.hitsMax || healer.hits < healer.hitsMax || !fullActiveBody(attacker, ATTACK) || !fullActiveBody(attacker, MOVE) || !fullActiveBody(healer, HEAL) || !fullActiveBody(healer, MOVE) || admissionDamage * 2 + DAMAGE_RESERVE >= Math.min(attacker.hits, healer.hits) || attacker.fatigue > 0 || healer.fatigue > 0) {
      if (strictT3 && entryUnsafe) state.entrySafeSince = 0;
      state.blocker = "entry_damage_or_healing";
      state.phase = "recovering";
      // source0/49也会自动迁房；拒绝再入时先回source1/48，不能假称边界hold能留在原房。
      withdraw(creep, state, entry);
      publish(state, attacker, healer);
      return true;
    }
    const redOutside = outsideTile(state.attackerEntry, state.exitDirection, true);
    const greenOutside = outsideTile(state.healerEntry, state.exitDirection, true);
    const ready = range(attacker.pos, redOutside) === 0 && range(healer.pos, greenOutside) === 0;
    if (ready && pressure) {
      if (inwardStep(attacker, healer, state, state.attackerEntry, state.healerEntry, pressure, sustain) === undefined) {
        state.entrySafeSince = 0;
        state.blocker = "exit_inward_blocked";
        publish(state, attacker, healer);
        return true;
      }
      if (state.entrySafeSince !== undefined) {
        if (!state.entrySafeSince) state.entrySafeSince = Game.time;
        if (Game.time - state.entrySafeSince < 2) {
          state.blocker = "entry_rechecking";
          publish(state, attacker, healer);
          return true;
        }
        delete state.entrySafeSince;
      }
    }
    if (ready) { state.phase = "draining"; moveAcross(creep, opposite(state.exitDirection)); }
    else move(creep, outsideTile(entry, state.exitDirection, true), state.retreatRoom, true);
  } else if (creep.room.name === targetRoom) {
    state.phase = "draining";
    if (range(creep.pos, entry) > 0) advanceAlongExit(creep, state, entry);
  } else if (creep.room.name === state.retreatRoom && towerDrainPairRange(attacker.pos, healer.pos) <= 2 && creep.fatigue === 0) {
    if (range(creep.pos, outsideTile(entry, state.exitDirection)) === 0) moveAcross(creep, opposite(state.exitDirection));
    else move(creep, outsideTile(entry, state.exitDirection), state.retreatRoom);
  }
  state.blocker = undefined;
  publish(state, attacker, healer);
  return true;
}
