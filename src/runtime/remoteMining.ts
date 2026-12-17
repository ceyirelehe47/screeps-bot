import { creepEnergyCapacity } from "@/runtime/spawnEnergy";
import { runIsolatedRoomOperation } from "@/runtime/runtimeIsolation";
import { createOutboundLifecycle, orderOutboundWork } from "@/runtime/outboundMissionLifecycle";
import { earlyRemoteMiningEnabled } from "@/runtime/openingRemoteEconomy";
import { getHarvesterBody } from "@/config/spawnProfiles";
import { retireCreep } from "@/runtime/retirement";
import { isDue } from "@/runtime/cadence";
import { searchPlanningPath } from "@/movement/pathSearch";
import { replaceSpawnQueue } from "@/runtime/spawnRequests";
import { getCreepConfigService, getMemoryService, getTickContextService } from "@/runtime/runtimeServices";
import { isOwnedManagedRoom } from "@/runtime/roomTypes";
import { canStartOutboundMission } from "@/runtime/outboundMissionPolicy";
import { requestRemoteObservation } from "@/runtime/powerBankObserver";
import { remoteGuardEnemy } from "@/runtime/remoteMiningMissionPolicy";
import { claimHeavyPlanningSlot, hasPlanningCpuHeadroom } from "@/runtime/planningCpuBudget";
import { assessRemoteThreat, REMOTE_CORE_BUSTER_MIN_CAPACITY } from "@/runtime/remoteDefensePolicy";
import { REMOTE_ENTRANCE_LINK_LAYOUT_KEY } from "@/runtime/remoteEntranceLink";

export type RemoteMiningStatus = "scouting" | "active" | "suspended" | "defending" | "abandoned";

export type RemoteSuspendReason =
  | "hostile_creeps"
  | "hostile_reservation"
  | "hostile_owner"
  | "hostile_structures"
  | "invader_core_insufficient_capacity"
  | "source_keeper";

export type RemoteDefenseReason = "npc_invader" | "npc_invader_core" | "player_aggression";

export interface DamageSnapshot {
  tick: number;
  hits: number;
  ticksToDecay?: number;
}

export interface DamageSnapshots {
  creeps: Record<string, DamageSnapshot>;
  containers: Record<string, DamageSnapshot>;
}

export interface RemoteMiningTask {
  sourceRoom: string;
  targetRoom: string;
  status: RemoteMiningStatus;
  sourceIds: string[];
  assignedAt: number;
  updatedAt: number;
  lastVerifiedAt?: number;
  lastHomeUnloadAt?: number;
  workerIdleSince?: number;
  suspendReason?: RemoteSuspendReason | string;
  suspendedAt?: number;
  lastThreatAt?: number;
  safeSince?: number;
  abandonedReason?: string;
  nextRetryAt?: number;
  roadPlan?: {
    positions: Array<{ x: number; y: number; roomName: string }>;
    generatedAt: number;
  };
  containerPositions?: Record<string, { x: number; y: number; roomName: string }>;
  sourceDistances?: Record<string, number>;
  defendingSince?: number;
  lastDefenseThreatAt?: number;
  defenseReason?: RemoteDefenseReason;
  lastDefenseSafeAt?: number;
  lastSnapshotAt?: number;
  damageSnapshots?: DamageSnapshots;
}

export interface RemoteMiningConfig {
  enabled: boolean;
  scanInterval: number;
  roadInterval: number;
  scoutTimeout: number;
  maxRemoteRoomsPerSourceRoom: number;
  maintenanceReserveEnergy: number;
  maxRemoteSitesPerRun: number;
  remoteSafeTicksToResume: number;
  remoteReservationRenewAt: number;
}

export const REMOTE_MINING_DEFAULTS: RemoteMiningConfig = {
  enabled: true,
  scanInterval: 50,
  roadInterval: 100,
  scoutTimeout: 1500,
  maxRemoteRoomsPerSourceRoom: 1,
  maintenanceReserveEnergy: 100,
  maxRemoteSitesPerRun: 2,
  remoteSafeTicksToResume: 100,
  remoteReservationRenewAt: 1800,
};

const NPC_SAFE_TICKS_TO_RESUME = 5;
const REMOTE_WORKER_DISPATCH_HITS_RATIO = 0.8;
const BASELINE_SNAPSHOT_INTERVAL = 10;

/**
 * RCL7 满扩展容量。当前 remoteDefender profile 在该容量下生成
 * 16 RANGED_ATTACK / 7 HEAL / 23 MOVE，足以在生命周期内单兵清理
 * 100,000 hits 的 level 0 Invader Core。
 */
export const REMOTE_INVADER_CORE_MIN_SOURCE_CAPACITY = 5300;
const INVADER_USERNAME = "Invader";
const REMOTE_OBSERVER_SCOUT_GRACE = 25;
const REMOTE_OBSERVER_LEASE_LIMIT = 64;
const REMOTE_OBSERVER_LEASE_TTL = 500;

interface RemoteObserverLease {
  sourceRoom: string;
  targetRoom: string;
  assignedAt: number;
  firstAcceptedAt: number;
  lastRequestedAt: number;
  lastSeenAt?: number;
}

// 临时租约不写入 Memory；排队成功只给一次宽限，实际视野才续租。
const remoteObserverLeases = new Map<string, RemoteObserverLease>();
let remoteObserverGame: Game | undefined;
let remoteObserverTick: number | undefined;
let remoteObserverShard: string | undefined;

function syncRemoteObserverLeases(store: Record<string, RemoteMiningTask>): void {
  const now = Game.time;
  const shard = Game.shard?.name;
  // 正常前进的 tick 可以重建 Game；同 tick 换世界或时间倒退才清空租约。
  if (
    remoteObserverTick !== undefined &&
    (now < remoteObserverTick ||
      (now === remoteObserverTick && Game !== remoteObserverGame) ||
      shard !== remoteObserverShard)
  ) {
    remoteObserverLeases.clear();
  }
  remoteObserverGame = Game;
  remoteObserverTick = now;
  remoteObserverShard = shard;

  for (const [key, lease] of remoteObserverLeases) {
    const task = store[lease.targetRoom];
    if (
      now - lease.lastRequestedAt > REMOTE_OBSERVER_LEASE_TTL ||
      lease.firstAcceptedAt > now ||
      !task ||
      task.status === "abandoned" ||
      task.sourceRoom !== lease.sourceRoom ||
      task.assignedAt !== lease.assignedAt
    ) {
      remoteObserverLeases.delete(key);
    } else if (Game.rooms[lease.targetRoom]) {
      lease.lastSeenAt = now;
    }
  }
}

function observerCanReplaceScout(sourceRoom: string, targetRoom: string): boolean {
  const store = ensureRemoteMiningStore();
  syncRemoteObserverLeases(store);
  const key = `${sourceRoom}:${targetRoom}`;
  if (!requestRemoteObservation(targetRoom)) {
    remoteObserverLeases.delete(key);
    return false;
  }

  const task = store[targetRoom];
  if (!task || task.status === "abandoned" || task.sourceRoom !== sourceRoom) {
    return false;
  }
  let lease = remoteObserverLeases.get(key);
  if (!lease) {
    // 满额时直接回退，不淘汰活跃租约来反复重开首次宽限。
    if (remoteObserverLeases.size >= REMOTE_OBSERVER_LEASE_LIMIT) return false;
    lease = {
      sourceRoom,
      targetRoom,
      assignedAt: task.assignedAt,
      firstAcceptedAt: Game.time,
      lastRequestedAt: Game.time,
    };
    remoteObserverLeases.set(key, lease);
  }
  lease.lastRequestedAt = Game.time;
  if (Game.rooms[targetRoom]) lease.lastSeenAt = Game.time;
  return (
    (lease.lastSeenAt !== undefined && Game.time - lease.lastSeenAt <= REMOTE_OBSERVER_SCOUT_GRACE) ||
    Game.time - lease.firstAcceptedAt <= REMOTE_OBSERVER_SCOUT_GRACE
  );
}

// Only cardinal neighbours (1/3/5/7) are candidates — diagonal rooms require multi-hop
// logistics and are excluded to keep CPU and carrier travel time bounded.
const CARDINAL_EXIT_DIRECTIONS = [FIND_EXIT_TOP, FIND_EXIT_RIGHT, FIND_EXIT_BOTTOM, FIND_EXIT_LEFT];

export function getRemoteMiningConfig(): RemoteMiningConfig {
  const overrides = Memory.cfg?.remoteMining;
  if (!overrides) {
    return { ...REMOTE_MINING_DEFAULTS };
  }
  return {
    enabled: overrides.enabled !== false,
    scanInterval: overrides.scanInterval ?? REMOTE_MINING_DEFAULTS.scanInterval,
    roadInterval: overrides.roadInterval ?? REMOTE_MINING_DEFAULTS.roadInterval,
    scoutTimeout: overrides.scoutTimeout ?? REMOTE_MINING_DEFAULTS.scoutTimeout,
    maxRemoteRoomsPerSourceRoom:
      overrides.maxRemoteRoomsPerSourceRoom ?? REMOTE_MINING_DEFAULTS.maxRemoteRoomsPerSourceRoom,
    maintenanceReserveEnergy: overrides.maintenanceReserveEnergy ?? REMOTE_MINING_DEFAULTS.maintenanceReserveEnergy,
    maxRemoteSitesPerRun: overrides.maxRemoteSitesPerRun ?? REMOTE_MINING_DEFAULTS.maxRemoteSitesPerRun,
    remoteSafeTicksToResume: overrides.remoteSafeTicksToResume ?? REMOTE_MINING_DEFAULTS.remoteSafeTicksToResume,
    remoteReservationRenewAt: overrides.remoteReservationRenewAt ?? REMOTE_MINING_DEFAULTS.remoteReservationRenewAt,
  };
}

export function ensureRemoteMiningStore(): Record<string, RemoteMiningTask> {
  const data = getMemoryService().ensureData();
  if (!data.remoteMining) {
    data.remoteMining = {};
  }
  return data.remoteMining;
}

export function getRemoteMiningHarvesterConfigName(
  sourceRoom: string,
  targetRoom: string,
  sourceId: string,
): string {
  return `${sourceRoom}:remoteMine:${targetRoom}:harvester:${sourceId}`;
}

export function getRemoteMiningCarrierConfigName(
  sourceRoom: string,
  targetRoom: string,
  index: number,
): string {
  return `${sourceRoom}:remoteMine:${targetRoom}:carrier:${index}`;
}

export function getRemoteMiningScoutConfigName(
  sourceRoom: string,
  targetRoom: string,
): string {
  return `${sourceRoom}:remoteMine:${targetRoom}:scout`;
}

export function getRemoteMiningReserverConfigName(
  sourceRoom: string,
  targetRoom: string,
): string {
  return `${sourceRoom}:remoteMine:${targetRoom}:reserver:0`;
}

export function getRemoteWorkerConfigName(
  sourceRoom: string,
  targetRoom: string,
): string {
  return `${sourceRoom}:remoteMine:${targetRoom}:worker:0`;
}

export function getRemoteDefenderConfigName(
  sourceRoom: string,
  targetRoom: string,
  index: number = 0,
): string {
  return `${sourceRoom}:remoteMine:${targetRoom}:defender:${index}`;
}

function isRouteDirect(sourceRoom: string, targetRoom: string): boolean {
  const route = Game.map.findRoute(sourceRoom, targetRoom);
  if (route === ERR_NO_PATH || !Array.isArray(route)) {
    return false;
  }
  return route.length === 1;
}

function isRoomStatusNormal(roomName: string): boolean {
  return Game.map.getRoomStatus(roomName).status === "normal";
}
function getRoomHostileCreeps(room: Room): Creep[] {
  const ctx = getTickContextService().getRoomContext(room);
  return ctx ? ctx.getHostileCreeps() : room.find(FIND_HOSTILE_CREEPS);
}

function getRoomHostileStructures(room: Room): Structure[] {
  const ctx = getTickContextService().getRoomContext(room);
  return ctx ? ctx.getHostileStructures() : room.find(FIND_HOSTILE_STRUCTURES);
}

function getRoomStructures(room: Room): Structure[] {
  const ctx = getTickContextService().getRoomContext(room);
  return ctx ? ctx.getStructures() : room.find(FIND_STRUCTURES);
}

function getRoomContainers(room: Room): StructureContainer[] {
  const ctx = getTickContextService().getRoomContext(room);
  if (ctx) return ctx.getContainers();
  return room.find(FIND_STRUCTURES, {
    filter: (structure): structure is StructureContainer => structure.structureType === STRUCTURE_CONTAINER,
  }) as StructureContainer[];
}

export function getRemoteThreatReason(room: Room): RemoteSuspendReason | null {
  const controller = room.controller;
  const invaderCores = getInvaderCores(room);

  if (controller?.owner && !controller.my) {
    return "hostile_owner";
  }

  if (
    controller?.reservation &&
    controller.reservation.username !== getMyUsername() &&
    controller.reservation.username !== INVADER_USERNAME
  ) {
    return "hostile_reservation";
  }

  // Level 0 Core is handled by the active remote-defense lifecycle. Higher-level
  // Strongholds remain a passive threat because a single remoteDefender is not a
  // sufficient or safe clearance force. Abandoned player structures stay ignored.
  if (invaderCores.some(core => core.level > 0)) {
    return "hostile_structures";
  }

  const keeperLairs = getRoomStructures(room).filter(
    structure => structure.structureType === STRUCTURE_KEEPER_LAIR,
  );
  if (keeperLairs.length > 0) {
    return "source_keeper";
  }

  return null;
}

function getInvaderCores(room: Room): StructureInvaderCore[] {
  return getRoomHostileStructures(room).filter(
    structure => structure.structureType === STRUCTURE_INVADER_CORE,
  ) as StructureInvaderCore[];
}

function getSupportedInvaderCore(room: Room): StructureInvaderCore | null {
  return getInvaderCores(room).find(core => core.level === 0) ?? null;
}

function hasActiveInvaderCoreInvulnerability(core: StructureInvaderCore): boolean {
  return (core.effects ?? []).some(
    effect => effect.effect === EFFECT_INVULNERABILITY && effect.ticksRemaining > 0,
  );
}

function hasInvaderCoreClearanceCapacity(task: RemoteMiningTask): boolean {
  const sourceRoom = Game.rooms[task.sourceRoom];
  return !!sourceRoom && creepEnergyCapacity(sourceRoom) >= REMOTE_CORE_BUSTER_MIN_CAPACITY;
}

function hasNpcInvaderCreep(room: Room): boolean {
  return getRoomHostileCreeps(room).some(
    c => (c.owner as { username: string } | undefined)?.username === INVADER_USERNAME,
  );
}

function hasPlayerHostileCreeps(room: Room): boolean {
  return getRoomHostileCreeps(room).some(c => {
    const username = (c.owner as { username: string } | undefined)?.username;
    return username && username !== INVADER_USERNAME;
  });
}

const SNAPSHOT_STALE_TICKS = 150;

function snapshotCreepHits(
  task: RemoteMiningTask,
  creeps: Creep[],
): void {
  if (creeps.length === 0 && !task.damageSnapshots) return;
  if (!task.damageSnapshots) {
    task.damageSnapshots = { creeps: {}, containers: {} };
  }
  const snapshots = task.damageSnapshots;
  const now = Game.time;
  const validIds = new Set<string>();

  for (const creep of creeps) {
    validIds.add(creep.id);
    const prev = snapshots.creeps[creep.id];
    if (prev && now - prev.tick >= SNAPSHOT_STALE_TICKS) {
      // Re-baseline stale snapshots; do not trigger player aggression from old baselines
      snapshots.creeps[creep.id] = { tick: now, hits: creep.hits };
    } else {
      snapshots.creeps[creep.id] = { tick: now, hits: creep.hits };
    }
  }

  for (const id of Object.keys(snapshots.creeps)) {
    if (!validIds.has(id)) {
      delete snapshots.creeps[id];
    }
  }
}

function getSourceContainers(task: RemoteMiningTask, room: Room): StructureContainer[] {
  const allContainers = getRoomContainers(room);
  if (allContainers.length === 0) return [];
  const sourcePositions: RoomPosition[] = [];
  for (const sourceId of task.sourceIds) {
    const source = Game.getObjectById?.(sourceId as Id<Source>) ?? null;
    if (source) sourcePositions.push(source.pos);
  }
  if (sourcePositions.length === 0) return [];
  return allContainers.filter(container =>
    sourcePositions.some(
      sourcePos =>
        Math.abs(container.pos.x - sourcePos.x) <= 2 &&
        Math.abs(container.pos.y - sourcePos.y) <= 2,
    ),
  );
}

function snapshotContainerHits(
  task: RemoteMiningTask,
  room: Room,
): void {
  const containers = getSourceContainers(task, room);
  if (!task.damageSnapshots && containers.length === 0) return;
  if (!task.damageSnapshots) {
    task.damageSnapshots = { creeps: {}, containers: {} };
  }
  const snapshots = task.damageSnapshots;
  const now = Game.time;
  const validIds = new Set<string>();

  for (const container of containers) {
    validIds.add(container.id);
    snapshots.containers[container.id] = { tick: now, hits: container.hits, ticksToDecay: container.ticksToDecay };
  }

  for (const id of Object.keys(snapshots.containers)) {
    if (!validIds.has(id)) {
      delete snapshots.containers[id];
    }
  }
}

function detectPlayerAggression(
  task: RemoteMiningTask,
  creeps: Creep[],
  room: Room,
): boolean {
  if (!task.damageSnapshots) return false;
  const snapshots = task.damageSnapshots;
  const now = Game.time;

  for (const creep of creeps) {
    const prev = snapshots.creeps[creep.id];
    if (!prev) continue;
    if (now - prev.tick >= SNAPSHOT_STALE_TICKS) continue;
    if (creep.hits < prev.hits) return true;
  }

  for (const container of getSourceContainers(task, room)) {
    const prev = snapshots.containers[container.id];
    if (!prev) continue;
    if (now - prev.tick >= SNAPSHOT_STALE_TICKS) continue;
    if (container.hits < prev.hits) {
      const isOwnedRoom = room.controller?.my === true;
      const decayInterval = isOwnedRoom ? CONTAINER_DECAY_TIME_OWNED : CONTAINER_DECAY_TIME;
      const ticksSinceSnapshot = now - prev.tick;
      const firstDecay = prev.ticksToDecay ?? (container.ticksToDecay >= decayInterval - ticksSinceSnapshot ? ticksSinceSnapshot : decayInterval);
      const decayIntervals = ticksSinceSnapshot >= firstDecay ? 1 + Math.floor((ticksSinceSnapshot - firstDecay) / decayInterval) : 0;
      const expectedDecay = decayIntervals * CONTAINER_DECAY;
      const actualLoss = prev.hits - container.hits;
      if (actualLoss > expectedDecay) return true;
    }
  }

  return false;
}

function getOwnRemoteCreeps(task: RemoteMiningTask): Creep[] {
  const prefix = `${task.sourceRoom}:remoteMine:${task.targetRoom}:`;
  const result: Creep[] = [];
  for (const creep of getTickContextService().getAllCreeps()) {
    const configName = creep.memory.configName;
    if (configName && configName.startsWith(prefix)) {
      result.push(creep);
    }
  }
  return result;
}

/**
 * Determines whether a remote mining room requires active defense.
 *
 * 普通外矿沿用受损证据，路过的玩家不触发停产。
 * 指定常驻防守的外矿只对点名对手的有效近攻、远攻部件提前预警。
 */
export function getActiveDefenseReason(
  room: Room,
  task: RemoteMiningTask,
  ownCreepsOverride?: Creep[],
): RemoteDefenseReason | null {
  if (hasNpcInvaderCreep(room)) {
    return "npc_invader";
  }

  const enemy = remoteGuardEnemy(task);
  if (enemy && getRoomHostileCreeps(room).some(c => c.owner?.username === enemy &&
      (c.getActiveBodyparts(ATTACK) > 0 || c.getActiveBodyparts(RANGED_ATTACK) > 0))) {
    return "player_aggression";
  }

  // Player present: detect aggression BEFORE updating snapshots so the
  // comparison uses the previous baseline. Damage snapshots are required;
  // player presence alone does not trigger defending.
  if (hasPlayerHostileCreeps(room)) {
    const ownCreeps = ownCreepsOverride ?? getOwnRemoteCreeps(task);
    const playerAggressive = detectPlayerAggression(task, ownCreeps, room);

    snapshotCreepHits(task, ownCreeps);
    snapshotContainerHits(task, room);
    task.lastSnapshotAt = Game.time;

    if (playerAggressive) {
      return "player_aggression";
    }
  } else if (
    !task.damageSnapshots ||
    task.lastSnapshotAt === undefined ||
    Game.time < task.lastSnapshotAt ||
    Game.time - task.lastSnapshotAt >= BASELINE_SNAPSHOT_INTERVAL
  ) {
    const ownCreeps = ownCreepsOverride ?? getOwnRemoteCreeps(task);
    snapshotCreepHits(task, ownCreeps);
    snapshotContainerHits(task, room);
    task.lastSnapshotAt = Game.time;
  }

  return getSupportedInvaderCore(room) ? "npc_invader_core" : null;
}

function isRemoteRoomSafe(room: Room): boolean {
  // Candidate discovery must not turn an unproven room into a combat mission.
  // Core clearance is only available to an already-established remote task.
  return getRemoteThreatReason(room) === null && getInvaderCores(room).length === 0;
}

export function getMyUsername(): string | null {
  const firstSpawn = Object.values(Game.spawns)[0];
  if (firstSpawn) {
    return firstSpawn.owner.username;
  }
  const firstCreep = getTickContextService().getAllCreeps()[0];
  if (firstCreep) {
    return firstCreep.owner.username;
  }
  return null;
}

function countSourceRoomRemotes(store: Record<string, RemoteMiningTask>, sourceRoom: string): number {
  let count = 0;
  for (const task of Object.values(store)) {
    if (task.sourceRoom === sourceRoom && task.status !== "abandoned") {
      count++;
    }
  }
  return count;
}

export function upsertScoutConfig(sourceRoom: string, targetRoom: string): void {
  if (observerCanReplaceScout(sourceRoom, targetRoom)) {
    removeScoutConfigAndSpawnQueues(sourceRoom, targetRoom);
    return;
  }
  const configName = getRemoteMiningScoutConfigName(sourceRoom, targetRoom);
  getCreepConfigService().upsert(configName, "scout", [targetRoom], sourceRoom);
}

function removeScoutConfig(sourceRoom: string, targetRoom: string): void {
  const configName = getRemoteMiningScoutConfigName(sourceRoom, targetRoom);
  const creepConfigs = getCreepConfigService();
  const tickContext = getTickContextService();
  const liveCreeps = tickContext.getCreepsByConfigName(configName);

  if (liveCreeps.length > 0) {
    const config = creepConfigs.get(configName);
    if (config) {
      getCreepConfigService().detachSpawn(configName);
    }
  } else {
    creepConfigs.remove(configName);
  }
}

function removeScoutConfigAndSpawnQueues(sourceRoom: string, targetRoom: string): void {
  removeScoutConfig(sourceRoom, targetRoom);
  removeScoutFromSpawnQueues(sourceRoom, targetRoom);
}

function removeScoutFromSpawnQueues(sourceRoom: string, targetRoom: string): void {
  const configName = getRemoteMiningScoutConfigName(sourceRoom, targetRoom);
  const tickContext = getTickContextService();
  for (const spawn of tickContext.getSpawnsByRoom(sourceRoom)) {
    const queue = spawn.memory.spawnList;
    if (!queue || queue.length === 0) {
      continue;
    }
    replaceSpawnQueue(spawn, queue.filter(name => name !== configName));
  }
}

function abandonTask(
  task: RemoteMiningTask,
  reason: "not_dual_source" | "unsafe" | "not_normal" | "not_direct" | "scout_timeout" | "owned_room",
): void {
  taskLifecycle.transition(task, "abandoned");
  task.abandonedReason = reason;
  task.updatedAt = Game.time;
  task.nextRetryAt = Game.time + 5000;
}

function processScoutLifecycle(store: Record<string, RemoteMiningTask>, config: RemoteMiningConfig): void {
  const now = Game.time;

  const scouting = Object.values(store).filter(task => task.status === "scouting");
  for (const task of orderOutboundWork("remoteMining", scouting, (a, b) => a.assignedAt - b.assignedAt)) {
    runIsolatedRoomOperation("processScoutLifecycle", `${task.sourceRoom}:${task.targetRoom}`, () => {
    const blocker = remoteSourceBlocker(task.sourceRoom);
    if (blocker) {
      suspendRemoteTask(task, blocker);
      removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    if (now - task.assignedAt > config.scoutTimeout) {
      abandonTask(task, "scout_timeout");
      removeScoutFromSpawnQueues(task.sourceRoom, task.targetRoom);
      removeScoutConfig(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    upsertScoutConfig(task.sourceRoom, task.targetRoom);

    const visibleRoom = Game.rooms[task.targetRoom];
    if (!visibleRoom) {
      return 0 as const;
    }

    if (!isRouteDirect(task.sourceRoom, task.targetRoom)) {
      abandonTask(task, "not_direct");
      removeScoutFromSpawnQueues(task.sourceRoom, task.targetRoom);
      removeScoutConfig(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    if (!isRoomStatusNormal(task.targetRoom)) {
      abandonTask(task, "not_normal");
      removeScoutFromSpawnQueues(task.sourceRoom, task.targetRoom);
      removeScoutConfig(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    const sources = visibleRoom.find(FIND_SOURCES);
    if (!canMineSourceCount(task.sourceRoom, sources.length)) {
      abandonTask(task, "not_dual_source");
      removeScoutFromSpawnQueues(task.sourceRoom, task.targetRoom);
      removeScoutConfig(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    if (visibleRoom.controller?.my) {
      abandonTask(task, "owned_room");
      removeScoutFromSpawnQueues(task.sourceRoom, task.targetRoom);
      removeScoutConfig(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    if (!isRemoteRoomSafe(visibleRoom)) {
      abandonTask(task, "unsafe");
      removeScoutFromSpawnQueues(task.sourceRoom, task.targetRoom);
      removeScoutConfig(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    taskLifecycle.transition(task, "active");
    task.sourceIds = sources.map((s) => s.id);
    task.updatedAt = now;
    task.lastVerifiedAt = now;

    removeScoutFromSpawnQueues(task.sourceRoom, task.targetRoom);
    removeScoutConfig(task.sourceRoom, task.targetRoom);
  
      return 0 as const;
    });
  }
}

// ─── Remote road/container construction ─────────────────────────────

const GLOBAL_SITE_SOFT_CAP = 75;
const REMOTE_ROAD_PATH_MAX_OPS = 10000;
const REMOTE_ROAD_PATH_MAX_ROOMS = 16;

function getStartAnchor(sourceRoom: Room): RoomPosition | null {
  if (sourceRoom.storage) {
    return sourceRoom.storage.pos;
  }
  const spawn = getTickContextService().getPrimarySpawnByRoom(sourceRoom.name);
  if (spawn) {
    return spawn.pos;
  }
  if (sourceRoom.controller) {
    return sourceRoom.controller.pos;
  }
  return null;
}

function isWalkableTile(x: number, y: number): boolean {
  return x > 0 && x < 49 && y > 0 && y < 49;
}

function getAdjacentTiles(pos: RoomPosition): Array<{ x: number; y: number }> {
  const tiles: Array<{ x: number; y: number }> = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (dx === 0 && dy === 0) continue;
      const nx = pos.x + dx;
      const ny = pos.y + dy;
      if (isWalkableTile(nx, ny)) {
        tiles.push({ x: nx, y: ny });
      }
    }
  }
  return tiles;
}

const BLOCKING_STRUCTURE_TYPES: Set<StructureConstant> = new Set([
  STRUCTURE_SPAWN, STRUCTURE_EXTENSION, STRUCTURE_TOWER, STRUCTURE_WALL,
  STRUCTURE_RAMPART, STRUCTURE_LINK, STRUCTURE_STORAGE, STRUCTURE_TERMINAL,
  STRUCTURE_NUKER, STRUCTURE_FACTORY, STRUCTURE_OBSERVER, STRUCTURE_POWER_SPAWN,
  STRUCTURE_LAB, STRUCTURE_EXTRACTOR,
]);

function isTileBlockedByStructure(room: Room, x: number, y: number): boolean {
  const pos = new RoomPosition(x, y, room.name);
  const structures = pos.lookFor(LOOK_STRUCTURES);
  for (const s of structures) {
    if (BLOCKING_STRUCTURE_TYPES.has(s.structureType)) return true;
  }
  const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES);
  for (const site of sites) {
    if (BLOCKING_STRUCTURE_TYPES.has(site.structureType)) return true;
  }
  return false;
}

function selectContainerPosition(
  source: Source,
  pathPositions: Array<{ x: number; y: number; roomName: string }>,
  claimedKeys?: Set<string>,
): { x: number; y: number; roomName: string } | null {
  const room = source.room;
  const pathSet = new Set(pathPositions.filter(p => p.roomName === room.name).map(p => `${p.x}:${p.y}`));
  const adjacent = getAdjacentTiles(source.pos);
  const terrain = room.getTerrain();

  for (const tile of adjacent) {
    if (claimedKeys?.has(`${tile.x}:${tile.y}`)) continue;
    const terrainType = terrain.get(tile.x, tile.y);
    if (terrainType === TERRAIN_MASK_WALL) continue;
    if (isTileBlockedByStructure(room, tile.x, tile.y)) continue;
    if (pathSet.has(`${tile.x}:${tile.y}`)) {
      return { x: tile.x, y: tile.y, roomName: room.name };
    }
  }

  for (const tile of adjacent) {
    if (claimedKeys?.has(`${tile.x}:${tile.y}`)) continue;
    const terrainType = terrain.get(tile.x, tile.y);
    if (terrainType === TERRAIN_MASK_WALL) continue;
    if (isTileBlockedByStructure(room, tile.x, tile.y)) continue;
    return { x: tile.x, y: tile.y, roomName: room.name };
  }

  return null;
}

/**
 * Plan container positions for all sources. Tiles claimed by earlier sources
 * in this pass are excluded so closely-spaced sources get distinct containers.
 */
function generateContainerPositions(
  task: RemoteMiningTask,
  pathPositions: Array<{ x: number; y: number; roomName: string }>,
): Record<string, { x: number; y: number; roomName: string }> {
  const containers: Record<string, { x: number; y: number; roomName: string }> = {};
  const claimedKeys = new Set<string>();
  for (const sourceId of task.sourceIds) {
    const source = Game.getObjectById(sourceId as Id<Source>);
    if (!source) continue;
    const containerPos = selectContainerPosition(source, pathPositions, claimedKeys);
    if (containerPos) {
      containers[sourceId] = containerPos;
      claimedKeys.add(`${containerPos.x}:${containerPos.y}`);
    }
  }
  return containers;
}

function hasExactRoadOrSite(room: Room, x: number, y: number, structureType: BuildableStructureConstant): boolean {
  const pos = new RoomPosition(x, y, room.name);
  const structures = pos.lookFor(LOOK_STRUCTURES);
  if (structures.some(s => s.structureType === structureType)) return true;
  const sites = pos.lookFor(LOOK_CONSTRUCTION_SITES);
  if (sites.some(s => s.structureType === structureType)) return true;
  return false;
}

function hasContainerNearPosition(
  room: Room,
  sourcePos: RoomPosition,
  range: number = 2,
  excludedPositions?: Set<string>,
): boolean {
  const containers = room.find(FIND_STRUCTURES).filter(s =>
    s.structureType === STRUCTURE_CONTAINER &&
    Math.abs(s.pos.x - sourcePos.x) <= range &&
    Math.abs(s.pos.y - sourcePos.y) <= range &&
    !excludedPositions?.has(`${s.pos.x}:${s.pos.y}`),
  );
  if (containers.length > 0) return true;

  const sites = room.find(FIND_CONSTRUCTION_SITES).filter(s =>
    s.structureType === STRUCTURE_CONTAINER &&
    (s as ConstructionSite).my &&
    Math.abs(s.pos.x - sourcePos.x) <= range &&
    Math.abs(s.pos.y - sourcePos.y) <= range &&
    !excludedPositions?.has(`${s.pos.x}:${s.pos.y}`),
  );
  return sites.length > 0;
}

function getActiveEntranceLinkPosForRemote(
  sourceRoom: Room,
  path: readonly RoomPosition[],
): RoomPosition | null {
  const markers = Memory.data?.roomPlanner?.[sourceRoom.name]?.layout?.[REMOTE_ENTRANCE_LINK_LAYOUT_KEY];
  if (!markers || markers.length === 0) return null;
  const ctx = getTickContextService().getRoomContext(sourceRoom);
  const links = ctx?.getLinks() ?? [];
  if (!sourceRoom.storage || !links.some(link => link.isActive() && link.pos.getRangeTo(sourceRoom.storage!.pos) <= 2)) {
    return null;
  }
  const homeExit = path.find(
    pos => pos.roomName === sourceRoom.name && (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49),
  );
  if (!homeExit) return null;
  const matched = links.find(
    link =>
      link.isActive() &&
      markers.some(marker => marker.x === link.pos.x && marker.y === link.pos.y) &&
      link.pos.getRangeTo(homeExit) <= 6,
  );
  return matched?.pos ?? null;
}

function generateRoadPlan(
  task: RemoteMiningTask,
): {
  positions: Array<{ x: number; y: number; roomName: string }>;
  containers: Record<string, { x: number; y: number; roomName: string }>;
  sourceDistances: Record<string, number>;
} | null {
  const sourceRoom = Game.rooms[task.sourceRoom];
  if (!sourceRoom) {
    return null;
  }

  const startPos = getStartAnchor(sourceRoom);
  if (!startPos) {
    return null;
  }

  const allPositions: Array<{ x: number; y: number; roomName: string }> = [];
  const containers: Record<string, { x: number; y: number; roomName: string }> = {};
  const sourceDistances: Record<string, number> = {};
  // Track planned road positions from earlier source paths so later paths prefer them
  const plannedKeys = new Set<string>();
  // Track container tiles claimed by earlier sources so close neighbours get distinct containers
  const plannedContainerKeys = new Set<string>();

  // Pre-seed with existing roads/construction sites in the target room
  const targetRoomObj = Game.rooms[task.targetRoom];
  if (targetRoomObj) {
    const existingRoads = targetRoomObj.find(FIND_STRUCTURES).filter(s => s.structureType === STRUCTURE_ROAD);
    for (const r of existingRoads) {
      plannedKeys.add(`${r.pos.x}:${r.pos.y}`);
    }
    const existingSites = targetRoomObj.find(FIND_CONSTRUCTION_SITES).filter(s => s.structureType === STRUCTURE_ROAD);
    for (const s of existingSites) {
      plannedKeys.add(`${s.pos.x}:${s.pos.y}`);
    }
  }

  for (const sourceId of task.sourceIds) {
    const source = Game.getObjectById(sourceId as Id<Source>);
    if (!source) {
      return null;
    }

    // Build a roomCallback that makes planned positions cheap to encourage reuse
    const roomCallback = (roomName: string) => {
      const cm = new PathFinder.CostMatrix();
      if (roomName === task.targetRoom) {
        for (const key of plannedKeys) {
          const [sx, sy] = key.split(":").map(Number);
          cm.set(sx, sy, 1);
        }
      }
      return cm;
    };

    if (!hasPlanningCpuHeadroom()) return null;
    const result = searchPlanningPath(
      startPos,
      { pos: source.pos, range: 1 },
      {
        maxRooms: REMOTE_ROAD_PATH_MAX_ROOMS,
        maxOps: REMOTE_ROAD_PATH_MAX_OPS,
        plainCost: 2,
        swampCost: 10,
        roomCallback,
      },
    );

    if (result.incomplete) {
      return null;
    }

    let targetSteps = 0;
    for (const pos of result.path) {
      if (pos.roomName === task.targetRoom) {
        targetSteps++;
        const key = `${pos.x}:${pos.y}`;
        plannedKeys.add(key);
        allPositions.push({ x: pos.x, y: pos.y, roomName: pos.roomName });
      }
    }

    const entranceLinkPos = getActiveEntranceLinkPosForRemote(sourceRoom, result.path);
    const homeExit = entranceLinkPos
      ? result.path.find(
          pos => pos.roomName === sourceRoom.name && (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49),
        )
      : undefined;
    sourceDistances[sourceId] = entranceLinkPos && homeExit
      ? Math.max(1, targetSteps + entranceLinkPos.getRangeTo(homeExit) + 1)
      : Math.max(1, result.path.length);

    const containerPos = selectContainerPosition(source, allPositions, plannedContainerKeys);
    if (containerPos) {
      containers[sourceId] = containerPos;
      plannedContainerKeys.add(`${containerPos.x}:${containerPos.y}`);
    }
  }

  // Deduplicate positions by roomName:x:y (shared corridor segments)
  const seen = new Set<string>();
  const deduped: Array<{ x: number; y: number; roomName: string }> = [];
  for (const p of allPositions) {
    const k = `${p.roomName}:${p.x}:${p.y}`;
    if (!seen.has(k)) {
      seen.add(k);
      deduped.push(p);
    }
  }

  return { positions: deduped, containers, sourceDistances };
}

let roadPlanningGame: Game | undefined;
let roadPlanningTick = -1;
let roadPlanningCursor = 0;

function isRoadPlanDue(task: RemoteMiningTask, config: RemoteMiningConfig): boolean {
  return !task.roadPlan || Game.time < task.roadPlan.generatedAt ||
    Game.time - task.roadPlan.generatedAt >= config.roadInterval;
}

export function processRemoteConstruction(
  store: Record<string, RemoteMiningTask>,
  config: RemoteMiningConfig,
): void {
  if (Memory.cfg?.roomPlannerBuild?.enabled === false) {
    return;
  }

  const activePositions = new Set(Object.values(store).filter(task => task.status !== "abandoned").flatMap(task => [
    ...(task.roadPlan?.positions ?? []), ...Object.values(task.containerPositions ?? {})
  ]).map(pos => `${pos.roomName}:${pos.x}:${pos.y}`));
  const sitesByPosition = new Map<string, ConstructionSite[]>();
  for (const site of Object.values(Game.constructionSites ?? {})) {
    const key = `${site.pos.roomName}:${site.pos.x}:${site.pos.y}`;
    const entries = sitesByPosition.get(key) ?? [];
    entries.push(site);
    sitesByPosition.set(key, entries);
  }
  for (const task of Object.values(store).filter(task => task.status === "abandoned")) {
    runIsolatedRoomOperation("processRemoteConstruction", `${task.sourceRoom}:${task.targetRoom}`, () => {
    for (const pos of [...(task.roadPlan?.positions ?? []), ...Object.values(task.containerPositions ?? {})]) {
      if (Game.rooms[pos.roomName]?.controller?.my || activePositions.has(`${pos.roomName}:${pos.x}:${pos.y}`)) continue;
      for (const site of sitesByPosition.get(`${pos.roomName}:${pos.x}:${pos.y}`) ?? []) {
        if (site.structureType === STRUCTURE_ROAD || site.structureType === STRUCTURE_CONTAINER) site.remove();
      }
    }
  
      return 0 as const;
    });
  }
  const globalSiteCount = Object.keys(Game.constructionSites ?? {}).length;
  if (globalSiteCount >= GLOBAL_SITE_SOFT_CAP) {
    return;
  }

  const tasks = Object.values(store);
  const candidates = tasks.filter(task => task.status === "active" && task.sourceIds.length > 0)
    .sort((left, right) => left.targetRoom.localeCompare(right.targetRoom));
  if (Game.time < roadPlanningTick || (Game.time === roadPlanningTick && roadPlanningGame !== Game)) {
    roadPlanningCursor = 0;
  }
  roadPlanningGame = Game;
  roadPlanningTick = Game.time;
  let selectedTask: RemoteMiningTask | undefined;
  // 失败也推进游标；没有视野的任务不抢名额。延后不消费 generatedAt。
  for (let offset = 0; offset < candidates.length; offset += 1) {
    const task = candidates[(roadPlanningCursor + offset) % candidates.length];
    if (Game.rooms[task.sourceRoom] && Game.rooms[task.targetRoom] &&
        !Game.rooms[task.targetRoom].controller?.my && isRoadPlanDue(task, config)) {
      selectedTask = task;
      break;
    }
  }

  for (const task of tasks) {
    const isolationResult = runIsolatedRoomOperation("processRemoteConstruction", `${task.sourceRoom}:${task.targetRoom}`, () => {
    if (task.status !== "active") return 0 as const;

    const visibleTarget = Game.rooms[task.targetRoom];
    if (visibleTarget && visibleTarget.controller?.my) return 0 as const;

    if (task === selectedTask && claimHeavyPlanningSlot()) {
      roadPlanningCursor = candidates.indexOf(task) + 1;
      const plan = generateRoadPlan(task);
      if (plan) {
        task.roadPlan = {
          positions: plan.positions,
          generatedAt: Game.time,
        };
        task.containerPositions = plan.containers;
        task.sourceDistances = plan.sourceDistances;
      }
    }

    // Container planning is decoupled from road planning: a remote whose road
    // PathFinder fails must still get containers, otherwise it never builds any.
    const targetVisibleForContainers = Game.rooms[task.targetRoom];
    const containerPlanMissing = !task.containerPositions ||
      task.sourceIds.some(id => !task.containerPositions![id]);
    if (
      targetVisibleForContainers &&
      typeof targetVisibleForContainers.getTerrain === "function" &&
      task.sourceIds.length > 0 &&
      containerPlanMissing
    ) {
      const existingPath = task.roadPlan?.positions ?? [];
      task.containerPositions = generateContainerPositions(task, existingPath);
    }

    const hasRoads = !!task.roadPlan && task.roadPlan.positions.length > 0;
    const hasContainers = !!task.containerPositions && Object.keys(task.containerPositions).length > 0;
    if (!hasRoads && !hasContainers) return 0 as const;

    let sitesPlaced = 0;
    let globalRemaining = GLOBAL_SITE_SOFT_CAP - Object.keys(Game.constructionSites ?? {}).length;

    const containerKeySet = new Set<string>();
    if (task.containerPositions) {
      for (const sourceId of task.sourceIds) {
        if (sitesPlaced >= config.maxRemoteSitesPerRun) break;
        if (globalRemaining <= 0) break;

        const containerPos = task.containerPositions[sourceId];
        if (!containerPos) continue;

        containerKeySet.add(`${containerPos.x}:${containerPos.y}:${containerPos.roomName}`);

        const room = Game.rooms[containerPos.roomName];
        if (!room) continue;

        // Exclude containers/sites located at other sources' planned container positions,
        // so a close neighbour source's container does not satisfy this source's guard.
        const otherSourceContainerKeys = new Set<string>();
        for (const otherId of task.sourceIds) {
          if (otherId === sourceId) continue;
          const otherPos = task.containerPositions?.[otherId];
          if (otherPos) otherSourceContainerKeys.add(`${otherPos.x}:${otherPos.y}`);
        }

        const sourceObj = Game.getObjectById(sourceId as Id<Source>);
        if (sourceObj && hasContainerNearPosition(room, sourceObj.pos, 2, otherSourceContainerKeys)) continue;

        if (hasExactRoadOrSite(room, containerPos.x, containerPos.y, STRUCTURE_CONTAINER)) continue;

        const code = room.createConstructionSite(containerPos.x, containerPos.y, STRUCTURE_CONTAINER);
        if (code === OK) {
          sitesPlaced++;
          globalRemaining--;
        } else if (code === ERR_FULL) {
          { return 2 as const; }
        }
      }
    }

    for (const pos of task.roadPlan?.positions ?? []) {
      if (sitesPlaced >= config.maxRemoteSitesPerRun) break;
      if (globalRemaining <= 0) break;
      if (pos.roomName !== task.targetRoom) continue;

      if (containerKeySet.has(`${pos.x}:${pos.y}:${pos.roomName}`)) continue;

      const room = Game.rooms[pos.roomName];
      if (!room) continue;

      if (hasExactRoadOrSite(room, pos.x, pos.y, STRUCTURE_ROAD)) continue;

      const code = room.createConstructionSite(pos.x, pos.y, STRUCTURE_ROAD);
      if (code === OK) {
        sitesPlaced++;
        globalRemaining--;
      } else if (code === ERR_FULL) {
        { return 2 as const; }
      }
    }
  
      return 0 as const;
    });
    if (isolationResult === 2) return;
  }
}

// ─── Config lifecycle ────────────────────────────────────────────

function isSourceRoomValidForRemote(sourceRoomName: string): boolean {
  const room = Game.rooms[sourceRoomName];
  if (!room?.controller?.my) return false;
  return room.controller.level >= 7 || earlyRemoteMiningEnabled(sourceRoomName);
}

/** 开新线要先有本地采运；已有矿线在本地换班期间仍能回货。 */
function canOpenRemoteFrom(room: Room): boolean {
  if (!isSourceRoomValidForRemote(room.name)) return false;
  if (room.controller!.level >= 7) return true;
  const tickContext = getTickContextService();
  if (!tickContext.getPrimarySpawnByRoom(room.name)) return false;
  const residents = tickContext.getCreepsByRoom(room.name).filter(creep =>
    !creep.spawning && (!creep.memory.configName || creep.memory.configName.startsWith(room.name + ":")));
  return residents.some(creep => creep.memory.role === "harvester" || creep.memory.role === "miner") &&
    residents.some(creep => creep.memory.role === "carrier");
}

function canMineSourceCount(home: string, count: number): boolean {
  return count === 2 || (count === 1 && (Game.rooms[home]?.controller?.level ?? 8) < 7);
}

function remoteSourceBlocker(roomName: string): "source_room_invalid" | "source_room_defense_mode" | undefined {
  if (!isSourceRoomValidForRemote(roomName)) return "source_room_invalid";
  if (!canStartOutboundMission(roomName, "income", "remoteMining")) return "source_room_defense_mode";
  return undefined;
}

function removeRemoteConfig(configName: string): void {
  const creepConfigs = getCreepConfigService();
  const tickContext = getTickContextService();
  const liveCreeps = tickContext.getCreepsByConfigName(configName);

  if (liveCreeps.length > 0) {
    const config = creepConfigs.get(configName);
    if (config) {
      getCreepConfigService().detachSpawn(configName);
    }
  } else {
    creepConfigs.remove(configName);
  }
}

function removeReserverConfig(sourceRoom: string, targetRoom: string): void {
  const configName = getRemoteMiningReserverConfigName(sourceRoom, targetRoom);
  removeRemoteConfig(configName);
  const tickContext = getTickContextService();
  for (const spawn of tickContext.getSpawnsByRoom(sourceRoom)) {
    const queue = spawn.memory.spawnList;
    if (!queue || queue.length === 0) continue;
    const idx = queue.indexOf(configName);
    if (idx >= 0) {
      replaceSpawnQueue(spawn, queue.filter((_, index) => index !== idx));
    }
  }
}

/** 收入单位与全体队员共用配置、队列清理；侦察由独立的观察租约管理。 */
function cleanupRemoteConfigs(task: RemoteMiningTask, scope: "income" | "all" = "income"): void {
  const prefix = `${task.sourceRoom}:remoteMine:${task.targetRoom}:`;
  const matches = (name: string): boolean => {
    if (!name.startsWith(prefix)) return false;
    const suffix = name.slice(prefix.length);
    const marker = suffix.indexOf(":");
    if (marker < 0) return false;
    const job = suffix.slice(0, marker);
    return job === "harvester" || job === "carrier" || job === "reserver" ||
      (scope === "all" && (job === "worker" || job === "defender"));
  };
  for (const spawn of getTickContextService().getSpawnsByRoom(task.sourceRoom)) {
    const queue = spawn.memory.spawnList;
    if (queue?.some(matches)) replaceSpawnQueue(spawn, queue.filter(name => !matches(name)));
  }
  for (const name of Object.keys(getCreepConfigService().list(prefix))) {
    if (matches(name)) removeRemoteConfig(name);
  }
}

/** Remove carrier configs whose index exceeds task.sourceIds.length.
 *  Keeps carrier:0 through carrier:(sourceIds.length-1). Orphans configs
 *  with live creeps instead of deleting them, so existing creeps finish
 *  their lifecycle naturally. */
function reconcileStaleCarrierConfigs(task: RemoteMiningTask): void {
  const prefix = `${task.sourceRoom}:remoteMine:${task.targetRoom}:`;
  const creepConfigs = getCreepConfigService();
  const tickContext = getTickContextService();
  const allConfigs = creepConfigs.list(prefix);
  const maxValidIndex = task.sourceIds.length - 1;

  for (const configName of Object.keys(allConfigs)) {
    const suffix = configName.slice(prefix.length);
    if (!suffix.startsWith("carrier:")) continue;

    const indexStr = suffix.slice("carrier:".length);
    const index = parseInt(indexStr, 10);
    if (isNaN(index) || index <= maxValidIndex) continue;

    // Remove from spawn queues
    for (const spawn of tickContext.getSpawnsByRoom(task.sourceRoom)) {
      const queue = spawn.memory.spawnList;
      if (!queue || queue.length === 0) continue;
      const idx = queue.indexOf(configName);
      if (idx >= 0) {
        replaceSpawnQueue(spawn, queue.filter((_, index) => index !== idx));
      }
    }

    // Orphan or remove
    const liveCreeps = tickContext.getCreepsByConfigName(configName);
    if (liveCreeps.length > 0) {
      const config = creepConfigs.get(configName);
      if (config) {
        getCreepConfigService().detachSpawn(configName);
      }
    } else {
      creepConfigs.remove(configName);
    }
  }
}

function upsertHarvesterConfigs(task: RemoteMiningTask): void {
  const creepConfigs = getCreepConfigService();
  const home = Game.rooms[task.sourceRoom];
  // 常规跨房矿工要 750 能量；小房按实际容量出采矿体，避免它卡住整个出生队列。
  const body = home && creepEnergyCapacity(home) < 5 * (BODYPART_COST[WORK] + BODYPART_COST[MOVE])
    ? getHarvesterBody(home) : undefined;
  for (const sourceId of task.sourceIds) {
    const configName = getRemoteMiningHarvesterConfigName(
      task.sourceRoom,
      task.targetRoom,
      sourceId,
    );
    creepConfigs.set(configName, {
      role: "colonizerHarvester", args: [task.targetRoom, sourceId], roomName: task.sourceRoom,
      ...(body ? { body } : {}),
    });
  }
}

function upsertCarrierConfigs(task: RemoteMiningTask): void {
  const creepConfigs = getCreepConfigService();
  for (let i = 0; i < task.sourceIds.length; i++) {
    const sourceId = task.sourceIds[i];
    const configName = getRemoteMiningCarrierConfigName(
      task.sourceRoom,
      task.targetRoom,
      i,
    );
    creepConfigs.upsert(
      configName,
      "remoteMiningCarrier",
      [task.targetRoom, sourceId],
      task.sourceRoom,
    );
  }
}

function upsertReserverConfig(task: RemoteMiningTask, config: RemoteMiningConfig): void {
  const configName = getRemoteMiningReserverConfigName(task.sourceRoom, task.targetRoom);
  const creepConfigs = getCreepConfigService();
  const myUsername = getMyUsername();

  if ((creepEnergyCapacity(Game.rooms[task.sourceRoom]) ?? 0) < 1300) {
    removeReserverConfig(task.sourceRoom, task.targetRoom); return;
  }
  const visibleTarget = Game.rooms[task.targetRoom];
  if (visibleTarget) {
    const controller = visibleTarget.controller;
    if (controller?.owner) {
      removeReserverConfig(task.sourceRoom, task.targetRoom);
      return;
    }
    if (controller?.reservation && controller.reservation.username !== myUsername && controller.reservation.username !== "Invader") {
      removeReserverConfig(task.sourceRoom, task.targetRoom);
      return;
    }
    if (
      controller?.reservation &&
      controller.reservation.username === myUsername &&
      controller.reservation.ticksToEnd >= config.remoteReservationRenewAt
    ) {
      removeReserverConfig(task.sourceRoom, task.targetRoom);
      return;
    }
  }

  creepConfigs.upsert(
    configName,
    "remoteMiningReserver",
    [task.targetRoom],
    task.sourceRoom,
  );
}

function isOwnedRemoteContainer(
  structure: Structure,
  roomName: string,
  task: RemoteMiningTask | undefined,
  plannedContainerKeys: Set<string>,
  sourcePositions: readonly RoomPosition[],
): boolean {
  if (!task || !structure.pos) return false;
  if (plannedContainerKeys.has(`${structure.pos.x}:${structure.pos.y}`)) {
    return true;
  }
  return sourcePositions.some(
    sourcePos =>
      sourcePos.roomName === roomName &&
      Math.abs(structure.pos.x - sourcePos.x) <= 2 &&
      Math.abs(structure.pos.y - sourcePos.y) <= 2,
  );
}

/** 外矿派工与 worker 使用同一份目标范围：己方工地/建筑、计划内道路，以及我方矿点容器。 */
export function getRemoteInfrastructureWork(
  room: Room,
  task: RemoteMiningTask | undefined = Memory.data?.remoteMining?.[room.name],
) {
  const context = getTickContextService().getRoomContext(room);
  const sites = context?.getConstructionSites() ?? room.find(FIND_CONSTRUCTION_SITES);
  const structures = context?.getStructures() ?? room.find(FIND_STRUCTURES);

  const plannedRoadKeys = new Set(
    (task?.roadPlan?.positions ?? [])
      .filter(pos => pos.roomName === room.name)
      .map(pos => `${pos.x}:${pos.y}`),
  );
  const plannedContainerKeys = new Set(
    Object.values(task?.containerPositions ?? {})
      .filter(pos => pos.roomName === room.name)
      .map(pos => `${pos.x}:${pos.y}`),
  );
  const sourcePositions: RoomPosition[] = [];
  for (const sourceId of task?.sourceIds ?? []) {
    const source = Game.getObjectById?.(sourceId as Id<Source>);
    if (source?.pos) sourcePositions.push(source.pos);
  }

  return {
    sites: sites.filter(site => site.my),
    damaged: structures.filter(structure => {
      if (structure.hits >= structure.hitsMax) return false;
      if ("my" in structure && structure.my === true) return true;
      if (structure.structureType === STRUCTURE_ROAD) {
        return !!structure.pos && plannedRoadKeys.has(`${structure.pos.x}:${structure.pos.y}`);
      }
      if (structure.structureType === STRUCTURE_CONTAINER) {
        return isOwnedRemoteContainer(structure, room.name, task, plannedContainerKeys, sourcePositions);
      }
      return false;
    }),
  };
}

function remoteNeedsInfrastructureWorker(task: RemoteMiningTask): boolean {
  const room = Game.rooms[task.targetRoom];
  if (task.status !== "active" || !room) return false;
  const { sites, damaged } = getRemoteInfrastructureWork(room, task);
  if (sites.length > 0) return true;
  if (damaged.length === 0) return false;

  // 在岗维护工顺手把全部结构修到满血；无现役维护工时按 80% 磨损滞回触发，避免道路轻微衰减就频繁出兵。
  const workerName = getRemoteWorkerConfigName(task.sourceRoom, task.targetRoom);
  const hasLiveWorker = getTickContextService().getCreepsByConfigName(workerName).length > 0;
  if (hasLiveWorker) {
    return true;
  }
  return damaged.some(structure => structure.hits <= structure.hitsMax * REMOTE_WORKER_DISPATCH_HITS_RATIO);
}

function upsertRemoteWorkerConfig(task: RemoteMiningTask): void {
  const configName = getRemoteWorkerConfigName(task.sourceRoom, task.targetRoom);
  getCreepConfigService().upsert(
    configName,
    "remoteWorker",
    [task.targetRoom],
    task.sourceRoom,
  );
}

function removeRemoteWorkerConfig(sourceRoom: string, targetRoom: string): void {
  const configName = getRemoteWorkerConfigName(sourceRoom, targetRoom);
  removeRemoteConfig(configName);

  const tickContext = getTickContextService();
  for (const spawn of tickContext.getSpawnsByRoom(sourceRoom)) {
    const queue = spawn.memory.spawnList;
    if (!queue || queue.length === 0) continue;
    const idx = queue.indexOf(configName);
    if (idx >= 0) {
      replaceSpawnQueue(spawn, queue.filter((_, index) => index !== idx));
    }
  }
}

function upsertRemoteDefenderConfig(task: RemoteMiningTask, index: number = 0): void {
  const configName = getRemoteDefenderConfigName(task.sourceRoom, task.targetRoom, index);
  getCreepConfigService().upsert(
    configName,
    "remoteDefender",
    [task.targetRoom],
    task.sourceRoom,
  );
}

function reconcileDefenseDefenders(task: RemoteMiningTask, visibleTarget: Room | undefined): void {
  upsertRemoteDefenderConfig(task, 0);
  if (
    task.defenseReason === "npc_invader" &&
    visibleTarget &&
    assessRemoteThreat(visibleTarget, task).needsReinforcement
  ) {
    upsertRemoteDefenderConfig(task, 1);
  } else {
    removeRemoteDefenderConfig(task.sourceRoom, task.targetRoom, 1);
  }
}

function reconcileActiveDefender(task: RemoteMiningTask): void {
  removeRemoteDefenderConfig(task.sourceRoom, task.targetRoom, 1);
  if (remoteGuardEnemy(task)) upsertRemoteDefenderConfig(task, 0);
  else removeRemoteDefenderConfig(task.sourceRoom, task.targetRoom, 0);
}

function removeRemoteDefenderConfig(sourceRoom: string, targetRoom: string, index?: number): void {
  const indices = index === undefined ? [0, 1] : [index];
  const names = new Set(indices.map(idx => getRemoteDefenderConfigName(sourceRoom, targetRoom, idx)));
  for (const configName of names) {
    removeRemoteConfig(configName);
  }

  const tickContext = getTickContextService();
  for (const spawn of tickContext.getSpawnsByRoom(sourceRoom)) {
    const queue = spawn.memory.spawnList;
    if (!queue || queue.length === 0) continue;
    if (queue.some(name => names.has(name))) {
      replaceSpawnQueue(spawn, queue.filter(name => !names.has(name)));
    }
  }
}

function clearRemoteDefenseState(task: RemoteMiningTask): void {
  delete task.defendingSince;
  delete task.lastDefenseThreatAt;
  delete task.defenseReason;
  delete task.lastDefenseSafeAt;
  delete task.lastSnapshotAt;
  delete task.damageSnapshots;
}

function enterRemoteDefense(task: RemoteMiningTask, reason: RemoteDefenseReason): void {
  taskLifecycle.transition(task, "defending");
  task.defendingSince = task.defendingSince ?? Game.time;
  task.lastDefenseThreatAt = Game.time;
  task.defenseReason = reason;
  delete task.lastDefenseSafeAt;
  delete task.suspendReason;
  delete task.suspendedAt;
  delete task.lastThreatAt;
  delete task.safeSince;
  task.updatedAt = Game.time;
}

function suspendRemoteTask(task: RemoteMiningTask, reason: RemoteSuspendReason | string): void {
  taskLifecycle.transition(task, "suspended");
  task.suspendReason = reason;
  task.suspendedAt = Game.time;
  task.lastThreatAt = Game.time;
  delete task.safeSince;
  clearRemoteDefenseState(task);
  task.updatedAt = Game.time;
}

function maintainInvaderCoreClearance(
  task: RemoteMiningTask,
  core: StructureInvaderCore,
): void {
  enterRemoteDefense(task, "npc_invader_core");
  cleanupRemoteConfigs(task);
  removeRemoteWorkerConfig(task.sourceRoom, task.targetRoom);

  // A scout remains alive for the entire clearance so a source room without an
  // Observer never mistakes lost visibility for completion.
  upsertScoutConfig(task.sourceRoom, task.targetRoom);

  if (hasActiveInvaderCoreInvulnerability(core)) {
    removeRemoteDefenderConfig(task.sourceRoom, task.targetRoom);
  } else {
    upsertRemoteDefenderConfig(task, 0);
    removeRemoteDefenderConfig(task.sourceRoom, task.targetRoom, 1);
  }
}

function suspendInvaderCoreForInsufficientCapacity(task: RemoteMiningTask): void {
  suspendRemoteTask(task, "invader_core_insufficient_capacity");
  cleanupRemoteConfigs(task, "all");
}

function indexRemoteCreepsByTaskKey(): Map<string, Creep[]> {
  const byTask = new Map<string, Creep[]>();
  for (const creep of getTickContextService().getAllCreeps()) {
    const configName = creep.memory?.configName;
    if (!configName || !configName.includes(":remoteMine:")) continue;
    const parts = configName.split(":");
    if (parts.length < 4 || parts[1] !== "remoteMine") continue;
    const key = `${parts[0]}:${parts[2]}`;
    const list = byTask.get(key);
    if (list) list.push(creep);
    else byTask.set(key, [creep]);
  }
  return byTask;
}

export function processRemoteConfigLifecycle(
  store: Record<string, RemoteMiningTask>,
  config: RemoteMiningConfig,
): void {
  const remoteCreepsByTask = indexRemoteCreepsByTaskKey();
  for (const task of Object.values(store)) {
    const taskOwnCreeps = remoteCreepsByTask.get(`${task.sourceRoom}:${task.targetRoom}`) ?? [];
    runIsolatedRoomOperation("processRemoteConfigLifecycle", `${task.sourceRoom}:${task.targetRoom}`, () => {
    if (task.status !== "active" || !Game.rooms[task.targetRoom]) delete task.workerIdleSince;
    if (task.status === "scouting") {
      return 0 as const;
    }

    if (task.status === "abandoned") {
      if (isDue("remoteMining.abandonedGc", 50) || task.updatedAt === Game.time) {
        cleanupRemoteConfigs(task, "all");
        removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
      }
      return 0 as const;
    }

    // If a visible target room is owned by me, it must never be a remote mining target.
    // Abandon the task and clean up all remote configs/spawn entries regardless of current status.
    const earlyVisibleTarget = Game.rooms[task.targetRoom];
    if (earlyVisibleTarget && earlyVisibleTarget.controller?.my) {
      abandonTask(task, "owned_room");
      delete task.suspendReason;
      delete task.suspendedAt;
      delete task.lastThreatAt;
      delete task.safeSince;
      clearRemoteDefenseState(task);
      cleanupRemoteConfigs(task, "all");
      removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    const sourceBlocker = remoteSourceBlocker(task.sourceRoom);
    if (sourceBlocker) {
      if (task.suspendReason !== "manual_war_pause" && task.suspendReason !== sourceBlocker) suspendRemoteTask(task, sourceBlocker);
      cleanupRemoteConfigs(task, "all");
      removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
      return 0 as const;
    }

    if (task.status === "suspended") {
      cleanupRemoteConfigs(task, "all");

      if (task.suspendReason === "manual_war_pause") {
        removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
        return 0 as const;
      }

      if (!task.sourceIds.length && (task.suspendReason === "source_room_invalid" || task.suspendReason === "source_room_defense_mode")) {
        taskLifecycle.transition(task, "scouting");
        task.assignedAt = Game.time;
        delete task.suspendReason;
        delete task.suspendedAt;
        delete task.lastThreatAt;
        delete task.safeSince;
        upsertScoutConfig(task.sourceRoom, task.targetRoom);
        return 0 as const;
      }

      let resumed = false;
      const visibleTarget = Game.rooms[task.targetRoom];
      if (visibleTarget) {
        const supportedCore = getSupportedInvaderCore(visibleTarget);
        if (supportedCore) {
          if (!hasInvaderCoreClearanceCapacity(task)) {
            suspendInvaderCoreForInsufficientCapacity(task);
            upsertScoutConfig(task.sourceRoom, task.targetRoom);
          } else {
            maintainInvaderCoreClearance(task, supportedCore);
          }
          return 0 as const;
        }

        const threatReason = getRemoteThreatReason(visibleTarget);
        if (threatReason !== null || getActiveDefenseReason(visibleTarget, task, taskOwnCreeps) !== null) {
          task.lastThreatAt = Game.time;
          task.updatedAt = Game.time;
          delete task.safeSince;
        } else {
          if (task.safeSince === undefined) {
            task.safeSince = Game.time;
          }
          const safeTicks = Game.time - task.safeSince;
          if (safeTicks >= config.remoteSafeTicksToResume) {
            taskLifecycle.transition(task, "active");
            delete task.suspendReason;
            delete task.suspendedAt;
            delete task.lastThreatAt;
            delete task.safeSince;
            task.updatedAt = Game.time;
            resumed = true;
          }
        }
      }
      if (!resumed) {
        if (!visibleTarget) upsertScoutConfig(task.sourceRoom, task.targetRoom);
        else removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
        return 0 as const;
      }
    }

    if (task.status === "defending") {
      const visibleTarget = Game.rooms[task.targetRoom];

      if (task.defenseReason === "npc_invader_core") {
        if (!visibleTarget) {
          cleanupRemoteConfigs(task, "all");
          upsertScoutConfig(task.sourceRoom, task.targetRoom);
          return 0 as const;
        }

        const passiveThreat = getRemoteThreatReason(visibleTarget);
        if (passiveThreat !== null) {
          suspendRemoteTask(task, passiveThreat);
          cleanupRemoteConfigs(task, "all");
          removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
          return 0 as const;
        }

        const supportedCore = getSupportedInvaderCore(visibleTarget);
        if (supportedCore) {
          if (!hasInvaderCoreClearanceCapacity(task)) {
            suspendInvaderCoreForInsufficientCapacity(task);
            upsertScoutConfig(task.sourceRoom, task.targetRoom);
          } else {
            maintainInvaderCoreClearance(task, supportedCore);
          }
          return 0 as const;
        }

        // Core absence is completion only because the target room is visible.
        // Re-check ordinary defense causes before resuming remote production.
        const nextDefenseReason = getActiveDefenseReason(visibleTarget, task, taskOwnCreeps);
        if (nextDefenseReason !== null) {
          enterRemoteDefense(task, nextDefenseReason);
          cleanupRemoteConfigs(task);
          removeRemoteWorkerConfig(task.sourceRoom, task.targetRoom);
          reconcileDefenseDefenders(task, visibleTarget);
          removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
          return 0 as const;
        }

        taskLifecycle.transition(task, "active");
        clearRemoteDefenseState(task);
        task.updatedAt = Game.time;
        reconcileActiveDefender(task);
        removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
        return 0 as const;
      }

      if (visibleTarget) {
        const passiveThreat = getRemoteThreatReason(visibleTarget);
        if (passiveThreat !== null) {
          suspendRemoteTask(task, passiveThreat);
          cleanupRemoteConfigs(task, "all");
          removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
          return 0 as const;
        }

        const defenseReason = getActiveDefenseReason(visibleTarget, task, taskOwnCreeps);
        if (defenseReason !== null) {
          if (defenseReason === "npc_invader_core") {
            if (!hasInvaderCoreClearanceCapacity(task)) {
              suspendInvaderCoreForInsufficientCapacity(task);
              upsertScoutConfig(task.sourceRoom, task.targetRoom);
            } else {
              const supportedCore = getSupportedInvaderCore(visibleTarget);
              if (supportedCore) {
                maintainInvaderCoreClearance(task, supportedCore);
              }
            }
            return 0 as const;
          }

          if (task.defendingSince !== undefined && Game.time - task.defendingSince > 750 &&
              !(defenseReason === "player_aggression" && remoteGuardEnemy(task))) {
            suspendRemoteTask(task, "defense_timeout");
            cleanupRemoteConfigs(task, "all");
            removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
            return 0 as const;
          }

          enterRemoteDefense(task, defenseReason);
          cleanupRemoteConfigs(task);
          removeRemoteWorkerConfig(task.sourceRoom, task.targetRoom);
          reconcileDefenseDefenders(task, visibleTarget);
          removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
          return 0 as const;
        } else {
          if (task.lastDefenseSafeAt === undefined) {
            task.lastDefenseSafeAt = Game.time;
          }
          const safeTicks = Game.time - task.lastDefenseSafeAt;
          // NPC 入侵清零后无需白等 100 tick，仅留 5 tick 缓冲即可快速复产；玩家袭击仍沿用完整安全期。
          const requiredSafeTicks = task.defenseReason === "npc_invader"
            ? Math.min(config.remoteSafeTicksToResume, NPC_SAFE_TICKS_TO_RESUME)
            : config.remoteSafeTicksToResume;
          if (safeTicks >= requiredSafeTicks) {
            taskLifecycle.transition(task, "active");
            clearRemoteDefenseState(task);
            task.updatedAt = Game.time;
            reconcileActiveDefender(task);
            removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
            return 0 as const;
          } else {
            task.updatedAt = Game.time;
            upsertRemoteDefenderConfig(task, 0);
            removeRemoteDefenderConfig(task.sourceRoom, task.targetRoom, 1);
            removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
            return 0 as const;
          }
        }
      } else {
        if (remoteGuardEnemy(task)) delete task.lastDefenseSafeAt;
        upsertScoutConfig(task.sourceRoom, task.targetRoom);
        upsertRemoteDefenderConfig(task);
        return 0 as const;
      }
    }

    const visibleTarget = Game.rooms[task.targetRoom];
    if (visibleTarget) {
      const threatReason = getRemoteThreatReason(visibleTarget);
      if (threatReason !== null) {
        suspendRemoteTask(task, threatReason);
        cleanupRemoteConfigs(task, "all");
        removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
        return 0 as const;
      }

      // No passive threat; check for active defense
      const defenseReason = getActiveDefenseReason(visibleTarget, task, taskOwnCreeps);
      if (defenseReason !== null) {
        if (defenseReason === "npc_invader_core") {
          if (!hasInvaderCoreClearanceCapacity(task)) {
            suspendInvaderCoreForInsufficientCapacity(task);
            upsertScoutConfig(task.sourceRoom, task.targetRoom);
          } else {
            const supportedCore = getSupportedInvaderCore(visibleTarget);
            if (supportedCore) {
              maintainInvaderCoreClearance(task, supportedCore);
            }
          }
          return 0 as const;
        }

        enterRemoteDefense(task, defenseReason);
        cleanupRemoteConfigs(task);
        removeRemoteWorkerConfig(task.sourceRoom, task.targetRoom);
        reconcileDefenseDefenders(task, visibleTarget);
        return 0 as const;
      }
    }

    // Scout is only needed when room visibility is lost.
    if (!Game.rooms[task.targetRoom]) {
      upsertScoutConfig(task.sourceRoom, task.targetRoom);
    } else {
      removeScoutConfigAndSpawnQueues(task.sourceRoom, task.targetRoom);
    }

    reconcileActiveDefender(task);

    upsertHarvesterConfigs(task);
    upsertCarrierConfigs(task);
    reconcileStaleCarrierConfigs(task);
    upsertReserverConfig(task, config);

    if (remoteNeedsInfrastructureWorker(task)) {
      delete task.workerIdleSince;
      upsertRemoteWorkerConfig(task);
    } else {
      const workers = getTickContextService().getCreepsByConfigName(getRemoteWorkerConfigName(task.sourceRoom, task.targetRoom));
      if (workers.length && Game.rooms[task.targetRoom]) {
        task.workerIdleSince ??= Game.time;
        // 至少等一轮道路规划，短暂修满时仍可接下一份工作。
        if (Game.time - task.workerIdleSince >= config.roadInterval) {
          for (const worker of [...workers]) retireCreep(worker, { owner: "remoteMining", mode: "recycle", roomName: task.sourceRoom });
        }
      } else {
        delete task.workerIdleSince;
      }
      removeRemoteWorkerConfig(task.sourceRoom, task.targetRoom);
    }
  
      return 0 as const;
    });
  }
}

export function runRemoteMining(): void {
  const config = getRemoteMiningConfig();
  if (!config.enabled) {
    remoteObserverLeases.clear();
    return;
  }

  if (!Memory.runtime) {
    Memory.runtime = {};
  }
  if (!Memory.runtime.remoteMining) {
    Memory.runtime.remoteMining = {};
  }

  const store = ensureRemoteMiningStore();
  syncRemoteObserverLeases(store);

  processScoutLifecycle(store, config);
  if (isDue("remoteMining.construction", 25) || Object.values(store).some(task => task.assignedAt === Game.time)) processRemoteConstruction(store, config);
  processRemoteConfigLifecycle(store, config);

  const lastScanAt = Memory.runtime.remoteMining.lastScanAt;
  if (lastScanAt !== undefined && typeof lastScanAt === "number" && lastScanAt <= Game.time && Game.time - lastScanAt < config.scanInterval) {
    return;
  }

  Memory.runtime.remoteMining.lastScanAt = Game.time;

  const tickContext = getTickContextService();
  const myRooms = tickContext.getMyRooms();

  const sourceRooms = myRooms
    .filter((room) => {
      if (!isOwnedManagedRoom(room.name)) {
        return false;
      }
      if (!room.controller || !room.controller.my) {
        return false;
      }
      return canOpenRemoteFrom(room) && canStartOutboundMission(room.name, "income", "remoteMining");
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  // First-come-first-served: source rooms are sorted lexicographically; the first room
  // to claim an eligible target wins. This avoids coordination overhead between rooms.
  for (const sourceRoom of sourceRooms) {
    runIsolatedRoomOperation("runRemoteMining", sourceRoom.name, () => {
    const currentCount = countSourceRoomRemotes(store, sourceRoom.name);
    if (currentCount >= config.maxRemoteRoomsPerSourceRoom) {
      return 0 as const;
    }

    const exits = Game.map.describeExits(sourceRoom.name);
    if (!exits) {
      return 0 as const;
    }

    for (const direction of CARDINAL_EXIT_DIRECTIONS) {
      const targetRoom = exits[direction];
      if (!targetRoom) {
        continue;
      }

      const previous = store[targetRoom];
      if (previous) {
        if (previous.status !== "abandoned" || Game.time < (previous.nextRetryAt ?? previous.updatedAt + 5000)) continue;
        cleanupRemoteConfigs(previous, "all");
        removeScoutConfigAndSpawnQueues(previous.sourceRoom, previous.targetRoom);
        delete store[targetRoom];
      }

      if (!isRouteDirect(sourceRoom.name, targetRoom)) {
        continue;
      }

      if (!isRoomStatusNormal(targetRoom)) {
        continue;
      }

      const visibleRoom = Game.rooms[targetRoom];
      const now = Game.time;

      if (!visibleRoom) {
        store[targetRoom] = {
          sourceRoom: sourceRoom.name,
          targetRoom,
          status: "scouting",
          sourceIds: [],
          assignedAt: now,
          updatedAt: now,
        };
        upsertScoutConfig(sourceRoom.name, targetRoom);
        break;
      }

      const sources = visibleRoom.find(FIND_SOURCES);
      if (!canMineSourceCount(sourceRoom.name, sources.length)) {
        continue;
      }

      if (visibleRoom.controller?.my) {
        continue;
      }

      if (!isRemoteRoomSafe(visibleRoom)) {
        continue;
      }

      store[targetRoom] = {
        sourceRoom: sourceRoom.name,
        targetRoom,
        status: "active",
        sourceIds: sources.map((s) => s.id),
        assignedAt: now,
        updatedAt: now,
        lastVerifiedAt: now,
      };
      break;
    }
  
      return 0 as const;
    });
  }
}

const TASK_STATUSES = ["scouting","active","suspended","defending","abandoned"] as const;
const taskLifecycle = createOutboundLifecycle<"remoteMining", RemoteMiningTask>("remoteMining", { scouting: TASK_STATUSES, active: TASK_STATUSES, suspended: TASK_STATUSES, defending: TASK_STATUSES, abandoned: TASK_STATUSES }, task => task.targetRoom);
