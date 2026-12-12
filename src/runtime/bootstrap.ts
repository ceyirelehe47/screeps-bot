import { retireCreep } from "@/runtime/retirement";
import { getSpawnRequestRevision, replaceSpawnQueue } from "@/runtime/spawnRequests";
import { upsertConfig } from "@/runtime/creepApi";
import { getLinkMinerBody } from "@/config/spawnProfiles";
import { isColonizationBootstrapRoom } from "@/runtime/colonization";
import { applyRoomWorkforceConstructionTierEffect, buildRoomWorkforceInventory } from "@/runtime/roomWorkforce";
import { isOwnedManagedRoom } from "@/runtime/roomTypes";
import { isRescueRoom } from "@/runtime/rescue";
import { getCreepConfigService, getTickContextService } from "@/runtime/runtimeServices";
import { type TickContextService } from "@/runtime/tickContext";
import { getHandoffRetirements, getMismatchedMinerRetirements } from "@/runtime/minerBodyPolicy";
import { forEachIsolatedRoom } from "@/runtime/runtimeIsolation";
import { shouldReconcile, recordReconciled } from "@/runtime/reconciliationGate";
import type { RoomWorkforceRole } from "@/runtime/roomWorkforceIdentity";

type LiveConfigPolicy = "keep" | "detach" | "remove";

function hasLiveCreepForConfig(configName: string, tickContext: TickContextService): boolean {
  return tickContext.getCreepsByConfigName(configName).length > 0;
}

/** 只在本次 bootstrap 中复用同一只读快照的分组。按配置名的首段归房，
 * 确保解绑后仍能在原房清理。只收集原清理逻辑负责的五种前缀。 */
function createRoomWorkforceLookup() {
  let indexedNames: readonly string[] | undefined;
  const groups = new Map<string, string[]>();
  return (names: readonly string[], roomName: string): readonly string[] => {
    if (names !== indexedNames) {
      groups.clear();
      for (const name of names) {
        const match = /^([^:]+):(?:harvester|miner|mineralHarvester|worker|carrier):/.exec(name);
        if (!match) continue;
        const group = groups.get(match[1]);
        if (group) group.push(name);
        else groups.set(match[1], [name]);
      }
      indexedNames = names;
    }
    return groups.get(roomName) ?? [];
  };
}

function cleanupConfigsByPrefix(
  existing: readonly string[], prefix: string, valid: ReadonlySet<string>, tickContext: TickContextService,
  live: LiveConfigPolicy,
): void {
  const service = getCreepConfigService();
  for (const name of existing) {
    if (!name.startsWith(prefix) || valid.has(name)) continue;
    if (live === "remove" || !hasLiveCreepForConfig(name, tickContext)) service.remove(name);
    else if (live === "detach") service.detachSpawn(name);
  }
}

function cleanupWorkerQueues(roomName: string, validConfigNames: Set<string>, tickContext: TickContextService): void {
  for (const spawn of tickContext.getSpawnsByRoom(roomName)) {
    const queue = spawn.memory.spawnList;
    if (!queue?.some((configName) => configName.startsWith(`${roomName}:worker:`))) {
      continue;
    }

    replaceSpawnQueue(spawn, queue.filter((configName) =>
      !configName.startsWith(`${roomName}:worker:`) || validConfigNames.has(configName),
    ));
  }
}

function isSourceRoleConfigName(roomName: string, configName: string): boolean {
  return (
    configName.startsWith(`${roomName}:harvester:`) ||
    configName.startsWith(`${roomName}:miner:`) ||
    configName.startsWith(`${roomName}:mineralHarvester:`)
  );
}

function cleanupSourceRoleQueueEntries(
  roomName: string,
  validConfigNames: Set<string>,
  tickContext: TickContextService,
): void {
  for (const spawn of tickContext.getSpawnsByRoom(roomName)) {
    const queue = spawn.memory.spawnList;
    if (!queue || queue.length === 0) {
      continue;
    }

    replaceSpawnQueue(spawn, queue.filter((configName) => {
      if (!isSourceRoleConfigName(roomName, configName)) {
        return true;
      }

      return validConfigNames.has(configName);
    }));
  }
}

function orphanDeprecatedSourceConfig(configName: string): void {
  const config = getCreepConfigService().get(configName);
  if (!config) {
    return;
  }

  getCreepConfigService().detachSpawn(configName);
}

function retireDeprecatedSourceWorkers(activeConfigName: string, deprecatedConfigName: string, source: Source, tickContext: TickContextService): void {
  if (tickContext.getCreepsByConfigName(activeConfigName).length === 0) {
    return;
  }

  const deprecatedCreeps = tickContext.getCreepsByConfigName(deprecatedConfigName);
  if (deprecatedCreeps.length === 0) {
    getCreepConfigService().remove(deprecatedConfigName);
    return;
  }

  for (const creep of getHandoffRetirements(deprecatedCreeps, tickContext.getCreepsByConfigName(activeConfigName), source)) {
    retireCreep(creep, { owner: "workforce", mode: "suicide" });
  }
}

export function bootstrapRooms(): void {
  const tickContext = getTickContextService();
  const myRooms = tickContext.getMyRooms();
  const listLocal = createRoomWorkforceLookup();

  forEachIsolatedRoom("bootstrap", myRooms, room => {
    if (!isOwnedManagedRoom(room.name)) {
      return;
    }

    const inventory = buildRoomWorkforceInventory(room);
    applyRoomWorkforceConstructionTierEffect(room, inventory.constructionTierEffect);
    const isSupportedRoom = isColonizationBootstrapRoom(room.name) || isRescueRoom(room.name);
    const service = getCreepConfigService();
    const desiredNames = inventory.configs.map(config => config.configName);
    const desiredRoles = inventory.configs.map(config => [config.kind, config.configName, config.role, config.args]);
    const sources = inventory.configs.filter(config => config.kind === "source");
    const snapshot = service.getReadIndex();
    const existing = listLocal(snapshot.names, room.name);
    const inputs = (index: typeof snapshot) => {
      const names = new Set(desiredNames);
      for (const name of listLocal(index.names, room.name)) names.add(name);
      const actors = [...names].sort().map(name => {
        const live = tickContext.getCreepsByConfigName(name);
        const spawning = tickContext.getSpawningByConfigName(name);
        // 空岗位仍保留名字，下一帧出现活体或出生任务会改变指纹。
        if (!live.length && !spawning.length) return name;
        return [name, live.map(creep => [creep.name, !!creep.spawning]).sort(),
          spawning.map(creep => creep.name).sort()];
      });
      const handoffs = sources.map(config => {
        const active = tickContext.getCreepsByConfigName(config.configName);
        if (!active.length) return config.configName;
        const old = tickContext.getCreepsByConfigName(config.deprecatedConfigName);
        // 同一岗位的体型交接至少需要新旧两个单位，跨角色交接仍单独检查。
        const retired = old.length ? getHandoffRetirements(old, active, config.source) : [];
        const mismatched = config.role === "miner" && active.length > 1
          ? getMismatchedMinerRetirements(active, config.source, getLinkMinerBody(room)) : [];
        return [config.configName, ...retired.map(creep => creep.name), ...mismatched.map(creep => creep.name)];
      });
      return JSON.stringify([index.revision, getSpawnRequestRevision(), inventory.roomName,
        room.controller?.level, room.energyCapacityAvailable, isSupportedRoom, inventory.reserveMode,
        desiredRoles, actors, handoffs]);
    };
    if (!shouldReconcile(service, room.name, inputs(snapshot))) return;

    const expectedConfigNames = new Set(desiredNames);
    for (const config of sources) {
      if (isSupportedRoom) {
        // Mother room is providing harvesters; remove from expected set so stale local configs get cleaned up
        expectedConfigNames.delete(config.configName);
      } else {
        upsertConfig(config.configName, config.role, [...config.args], inventory.roomName);
        if (config.role === "miner") {
          for (const creep of getMismatchedMinerRetirements(
            tickContext.getCreepsByConfigName(config.configName),
            config.source,
            getLinkMinerBody(room),
          )) retireCreep(creep, { owner: "workforce", mode: "suicide" });
        }
        orphanDeprecatedSourceConfig(config.deprecatedConfigName);
        retireDeprecatedSourceWorkers(config.configName, config.deprecatedConfigName, config.source, tickContext);
      }
    }

    for (const config of inventory.configs) {
      if (config.kind === "mineral") {
        upsertConfig(config.configName, config.role, [...config.args], inventory.roomName);
      }
    }

    cleanupSourceRoleQueueEntries(room.name, expectedConfigNames, tickContext);
    // 本轮新增的配置都属于期望集合，只需从进入该房间时的名单清理旧岗位。
    const cleanup = (role: RoomWorkforceRole, live: LiveConfigPolicy) =>
      cleanupConfigsByPrefix(existing, `${room.name}:${role}:`, expectedConfigNames, tickContext, live);
    cleanup("harvester", "keep");
    cleanup("miner", "keep");
    cleanup("mineralHarvester", "detach");

    for (const config of inventory.configs) {
      if (config.kind === "carrier") {
        upsertConfig(config.configName, config.role, [...config.args], inventory.roomName);
      }
    }
    cleanup("carrier", "remove");

    for (const config of inventory.configs) {
      if (config.kind === "worker") {
        upsertConfig(config.configName, config.role, [...config.args], inventory.roomName);
      }
    }

    cleanup("worker", "detach");
    cleanupWorkerQueues(room.name, expectedConfigNames, tickContext);
    recordReconciled(service, room.name, inputs(service.getReadIndex()));
  });
}
