const day = 86400000;
export const dayInChina = (offset = 0, time = Date.now()) =>
  new Date(time + 28800000 + day * offset).toISOString().slice(0, 10);
export function range(days = 7, time = Date.now()) {
  return {
    from: new Date(dayInChina(1 - days, time) + 'T00:00:00+08:00').toISOString(),
    to: new Date(time).toISOString(),
  };
}
export function dateField(value: unknown, withTime = false) {
  if (typeof value !== 'string' || !value) return '';
  if (!withTime) return value.slice(0, 10);
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return new Date(d.getTime() + 28800000).toISOString().slice(0, 19);
}
export const localIso = (s: string) => new Date(s + '+08:00').toISOString();
