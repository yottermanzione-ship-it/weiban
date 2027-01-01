import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('强制提示仅用于收到通知的登录会话，较早的复验不能解除新通知', async () => {
  const memory = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    setItem: (k: string, v: string) => memory.set(k, v),
    getItem: (k: string) => memory.get(k) ?? null,
    removeItem: (k: string) => memory.delete(k),
  });
  const gate = await import('../src/data/phone-binding.js');
  const owner = { userId: 'a', sessionId: 'first' };
  const onChange = vi.fn();
  const release = gate.watchPhoneBinding(onChange);
  gate.requirePhoneBinding(owner);
  const before = gate.bindingRestriction('a:first');
  expect(before).toBeGreaterThan(0);
  expect(gate.bindingRestriction('b:first')).toBe(0);
  expect(gate.bindingRestriction('a:second')).toBe(0);
  gate.requirePhoneBinding(owner);
  const after = gate.bindingRestriction('a:first');
  expect(after).toBeGreaterThan(before);
  gate.clearBindingRestriction('a:first', before);
  gate.clearBindingRestriction('b:first', after);
  expect(gate.bindingRestriction('a:first')).toBe(after);
  expect(onChange).toHaveBeenCalledTimes(2);
  release();
  vi.resetModules();
  const restored = await import('../src/data/phone-binding.js');
  expect(restored.bindingRestriction('a:first')).toBeGreaterThan(0);
  restored.clearBindingRestriction('a:first', restored.bindingRestriction('a:first'));
  expect(restored.bindingRestriction('a:first')).toBe(0);
  expect(memory.size).toBe(0);
});
it('存储受限时仍在当前页面保持，只有当前复验可解除', async () => {
  const unavailable = () => {
    throw new Error('unavailable');
  };
  vi.stubGlobal('sessionStorage', {
    getItem: unavailable,
    setItem: unavailable,
    removeItem: unavailable,
  });
  const gate = await import('../src/data/phone-binding.js');
  gate.requirePhoneBinding({ userId: 'user', sessionId: 'sid' });
  const version = gate.bindingRestriction('user:sid');
  expect(version).toBeGreaterThan(0);
  gate.clearBindingRestriction('user:sid', version);
  expect(gate.bindingRestriction('user:sid')).toBe(0);
});
