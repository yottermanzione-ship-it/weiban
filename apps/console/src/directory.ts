import { inject, provide, onBeforeUnmount, type InjectionKey } from 'vue';
import { asText, entity, listOf, type Op, type Row } from './ops';
import { useRuntime } from './runtime';
import { actor } from './presentation';

export const directoryKey = (op: Op) =>
  (
    ({
      lookupLabels: 'userId',
      selectableUsers: 'userId',
      pickCharacter: 'characterId',
      modelLabels: 'modelKey',
      listUpstreams: 'upstreamId',
      listVoices: 'voiceId',
      listTemplates: 'templateId',
      listScenarioModes: 'id',
      scanOrders: 'id',
      listEntities: 'entityKey',
    }) as Partial<Record<Op, string>>
  )[op] || 'id';
export function directoryTitle(item: Row, op: Op) {
  return actor(item) || asText(item, 'title') || asText(item, directoryKey(op));
}
const directory: InjectionKey<(op: Op) => Promise<Map<string, string>>> = Symbol('picker');
export function useNames() {
  return inject(directory, null);
}
// 一个表单内共享一次字典读取。没有全局业务缓存，表单销毁时取消读取。
export function provideNames() {
  const { backend } = useRuntime();
  const tasks = new Map<Op, Promise<Map<string, string>>>();
  const ctrl = new AbortController();
  provide(directory, (op: Op) => {
    const existing = tasks.get(op);
    if (existing) return existing;
    if (!['listUpstreams', 'modelLabels', 'listVoices', 'listTemplates'].includes(op))
      return Promise.resolve(new Map<string, string>());
    const task = backend
      .send(op, { signal: ctrl.signal })
      .then((data) => {
        const labels = new Map<string, string>();
        for (const x of listOf(entity(data).items))
          if (!x.deletedAt) labels.set(asText(x, directoryKey(op)), directoryTitle(x, op));
        return labels;
      })
      .catch(() => {
        tasks.delete(op);
        return new Map<string, string>();
      });
    tasks.set(op, task);
    return task;
  });
  onBeforeUnmount(() => {
    ctrl.abort();
    tasks.clear();
  });
}
export const multiplePickers: Partial<Record<string, Op>> = {
  userIds: 'lookupLabels',
  characterIds: 'pickCharacter',
  modelKeys: 'modelLabels',
  upstreamIds: 'listUpstreams',
};
