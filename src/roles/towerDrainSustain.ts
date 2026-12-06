/** 单名治疗者每 tick 只能治疗一人。只计入身体最前面连续的减伤部件。 */
function frontArmor(creep: Creep): { capacity: number; ratio: number; missing: number } {
  let capacity = 0, ratio = 0, remaining = 0;
  for (const part of creep.body) {
    if (part.type !== TOUGH || !part.boost) break;
    const effect = (BOOSTS[TOUGH] as Record<string, { damage?: number }>)[part.boost]?.damage;
    if (!effect || effect >= 1) break;
    ratio = Math.max(ratio, effect);
    capacity += 100;
    remaining += part.hits;
  }
  return { capacity, ratio, missing: Math.max(capacity - remaining, creep.hitsMax - creep.hits) };
}

/**
 * 每座塔每 tick 只能选择一名成员，按两人所在格中较高的伤害计一次。
 * 设 D 为两人合计减伤后伤害上界，S 为总缺血。近身治疗缺血较多者，
 * S' <= S - min(H,S/2) + D。H >= D 时 S 不超过 max(S初始, 2D)。
 * 若集火能穿透当前剩余 TOUGH，还要单独验证未减免的伤害。
 */
export function towerDrainSustain(attacker: Creep, healer: Creep, heal: number) {
  const red = frontArmor(attacker), green = frontArmor(healer);
  const armor = Math.min(red.capacity, green.capacity);
  const ratio = Math.max(red.ratio, green.ratio);
  const missing = red.missing + green.missing;
  const hp = Math.min(attacker.hitsMax, healer.hitsMax);
  const linked = attacker.room.name === healer.room.name && attacker.pos.isNearTo(healer.pos);
  const damage = (raw: number) => raw > 0 ? Math.ceil(raw * ratio) + 1 : 0;
  function sustainable(raw: number): boolean {
    if (!linked || !armor || !heal) return false;
    const loss = damage(raw);
    if (loss > heal) return false;
    const limit = 2 * loss;
    if (Math.max(missing, limit) + loss <= armor) return true;
    // 治疗能补满较伤者时，设其缺血 m，另一人至多还缺 min(m, 2D-m)。
    // 最坏为全压较伤者，穿透伤害随 m 分段线性凸增。只需检查 m=D 和 m=2D：
    // 前者仍有完整减伤，后者要求计入穿透后的新损失也不超过 2D。
    if (missing > limit || heal < limit || armor < limit) return false;
    return raw - (armor - limit) * (1 - ratio) / ratio + 1 <= limit;
  }
  // 仅供一步可退的入口近战。按当前两人的实际缺血复算一轮，禁止把这份许可用于深入。
  function canHoldExit(raw: number, reserve: number): boolean {
    if (!linked || !armor || !heal || attacker.fatigue || healer.fatigue) return false;
    const loss = damage(raw);
    const worse = Math.max(red.missing, green.missing);
    const next = missing - Math.min(heal, worse) + loss;
    // 本轮集火不能穿甲，治疗只给缺血较多的一人。两次暴露是本轮和下一轮踏回出口，
    // 从当前较伤者的剩余装甲起算，全程不抵扣治疗；从 next 再算两轮会重复本轮。
    if (2 * loss > armor || worse + loss > armor || next > Math.min(heal, armor)) return false;
    const exposed = 2 * raw;
    const absorbed = Math.min(exposed, (armor - worse) / ratio);
    return hp - worse - Math.ceil(exposed - absorbed * (1 - ratio)) > reserve;
  }
  // 退路失联时按全程无治疗计算；最后跨房的两轮同样不抵扣治疗。
  function exitSafe(raw: number, rounds: number, linkedPath: boolean, reserve: number): boolean {
    if (!sustainable(raw) || !Number.isFinite(rounds)) return false;
    const deficit = linkedPath ? Math.max(missing, 2 * damage(raw)) : missing;
    const incoming = raw * (linkedPath ? 2 : rounds);
    const absorbed = Math.min(incoming, (armor - deficit) / ratio);
    return hp - deficit - Math.ceil(incoming - absorbed * (1 - ratio)) > reserve;
  }
  return { sustainable, canHoldExit, exitSafe };
}
