import { setupRoomPositionGlobal, setDefaultMapMocks } from "@mock/movement";
import { MockPos } from "@mock/powerBank";
import { chooseSiegeEntry, crossSiegeEntry, enterSiegeRoom, entryTile } from "./siegeEntry";
import type { WarTask } from "./store";

const from = "E3N54", target = "E2N54";
const entry = { from, side: FIND_EXIT_RIGHT, lane: 6 } as const;
const mockGlobal = global as typeof global & { RoomPosition: typeof RoomPosition };
const beforeMap = Game.map, beforePos = mockGlobal.RoomPosition;
const task = () => ({ targetRoom: target, sourceRoom: "E1N57", siegeEntry: entry } as WarTask);
const members = (name: string, x: number) => [0,1,2,3].map(i => ({
  pos: new MockPos(x,5+i,name), fatigue: 0, move: jest.fn(), moveTo: jest.fn(),
  memory: { role:"siegeUnit", _siegeSlot:i, roleArgs:[target,"","same"] },
} as unknown as Creep));
beforeEach(() => { setDefaultMapMocks(); setupRoomPositionGlobal(); });
afterEach(() => { Game.map = beforeMap; mockGlobal.RoomPosition = beforePos; });

it("入口只有一列空地时选可供两人同时工作的低耐久墙，不选尽头无法横排的更弱墙", () => {
  Game.map.describeExits = () => ({ [RIGHT]: from });
  Game.map.getRoomTerrain = () => ({ get: (_x:number,y:number) => y < 4 || y > 31 ? TERRAIN_MASK_WALL : 0 }) as RoomTerrain;
  const walls = Array.from({length:28},(_,i) => ({structureType:STRUCTURE_WALL,
    pos:new MockPos(47,i+4,target),hits:i===0?312601:i===2?320701:2700000}));
  const room = {name:target,find:()=>walls} as unknown as Room;
  const staging = {name:from,find:()=>[]} as unknown as Room;
  expect(chooseSiegeEntry(room,staging)).toEqual(entry);
  walls.splice(2,2);
  expect(chooseSiegeEntry(room,staging)).toBeUndefined();
});

it("四面入口的深度与行列镜像一致", () => {
  for (const side of [FIND_EXIT_LEFT,FIND_EXIT_TOP,FIND_EXIT_BOTTOM,FIND_EXIT_RIGHT] as const) {
    const plan = {...entry,side};
    const p = entryTile(plan,1,0), q = entryTile(plan,1,0,true);
    expect([p.x+q.x,p.y+q.y].sort((a,b)=>a-b)).toEqual([12,49]);
  }
});

it("任一队员有疲劳就不提前过界，整队就绪时每人从自己的出口过界", () => {
  const group = members(from,1);
  const room = {name:from,find:()=>group} as unknown as Room;
  for (const c of group) Object.assign(c,{room});
  Object.assign(group[2], {fatigue:1});
  for (const c of group) crossSiegeEntry(c,task(),0,entry);
  for (const c of group) expect(c.move).not.toHaveBeenCalled();
  Object.assign(group[2], {fatigue:0});
  for (const c of group) crossSiegeEntry(c,task(),0,entry);
  for (const c of group) expect(c.move).toHaveBeenCalledWith(LEFT);
});

it("先离开边线并锁定同一堵墙，打通一格后逐帧穿过，四人不重叠且在墙后重组", () => {
  const group = members(target,49), campaign = task();
  const wall = {structureType:STRUCTURE_WALL,hits:320701};
  const obstacles = [wall];
  const room = {name:target,lookForAt:(_k:string,x:number,y:number) => x===47&&y===6 ? obstacles : []} as unknown as Room;
  for (const c of group) Object.assign(c,{room});
  const advance = () => {
    const result = enterSiegeRoom(room,group,campaign,0,entry);
    for (const c of group) {
      const move = c.move as jest.Mock;
      expect(c.moveTo).not.toHaveBeenCalled();
      const dir = move.mock.calls[0]?.[0] ?? 0;
      const x = c.pos.x+[0,0,1,1,1,0,-1,-1,-1][dir], y = c.pos.y+[0,-1,-1,0,1,1,1,0,-1][dir];
      expect(x).toBeLessThan(49);
      if (x === 47) { expect(y).toBe(6); expect(obstacles).toHaveLength(0); }
      Object.assign(c,{pos:new MockPos(x,y,target)});
      move.mockClear();
    }
    expect(new Set(group.map(c=>c.pos.x*50+c.pos.y)).size).toBe(4);
    return result;
  };
  expect(advance()).toBe(wall);
  expect(advance()).toBe(wall);
  expect(group.map(c=>c.pos.x)).toEqual([48,48,48,48]);
  expect(campaign.siegeAnchors).toBeUndefined();
  obstacles.length = 0;
  for (let i = 0; i < 7; i++) advance();
  expect(campaign.siegeAnchors?.[0]).toEqual({x:45,y:6});
  expect(campaign.siegeFormationOrder?.[0]).toEqual([1,3,0,2]);
});

it("治疗偏到边界且指定格被占时斜进唯一空格，已在内侧成列时不再绕边", () => {
  const group = members(target,48);
  const wall = { structureType:STRUCTURE_WALL, hits:320701 };
  const room = {name:target,lookForAt:(kind:string,x:number,y:number) => {
    if (kind === LOOK_CREEPS) return group.filter(c => c.pos.x === x && c.pos.y === y);
    return kind === LOOK_STRUCTURES && x === 47 && y === 6 ? [wall] : [];
  }} as unknown as Room;
  group.forEach((c,i) => Object.assign(c,{room,pos:new MockPos(i===1?49:48,[5,7,6,7][i],target)}));
  const campaign = task();
  enterSiegeRoom(room,group,campaign,0,entry);
  expect(group[1].move).toHaveBeenCalledWith(BOTTOM_LEFT);
  Object.assign(group[1],{pos:new MockPos(48,8,target)});
  (group[1].move as jest.Mock).mockClear();
  enterSiegeRoom(room,group,campaign,0,entry);
  expect(group[1].move).not.toHaveBeenCalled();
  expect(group[1].moveTo).not.toHaveBeenCalled();
});

it("后一翼的 6 号先过缺口时继续向里让路，4 号从相邻列跟进", () => {
  const group = members(target,48);
  const room = {name:target,lookForAt:()=>[]} as unknown as Room;
  const points = [[47,6],[48,6],[46,6],[48,7]];
  group.forEach((c,i) => {
    Object.assign(c,{room,pos:new MockPos(points[i][0],points[i][1],target)});
    c.memory._siegeSlot=i+4;
  });
  const campaign = task();
  enterSiegeRoom(room,group,campaign,1,entry);
  expect(group[2].move).toHaveBeenCalledWith(LEFT);
  expect(group[0].move).toHaveBeenCalledWith(BOTTOM_LEFT);
  expect(group[1].move).toHaveBeenCalledWith(LEFT);
  expect(group[3].move).toHaveBeenCalledWith(TOP);
  [[45,7],[46,6],[45,6],[46,7]].forEach(([x,y],i)=>Object.assign(group[i],{pos:new MockPos(x,y,target)}));
  enterSiegeRoom(room,group,campaign,1,entry);
  expect(campaign.siegeFormationOrder?.[1]).toEqual([3,0,1,2]);
});
