// 封面不依赖昵称、认识天数和本地缓存。固定编号让同一角色在新设备和再次添加后仍看到同一幅风景。
const sources = import.meta.glob<string>('../art/landscapes/*.svg', {
  eager: true,
  query: '?url&no-inline',
  import: 'default',
});
const bySlot = new Map(
  Object.entries(sources).map(([file, url]) => [Number(file.split('/').pop()!.slice(0, 2)), url]),
);
export function landscapeIndex(id: string) {
  let seed = 71;
  for (const letter of id) seed = Math.imul(seed ^ letter.charCodeAt(0), 16777619) >>> 0;
  return (seed ^ (seed >>> 16)) >>> 0;
}
export function landscape(characterId?: string) {
  const slot = characterId ? landscapeIndex(characterId) % 20 : 0;
  return landscapeAt(slot);
}
export function landscapeAt(slot: number) {
  return bySlot.get(slot) ?? bySlot.get(0);
}
