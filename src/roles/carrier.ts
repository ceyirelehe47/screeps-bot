import { getPowerCreepRoomEnergyPolicy } from "@/runtime/powerCreepControl";
import { skipSpawnRefill } from "@/runtime/spawnEnergy";
import { resolveRoomEnergyPolicyForRoom } from "@/runtime/roomEnergyPolicy";
import { retireCreep } from "@/runtime/retirement";
import { refreshCarrierCargoActor } from "@/runtime/carrierCargo";
import type { RoleFactory } from "@/types/system";
import {
  getEnergyStoreTarget,
  isDroppedResourceTarget,
} from "@/roles/energyTargets";
import { moveToTarget } from "@/roles/shared";
import { isWalkableStructure } from "@/movement/common";
import { measureCreepDecision, measureCreepIntent } from "@/runtime/cpuPhaseProfiler";
import {
  ensureCreepAssignmentState,
  type CreepAssignmentState,
} from "@/runtime/creepAssignmentState";
import {
  getPickupReservationClaimAmount,
  getPickupTargetEnergyAmount,
  getReservedPickupTarget,
  releasePickupReservation,
  reservePickupTarget,
} from "@/runtime/energyPickupReservation";
import {
  findCarrierTaskByRef,
  listCarrierDispatchEntriesByRoom,
  listCarrierTasksByRoom,
  type CarrierDispatchEntry,
  type CarrierTask,
  type CarrierTaskStep,
} from "@/runtime/carrierTaskBoard";
import {
  bindCarrierDispatchBinding,
  clearLegacyCarrierDispatchBinding,
  promoteLegacyCarrierDispatchBinding,
  readCarrierDispatchBinding,
  releaseCarrierDispatchBinding,
} from "@/runtime/dispatchOwnership/actorBinding";
import {
  claimCarrierAmountSlice,
  type CarrierAmountSliceClaim,
} from "@/runtime/dispatchOwnership/carrierAmountSlice";
import {
  cloneCarrierDispatchRef,
  type CarrierDispatchRef,
} from "@/runtime/dispatchOwnership/ref";
import { hasSharedStorageControllerLinkCluster, isStorageReceiverLink } from "@/runtime/linkControl";
import {
  getPlannedStoragePos,
  getPlannedControllerLinkPos,
  getProtoStorageContainer,
  getProtoControllerLinkContainer,
} from "@/runtime/roomPlannerConstruction";
import { getCreepConfigService, getTickContextService } from "@/runtime/runtimeServices";
import { isPositionAllowedForCreep, shouldRestrictToSafeZone } from "@/runtime/safeZoneHelpers";
import { hasTerminalActionClaim } from "@/runtime/marketActionArbiter";
import {
  isTerminalCargoBlocked as terminalHeldForTreasuryT1,
  executeTreasuryFencedTerminalCargo,
} from "@/runtime/treasuryTerminalCargo";
import {
  claimTerminalAmountOutsideMarketSaleExposure,
  getTerminalAmountOutsideMarketSaleExposure,
  getMarketSaleTerminalExposure,
} from "@/runtime/marketSaleExposure";
import {
  noteTerminalBootstrapRecoveryPickup,
  observeTerminalBootstrapRecovery,
} from "@/runtime/terminalBootstrapRecovery";
import {
  claimLocalCarrierDestinationCapacity,
  claimLocalCarrierReturnCapacity,
  getLocalCarrierDestinationAvailableAmount,
  type LocalCarrierDestinationCapacityClaim,
} from "@/runtime/localCarrierDestinationCapacity";
import { isSpawnActive } from "@/runtime/tickContext";
import {
  getTerminalFeedRemainingTarget,
  noteTerminalFeedAcceptedDelivery,
  noteTerminalFeedAcceptedPickup,
  readTerminalFeedTargetAmount,
  revalidateTerminalFeedSnapshotTarget,
} from "@/runtime/terminalFeedTarget";

type CarrierPickupTarget = Resource | StructureContainer | StructureLink | StructureStorage | StructureTerminal | Tombstone | Ruin;
type DeadStorePickupTarget = Tombstone | Ruin;
type DeadStorePickupAssignment = { target: DeadStorePickupTarget; resource: ResourceConstant };
type CarrierTaskFilter = (task: CarrierTask) => boolean;

const POWER_BANK_BOOST_PRODUCER_PREFIX = "powerBankBoost:";
const RESOURCE_CONTROL_TERMINAL_PRELOAD_PRODUCER = "resourceControl:preload";
const MIN_CARRIER_DROPPED_RESOURCE_PICKUP_AMOUNT = 50;

interface CarrierPickupOptions {
  receiverLinksOnly?: boolean;
  includeStorage?: boolean;
  includeProtoStorage?: boolean;
  includeTerminal?: boolean;
  terminalEnergyReserve?: number;
  terminalBootstrapRoomName?: string;
}

const receiverLinkPickupTicks = new WeakMap<Creep, number>();
const receiverLinkFlushOwners = new Set<string>();

function isTerminalPickupEnabledForRoom(roomName: string): boolean {
  const configRooms = Memory.cfg?.energyPickup?.terminalPickupRooms;
  if (configRooms && roomName in configRooms) {
    return !!configRooms[roomName];
  }
  return true;
}

function getCarrierPickupAmount(
  target: CarrierPickupTarget,
  fallbackRoomName?: string,
  options?: CarrierPickupOptions,
): number {
  const availability = options?.terminalEnergyReserve === undefined
    ? undefined
    : { terminalEnergyReserve: options.terminalEnergyReserve };
  const amount = getPickupTargetEnergyAmount(target, availability);
  if (
    "structureType" in target &&
    target.structureType === STRUCTURE_TERMINAL
  ) {
    return Math.min(
      amount,
      getTerminalAmountOutsideMarketSaleExposure(
        target,
        RESOURCE_ENERGY,
        target.room?.name || fallbackRoomName,
      ),
    );
  }
  return amount;
}

function getReservedCarrierPickupTarget(
  creep: Creep,
  terminalEnergyReserve?: number,
): ReturnType<typeof getReservedPickupTarget> {
  return terminalEnergyReserve === undefined
    ? getReservedPickupTarget(creep)
    : getReservedPickupTarget(creep, { terminalEnergyReserve });
}

function reserveCarrierPickupTarget(
  creep: Creep,
  target: Resource | AnyStoreStructure | Tombstone | Ruin,
  desiredAmount: number,
  terminalEnergyReserve?: number,
): boolean {
  return terminalEnergyReserve === undefined
    ? reservePickupTarget(creep, target, desiredAmount)
    : reservePickupTarget(
        creep,
        target,
        desiredAmount,
        { terminalEnergyReserve },
      );
}

function getBestStoredResource(target: DeadStorePickupTarget, creep: Creep): ResourceConstant | null {
  // 单次循环取存量最大的资源；平局保留 Object.keys 的首个（与原稳定排序一致）。
  let best: ResourceConstant | null = null;
  let bestAmount = 0;
  for (const resource of Object.keys(target.store) as ResourceConstant[]) {
    if (resource !== RESOURCE_ENERGY && !getSynthesisCleanupDeliveryTarget(creep, resource)) continue;
    const amount = (target.store.getUsedCapacity(resource) ?? 0);
    if (amount > bestAmount) {
      best = resource;
      bestAmount = amount;
    }
  }
  return best;
}

function isTombstonePickupTarget(target: Resource | AnyStoreStructure | Tombstone | Ruin): target is Tombstone {
  return (target as Tombstone).deathTime !== undefined;
}

function isControllerAdjacentLink(link: StructureLink): boolean {
  if (hasSharedStorageControllerLinkCluster(link.room)) {
    return false;
  }

  const controllerPos = link.room.controller?.pos;
  return !!controllerPos && link.pos.getRangeTo(controllerPos) <= 2;
}

function isDroppedAtPlannedStoragePos(resource: Resource): boolean {
  const room = resource.room;
  if (!room || room.storage) return false;
  const plannedPos = getPlannedStoragePos(room);
  return !!plannedPos && resource.pos.isEqualTo(plannedPos);
}

function shouldCarrierPickUpDroppedResource(creep: Creep, resource: Resource): boolean {
  if (isDroppedAtPlannedStoragePos(resource)) {
    return false;
  }

  return resource.amount >= MIN_CARRIER_DROPPED_RESOURCE_PICKUP_AMOUNT ||
    creep.pos.getRangeTo(resource.pos) <= 1;
}

function isProtoStorageContainer(structure: StructureContainer): boolean {
  const plannedPos = getPlannedStoragePos(structure.room);
  return !!plannedPos && structure.pos.isEqualTo(plannedPos);
}

function isProtoControllerLinkContainer(structure: StructureContainer): boolean {
  const plannedPos = getPlannedControllerLinkPos(structure.room);
  return !!plannedPos && structure.pos.isEqualTo(plannedPos);
}

function hasConstructionSiteAt(pos: RoomPosition): boolean {
  return pos.lookFor(LOOK_CONSTRUCTION_SITES).length > 0;
}

function deliverToPlannedStoragePosition(creep: Creep): boolean {
  const assignedRoom = getAssignedCarrierRoom(creep);
  if (!assignedRoom) {
    return false;
  }

  const plannedPos = getPlannedStoragePos(assignedRoom);
  if (!plannedPos || hasConstructionSiteAt(plannedPos)) {
    return false;
  }

  if (!creep.pos.isEqualTo(plannedPos)) {
    moveToTarget(creep, plannedPos, 0);
    return true;
  }

  const dropCode = measureCreepIntent(() => creep.drop(RESOURCE_ENERGY));
  return dropCode === OK || creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0;
}

function getWeightedCarrierPickupCandidates(creep: Creep, options?: CarrierPickupOptions): CarrierPickupTarget[] {
  return measureCreepDecision(() => {
    const roomContext = getTickContextService().getRoomContext(creep.room);
    const dropped = (roomContext?.getDroppedEnergyResources() || [])
      .filter((resource) => shouldCarrierPickUpDroppedResource(creep, resource));
    const allStructures = roomContext?.getStructures() || [];
    const structures = allStructures.filter(
      (structure): structure is StructureContainer | StructureLink =>
        ((structure.structureType === STRUCTURE_CONTAINER &&
            (options?.includeProtoStorage || !isProtoStorageContainer(structure as StructureContainer)) &&
            !isProtoControllerLinkContainer(structure as StructureContainer)) ||
          (structure.structureType === STRUCTURE_LINK &&
            isStorageReceiverLink(structure as StructureLink) &&
            !isControllerAdjacentLink(structure as StructureLink))) &&
        (structure as AnyStoreStructure).store.getUsedCapacity(RESOURCE_ENERGY) > 0,
    );
    const tombstones = roomContext?.getEnergyTombstones() || [];
    const ruins = roomContext?.getEnergyRuins() || [];
    const storage =
      options?.includeStorage && creep.room.storage && creep.room.storage.store.getUsedCapacity(RESOURCE_ENERGY) > 0
        ? [creep.room.storage]
        : [];
    const terminal =
      options?.includeTerminal && creep.room.terminal &&
        getCarrierPickupAmount(
          creep.room.terminal,
          creep.room.name,
          options,
        ) > 0
        ? [creep.room.terminal]
        : [];

    const candidates: CarrierPickupTarget[] = options?.receiverLinksOnly
      ? structures.filter(s => s.structureType === STRUCTURE_LINK && s.store.getUsedCapacity(RESOURCE_ENERGY) >= (s.store.getCapacity(RESOURCE_ENERGY) ?? 800) / 2)
      : [...dropped, ...structures, ...tombstones, ...ruins, ...storage, ...terminal];
    if (candidates.length === 0) {
      return [];
    }

    const filteredCandidates = shouldRestrictToSafeZone(creep)
      ? candidates.filter((candidate) => isPositionAllowedForCreep(creep, candidate.pos))
      : candidates;

    if (filteredCandidates.length === 0) {
      return [];
    }

    return filteredCandidates
      .map((candidate) => {
        const amount = getCarrierPickupAmount(
          candidate,
          creep.room.name,
          options,
        );
        const distance = Math.max(1, creep.pos.getRangeTo(candidate.pos));
        return {
          candidate,
          amount,
          score: amount / distance,
        };
      })
      .filter((entry) => entry.amount > 0)
      .sort((left, right) => right.score - left.score)
      .map((entry) => entry.candidate);
  });
}

function isCarrierPickupTarget(
  creep: Creep,
  target: Resource | AnyStoreStructure | Tombstone | Ruin,
  options?: CarrierPickupOptions,
): target is CarrierPickupTarget {
  if (options?.receiverLinksOnly && (!("structureType" in target) || target.structureType !== STRUCTURE_LINK)) return false;
  if (isDroppedResourceTarget(target)) {
    return shouldCarrierPickUpDroppedResource(creep, target);
  }

  if ((target as Tombstone).deathTime !== undefined) {
    return true;
  }

  if ((target as Ruin).ticksToDecay !== undefined) {
    return true;
  }

  const structureType = (target as Structure).structureType;
  if (options?.includeStorage && structureType === STRUCTURE_STORAGE) {
    return true;
  }

  if (options?.includeTerminal && structureType === STRUCTURE_TERMINAL) {
    return getCarrierPickupAmount(
      target as StructureTerminal,
      creep.room.name,
      options,
    ) > 0;
  }

  if (structureType === STRUCTURE_CONTAINER) {
    return (options?.includeProtoStorage || !isProtoStorageContainer(target as StructureContainer)) &&
      !isProtoControllerLinkContainer(target as StructureContainer);
  }

  if (structureType === STRUCTURE_LINK) {
    const link = target as StructureLink;
    return isStorageReceiverLink(link) && !isControllerAdjacentLink(link);
  }

  return false;
}

function pickupEnergyForCarrier(creep: Creep, options?: CarrierPickupOptions): { picked: boolean; outOfRange: boolean } {
  const desiredAmount = creep.store.getFreeCapacity(RESOURCE_ENERGY) ?? 0;

  let sourceTarget = getReservedCarrierPickupTarget(
    creep,
    options?.terminalEnergyReserve,
  );
  if (sourceTarget && !isCarrierPickupTarget(creep, sourceTarget, options)) {
    releasePickupReservation(creep, sourceTarget.id);
    sourceTarget = null;
  }

  if (sourceTarget && shouldRestrictToSafeZone(creep) && !isPositionAllowedForCreep(creep, sourceTarget.pos)) {
    releasePickupReservation(creep, sourceTarget.id);
    sourceTarget = null;
  }

  const reservedAmount = sourceTarget
    ? Math.min(
        desiredAmount,
        getCarrierPickupAmount(
          sourceTarget as CarrierPickupTarget,
          creep.room.name,
          options,
        ),
      )
    : 0;
  if (
    sourceTarget &&
    (
      reservedAmount <= 0 ||
      !reserveCarrierPickupTarget(
        creep,
        sourceTarget,
        reservedAmount,
        options?.terminalEnergyReserve,
      )
    )
  ) {
    releasePickupReservation(creep, sourceTarget.id);
    sourceTarget = null;
  }

  if (!sourceTarget) {
    const candidates = getWeightedCarrierPickupCandidates(creep, options);
    for (const candidate of candidates) {
      const candidateAmount = Math.min(
        desiredAmount,
        getCarrierPickupAmount(candidate, creep.room.name, options),
      );
      if (
        candidateAmount > 0 &&
        reserveCarrierPickupTarget(
          creep,
          candidate,
          candidateAmount,
          options?.terminalEnergyReserve,
        )
      ) {
        sourceTarget = candidate;
        break;
      }
    }
  }

  if (!sourceTarget) {
    return { picked: false, outOfRange: false };
  }

  if (isDroppedResourceTarget(sourceTarget)) {
    const pickupCode = measureCreepIntent(() => creep.pickup(sourceTarget));
    if (pickupCode === ERR_NOT_IN_RANGE) {
      moveToTarget(creep, sourceTarget);
      return { picked: false, outOfRange: true };
    }

    if (pickupCode === ERR_INVALID_TARGET) {
      releasePickupReservation(creep, sourceTarget.id);
      return { picked: false, outOfRange: false };
    }

    return { picked: pickupCode === OK, outOfRange: false };
  }

  let exposureClaim:
    | ReturnType<typeof claimTerminalAmountOutsideMarketSaleExposure>
    | undefined;
  let withdrawCode: ScreepsReturnCode;
  try {
    withdrawCode = measureCreepIntent(() => {
      const claimed = Math.min(desiredAmount, getPickupReservationClaimAmount(creep, sourceTarget.id));
      if (claimed <= 0) return ERR_NOT_ENOUGH_RESOURCES;
      if ("structureType" in sourceTarget && sourceTarget.structureType === STRUCTURE_TERMINAL) {
        if (terminalHeldForTreasuryT1(sourceTarget)) return ERR_BUSY;
        const roomName = sourceTarget.room?.name || creep.room.name;
        if (hasTerminalActionClaim(roomName)) return ERR_BUSY;
        const amount = Math.min(
          claimed,
          getCarrierPickupAmount(sourceTarget, roomName, options),
        );
        if (amount <= 0) return ERR_NOT_ENOUGH_RESOURCES;
        exposureClaim = claimTerminalAmountOutsideMarketSaleExposure(
          sourceTarget,
          RESOURCE_ENERGY,
          amount,
          roomName,
        ) || undefined;
        if (!exposureClaim) return ERR_NOT_ENOUGH_RESOURCES;
        const claimedAmount = exposureClaim.amount;
        return executeTreasuryFencedTerminalCargo(sourceTarget, () => creep.withdraw(
          sourceTarget,
          RESOURCE_ENERGY,
          claimedAmount,
        ));
      }
      const nativeAmount = Math.min(desiredAmount, sourceTarget.store.getUsedCapacity(RESOURCE_ENERGY));
      return claimed < nativeAmount ? creep.withdraw(sourceTarget, RESOURCE_ENERGY, claimed) : creep.withdraw(sourceTarget, RESOURCE_ENERGY);
    });
  } catch (error) {
    exposureClaim?.release();
    throw error;
  }
  if (withdrawCode === ERR_NOT_IN_RANGE) {
    exposureClaim?.release();
    moveToTarget(creep, sourceTarget);
    return { picked: false, outOfRange: true };
  }

  if (withdrawCode !== OK) {
    exposureClaim?.release();
  }
  if (
    withdrawCode === ERR_NOT_ENOUGH_RESOURCES ||
    withdrawCode === ERR_INVALID_TARGET ||
    withdrawCode === ERR_BUSY
  ) {
    releasePickupReservation(creep, sourceTarget.id);
    return { picked: false, outOfRange: false };
  }

  if (
    withdrawCode === OK &&
    options?.terminalBootstrapRoomName &&
    "structureType" in sourceTarget &&
    sourceTarget.structureType === STRUCTURE_TERMINAL
  ) {
    noteTerminalBootstrapRecoveryPickup(
      options.terminalBootstrapRoomName,
    );
  }

  return { picked: withdrawCode === OK, outOfRange: false };
}

function isSpawnOrExtensionTarget(target: AnyStoreStructure | null): boolean {
  return !!target && (target.structureType === STRUCTURE_SPAWN || target.structureType === STRUCTURE_EXTENSION);
}

function isCriticalEnergyDemandTarget(target: AnyStoreStructure | null): boolean {
  if (!target) return false;
  if (target.structureType === STRUCTURE_TOWER) return true;
  if (
    target.structureType !== STRUCTURE_SPAWN &&
    target.structureType !== STRUCTURE_EXTENSION
  ) {
    return false;
  }

  const roomSpawns = getTickContextService().getSpawnsByRoom(
    target.pos.roomName,
  );
  const activeSpawns = roomSpawns.filter(isSpawnActive);
  if (activeSpawns.length > 0) {
    return activeSpawns.some((spawn) => !spawn.spawning);
  }

  if (roomSpawns.length > 0) {
    return false;
  }

  // Production has a complete Spawn index. Keep incomplete test/runtime mocks
  // fail-safe: a Spawn target can describe its own availability, while an
  // Extension without any room Spawn evidence remains critical.
  return target.structureType === STRUCTURE_SPAWN
    ? isSpawnActive(target as StructureSpawn) &&
      !(target as StructureSpawn).spawning
    : true;
}

function setPostTransferPlan(
  creep: Creep,
  mode: "pickup" | "deliver",
  target: Resource | AnyStoreStructure | Tombstone | Ruin,
): void {
  const assignmentState = ensureCreepAssignmentState(creep.name);
  assignmentState.carrierPlanMode = mode;
  assignmentState.carrierPlanTargetId = target.id;
  assignmentState.carrierPlanTargetKind = isDroppedResourceTarget(target)
    ? "resource"
    : "structure";
}

function clearPostTransferPlan(creep: Creep): void {
  const assignmentState = ensureCreepAssignmentState(creep.name);
  delete assignmentState.carrierPlanMode;
  delete assignmentState.carrierPlanTargetId;
  delete assignmentState.carrierPlanTargetKind;
}

function getPlannedTarget(creep: Creep): Resource | AnyStoreStructure | Tombstone | Ruin | null {
  const assignmentState = ensureCreepAssignmentState(creep.name);
  if (!assignmentState.carrierPlanTargetId || !assignmentState.carrierPlanTargetKind) {
    return null;
  }

  if (assignmentState.carrierPlanTargetKind === "resource") {
    return Game.getObjectById(assignmentState.carrierPlanTargetId as Id<Resource>);
  }

  return Game.getObjectById(assignmentState.carrierPlanTargetId as Id<AnyStoreStructure | Tombstone | Ruin>);
}

function getPlannedDeliveryTarget(creep: Creep): AnyStoreStructure | null {
  if (ensureCreepAssignmentState(creep.name).carrierPlanMode !== "deliver") {
    return null;
  }

  const plannedTarget = getPlannedTarget(creep);
  if (!plannedTarget) {
    clearPostTransferPlan(creep);
    return null;
  }

  if (isDroppedResourceTarget(plannedTarget) || isTombstonePickupTarget(plannedTarget) || (plannedTarget as Ruin).ticksToDecay !== undefined) {
    clearPostTransferPlan(creep);
    return null;
  }

  const structureTarget = plannedTarget as AnyStoreStructure;
  if (isSpawnOrExtensionTarget(structureTarget)) {
    const policy = getPowerCreepRoomEnergyPolicy(getAssignedCarrierRoomName(creep));
    const suppressed = structureTarget.structureType === STRUCTURE_SPAWN
      ? policy.suppressSpawnSupply || skipSpawnRefill(getAssignedCarrierRoom(creep))
      : policy.suppressExtensionSupply;
    if (suppressed) {
      clearPostTransferPlan(creep);
      return null;
    }
  }
  if (structureTarget.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) {
    clearPostTransferPlan(creep);
    return null;
  }

  return structureTarget;
}

function hasNewerLiveReplacement(creep: Creep): boolean {
  const configName = creep.memory.configName;
  if (!configName) {
    return false;
  }

  return getTickContextService().getCreepsByConfigName(configName).some(
    (candidate) =>
      candidate.name !== creep.name &&
      candidate.memory.configName === configName &&
      typeof candidate.ticksToLive === "number" && typeof creep.ticksToLive === "number" &&
      candidate.ticksToLive > creep.ticksToLive,
  );
}

function getAssignedCarrierRoomName(creep: Creep): string {
  const configName = creep.memory.configName;
  if (!configName) {
    return creep.room.name;
  }

  return getCreepConfigService().get(configName)?.roomName || creep.room.name;
}

function getAssignedCarrierRoom(creep: Creep): Room | null {
  const assignedRoomName = getAssignedCarrierRoomName(creep);
  return Game.rooms[assignedRoomName] || (creep.room.name === assignedRoomName ? creep.room : null);
}

function getSynthesisCarrierTasks(roomName: string): CarrierTask[] {
  return listCarrierTasksByRoom(roomName);
}

function getSynthesisCarrierTaskEntries(
  roomName: string,
): readonly CarrierDispatchEntry[] {
  return listCarrierDispatchEntriesByRoom(roomName);
}

function clearSynthesisCarrierPendingSnapshot(
  state: CreepAssignmentState,
): void {
  delete state.synthesisCarrierPendingFromId;
  delete state.synthesisCarrierPendingToId;
  delete state.synthesisCarrierPendingResource;
  delete state.synthesisCarrierPendingTaskType;
  delete state.synthesisCarrierPendingTaskRef;
  delete state.synthesisCarrierPendingDestinationTargetAmount;
  delete state.synthesisCarrierPendingBoundResourceTransferTaskId;
  delete state.synthesisCarrierPendingBoundResourceTransferTaskIdentity;
  delete state.synthesisCarrierPendingReturnToId;
  delete state.synthesisCarrierPendingReturnStartedAt;
}

function releaseSynthesisCarrierTaskBinding(creep: Creep): void {
  const currentRef = readCarrierDispatchBinding(creep.name);
  if (currentRef) {
    releaseCarrierDispatchBinding(creep.name, currentRef);
    return;
  }
  clearLegacyCarrierDispatchBinding(creep.name);
}

function clearSynthesisCarrierTaskPlan(creep: Creep): void {
  const state = ensureCreepAssignmentState(creep.name);
  releaseSynthesisCarrierTaskBinding(creep);
  delete state.synthesisCarrierPendingPickupTick;
  delete state.synthesisCarrierPendingStepId;
  delete state.synthesisCarrierPendingDeliveryTick;
  clearSynthesisCarrierPendingSnapshot(state);
}

function getAssignedSynthesisCarrierTaskEntry(
  creep: Creep,
): CarrierDispatchEntry | null {
  const assignedRoomName = getAssignedCarrierRoomName(creep);
  const ref = promoteLegacyCarrierDispatchBinding(
    creep.name,
    assignedRoomName,
    (roomName, localId) => getSynthesisCarrierTaskEntries(roomName)
      .filter((entry) => entry.ref.localId === localId)
      .map((entry) => entry.ref),
  );
  if (!ref) {
    return null;
  }

  if (ref.scope.roomName !== assignedRoomName) {
    releaseCarrierDispatchBinding(creep.name, ref);
    return null;
  }

  const task = findCarrierTaskByRef(ref);
  if (!task) {
    releaseCarrierDispatchBinding(creep.name, ref);
    return null;
  }
  return { ref, task };
}

function getAssignedSynthesisCarrierTask(creep: Creep): CarrierTask | null {
  return getAssignedSynthesisCarrierTaskEntry(creep)?.task ?? null;
}

// Per-tick memoization: Screeps object IDs resolve against the tick snapshot,
// so same-tick caching is safe. Reset by Game.time so destroyed structures
// refresh next tick. Avoids redundant Game.getObjectById calls from multiple
// callers (runnable checks, pickup/delivery selection, assignment, fallbacks).
let taskStructureCacheTick: number | null = null;
const taskStructureCache = new Map<string, AnyStoreStructure | null>();

function resolveTaskStructure(id: string): AnyStoreStructure | null {
  if (taskStructureCacheTick !== Game.time) {
    taskStructureCache.clear();
    taskStructureCacheTick = Game.time;
  }
  if (taskStructureCache.has(id)) {
    return taskStructureCache.get(id) ?? null;
  }
  const resolved = Game.getObjectById(id as Id<AnyStoreStructure>) || null;
  taskStructureCache.set(id, resolved);
  return resolved;
}

function getCarrierTaskStepSourceAmount(
  step: CarrierTaskStep,
  fallbackRoomName?: string,
): number {
  const from = resolveTaskStructure(step.fromId);
  if (!from) return 0;
  if (from.structureType === STRUCTURE_TERMINAL) {
    const roomName = from.room?.name || from.pos?.roomName || fallbackRoomName;
    const available = getTerminalAmountOutsideMarketSaleExposure(
      from,
      step.resource,
      roomName,
    );
    if (step.sourceFloorAmount === undefined) return available;
    if (!Number.isSafeInteger(step.sourceFloorAmount) || step.sourceFloorAmount < 0) return 0;
    const exposure = roomName ? getMarketSaleTerminalExposure(roomName, step.resource).reservedAmount : 0;
    return Math.max(0, available - Math.max(0, step.sourceFloorAmount - exposure));
  }
  return (from.store.getUsedCapacity(step.resource) ?? 0);
}

function isCarrierTaskStepRunnable(
  step: CarrierTaskStep,
  fallbackRoomName?: string,
  taskType?: CarrierTask["type"],
  task?: CarrierTask,
): boolean {
  const from = resolveTaskStructure(step.fromId);
  const to = resolveTaskStructure(step.toId);
  if (!from || !to) {
    return false;
  }
  if (getCarrierTaskStepSourceAmount(step, fallbackRoomName) <= 0) {
    return false;
  }
  const targetFree = taskType === "terminal_offload"
    ? Math.max(0, getLocalCarrierDestinationAvailableAmount(to, step.resource) - (step.destinationFreeCapacityFloor ?? 0))
    : (to.store.getFreeCapacity(step.resource) ?? 0);
  if (targetFree <= 0) {
    return false;
  }
  if (taskType === "terminal_offload" && step.destinationTargetAmount !== undefined &&
      getTerminalFeedRemainingTarget(to, step.resource, step.destinationTargetAmount) <= 0) return false;
  const feedTarget = task ? readTerminalFeedTargetAmount(task, step) : undefined;
  if (feedTarget !== undefined && getTerminalFeedRemainingTarget(to, step.resource, feedTarget) <= 0) return false;
  return true;
}

function selectPickupStep(task: CarrierTask, creep: Creep): CarrierTaskStep | null {
  // 单次循环维护最近的可取步骤；平局保留 steps 原顺序（与原稳定排序一致）。
  const assignedRoomName = getAssignedCarrierRoomName(creep);
  let best: CarrierTaskStep | null = null;
  let bestRange = Infinity;
  for (const step of task.steps) {
    if (!isCarrierTaskStepRunnable(step, assignedRoomName, task.type, task)) {
      continue;
    }
    const from = resolveTaskStructure(step.fromId);
    const range = from ? creep.pos.getRangeTo(from.pos) : 99;
    if (range < bestRange) {
      best = step;
      bestRange = range;
    }
  }
  return best;
}

function selectDeliveryStep(task: CarrierTask, creep: Creep): CarrierTaskStep | null {
  // 单次循环维护最近的可送步骤；平局保留 steps 原顺序（与原稳定排序一致）。
  let best: CarrierTaskStep | null = null;
  let bestRange = Infinity;
  for (const step of task.steps) {
    if (creep.store.getUsedCapacity(step.resource) <= 0) {
      continue;
    }
    const to = resolveTaskStructure(step.toId);
    if (!to || (to.store.getFreeCapacity(step.resource) ?? 0) <= 0) {
      continue;
    }
    const range = creep.pos.getRangeTo(to.pos);
    if (range < bestRange) {
      best = step;
      bestRange = range;
    }
  }
  return best;
}

function isCarrierTaskRunnable(
  task: CarrierTask,
  roomName?: string,
): boolean {
  return task.steps.some((step) =>
    isCarrierTaskStepRunnable(step, roomName, task.type, task),
  );
}

function isPowerBankBoostCarrierTask(task: CarrierTask): boolean {
  return task.producer.startsWith(POWER_BANK_BOOST_PRODUCER_PREFIX);
}

function hasRunnablePowerBankBoostCarrierTask(roomName: string): boolean {
  return getSynthesisCarrierTasks(roomName).some(
    (task) =>
      isPowerBankBoostCarrierTask(task) &&
      isCarrierTaskRunnable(task, roomName),
  );
}

function isUrgentLabCleanupCarrierTask(task: CarrierTask): boolean {
  return task.type === "lab_cleanup" || task.type === "lab_product_unload";
}

function hasRunnableUrgentLabCleanupCarrierTask(roomName: string): boolean {
  return getSynthesisCarrierTasks(roomName).some(
    (task) =>
      isUrgentLabCleanupCarrierTask(task) &&
      isCarrierTaskRunnable(task, roomName),
  );
}

function isPowerSpawnSupplyCarrierTask(task: CarrierTask): boolean {
  return task.type === "power_spawn_supply";
}

function hasRunnablePowerSpawnSupplyCarrierTask(roomName: string): boolean {
  return getSynthesisCarrierTasks(roomName).some(
    (task) => isPowerSpawnSupplyCarrierTask(task) && isCarrierTaskRunnable(task, roomName),
  );
}

function isNukerGhodiumSupplyCarrierTask(task: CarrierTask): boolean {
  return task.type === "nuker_supply" && task.steps.some(
    (step) => step.resource === RESOURCE_GHODIUM,
  );
}

function hasRunnableNukerGhodiumSupplyCarrierTask(roomName: string): boolean {
  return getSynthesisCarrierTasks(roomName).some(
    (task) =>
      isNukerGhodiumSupplyCarrierTask(task) &&
      isCarrierTaskRunnable(task, roomName),
  );
}

function isNukerEnergySupplyCarrierTask(task: CarrierTask): boolean {
  return task.type === "nuker_supply" && task.steps.some(
    (step) => step.resource === RESOURCE_ENERGY,
  );
}

function isNonNukerEnergyCarrierTask(task: CarrierTask): boolean {
  return !isNukerEnergySupplyCarrierTask(task);
}

function isResourceControlTerminalPreloadTask(task: CarrierTask): boolean {
  return task.producer === RESOURCE_CONTROL_TERMINAL_PRELOAD_PRODUCER &&
    task.type === "terminal_feed";
}

function isCapacityReliefTerminalPreloadTask(task: CarrierTask): boolean {
  return isResourceControlTerminalPreloadTask(task) &&
    task.dispatchClass === "capacity_relief";
}

function isMarketEgressTerminalPreloadTask(task: CarrierTask): boolean {
  return isResourceControlTerminalPreloadTask(task) &&
    task.dispatchClass === "market_egress";
}

function isBackgroundNonNukerEnergyCarrierTask(task: CarrierTask): boolean {
  return isNonNukerEnergyCarrierTask(task) &&
    !isCapacityReliefTerminalPreloadTask(task);
}

function clearUnacceptedResourceControlTerminalFeedAssignment(
  creep: Creep,
): void {
  const state = ensureCreepAssignmentState(creep.name);
  const assigned = getAssignedSynthesisCarrierTask(creep);
  if (
    !assigned ||
    !isResourceControlTerminalPreloadTask(assigned) ||
    state.synthesisCarrierPendingToId ||
    state.synthesisCarrierPendingPickupTick === Game.time
  ) {
    return;
  }
  releaseSynthesisCarrierTaskBinding(creep);
}

function clearNukerEnergyTaskAssignment(creep: Creep): void {
  const assigned = getAssignedSynthesisCarrierTask(creep);
  if (!assigned || !isNukerEnergySupplyCarrierTask(assigned)) {
    return;
  }

  // Clear only the uncommitted board binding. Pending pickup snapshot fields
  // must survive task refresh so already accepted cargo still reaches Nuker.
  releaseSynthesisCarrierTaskBinding(creep);
}

function deliverCarriedEnergyToNukerTask(creep: Creep): boolean {
  const carriedEnergy = creep.store.getUsedCapacity(RESOURCE_ENERGY);
  if (carriedEnergy <= 0) return false;

  const candidates = getSynthesisCarrierTaskEntries(
    getAssignedCarrierRoomName(creep),
  )
    .filter((entry) => isNukerEnergySupplyCarrierTask(entry.task))
    .flatMap((entry) => entry.task.steps.map((step) => ({
      ref: entry.ref,
      task: entry.task,
      step,
    })))
    .filter(({ step }) => step.resource === RESOURCE_ENERGY)
    .map(({ ref, task, step }) => ({
      ref,
      task,
      step,
      target: resolveTaskStructure(step.toId),
    }))
    .filter(
      (entry): entry is {
        ref: CarrierDispatchRef;
        task: CarrierTask;
        step: CarrierTaskStep;
        target: AnyStoreStructure;
      } =>
        !!entry.target &&
        entry.target.structureType === STRUCTURE_NUKER &&
        entry.target.store.getFreeCapacity(RESOURCE_ENERGY) > 0,
    )
    .sort((left, right) =>
      creep.pos.getRangeTo(left.target.pos) -
      creep.pos.getRangeTo(right.target.pos),
    );
  let selected: (typeof candidates)[number] | undefined;
  let amountClaim: CarrierAmountSliceClaim | null = null;
  for (const candidate of candidates) {
    const requestedAmount = Math.min(
      carriedEnergy,
      candidate.step.amount,
      candidate.target.store.getFreeCapacity(RESOURCE_ENERGY),
    );
    amountClaim = claimCarrierAmountSlice({
      taskRef: candidate.ref,
      taskSteps: candidate.task.steps,
      stepId: candidate.step.id,
      claimantId: creep.name,
      requestedAmount,
    });
    if (amountClaim) {
      selected = candidate;
      break;
    }
  }
  if (!selected || !amountClaim) return false;

  let code: ScreepsReturnCode;
  try {
    code = transferCarrierResource(
      creep,
      selected!.target,
      RESOURCE_ENERGY,
      amountClaim!.amount,
    ).code;
  } catch (error) {
    amountClaim.release();
    throw error;
  }
  if (code === ERR_NOT_IN_RANGE) {
    amountClaim.release();
    moveToTarget(creep, selected.target);
    return true;
  }
  if (code !== OK) {
    amountClaim.release();
    return false;
  }
  amountClaim.commit();

  delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
  clearPostTransferPlan(creep);
  return true;
}

function pickupEnergyDemandForCarrier(
  creep: Creep,
  target: AnyStoreStructure,
  assignedRoomName: string,
  terminalBootstrapReserve?: number,
): { switched: boolean; picked: boolean; outOfRange: boolean } {
  delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
  const isSupplyingSpawnOrExtension = isSpawnOrExtensionTarget(target);
  const isSupplyingEssentialEnergy = isSupplyingSpawnOrExtension ||
    target.structureType === STRUCTURE_TOWER;

  if (creep.store.getUsedCapacity() === 0 && hasNewerLiveReplacement(creep) &&
      (getAssignedCarrierRoom(creep)?.controller?.level ?? 0) > 2) {
    releasePickupReservation(creep);
    clearSynthesisCarrierTaskPlan(creep);
    retireCreep(creep, { owner: "workforce", mode: "suicide" });
    return { switched: false, picked: false, outOfRange: false };
  }

  const pickup = pickupEnergyForCarrier(creep, {
    includeStorage: isSupplyingEssentialEnergy,
    includeProtoStorage: isSupplyingEssentialEnergy,
    includeTerminal:
      isSupplyingEssentialEnergy &&
      (
        (isSupplyingSpawnOrExtension && terminalBootstrapReserve !== undefined) ||
        isTerminalPickupEnabledForRoom(assignedRoomName)
      ),
    terminalEnergyReserve: isSupplyingSpawnOrExtension
      ? terminalBootstrapReserve
      : undefined,
    terminalBootstrapRoomName:
      isSupplyingSpawnOrExtension && terminalBootstrapReserve !== undefined
        ? assignedRoomName
        : undefined,
  });
  const hasEnergy = creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
  if (hasEnergy) {
    releasePickupReservation(creep);
  }
  return {
    switched: hasEnergy,
    picked: pickup.picked,
    outOfRange: pickup.outOfRange,
  };
}

function assignSynthesisCarrierTask(
  creep: Creep,
  taskFilter?: CarrierTaskFilter,
  clearWhenNoCandidate = true,
): {
  ref: CarrierDispatchRef;
  task: CarrierTask;
  step: CarrierTaskStep;
} | null {
  return measureCreepDecision(() => {
    const assignedRoomName = getAssignedCarrierRoomName(creep);
    const assignedEntry = getAssignedSynthesisCarrierTaskEntry(creep);
    const assigned = assignedEntry?.task;
    if (assignedEntry && assigned && (!taskFilter || taskFilter(assigned))) {
      const assignedStep = selectPickupStep(assigned, creep);
      if (assignedStep) {
        return {
          ref: assignedEntry.ref,
          task: assigned,
          step: assignedStep,
        };
      }
    }

    // 单次循环维护最佳候选：priority 降序 → from 距离升序 → 平局保留列表
    // 原顺序（原实现为 filter→map→sort 后取 [0]，稳定排序等价于此规则）。
    let best: {
      ref: CarrierDispatchRef;
      task: CarrierTask;
      step: CarrierTaskStep;
      priority: number;
      fromRange: number;
    } | null = null;
    for (const entry of getSynthesisCarrierTaskEntries(assignedRoomName)) {
      if (taskFilter && !taskFilter(entry.task)) {
        continue;
      }
      if (!isCarrierTaskRunnable(entry.task, assignedRoomName)) {
        continue;
      }
      const step = selectPickupStep(entry.task, creep);
      if (!step) {
        continue;
      }
      const from = resolveTaskStructure(step.fromId);
      const fromRange = from ? creep.pos.getRangeTo(from.pos) : 99;
      const priority = entry.task.priority;
      if (
        !best ||
        priority > best.priority ||
        (priority === best.priority && fromRange < best.fromRange)
      ) {
        best = { ref: entry.ref, task: entry.task, step, priority, fromRange };
      }
    }

    if (!best) {
      if (clearWhenNoCandidate) {
        clearSynthesisCarrierTaskPlan(creep);
      }
      return null;
    }

    const currentRef = readCarrierDispatchBinding(creep.name);
    const bound = currentRef
      ? bindCarrierDispatchBinding(creep.name, best.ref, currentRef)
      : bindCarrierDispatchBinding(creep.name, best.ref);
    return bound ? best : null;
  });
}

function pickupSynthesisCarrierResource(
  creep: Creep,
  taskFilter?: CarrierTaskFilter,
  clearWhenNoCandidate = true,
): { picked: boolean; outOfRange: boolean } {
  if (creep.store.getUsedCapacity() > 0) {
    return { picked: false, outOfRange: false };
  }

  const assignment = assignSynthesisCarrierTask(creep, taskFilter, clearWhenNoCandidate);
  if (!assignment) {
    return { picked: false, outOfRange: false };
  }

  const from = resolveTaskStructure(assignment.step.fromId);
  if (!from || (from.store.getUsedCapacity(assignment.step.resource) ?? 0) <= 0) {
    clearSynthesisCarrierTaskPlan(creep);
    return { picked: false, outOfRange: false };
  }

  const freeCapacity = creep.store.getFreeCapacity(assignment.step.resource);
  const feedTargetAmount = readTerminalFeedTargetAmount(assignment.task, assignment.step);
  const feedDestination = feedTargetAmount !== undefined ? resolveTaskStructure(assignment.step.toId) : null;
  const offloadDestination = assignment.task.type === "terminal_offload" ? resolveTaskStructure(assignment.step.toId) : null;
  const requestedAmount = Math.min(assignment.step.amount, freeCapacity, getCarrierTaskStepSourceAmount(assignment.step, creep.room.name),
    offloadDestination ? Math.max(0, getLocalCarrierDestinationAvailableAmount(offloadDestination, assignment.step.resource) - (assignment.step.destinationFreeCapacityFloor ?? 0)) : Infinity,
    offloadDestination && assignment.step.destinationTargetAmount !== undefined
      ? getTerminalFeedRemainingTarget(offloadDestination, assignment.step.resource, assignment.step.destinationTargetAmount) : Infinity,
    feedTargetAmount !== undefined ? feedDestination ? getTerminalFeedRemainingTarget(feedDestination, assignment.step.resource, feedTargetAmount) : 0 : Number.POSITIVE_INFINITY);
  let exposureClaim:
    | ReturnType<typeof claimTerminalAmountOutsideMarketSaleExposure>
    | undefined;
  let withdrawAmount: number;
  if (from.structureType === STRUCTURE_TERMINAL) {
    const roomName = from.room?.name || creep.room.name;
    if (hasTerminalActionClaim(roomName)) {
      return { picked: false, outOfRange: false };
    }
    exposureClaim = claimTerminalAmountOutsideMarketSaleExposure(
      from,
      assignment.step.resource,
      requestedAmount,
      roomName,
    );
    withdrawAmount = exposureClaim?.amount || 0;
  } else {
    withdrawAmount = Math.min(
      requestedAmount,
      (from.store.getUsedCapacity(assignment.step.resource) ?? 0),
    );
  }
  if (withdrawAmount <= 0) {
    return { picked: false, outOfRange: false };
  }

  let destinationCapacityClaim:
    | LocalCarrierDestinationCapacityClaim
    | null = null;
  let taskAmountClaim: CarrierAmountSliceClaim | null = null;
  const isTerminalOffload = assignment.task.type === "terminal_offload";
  const isCapacityReliefPreload = isCapacityReliefTerminalPreloadTask(
    assignment.task,
  );
  const isMarketEgressPreload = isMarketEgressTerminalPreloadTask(
    assignment.task,
  );
  const requiresTaskAmountClaim = isTerminalOffload ||
    ["lab_supply", "factory_supply", "power_spawn_supply", "nuker_supply", "lab_cleanup", "lab_product_unload", "factory_unload"].includes(assignment.task.type) ||
    isCapacityReliefPreload || isMarketEgressPreload || feedTargetAmount !== undefined || (
    isNukerEnergySupplyCarrierTask(assignment.task) &&
    assignment.step.resource === RESOURCE_ENERGY
  );
  const requiresDestinationCapacityClaim = isTerminalOffload ||
    isCapacityReliefPreload || isMarketEgressPreload || feedTargetAmount !== undefined;
  let claimRequestedAmount = withdrawAmount;
  let destinationTarget: AnyStoreStructure | null = null;
  if (requiresDestinationCapacityClaim) {
    destinationTarget = resolveTaskStructure(assignment.step.toId);
    if (!destinationTarget) {
      exposureClaim?.release();
      clearSynthesisCarrierTaskPlan(creep);
      return { picked: false, outOfRange: false };
    }
    claimRequestedAmount = Math.min(
      claimRequestedAmount,
      getLocalCarrierDestinationAvailableAmount(
        destinationTarget,
        assignment.step.resource,
      ),
    );
  }

  if (requiresTaskAmountClaim) {
    taskAmountClaim = claimCarrierAmountSlice({
      taskRef: assignment.ref,
      taskSteps: assignment.task.steps,
      stepId: assignment.step.id,
      claimantId: creep.name,
      requestedAmount: claimRequestedAmount,
    });
    if (!taskAmountClaim) {
      exposureClaim?.release();
      clearSynthesisCarrierTaskPlan(creep);
      return { picked: false, outOfRange: false };
    }
    withdrawAmount = taskAmountClaim.amount;
  }

  if (destinationTarget) {
    destinationCapacityClaim = claimLocalCarrierDestinationCapacity({
      claimantId: creep.name,
      target: destinationTarget,
      resource: assignment.step.resource,
      requestedAmount: withdrawAmount,
    });
    if (
      !destinationCapacityClaim ||
      destinationCapacityClaim.amount !== withdrawAmount
    ) {
      destinationCapacityClaim?.release();
      taskAmountClaim?.release();
      exposureClaim?.release();
      clearSynthesisCarrierTaskPlan(creep);
      return { picked: false, outOfRange: false };
    }
  }

  if (exposureClaim && exposureClaim.amount !== withdrawAmount) {
      exposureClaim.release();
      const roomName = from.room?.name || creep.room.name;
      exposureClaim = claimTerminalAmountOutsideMarketSaleExposure(
        from as StructureTerminal,
        assignment.step.resource,
        withdrawAmount,
        roomName,
      ) || undefined;
      if (!exposureClaim || exposureClaim.amount !== withdrawAmount) {
        exposureClaim?.release();
        taskAmountClaim?.release();
        destinationCapacityClaim?.release();
        clearSynthesisCarrierTaskPlan(creep);
        return { picked: false, outOfRange: false };
      }
  }

  let code: ScreepsReturnCode;
  try {
    code = measureCreepIntent(() =>
      terminalHeldForTreasuryT1(from)
        ? ERR_BUSY
        : executeTreasuryFencedTerminalCargo(from, () => creep.withdraw(from, assignment.step.resource, withdrawAmount)),
    );
  } catch (error) {
    exposureClaim?.release();
    taskAmountClaim?.release();
    destinationCapacityClaim?.release();
    throw error;
  }
  if (code === ERR_NOT_IN_RANGE) {
    exposureClaim?.release();
    taskAmountClaim?.release();
    destinationCapacityClaim?.release();
    moveToTarget(creep, from);
    return { picked: false, outOfRange: true };
  }
  if (code !== OK) {
    exposureClaim?.release();
    taskAmountClaim?.release();
    destinationCapacityClaim?.release();
    clearSynthesisCarrierTaskPlan(creep);
    return { picked: false, outOfRange: false };
  }
  taskAmountClaim?.commit();
  destinationCapacityClaim?.commit();
  if (feedTargetAmount !== undefined && feedDestination) {
    noteTerminalFeedAcceptedPickup(creep.name, feedDestination.id, assignment.step.resource, withdrawAmount);
  }
  if (offloadDestination && assignment.step.destinationTargetAmount !== undefined) {
    noteTerminalFeedAcceptedPickup(creep.name, offloadDestination.id, assignment.step.resource, withdrawAmount);
  }

  // Record the accepted intent — store mutation happens next tick in live Screeps
  const state = ensureCreepAssignmentState(creep.name);
  state.synthesisCarrierPendingPickupTick = Game.time;
  state.synthesisCarrierPendingStepId = assignment.step.id;
  state.synthesisCarrierPendingFromId = assignment.step.fromId;
  state.synthesisCarrierPendingToId = assignment.step.toId;
  state.synthesisCarrierPendingResource = assignment.step.resource;
  refreshCarrierCargoActor(creep.name);
  state.synthesisCarrierPendingTaskType = assignment.task.type;
  if (feedTargetAmount !== undefined) state.synthesisCarrierPendingDestinationTargetAmount = feedTargetAmount;
  else delete state.synthesisCarrierPendingDestinationTargetAmount;
  state.synthesisCarrierPendingBoundResourceTransferTaskId = assignment.step.boundResourceTransferTaskId;
  state.synthesisCarrierPendingBoundResourceTransferTaskIdentity = assignment.step.boundResourceTransferTaskIdentity;
  delete state.synthesisCarrierPendingReturnToId;
  delete state.synthesisCarrierPendingReturnStartedAt;
  const pendingTaskRef = cloneCarrierDispatchRef(assignment.ref);
  if (pendingTaskRef) {
    state.synthesisCarrierPendingTaskRef = pendingTaskRef;
  }
  return {
    picked: true,
    outOfRange: false,
  };
}

function pickupOwnedRoomDeadStoreResource(creep: Creep): { picked: boolean; outOfRange: boolean } {
  if (!creep.room.controller?.my || creep.store.getUsedCapacity() > 0) {
    return { picked: false, outOfRange: false };
  }

  const assignment = measureCreepDecision((): DeadStorePickupAssignment | null => {
    const roomContext = getTickContextService().getRoomContext(creep.room);
    const tombstones = roomContext ? roomContext.getNonEmptyTombstones() : [];
    const ruins = roomContext ? roomContext.getNonEmptyRuins() : [];

    // 单次循环维护最近的非空死亡存储；平局保留 tombstones→ruins 拼接顺序
    // （与原 map→filter→sort→[0] 的稳定排序一致）。
    let best: DeadStorePickupAssignment | null = null;
    let bestRange = Infinity;
    const consider = (targets: readonly (Tombstone | Ruin)[]): void => {
      for (const target of targets) {
        const resource = getBestStoredResource(target, creep);
        if (!resource) {
          continue;
        }
        const range = creep.pos.getRangeTo(target.pos);
        if (range < bestRange) {
          best = { target, resource };
          bestRange = range;
        }
      }
    };
    consider(tombstones);
    consider(ruins);
    return best;
  });

  if (!assignment) {
    return { picked: false, outOfRange: false };
  }

  const code = measureCreepIntent(() => terminalHeldForTreasuryT1(assignment.target)
    ? ERR_BUSY : executeTreasuryFencedTerminalCargo(assignment.target, () => creep.withdraw(assignment.target, assignment.resource)));
  if (code === ERR_NOT_IN_RANGE) {
    moveToTarget(creep, assignment.target);
    return { picked: false, outOfRange: true };
  }

  return { picked: code === OK, outOfRange: false };
}

function getFirstNonEnergyResource(creep: Creep): ResourceConstant | null {
  for (const resource of Object.keys(creep.store) as ResourceConstant[]) {
    if (resource === RESOURCE_ENERGY) {
      continue;
    }
    if (creep.store.getUsedCapacity(resource) > 0) {
      return resource;
    }
  }

  return null;
}

function getSynthesisCleanupDeliveryTarget(creep: Creep, resource: ResourceConstant): AnyStoreStructure | null {
  const assignedRoom = getAssignedCarrierRoom(creep);
  if (assignedRoom?.terminal && assignedRoom.terminal.store.getFreeCapacity(resource) > 0) {
    return assignedRoom.terminal;
  }
  if (assignedRoom?.storage && assignedRoom.storage.store.getFreeCapacity(resource) > 0) {
    return assignedRoom.storage;
  }

  return null;
}

interface CarrierTransferResult {
  code: ScreepsReturnCode;
  requestedAmount: number;
  acceptedAmount: number;
}

function transferToStorageWithCapacityClaim(
  creep: Creep,
  target: StructureStorage,
  resource: ResourceConstant,
  amount?: number,
): CarrierTransferResult {
  const carriedAmount = creep.store.getUsedCapacity(resource);
  const requestedAmount = Math.min(carriedAmount, amount ?? carriedAmount);
  const capacityClaim = claimLocalCarrierDestinationCapacity({
    claimantId: creep.name,
    target,
    resource,
    requestedAmount,
  });
  if (!capacityClaim) {
    return { code: ERR_FULL, requestedAmount, acceptedAmount: 0 };
  }

  let code: ScreepsReturnCode;
  try {
    code = measureCreepIntent(() =>
      amount === undefined && capacityClaim.amount === requestedAmount
        ? creep.transfer(target, resource)
        : creep.transfer(target, resource, capacityClaim.amount),
    );
  } catch (error) {
    capacityClaim.release();
    throw error;
  }

  if (code === OK) {
    capacityClaim.commit();
  } else {
    capacityClaim.release();
  }
  return {
    code,
    requestedAmount,
    acceptedAmount: code === OK ? capacityClaim.amount : 0,
  };
}

function transferCarrierResource(
  creep: Creep,
  target: AnyStoreStructure,
  resource: ResourceConstant,
  amount?: number,
): CarrierTransferResult {
  if (target.structureType === STRUCTURE_STORAGE) {
    return transferToStorageWithCapacityClaim(
      creep,
      target as StructureStorage,
      resource,
      amount,
    );
  }

  const carriedAmount = creep.store.getUsedCapacity(resource);
  const requestedAmount = Math.min(carriedAmount, amount ?? carriedAmount);
  if (terminalHeldForTreasuryT1(target)) {
    return { code: ERR_BUSY, requestedAmount, acceptedAmount: 0 };
  }
  const code = measureCreepIntent(() =>
    amount === undefined && requestedAmount === carriedAmount
      ? executeTreasuryFencedTerminalCargo(target, () => creep.transfer(target, resource))
      : executeTreasuryFencedTerminalCargo(target, () => creep.transfer(target, resource, requestedAmount)),
  );
  return {
    code,
    requestedAmount,
    acceptedAmount: code === OK ? requestedAmount : 0,
  };
}

function returnBoundedTerminalFeedCargo(creep: Creep, resource: ResourceConstant): boolean {
  const state = ensureCreepAssignmentState(creep.name);
  state.synthesisCarrierPendingReturnStartedAt ??= Game.time;
  const source = state.synthesisCarrierPendingFromId ? resolveTaskStructure(state.synthesisCarrierPendingFromId) : null;
  const room = source?.room ?? creep.room;
  const candidates = [source?.structureType === STRUCTURE_STORAGE ? source : room.storage];
  state.synthesisCarrierPendingReturnToId = candidates[0]?.id ?? state.synthesisCarrierPendingToId;
  for (const target of candidates) {
    if (!target || !room.controller?.my || target.store.getFreeCapacity(resource) <= 0 || terminalHeldForTreasuryT1(target)) continue;
    state.synthesisCarrierPendingReturnToId = target.id;
    const capacity = claimLocalCarrierReturnCapacity({ claimantId: creep.name, target, resource,
      requestedAmount: creep.store.getUsedCapacity(resource) });
    if (!capacity) continue;
    let transfer: CarrierTransferResult;
    try {
      const code = measureCreepIntent(() => executeTreasuryFencedTerminalCargo(target, () => creep.transfer(target, resource, capacity.amount)));
      transfer = { code, requestedAmount: capacity.amount, acceptedAmount: code === OK ? capacity.amount : 0 };
    }
    catch (error) { capacity.release(); throw error; }
    if (transfer.code === OK) {
      capacity.commit();
      state.synthesisCarrierPendingDeliveryTick = Game.time;
    } else {
      capacity.release();
      if (transfer.code === ERR_NOT_IN_RANGE) {
        if (Game.time - state.synthesisCarrierPendingReturnStartedAt >= 50) continue;
        moveToTarget(creep, target);
      } else continue;
    }
    return true;
  }
  // 等待仓位最多 50 tick，再释放背包；不把退货写进 feed 终端或专用容器。
  if (Game.time - state.synthesisCarrierPendingReturnStartedAt < 50) return true;
  clearSynthesisCarrierTaskPlan(creep);
  measureCreepIntent(() => creep.drop(resource));
  return true;
}

function deliverBoundedTerminalFeedCargo(
  creep: Creep,
  target: AnyStoreStructure,
  resource: ResourceConstant,
  frozenTargetAmount: number,
  boundTaskId?: string,
  boundTaskIdentity?: string,
): boolean {
  const carried = creep.store.getUsedCapacity(resource);
  if (ensureCreepAssignmentState(creep.name).synthesisCarrierPendingReturnToId) return returnBoundedTerminalFeedCargo(creep, resource);
  const currentTarget = revalidateTerminalFeedSnapshotTarget(target, resource, frozenTargetAmount, boundTaskId, boundTaskIdentity);
  const allowance = Math.min(carried, (target.store.getFreeCapacity(resource) ?? 0),
    getTerminalFeedRemainingTarget(target, resource, currentTarget, creep.name));
  // 已取货的责任保留在原 snapshot；过量/满库不落入 generic Terminal cleanup。
  if (allowance <= 0) return returnBoundedTerminalFeedCargo(creep, resource);
  const capacityClaim = claimLocalCarrierDestinationCapacity({ claimantId: creep.name, target, resource, requestedAmount: allowance });
  if (!capacityClaim) return true;
  const beforeAmount = (target.store.getUsedCapacity(resource) ?? 0);
  let transfer: CarrierTransferResult;
  try { transfer = transferCarrierResource(creep, target, resource, capacityClaim.amount); }
  catch (error) { capacityClaim.release(); throw error; }
  if (transfer.code === OK) {
    capacityClaim.commit();
    noteTerminalFeedAcceptedDelivery(creep.name, target, resource, transfer.acceptedAmount, beforeAmount);
    // Native Store 尚未变化；直到下一 tick 真正交付完毕才清除 provenance。
    ensureCreepAssignmentState(creep.name).synthesisCarrierPendingDeliveryTick = Game.time;
  } else {
    capacityClaim.release();
    if (transfer.code === ERR_NOT_IN_RANGE) moveToTarget(creep, target);
  }
  return true;
}

/** 杂物没有接收仓位时，优先放在非道路 container 或 storage 旁的空地。 */
function dropUnassignedResource(creep: Creep, resource: ResourceConstant): void {
  const roomContext = getTickContextService().getRoomContext(creep.room);
  const structures = roomContext?.getStructures() ?? creep.room.find(FIND_STRUCTURES);
  let terrain: RoomTerrain | undefined;
  const safe = (pos: RoomPosition): boolean => pos.x > 0 && pos.x < 49 && pos.y > 0 && pos.y < 49
    && !((terrain ??= creep.room.getTerrain()).get(pos.x, pos.y) & TERRAIN_MASK_WALL)
    && isPositionAllowedForCreep(creep, pos)
    && !structures.some(s => s.pos.x === pos.x && s.pos.y === pos.y
      && (s.structureType === STRUCTURE_ROAD || !isWalkableStructure(s)));
  const containers = (roomContext?.getContainers() ?? structures.filter(
    (s): s is StructureContainer => s.structureType === STRUCTURE_CONTAINER,
  )).filter(s => safe(s.pos));
  let candidates = containers.map(s => s.pos);
  if (!candidates.length && creep.room.storage) {
    const storage = creep.room.storage.pos;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      if (dx === 0 && dy === 0) continue;
      const pos = new RoomPosition(storage.x + dx, storage.y + dy, creep.room.name);
      if (safe(pos)) candidates.push(pos);
    }
  }
  candidates = candidates.sort((a, b) => creep.pos.getRangeTo(a) - creep.pos.getRangeTo(b));
  // 一帧只尝试一个搬运落点；不可达时仍允许释放杂物，避免永久占满 CARRY。
  const target = candidates[0];
  if (target && !creep.pos.isEqualTo(target) && moveToTarget(creep, target, 0) !== ERR_NO_PATH) return;
  measureCreepIntent(() => creep.drop(resource));
}

function recoverBlockedOffloadCargo(creep: Creep, resource: ResourceConstant): boolean {
  const state = ensureCreepAssignmentState(creep.name);
  const critical = resource === RESOURCE_ENERGY && isCriticalEnergyDemandTarget(getEnergyStoreTarget(creep, {
    includeStorage: false, includeTerminal: false, roomName: getAssignedCarrierRoomName(creep),
  }));
  state.synthesisCarrierPendingReturnStartedAt ??= Game.time;
  if (!critical && Game.time - state.synthesisCarrierPendingReturnStartedAt < 50) return true;
  clearSynthesisCarrierTaskPlan(creep);
  if (resource === RESOURCE_ENERGY) return false;
  const target = getSynthesisCleanupDeliveryTarget(creep, resource);
  if (!target) { dropUnassignedResource(creep, resource); return true; }
  const transfer = transferCarrierResource(creep, target, resource);
  if (transfer.code === ERR_NOT_IN_RANGE) moveToTarget(creep, target);
  return true;
}

function deliverSynthesisCarrierResource(creep: Creep): boolean {
  const assigned = getAssignedSynthesisCarrierTask(creep);
  const state = ensureCreepAssignmentState(creep.name);

  // committed-delivery guard: snapshot delivery before pendingStepId expiry gates
  const _cdToId = state.synthesisCarrierPendingToId;
  const _cdResource = state.synthesisCarrierPendingResource;
  if (
    _cdToId &&
    _cdResource &&
    creep.store.getUsedCapacity(_cdResource) <= 0 &&
    state.synthesisCarrierPendingPickupTick !== Game.time
  ) {
    clearSynthesisCarrierPendingSnapshot(state);
  }
  if (_cdToId && _cdResource && creep.store.getUsedCapacity(_cdResource) > 0) {
    const _cdTarget = resolveTaskStructure(_cdToId);
    const _cdFrom = state.synthesisCarrierPendingFromId
      ? resolveTaskStructure(state.synthesisCarrierPendingFromId)
      : null;
    if (state.synthesisCarrierPendingDestinationTargetAmount !== undefined && !_cdTarget) return returnBoundedTerminalFeedCargo(creep, _cdResource);
    if (_cdTarget?.structureType === STRUCTURE_TERMINAL &&
        state.synthesisCarrierPendingDestinationTargetAmount === undefined &&
        state.synthesisCarrierPendingTaskType === "terminal_feed") {
      const originalTask = state.synthesisCarrierPendingTaskRef ? findCarrierTaskByRef(state.synthesisCarrierPendingTaskRef) : assigned;
      const originalStep = originalTask?.steps.find((step) => step.id === state.synthesisCarrierPendingStepId &&
        step.fromId === state.synthesisCarrierPendingFromId && step.toId === _cdToId && step.resource === _cdResource);
      if (originalTask && originalStep) {
        const legacyTarget = readTerminalFeedTargetAmount(originalTask, originalStep);
        if (legacyTarget !== undefined) {
          state.synthesisCarrierPendingDestinationTargetAmount = originalTask.updatedAt <= (state.synthesisCarrierPendingPickupTick ?? Game.time)
            ? legacyTarget : 0;
          state.synthesisCarrierPendingBoundResourceTransferTaskId = originalStep.boundResourceTransferTaskId;
          state.synthesisCarrierPendingBoundResourceTransferTaskIdentity = originalStep.boundResourceTransferTaskIdentity;
        }
      } else if (_cdFrom?.structureType === STRUCTURE_STORAGE && state.synthesisCarrierPendingTaskRef?.namespace === RESOURCE_CONTROL_TERMINAL_PRELOAD_PRODUCER) {
        const legacyTarget = readTerminalFeedTargetAmount({ type: "terminal_feed", producer: RESOURCE_CONTROL_TERMINAL_PRELOAD_PRODUCER,
          roomName: _cdTarget.room?.name || creep.room.name } as CarrierTask,
          { toKind: "terminal", resource: _cdResource } as CarrierTaskStep);
        if (legacyTarget !== undefined) state.synthesisCarrierPendingDestinationTargetAmount = legacyTarget;
      }
    }
    const isTerminalOffloadSnapshot =
      _cdTarget?.structureType === STRUCTURE_STORAGE &&
      (
        state.synthesisCarrierPendingTaskType === "terminal_offload" ||
        _cdFrom?.structureType === STRUCTURE_TERMINAL
      );
    if (_cdTarget?.structureType === STRUCTURE_TERMINAL && state.synthesisCarrierPendingDestinationTargetAmount !== undefined) {
      return deliverBoundedTerminalFeedCargo(creep, _cdTarget, _cdResource,
        state.synthesisCarrierPendingDestinationTargetAmount, state.synthesisCarrierPendingBoundResourceTransferTaskId,
        state.synthesisCarrierPendingBoundResourceTransferTaskIdentity);
    }
    if (_cdTarget && (_cdTarget.store.getFreeCapacity(_cdResource) ?? 0) > 0) {
      const _cdTransfer = transferCarrierResource(
        creep,
        _cdTarget,
        _cdResource,
      );
      const _cdCode = _cdTransfer.code;
      if (_cdCode === ERR_NOT_IN_RANGE) {
        moveToTarget(creep, _cdTarget);
        return true;
      }
      if (_cdCode === ERR_BUSY) return true;
      if (_cdCode === OK) {
        if (_cdTransfer.acceptedAmount >= _cdTransfer.requestedAmount) {
          clearSynthesisCarrierTaskPlan(creep);
        } else {
          state.synthesisCarrierPendingDeliveryTick = Game.time;
        }
        return true;
      }
      if (_cdCode === ERR_NOT_ENOUGH_RESOURCES) {
        moveToTarget(creep, _cdTarget);
        return true;
      }
    }
    if (_cdTarget && isTerminalOffloadSnapshot) {
      // 已接货先等原 Storage 腾位；关键补能可接管能量，持续满仓50 tick 后退货。
      return recoverBlockedOffloadCargo(creep, _cdResource);
    }
    clearSynthesisCarrierPendingSnapshot(state);
  }

  const explicitPendingStepId = (state.synthesisCarrierPendingPickupTick != null &&
    state.synthesisCarrierPendingPickupTick >= Game.time - 1)
    ? state.synthesisCarrierPendingStepId : undefined;
  const pendingStepId = explicitPendingStepId ||
    (assigned && creep.store.getUsedCapacity() === 0 &&
     state.synthesisCarrierPendingDeliveryTick !== Game.time - 1
     ? assigned.steps[0]?.id : undefined);

  if (pendingStepId) {
    // An accepted pickup owns its original producer ref independently from a
    // later sticky assignment. If that exact task is gone, snapshot fallback
    // below is used; a same-name task from another producer is never borrowed.
    const pendingTask = state.synthesisCarrierPendingTaskRef
      ? findCarrierTaskByRef(state.synthesisCarrierPendingTaskRef)
      : assigned;
    const step = pendingTask?.steps.find(s => s.id === pendingStepId);
    const target = step ? resolveTaskStructure(step.toId) : null;
    if (step && target) {
      if (creep.store.getUsedCapacity() === 0) {
        moveToTarget(creep, target);
        state.synthesisCarrierPendingDeliveryTick = Game.time;
        return true;
      }
      const transfer = transferCarrierResource(creep, target, step.resource);
      const code = transfer.code;
      if (code === ERR_NOT_IN_RANGE) {
        moveToTarget(creep, target);
        return true;
      }
      if (code === ERR_BUSY) return true;
      if (code === OK) {
        if (transfer.acceptedAmount < transfer.requestedAmount) {
          state.synthesisCarrierPendingDeliveryTick = Game.time;
          return true;
        }
        delete state.synthesisCarrierPendingPickupTick;
        delete state.synthesisCarrierPendingStepId;
        if (creep.store.getUsedCapacity() === 0) {
          clearSynthesisCarrierTaskPlan(creep);
        } else {
          state.synthesisCarrierPendingDeliveryTick = Game.time;
        }
        return true;
      }
      if (code === ERR_NOT_ENOUGH_RESOURCES) {
        moveToTarget(creep, target);
        return true;
      }
      delete state.synthesisCarrierPendingPickupTick;
      delete state.synthesisCarrierPendingStepId;
    } else {
      // Board was refreshed and the original task/step is gone.
      // Fall back to snapshot fields captured at pickup time.
      const snapshotToId = state.synthesisCarrierPendingToId;
      const snapshotResource = state.synthesisCarrierPendingResource;
      if (snapshotToId && snapshotResource) {
        const snapshotTarget = resolveTaskStructure(snapshotToId);
        if (!snapshotTarget) {
          clearSynthesisCarrierPendingSnapshot(state);
        } else if (creep.store.getUsedCapacity(snapshotResource) > 0) {
          const transfer = transferCarrierResource(
            creep,
            snapshotTarget,
            snapshotResource,
          );
          const code = transfer.code;
          if (code === ERR_NOT_IN_RANGE) {
            moveToTarget(creep, snapshotTarget);
            return true;
          }
          if (code === ERR_BUSY) return true;
          if (code === OK) {
            if (transfer.acceptedAmount < transfer.requestedAmount) {
              state.synthesisCarrierPendingDeliveryTick = Game.time;
              return true;
            }
            delete state.synthesisCarrierPendingPickupTick;
            delete state.synthesisCarrierPendingStepId;
            clearSynthesisCarrierPendingSnapshot(state);
            if (creep.store.getUsedCapacity() === 0) {
              clearSynthesisCarrierTaskPlan(creep);
            } else {
              state.synthesisCarrierPendingDeliveryTick = Game.time;
            }
            return true;
          }
          if (code === ERR_NOT_ENOUGH_RESOURCES) {
            moveToTarget(creep, snapshotTarget);
            return true;
          }
        }
      }
      delete state.synthesisCarrierPendingPickupTick;
      delete state.synthesisCarrierPendingStepId;
    }
  }

  // offload 正常投递保留原 Storage 归属；满仓时走有界恢复，避免永久抱货。
  if (assigned?.type === "terminal_offload") {
    const offloadStep = assigned.steps.find(
      (step) => creep.store.getUsedCapacity(step.resource) > 0,
    );
    if (offloadStep) {
      const offloadTarget = resolveTaskStructure(offloadStep.toId);
      if (offloadTarget) {
        const transfer = transferCarrierResource(
          creep,
          offloadTarget,
          offloadStep.resource,
        );
        const code = transfer.code;
        if (code === ERR_NOT_IN_RANGE) {
          moveToTarget(creep, offloadTarget);
          return true;
        }
        if (code === OK) {
          const dState = ensureCreepAssignmentState(creep.name);
          if (transfer.acceptedAmount < transfer.requestedAmount) {
            dState.synthesisCarrierPendingDeliveryTick = Game.time;
          } else if (creep.store.getUsedCapacity() === 0) {
            clearSynthesisCarrierTaskPlan(creep);
          } else {
            dState.synthesisCarrierPendingDeliveryTick = Game.time;
          }
          return true;
        }
        return recoverBlockedOffloadCargo(creep, offloadStep.resource);
      }
    }
    // Empty-store fallback: carrier called target() during mount re-entry
    // before withdraw intent has mutated store. Use first step's toId as
    // movement target to prevent task clear and source-side movement.
    if (creep.store.getUsedCapacity() === 0 && assigned.steps.length > 0) {
      const fallbackStep = assigned.steps[0];
      const fallbackTarget = resolveTaskStructure(fallbackStep.toId);
      if (fallbackTarget) {
        moveToTarget(creep, fallbackTarget);
        return true;
      }
    }
    // No matching step (nothing to deliver) or target destroyed — clear task
    clearSynthesisCarrierTaskPlan(creep);
    return false;
  }

  const assignedStep = measureCreepDecision(() => (assigned ? selectDeliveryStep(assigned, creep) : null));
  const assignedResource = assignedStep?.resource;
  const fallbackResource = getFirstNonEnergyResource(creep);
  const resource = assignedResource || fallbackResource;
  if (!resource) {
    clearSynthesisCarrierTaskPlan(creep);
    return false;
  }

  const assignedTarget = assignedStep ? resolveTaskStructure(assignedStep.toId) : null;
  const target = assignedTarget && (assignedTarget.store.getFreeCapacity(resource) ?? 0) > 0
    ? assignedTarget
    : assignedResource
      ? null
      : getSynthesisCleanupDeliveryTarget(creep, resource);
  if (!target) {
    clearSynthesisCarrierTaskPlan(creep);
    // 无卸货空间时释放已有杂物，避免永久卡在非能量交付阶段。
    if (!assignedResource && fallbackResource) {
      dropUnassignedResource(creep, fallbackResource);
      return true;
    }
    return false;
  }

  const boundedFeedTarget = assigned && assignedStep ? readTerminalFeedTargetAmount(assigned, assignedStep) : undefined;
  if (boundedFeedTarget !== undefined && assignedStep && target.structureType === STRUCTURE_TERMINAL) {
    state.synthesisCarrierPendingToId = assignedStep.toId;
    state.synthesisCarrierPendingFromId = assignedStep.fromId;
    state.synthesisCarrierPendingResource = resource;
    refreshCarrierCargoActor(creep.name);
    state.synthesisCarrierPendingTaskType = "terminal_feed";
    state.synthesisCarrierPendingDestinationTargetAmount = boundedFeedTarget;
    state.synthesisCarrierPendingBoundResourceTransferTaskId = assignedStep.boundResourceTransferTaskId;
    state.synthesisCarrierPendingBoundResourceTransferTaskIdentity = assignedStep.boundResourceTransferTaskIdentity;
    return deliverBoundedTerminalFeedCargo(creep, target, resource, boundedFeedTarget,
      assignedStep.boundResourceTransferTaskId, assignedStep.boundResourceTransferTaskIdentity);
  }

  const transfer = transferCarrierResource(creep, target, resource);
  const code = transfer.code;
  if (code === ERR_NOT_IN_RANGE) {
    moveToTarget(creep, target);
    return true;
  }
  if (code === ERR_BUSY) return true;
  if (code !== OK) {
    return creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0;
  }

  const dState = ensureCreepAssignmentState(creep.name);
  if (transfer.acceptedAmount < transfer.requestedAmount) {
    dState.synthesisCarrierPendingDeliveryTick = Game.time;
  } else if (creep.store.getUsedCapacity() === 0) {
    clearSynthesisCarrierTaskPlan(creep);
  } else {
    dState.synthesisCarrierPendingDeliveryTick = Game.time;
  }
  return true;
}

export const carrierRole: RoleFactory = () => ({
  source: (creep): boolean => {
    clearPostTransferPlan(creep);
    if (receiverLinkPickupTicks.get(creep) === Game.time) return false;

    const assignedRoomName = getAssignedCarrierRoomName(creep);
    const terminalBootstrapReserve = creep.room.name === assignedRoomName
      ? observeTerminalBootstrapRecovery(assignedRoomName)
      : undefined;

    const deliveryState = ensureCreepAssignmentState(creep.name);
    if (deliveryState.synthesisCarrierPendingPickupTick === Game.time &&
        deliveryState.synthesisCarrierPendingDestinationTargetAmount !== undefined) return true;
    if (deliveryState.synthesisCarrierPendingDeliveryTick === Game.time - 1) {
      delete deliveryState.synthesisCarrierPendingDeliveryTick;
      if (creep.store.getUsedCapacity() === 0) {
        clearSynthesisCarrierTaskPlan(creep);
      }
    }

    if (creep.store.getUsedCapacity() > 0) {
      releasePickupReservation(creep);
      return true;
    }
    if (receiverLinkFlushOwners.delete(creep.name)) delete deliveryState.carrierStorageOnlyMode;

    const energyDemandTarget = getEnergyStoreTarget(creep, {
      includeTerminal: false,
      includeStorage: false,
      roomName: assignedRoomName,
    });

    if (energyDemandTarget && isCriticalEnergyDemandTarget(energyDemandTarget)) {
      clearUnacceptedResourceControlTerminalFeedAssignment(creep);
      clearNukerEnergyTaskAssignment(creep);
      return pickupEnergyDemandForCarrier(
        creep,
        energyDemandTarget,
        assignedRoomName,
        terminalBootstrapReserve,
      ).switched;
    }

    const terminal = creep.room.terminal;
    if (terminal && creep.room.name === assignedRoomName) {
      const policy = resolveRoomEnergyPolicyForRoom(assignedRoomName);
      const terminalEnergy = terminal.store.getUsedCapacity(RESOURCE_ENERGY);
      if (terminalEnergy < policy.terminalEnergyReserve &&
          (creep.room.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0) > policy.energyFloor) {
        const headroomTarget = Memory.runtime?.resourceControl?.rooms?.[assignedRoomName]?.desiredTerminalFreeCapacity;
        const needsOffload = headroomTarget !== undefined && terminal.store.getFreeCapacity() <= headroomTarget;
        const feed = pickupSynthesisCarrierResource(creep, task => {
          if (task.producer !== RESOURCE_CONTROL_TERMINAL_PRELOAD_PRODUCER) return false;
          if (needsOffload && task.type === "terminal_offload") {
            return task.steps.some(step => step.fromId === terminal.id && step.resource !== RESOURCE_ENERGY);
          }
          return isResourceControlTerminalPreloadTask(task) && task.steps.some(step => step.resource === RESOURCE_ENERGY && step.toId === terminal.id) &&
            (terminalEnergy < Math.min(1000, policy.terminalEnergyReserve) || Game.time - task.createdAt >= 100 || needsOffload);
        }, false);
        if (feed.picked || feed.outOfRange) {
          delete deliveryState.carrierStorageOnlyMode;
          if (feed.picked) releasePickupReservation(creep);
          return feed.picked;
        }
      }
    }

    if (hasRunnablePowerBankBoostCarrierTask(assignedRoomName)) {
      const powerBankBoostPickup = pickupSynthesisCarrierResource(creep, isPowerBankBoostCarrierTask, false);
      if (powerBankBoostPickup.picked || powerBankBoostPickup.outOfRange) {
        delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
        if (powerBankBoostPickup.picked) {
          releasePickupReservation(creep);
        }
        return creep.store.getUsedCapacity() > 0 ||
          ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time;
      }
    }

    if (hasRunnableUrgentLabCleanupCarrierTask(assignedRoomName)) {
      const urgentLabCleanupPickup = pickupSynthesisCarrierResource(creep, isUrgentLabCleanupCarrierTask, false);
      if (urgentLabCleanupPickup.picked || urgentLabCleanupPickup.outOfRange) {
        delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
        if (urgentLabCleanupPickup.picked) {
          releasePickupReservation(creep);
        }
        return creep.store.getUsedCapacity() > 0 ||
          ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time;
      }
    }

    // 解开 link 网络背压优先于后台补给；实际领取仍复用普通能量预约和移动。
    const congestedReceiver = (getTickContextService().getRoomContext(creep.room)?.getLinks() ?? []).some(l =>
      isStorageReceiverLink(l) && !isControllerAdjacentLink(l)
      && l.store.getUsedCapacity(RESOURCE_ENERGY) >= (l.store.getCapacity(RESOURCE_ENERGY) ?? 800) / 2);
    if (congestedReceiver && deliveryState.synthesisCarrierPendingPickupTick !== Game.time &&
      (creep.room.storage?.store.getFreeCapacity(RESOURCE_ENERGY) ?? 0) > 0) {
      const flush = pickupEnergyForCarrier(creep, { receiverLinksOnly: true, includeStorage: false, includeTerminal: false });
      if (flush.picked || flush.outOfRange) {
        clearSynthesisCarrierTaskPlan(creep);
        deliveryState.carrierStorageOnlyMode = true;
        receiverLinkFlushOwners.add(creep.name);
        if (flush.picked) receiverLinkPickupTicks.set(creep, Game.time);
        return false;
      }
    }

    if (hasRunnablePowerSpawnSupplyCarrierTask(assignedRoomName)) {
      const powerSpawnPickup = pickupSynthesisCarrierResource(creep, isPowerSpawnSupplyCarrierTask, false);
      if (powerSpawnPickup.picked || powerSpawnPickup.outOfRange) {
        delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
        if (powerSpawnPickup.picked) {
          releasePickupReservation(creep);
        }
        return creep.store.getUsedCapacity() > 0 ||
          ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time;
      }
    }

    if (hasRunnableNukerGhodiumSupplyCarrierTask(assignedRoomName)) {
      const nukerGhodiumPickup = pickupSynthesisCarrierResource(
        creep,
        isNukerGhodiumSupplyCarrierTask,
        false,
      );
      if (nukerGhodiumPickup.picked || nukerGhodiumPickup.outOfRange) {
        delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
        if (nukerGhodiumPickup.picked) {
          releasePickupReservation(creep);
        }
        return creep.store.getUsedCapacity() > 0 ||
          ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time;
      }
    }

    if (energyDemandTarget?.structureType === STRUCTURE_POWER_SPAWN) {
      clearUnacceptedResourceControlTerminalFeedAssignment(creep);
      clearNukerEnergyTaskAssignment(creep);
      return pickupEnergyDemandForCarrier(
        creep,
        energyDemandTarget,
        assignedRoomName,
        terminalBootstrapReserve,
      ).switched;
    }

    const carrierState = ensureCreepAssignmentState(creep.name);
    const yieldingCapacityRelief = !!carrierState.yieldAfterCapacityReliefPickup;
    // One accepted capacity slice yields one accepted attempt (or a complete
    // no-candidate pass) through the old lower-priority pipeline. Keep the
    // marker while that lower-priority source is merely out of range.
    if (!yieldingCapacityRelief) {
      const capacityReliefPickup = pickupSynthesisCarrierResource(
        creep,
        isCapacityReliefTerminalPreloadTask,
        false,
      );
      if (capacityReliefPickup.picked || capacityReliefPickup.outOfRange) {
        delete carrierState.carrierStorageOnlyMode;
        if (capacityReliefPickup.picked) {
          carrierState.yieldAfterCapacityReliefPickup = true;
          releasePickupReservation(creep);
        }
        return creep.store.getUsedCapacity() > 0 ||
          carrierState.synthesisCarrierPendingPickupTick === Game.time;
      }
      clearUnacceptedResourceControlTerminalFeedAssignment(creep);
    }

    if (energyDemandTarget) {
      clearUnacceptedResourceControlTerminalFeedAssignment(creep);
      clearNukerEnergyTaskAssignment(creep);
      const energyPickup = pickupEnergyDemandForCarrier(
        creep,
        energyDemandTarget,
        assignedRoomName,
        terminalBootstrapReserve,
      );
      if (
        yieldingCapacityRelief &&
        (energyPickup.picked || !energyPickup.outOfRange)
      ) {
        delete carrierState.yieldAfterCapacityReliefPickup;
      }
      return energyPickup.switched;
    }

    const hadExistingTask = !!ensureCreepAssignmentState(creep.name).synthesisCarrierTaskId;
    const hadPendingPickup = ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time;
    if (hadPendingPickup) {
      delete ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick;
      delete ensureCreepAssignmentState(creep.name).synthesisCarrierPendingStepId;
      const state = ensureCreepAssignmentState(creep.name);
      if (state.synthesisCarrierPendingResource &&
          creep.store.getUsedCapacity(state.synthesisCarrierPendingResource) === 0) {
        clearSynthesisCarrierPendingSnapshot(state);
      }
    }

    const carrierTaskPickup = pickupSynthesisCarrierResource(
      creep,
      isBackgroundNonNukerEnergyCarrierTask,
      false,
    );
    if (carrierTaskPickup.picked || carrierTaskPickup.outOfRange) {
      delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
      if (carrierTaskPickup.picked) {
        if (yieldingCapacityRelief) {
          delete carrierState.yieldAfterCapacityReliefPickup;
        }
        releasePickupReservation(creep);
      }
      return creep.store.getUsedCapacity() > 0 ||
        ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time;
    }

    // Pre-assigned task with fresh withdraw(OK) committed this tick —
    // same-tick mount re-entry should switch to target for delivery
    if (hadExistingTask && !hadPendingPickup &&
        ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time) {
      delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
      if (yieldingCapacityRelief) {
        delete carrierState.yieldAfterCapacityReliefPickup;
      }
      releasePickupReservation(creep);
      return true;
    }

    clearNukerEnergyTaskAssignment(creep);
    const ownedRoomDeadStorePickup = pickupOwnedRoomDeadStoreResource(creep);
    if (ownedRoomDeadStorePickup.picked || ownedRoomDeadStorePickup.outOfRange) {
      delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
      if (ownedRoomDeadStorePickup.picked) {
        if (yieldingCapacityRelief) {
          delete carrierState.yieldAfterCapacityReliefPickup;
        }
        releasePickupReservation(creep);
      }
      return creep.store.getUsedCapacity() > 0;
    }

    if (creep.store.getUsedCapacity() === 0 && hasNewerLiveReplacement(creep) &&
        (getAssignedCarrierRoom(creep)?.controller?.level ?? 0) > 2) {
      releasePickupReservation(creep);
      retireCreep(creep, { owner: "workforce", mode: "suicide" });
      return false;
    }

    const nukerEnergyPickup = pickupSynthesisCarrierResource(
      creep,
      isNukerEnergySupplyCarrierTask,
    );
    if (nukerEnergyPickup.picked || nukerEnergyPickup.outOfRange) {
      delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
      if (nukerEnergyPickup.picked) {
        if (yieldingCapacityRelief) {
          delete carrierState.yieldAfterCapacityReliefPickup;
        }
        releasePickupReservation(creep);
      }
      return creep.store.getUsedCapacity() > 0 ||
        ensureCreepAssignmentState(creep.name).synthesisCarrierPendingPickupTick === Game.time;
    }

    const fallbackState = ensureCreepAssignmentState(creep.name);
    const snapshotResource = fallbackState.synthesisCarrierPendingResource;
    const carryingSnapshot = snapshotResource && fallbackState.synthesisCarrierPendingToId &&
      creep.store.getUsedCapacity(snapshotResource) > 0;

    if (!carryingSnapshot) {
      fallbackState.carrierStorageOnlyMode = true;
    }

    const fallbackPickup = pickupEnergyForCarrier(creep, {
      includeStorage: false,
      includeTerminal: false,
    });
    if (
      yieldingCapacityRelief &&
      (fallbackPickup.picked || !fallbackPickup.outOfRange)
    ) {
      delete fallbackState.yieldAfterCapacityReliefPickup;
    }
    const hasEnergy = creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
    if (hasEnergy) {
      releasePickupReservation(creep);
    }

    return hasEnergy;
  },
  target: (creep): boolean => {
    const assignedRoomName = getAssignedCarrierRoomName(creep);
    if (creep.room.name === assignedRoomName) {
      observeTerminalBootstrapRecovery(assignedRoomName);
    }

    if (deliverSynthesisCarrierResource(creep)) {
      if (ensureCreepAssignmentState(creep.name).synthesisCarrierPendingDeliveryTick === Game.time) {
        return false;
      }
      return creep.store.getUsedCapacity() === 0;
    }

    if (creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0) {
      const tState = ensureCreepAssignmentState(creep.name);
      const tSnapshotResource = tState.synthesisCarrierPendingResource;
      const tSnapshotToId = tState.synthesisCarrierPendingToId;
      if (tSnapshotResource && tSnapshotToId && creep.store.getUsedCapacity(tSnapshotResource) > 0) {
        const tSnapshotTarget = resolveTaskStructure(tSnapshotToId);
        if (tSnapshotTarget) {
          const tTransfer = transferCarrierResource(
            creep,
            tSnapshotTarget,
            tSnapshotResource,
          );
          const tCode = tTransfer.code;
          if (tCode === ERR_NOT_IN_RANGE) {
            moveToTarget(creep, tSnapshotTarget);
            return false;
          }
          if (tCode === OK) {
            if (tTransfer.acceptedAmount < tTransfer.requestedAmount) {
              tState.synthesisCarrierPendingDeliveryTick = Game.time;
              return false;
            }
            clearSynthesisCarrierPendingSnapshot(tState);
            clearPostTransferPlan(creep);
            return true;
          }
          return false;
        }
        clearSynthesisCarrierPendingSnapshot(tState);
      }
      clearPostTransferPlan(creep);
      return creep.store.getUsedCapacity() === 0;
    }

    if (ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode) {
      const assignedRoom = getAssignedCarrierRoom(creep);
      const protoContainer = assignedRoom ? getProtoStorageContainer(assignedRoom) : null;
      const protoTarget = protoContainer && protoContainer.store.getFreeCapacity(RESOURCE_ENERGY) > 0 ? protoContainer : null;
      const protoLinkContainer = assignedRoom ? getProtoControllerLinkContainer(assignedRoom) : null;
      const protoLinkTarget = protoLinkContainer && protoLinkContainer.store.getFreeCapacity(RESOURCE_ENERGY) > 0 ? protoLinkContainer : null;
      const storageStruct = assignedRoom?.storage;
      const terminalStruct = assignedRoom?.terminal;
      const storageTarget =
        (storageStruct && storageStruct.store.getFreeCapacity(RESOURCE_ENERGY) > 0 ? storageStruct : null) ||
        (terminalStruct && terminalStruct.store.getFreeCapacity(RESOURCE_ENERGY) > 0 ? terminalStruct : null) ||
        protoTarget ||
        protoLinkTarget;

      if (!storageTarget) {
        delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
        clearPostTransferPlan(creep);
      } else {
        const transfer = transferCarrierResource(
          creep,
          storageTarget,
          RESOURCE_ENERGY,
        );
        const code = transfer.code;
        if (code === ERR_NOT_IN_RANGE) {
          moveToTarget(creep, storageTarget);
          return false;
        }
        if (code !== OK) {
          return false;
        }

        if (transfer.acceptedAmount < transfer.requestedAmount) {
          ensureCreepAssignmentState(creep.name).synthesisCarrierPendingDeliveryTick =
            Game.time;
          return false;
        }

        if (creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0) {
          delete ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode;
          clearPostTransferPlan(creep);
          return true;
        }

        return false;
      }
    }

    let target = getPlannedDeliveryTarget(creep);
    if (!target) {
      target = getEnergyStoreTarget(creep, { roomName: getAssignedCarrierRoomName(creep) });
      if (target) {
        setPostTransferPlan(creep, "deliver", target);
      }
    }

    if (!target) {
      clearPostTransferPlan(creep);
      if (deliverCarriedEnergyToNukerTask(creep)) {
        return false;
      }
      if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0 && deliverToPlannedStoragePosition(creep)) {
        return creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0;
      }
      if (
        creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0 &&
        hasRunnablePowerBankBoostCarrierTask(getAssignedCarrierRoomName(creep))
      ) {
        const dropCode = measureCreepIntent(() => creep.drop(RESOURCE_ENERGY));
        return dropCode === OK;
      }
      if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
        ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode = true;
      }
      return creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0;
    }

    const transfer = transferCarrierResource(
      creep,
      target,
      RESOURCE_ENERGY,
    );
    const transferCode = transfer.code;
    if (transferCode === ERR_NOT_IN_RANGE) {
      moveToTarget(creep, target);
      return false;
    }

    if (transferCode === ERR_FULL || transferCode === ERR_INVALID_TARGET) {
      clearPostTransferPlan(creep);
      return false;
    }

    if (transferCode === ERR_BUSY) return false;

    if (transferCode !== OK) {
      clearPostTransferPlan(creep);
      return false;
    }

    if (transfer.acceptedAmount < transfer.requestedAmount) {
      ensureCreepAssignmentState(creep.name).synthesisCarrierPendingDeliveryTick =
        Game.time;
      return false;
    }

    const remainingEnergy = creep.store.getUsedCapacity(RESOURCE_ENERGY);
    if (remainingEnergy > 0) {
      const nextTarget = getEnergyStoreTarget(creep, {
        excludeIds: [target.id],
        roomName: getAssignedCarrierRoomName(creep),
      });
      if (nextTarget) {
        setPostTransferPlan(creep, "deliver", nextTarget);
        moveToTarget(creep, nextTarget);
        return false;
      }
    }

    clearPostTransferPlan(creep);
    if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
      ensureCreepAssignmentState(creep.name).carrierStorageOnlyMode = true;
    }

    return creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0;
  },
});
