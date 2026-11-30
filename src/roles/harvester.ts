import type { RoleFactory } from "@/types/system";
import { moveToTarget } from "@/roles/shared";
import { measureCreepIntent } from "@/runtime/cpuPhaseProfiler";
import { getPlannedSourceContainerPos } from "@/runtime/roomPlannerConstruction";
import { shouldPauseEnergyExtraction } from "@/runtime/energyInflowGuard";

interface HarvesterRoleOptions {
  shouldSkipHarvestIntent?: (creep: Creep, source: Source) => boolean;
  harvestInRangeWhileWorkPosOccupied?: (creep: Creep) => boolean;
}

function getHarvestWorkPosition(source: Source): RoomPosition | null {
  const planned = getPlannedSourceContainerPos(source);
  if (planned && (!source.room?.controller?.my ||
    planned.lookFor(LOOK_STRUCTURES).some(s => s.structureType === STRUCTURE_CONTAINER))) {
    return planned;
  }

  const containers = source.pos.findInRange(FIND_STRUCTURES, 1, {
    filter: (structure): structure is StructureContainer => structure.structureType === STRUCTURE_CONTAINER,
  }) as StructureContainer[];
  if (!planned) return containers[0]?.pos ?? null;

  // 新城可沿用外矿留下的矿箱。专属于一个矿点且有空位时才改站，避免相邻矿工争用。
  const available = containers.find(container => container.store.getFreeCapacity(RESOURCE_ENERGY) > 0 &&
    container.pos.findInRange(FIND_SOURCES, 1).length === 1);
  return available?.pos ?? planned;
}

export function createHarvesterRole(
  sourceId?: string,
  options: HarvesterRoleOptions = {},
): ReturnType<RoleFactory> {
  return {
    source: (creep): boolean => {
      const source = sourceId ? Game.getObjectById(sourceId as Id<Source>) : creep.pos.findClosestByRange(FIND_SOURCES_ACTIVE);
      if (!source) {
        return false;
      }

      const workPos = getHarvestWorkPosition(source);

      if (workPos) {
        if (!creep.pos.isEqualTo(workPos)) {
          const occupants = workPos.lookFor(LOOK_CREEPS);
          const isOccupiedByAlly = occupants.some((c) => (c as Creep).my);
          if (!isOccupiedByAlly) {
            moveToTarget(creep, workPos, 0, { reusePath: 5, allowSourceContainerTarget: true });
            return false;
          }
          // WorkPos occupied by a friendly creep (pre-spawn overlap).  Move to
          // an adjacent tile so we are ready to step in the moment it frees up.
          const canHarvestHere = options.harvestInRangeWhileWorkPosOccupied?.(creep) && creep.pos.inRangeTo(source.pos, 1);
          if (!canHarvestHere && !creep.pos.inRangeTo(workPos, 1)) {
            moveToTarget(creep, workPos, 1, { reusePath: 5 });
            return false;
          }
          // Already adjacent — fall through to harvest in place while waiting.
        }
      }

      if (
        shouldPauseEnergyExtraction(creep.room.name) ||
        options.shouldSkipHarvestIntent?.(creep, source)
      ) {
        return false;
      }

      const harvestCode = measureCreepIntent(() => creep.harvest(source));
      if (harvestCode === ERR_NOT_IN_RANGE) {
        moveToTarget(creep, source);
      }

      return false;
    },
    target: (): boolean => false,
  };
}

export const harvesterRole: RoleFactory = (sourceId?: string) => createHarvesterRole(sourceId);
