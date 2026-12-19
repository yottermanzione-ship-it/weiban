import { entity, type Op, type Row } from './ops';

// 与服务端 ALL_SCENARIOS 和 modelUses 对齐。相同的名字仍然可以是模型能力或计价单位。
export const retiredScenario = (key: unknown) => key === 'vision' || key === 'image_generation';
export const retiredUse = (group: string, key: string) =>
  (group === 'recommended' && retiredScenario(key)) ||
  (group === 'internal' && (key === 'adult_check' || key === 'planner'));

export function availableOptions(op: Op, key: string, values: unknown[]) {
  if ((op === 'upsertModel' && key === 'scenarios') || (op === 'modelPage' && key === 'scenario'))
    return values.filter((v) => !retiredScenario(v));
  return values;
}

// 表单、旧草稿和高级编辑共用。兼容键不能用一次成功回执冒充已生效的配置。
export function modelForm(op: Op, source: Row) {
  if (op === 'upsertModel') {
    const row = { ...source };
    delete row.defaultFor;
    return row;
  }
  if (op !== 'updateScenarioSettings') return source;
  const row = { ...source };
  for (const group of ['recommended', 'internal']) {
    const original = entity(source[group]);
    if (Object.keys(original).length)
      row[group] = Object.fromEntries(
        Object.entries(original).filter(([key]) => !retiredUse(group, key)),
      );
  }
  return row;
}

export function obsoleteChoice(op: Op, data: Row, base: Row) {
  if (op === 'upsertModel') {
    if (
      data.defaultFor !== undefined &&
      (!Array.isArray(data.defaultFor) || data.defaultFor.length)
    )
      return '「默认场景」已停用，请在「场景推荐」中分配模型。';
    const previous = Array.isArray(base.scenarios) ? base.scenarios : [];
    if (
      Array.isArray(data.scenarios) &&
      data.scenarios.some((k) => retiredScenario(k) && !previous.includes(k))
    )
      return '图片理解和图片生成不再单独分配模型。请在「能力」里设置图片理解。';
  }
  if (
    op === 'updateScenarioSettings' &&
    ['recommended', 'internal'].some((g) =>
      Object.keys(entity(data[g])).some((k) => retiredUse(g, k)),
    )
  )
    return '包含已停用的场景。请移除旧选项，图片识别跟随聊天模型。';
  return '';
}
