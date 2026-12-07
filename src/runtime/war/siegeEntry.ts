import { isWalkableStructure } from "@/movement/common";
import type { WarTask } from "./store";

type Entry = NonNullable<WarTask["siegeEntry"]>;
type Tile = { x: number; y: number };

/** 深度从目标房边界向内递增。外侧房间使用相反边界，沿边坐标不翻转。 */
export function entryTile(entry: Entry, depth: number, offset: number, outside = false): Tile {
  const { side, lane } = entry;
  const low = side === FIND_EXIT_LEFT || side === FIND_EXIT_TOP;
  const across = low !== outside ? depth : 49 - depth;
  return side === FIND_EXIT_LEFT || side === FIND_EXIT_RIGHT
    ? { x: across, y: lane + offset } : { x: lane + offset, y: across };
}

function depthOf(entry: Entry, p: Tile): number {
  switch (entry.side) {
    case FIND_EXIT_LEFT: return p.x;
    case FIND_EXIT_RIGHT: return 49 - p.x;
    case FIND_EXIT_TOP: return p.y;
    case FIND_EXIT_BOTTOM: return 49 - p.y;
  }
}

/** 仅处理距边界两格处的连续封墙。要求墙外四人能并排进房，墙后能重组。 */
export function chooseSiegeEntry(room: Room, from: Room): Entry | undefined {
  const side = Number(Object.entries(Game.map.describeExits(room.name) ?? {}).find(([, name]) => name === from.name)?.[0]) as ExitConstant;
  if (!side) return;
  const terrain = Game.map.getRoomTerrain(room.name), approach = Game.map.getRoomTerrain(from.name);
  const blocked = new Map<number, Structure>();
  const key = ({ x, y }: Tile) => y * 50 + x;
  for (const s of room.find(FIND_STRUCTURES)) {
    if (isWalkableStructure(s)) continue;
    if (!blocked.has(key(s.pos)) || s.structureType === STRUCTURE_RAMPART) blocked.set(key(s.pos), s);
  }
  const outside = new Set(from.find(FIND_STRUCTURES).filter(s => !isWalkableStructure(s)).map(s => key(s.pos)));
  const open = (p: Tile) => !(terrain.get(p.x, p.y) & TERRAIN_MASK_WALL) && !blocked.has(key(p));
  const clear = (p: Tile) => !(approach.get(p.x, p.y) & TERRAIN_MASK_WALL) && !outside.has(key(p));
  let best: Entry | undefined, cost = Infinity;
  for (let lane = 2; lane <= 46; lane++) {
    const entry = { side, lane, from: from.name };
    const at = (d: number, i: number) => entryTile(entry, d, i);
    if (![-1, 0, 1, 2].every(i => open(at(0,i)) && open(at(1,i)) &&
        clear(entryTile(entry,0,i,true)) && clear(entryTile(entry,1,i,true)))) continue;
    if (![3,4].every(d => open(at(d,0)) && open(at(d,1)))) continue;
    const gate = at(2,0), barrier = blocked.get(key(gate));
    if (!barrier && open(gate) && open(at(2,1))) return;
    if (terrain.get(gate.x, gate.y) & TERRAIN_MASK_WALL) continue;
    if (barrier && (barrier.structureType !== STRUCTURE_WALL && barrier.structureType !== STRUCTURE_RAMPART ||
        (barrier as OwnedStructure).my || !barrier.hits)) continue;
    const hits = barrier?.hits ?? 0;
    if (hits < cost) { best = entry; cost = hits; }
  }
  return best;
}

const index = (c: Creep) => (c.memory._siegeSlot ?? c.memory._siegeReliefSlot ?? 0) % 4;
function go(c: Creep, p: Tile): void {
  if (c.fatigue || c.pos.x === p.x && c.pos.y === p.y) return;
  const pos = new RoomPosition(p.x, p.y, c.room.name);
  if (c.pos.isNearTo(pos)) c.move(c.pos.getDirectionTo(pos));
  else c.moveTo(pos, {range: 0, maxRooms: 1, ignoreCreeps: false, reusePath: 2});
}

/** 先在来源房内侧站齐，四人同帧过界。已在房内的队友不会阻止掉队者或补员加入。 */
export function crossSiegeEntry(c: Creep, task: WarTask, wing: number, entry: Entry): void {
  const same = (other: Creep) => other.memory.role === "siegeUnit" && !other.memory._warDetached &&
    other.memory.roleArgs?.[2] === c.memory.roleArgs?.[2] && other.memory._siegeSlot !== undefined;
  const locals = c.room.find(FIND_MY_CREEPS).filter(same);
  const group = locals.filter(o => Math.floor(o.memory._siegeSlot! / 4) === wing);
  const joined = !!task.siegeAnchors?.[wing] || c.memory._siegeReliefSlot !== undefined;
  if (!joined && (locals.some(o => Math.floor(o.memory._siegeSlot! / 4) < wing) ||
      Game.rooms[task.targetRoom]?.find(FIND_MY_CREEPS).some(o =>
        same(o) && Math.floor(o.memory._siegeSlot! / 4) !== wing && depthOf(entry, o.pos) < 5 &&
        o.pos.inRangeTo(new RoomPosition(entryTile(entry,2,0).x, entryTile(entry,2,0).y, task.targetRoom), 4)))) return;
  const line = (other: Creep) => entryTile(entry, 1, index(other) - 1, true);
  const aligned = (other: Creep) => other.pos.x === line(other).x && other.pos.y === line(other).y && !other.fatigue;
  if (!aligned(c)) go(c, line(c));
  else if (joined || group.every(aligned)) go(c, entryTile(entry, 0, index(c) - 1, true));
}

/** 两名攻击手都能接触同一障碍。开口后按槽位依次通过，再将实际站位交给方阵。 */
export function enterSiegeRoom(room: Room, group: Creep[], task: WarTask, wing: number, entry: Entry): Structure | undefined {
  const at = (d: number, i: number) => entryTile(entry, d, i);
  const gate = at(2,0);
  const barrier = room.lookForAt(LOOK_STRUCTURES, gate.x, gate.y).find(s => !isWalkableStructure(s));
  const queue = group.filter(c => depthOf(entry,c.pos) < 2).sort((a,b) => index(a) - index(b));
  const along = (c: Creep) => (entry.side === FIND_EXIT_LEFT || entry.side === FIND_EXIT_RIGHT ? c.pos.y : c.pos.x) - entry.lane;
  // 迟到或错位时先到的成员先填最里面两格，避免后到的同列队友堵在单格缺口。
  const entered = group.filter(c => depthOf(entry,c.pos) >= 2).sort((a,b) =>
    depthOf(entry,b.pos) - depthOf(entry,a.pos) || along(a) - along(b));
  const order = [...entered,...queue];
  const rank = (c: Creep) => order.indexOf(c);
  const end = (c: Creep) => at(rank(c) < 2 ? 4 : 3, rank(c) % 2);
  const occupied = (i: number) => {
    const p = at(1,i);
    return room.lookForAt(LOOK_CREEPS,p.x,p.y).length || room.lookForAt(LOOK_POWER_CREEPS,p.x,p.y).length;
  };
  const lineFull = group.length === 4 && group.every(c => depthOf(entry,c.pos) === 1 && along(c) >= -1 && along(c) <= 2);
  const claimed = new Set<number>();
  for (const c of group) {
    const depth = depthOf(entry,c.pos);
    // 恢复旧编队或绕行后可能从远处进入同一条狭道。只沿内侧移动，不能借边界绕过队友。
    if (depth === 0 || (depth === 1 && barrier)) {
      if (lineFull) continue;
      let offset = index(c)-1;
      if (depth === 0) {
        // 实际过界位置可能偏离预定入口。优先离开边界，避免跟随者反复撞向被占的指定格。
        const lane = along(c);
        const free = [lane,lane-1,lane+1].filter(i => !claimed.has(i) && !occupied(i))
          .sort((a,b) => Math.abs(a-offset)-Math.abs(b-offset))[0];
        if (free === undefined) continue;
        claimed.add(free);
        offset = free;
      }
      const line = at(1,offset);
      const pos = new RoomPosition(line.x,line.y,room.name);
      if (!c.fatigue && !c.pos.isEqualTo(pos)) c.move(c.pos.getDirectionTo(pos));
    }
    else if (depth === 1) {
      const i = queue.indexOf(c);
      go(c, !i && c.pos.isNearTo(new RoomPosition(gate.x,gate.y,room.name)) ? gate : at(1,Math.max(0,i-1)));
    } else if (depth === 2) go(c, at(3,rank(c)%2));
    else go(c, end(c));
  }
  if (group.length && group.every(c => c.pos.x === end(c).x && c.pos.y === end(c).y)) {
    const cells = [at(4,0),at(4,1),at(3,0),at(3,1)];
    const x = Math.min(...cells.map(p => p.x)), y = Math.min(...cells.map(p => p.y));
    (task.siegeAnchors ??= {})[wing] = {x,y};
    const slots = Array.from({length:4}, (_,i) => i);
    const missing = slots.filter(i => !group.some(c => index(c) === i));
    const layout: number[] = [];
    cells.forEach((p,i) => {
      const combatSlot = order[i] ? index(order[i]) : missing[i-order.length];
      layout[combatSlot] = 2 * (p.y-y) + (p.x === x ? 1 : 0);
    });
    (task.siegeFormationOrder ??= {})[wing] = layout;
  }
  return barrier;
}
