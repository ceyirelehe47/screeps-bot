import { clearForGarrison, garrisonRoute, hasCoveredBuilding } from "./garrisonPolicy";
import { startWarRoom } from "./api";
import { spawnProfiles } from "@/config/spawnProfiles";
import { requestCombatObservation } from "@/runtime/powerBankObserver";
import { retireCreep } from "@/runtime/retirement";
import { getCreepConfigService, getMemoryService } from "@/runtime/runtimeServices";
import { WAR_CLEAR_DEBOUNCE_TICKS } from "./constants";
import { removeQueuedConfigByName, transitionWarTaskTerminal } from "./production";
import { getLiveCreepsByConfig, getTaskConfigNames, isPatrolTask, type WarTask } from "./store";
import { isExitTile } from "@/movement/common";

type Order = NonNullable<ScreepsMemoryConfig["warGarrisons"]>[string];
type State = NonNullable<ScreepsMemoryRuntime["warGarrisons"]>[string];

function configName(home: string, target: string): string {
  return `${home}:warGuard:${target}:0`;
}

function recall(state: State, target: string): void {
  const name = configName(state.sourceRoom, target);
  removeQueuedConfigByName(name);
  for (const creep of getLiveCreepsByConfig(name)) {
    retireCreep(creep, { owner: "war", mode: "recycle", roomName: state.sourceRoom });
  }
  getCreepConfigService().remove(name);
}

function matches(state: State, order: Order): boolean {
  return state.sourceRoom === order.sourceRoom && state.viaRoom === order.viaRoom && state.enemyUsername === order.enemyUsername &&
    state.warSourceRoom === order.warSourceRoom && state.warCreatedAt === order.warCreatedAt &&
    state.reinforceFromHome === order.reinforceFromHome;
}

// 接管旧监视器触发的补剿时核对房间、玩家、来源和触发时间。不得误关后来手动重开的战役。
function isWatchedRebuild(task: WarTask, state: State): boolean {
  if (task.rebuildIgnoreStructureIds === undefined || task.reason !== "manual" || isPatrolTask(task)) return false;
  return Object.entries(Memory.cfg?.warRebuildWatch ?? {}).some(([id, watch]) =>
    watch.enemyUsername === state.enemyUsername && watch.targetRooms.includes(task.targetRoom) &&
    (task.sourceRoom === watch.sourceRoom || task.sourceRoom === state.sourceRoom) &&
    Memory.runtime?.warRebuildWatch?.[id]?.targets?.[task.targetRoom]?.lastTriggeredAt === task.createdAt);
}

function closeCampaign(task: WarTask, failed: boolean): void {
  if (task.status === "done" || task.status === "failed") return;
  for (const name of getTaskConfigNames(task)) {
    for (const creep of getLiveCreepsByConfig(name)) {
      if (!creep.spawning) retireCreep(creep, { owner: "war", mode: "recycle", roomName: task.sourceRoom });
    }
  }
  if (failed) transitionWarTaskTerminal(task, "failed", "garrison_target_changed");
  else transitionWarTaskTerminal(task, "done", null);
}

function update(target: string, state: State, task?: WarTask): void {
  const home = Game.rooms[state.sourceRoom];
  const room = Game.rooms[target];
  // 同一凭证只允许接班一次。仅显式指定邻房续兵时才切换来源，后续围城保留原来源。
  const expectedSource = state.reliefCreatedAt !== undefined && state.reinforceFromHome ? state.sourceRoom : state.warSourceRoom;
  const bound = task && task.targetRoom === target && task.sourceRoom === expectedSource &&
    task.createdAt === (state.reliefCreatedAt ?? state.warCreatedAt) && task.reason === "manual" && !isPatrolTask(task);
  // 只交接明确指定且已用尽的远征首队。手动停止、普通失败和第二次失败均不重启。
  const needsRelief = bound && state.reinforceFromHome && state.reliefCreatedAt === undefined &&
    state.sourceRoom !== state.warSourceRoom && task.oneShot && task.status === "failed" &&
    task.failReason === "generation_exhausted" && task.assetsReleasedAt !== undefined;
  const nextSiege = bound && task.siegeAfter && task.siegeAfter.targetRoom !== target &&
    state.reliefCreatedAt === undefined && !state.reinforceFromHome && task.oneShot &&
    task.status === "failed" && task.failReason === "generation_exhausted" && task.assetsReleasedAt !== undefined;
  const active = state.activatedAt !== undefined;
  if (state.blocker === "target_changed") return;
  if (!active && (!bound || (task.status === "failed" && !needsRelief && !nextSiege))) {
    delete state.clearSince;
    state.blocker = task?.status === "failed" ? "clear_failed" : "campaign_mismatch";
    return;
  }
  const route = garrisonRoute(state.sourceRoom, target, state.viaRoom);
  if (!home?.controller?.my || !route) {
    const reason = home?.controller?.my ? "invalid_route" : "source_not_owned";
    if (active && state.blocker !== reason) recall(state, target);
    delete state.clearSince;
    state.blocker = reason;
    return;
  }
  if (!room) {
    delete state.clearSince;
    requestCombatObservation(target);
    if (!active || state.lastSeenAt === undefined || Game.time - state.lastSeenAt > WAR_CLEAR_DEBOUNCE_TICKS) {
      state.blocker = "awaiting_vision";
      if (active) {
        const name = configName(state.sourceRoom, target);
        removeQueuedConfigByName(name);
        getCreepConfigService().detachSpawn(name);
      }
    }
    return;
  }
  if (state.lastSeenAt !== Game.time - 1 && state.lastSeenAt !== Game.time) delete state.clearSince;
  state.lastSeenAt = Game.time;
  const controller = room.controller;
  const owner = controller?.owner?.username ?? controller?.reservation?.username;
  if (!controller || controller.my || (owner && owner !== state.enemyUsername)) {
    if (active) recall(state, target);
    else if (bound) closeCampaign(task, true);
    delete state.clearSince;
    delete state.activatedAt;
    state.blocker = "target_changed";
    return;
  }
  const structures = room.find(FIND_HOSTILE_STRUCTURES);
  // 已接防的房间也可能重新开启安全模式。先撤掉普通驻军和本监视器的补剿，
  // 待重新取得无保护视野后，再按塔的实际情况恢复相应生产。
  if (active && controller.safeMode) {
    if (state.blocker !== "safe_mode") recall(state, target);
    if (task && task.status !== "done" && task.status !== "failed" && isWatchedRebuild(task, state)) {
      closeCampaign(task, false);
    }
    state.blocker = "safe_mode";
    return;
  }
  if (!active) {
    if (!task) return;
    if (!clearForGarrison(room, structures)) {
      delete state.clearSince;
      state.blocker = "clearing";
      // 现役双人队用尽后仅建立候补任务。前一间房未由指定驻军接手时不占用出生队列和 Lab。
      if (nextSiege && owner === state.enemyUsername && !controller.safeMode && Game.rooms[task.sourceRoom]?.controller?.my) {
        const next = startWarRoom(target, task.sourceRoom, {
          routeRooms: task.routeRooms, squad: "siege", oneShot: false,
        });
        if (typeof next !== "string") {
          state.reliefCreatedAt = next.createdAt;
          Memory.data!.war![target].siegeAfter = task.siegeAfter;
        } else state.blocker = "relief_rejected";
      }
      if (needsRelief && owner === state.enemyUsername && !controller.safeMode) {
        // 进入正常战役流程；储备、防御和实验室准入仍由原生产调度检查。
        const next = startWarRoom(target, state.sourceRoom, {
          routeRooms: route, squad: "t3Duo", boostTier: "t3",
          tactic: "t3TowerDrainDuo", oneShot: false,
        });
        if (typeof next !== "string") state.reliefCreatedAt = next.createdAt;
        else state.blocker = "relief_rejected";
      }
      return;
    }
    state.clearSince ??= Game.time;
    if (Game.time - state.clearSince + 1 < WAR_CLEAR_DEBOUNCE_TICKS) {
      state.blocker = "confirming";
      return;
    }
    state.activatedAt = Game.time;
  }
  // 重建的塔消失后，旧补剿任务也要在共享队列重新分配前退出。
  if (task && (bound || (active && isWatchedRebuild(task, state))) &&
      task.status !== "done" && task.status !== "failed" &&
      clearForGarrison(room, structures) && !hasCoveredBuilding(structures)) {
    // 中转驻军需要完整的孵化和行军时间。已在场的双人队留到接班者进房，
    // 期间不补下一代；无人可留时仍照常关闭战役。
    const holding = state.viaRoom && task.activeGeneration?.phase === "deployed" &&
      Object.values(task.activeGeneration.configNames).some(name => getLiveCreepsByConfig(name)
        .some(c => !c.spawning && c.room.name === target)) &&
      !getLiveCreepsByConfig(configName(state.sourceRoom, target))
        .some(c => !c.spawning && c.room.name === target && !isExitTile(c.pos));
    if (holding) task.garrisonHandoffAt = Game.time;
    else closeCampaign(task, false);
  }
  if (structures.some(s => s.structureType === STRUCTURE_TOWER)) {
    if (state.blocker !== "tower_rebuilt") recall(state, target);
    state.blocker = "tower_rebuilt";
    return;
  }
  delete state.blocker;
  getCreepConfigService().set(configName(state.sourceRoom, target), {
    role: "warGuard", roomName: state.sourceRoom, args: [target, state.sourceRoom, state.enemyUsername],
    body: spawnProfiles.warGuard(home),
  });
}

export function runWarGarrisons(store: Record<string, WarTask>): void {
  const orders = Memory.cfg?.warGarrisons;
  if (!orders && !Memory.runtime?.warGarrisons) return;
  const states = getMemoryService().ensureRuntime().warGarrisons ??= {};
  for (const [target, state] of Object.entries(states)) {
    const next = orders?.[target];
    if (next && matches(state, next)) continue;
    if (state.activatedAt !== undefined) recall(state, target);
    delete states[target];
  }
  for (const [target, order] of Object.entries(orders ?? {})) {
    if (!/^[WE]\d+[NS]\d+$/.test(target) || !order?.enemyUsername ||
        !Number.isSafeInteger(order.warCreatedAt) || order.warCreatedAt > Game.time) continue;
    const state = states[target] ??= { sourceRoom: order.sourceRoom, viaRoom: order.viaRoom, enemyUsername: order.enemyUsername,
      warSourceRoom: order.warSourceRoom, warCreatedAt: order.warCreatedAt, reinforceFromHome: order.reinforceFromHome };
    update(target, state, store[target]);
  }
}
