import { expect, it } from 'vitest';
import { ChunkLoadError, loadChunk, RouteBoundary } from '../src/app/route-boundary.js';

it.each([
  'Failed to fetch dynamically imported module: https://fixture.invalid/assets/a.js',
  'Importing a module script failed.',
  'error loading dynamically imported module: https://fixture.invalid/assets/a.js',
])('分块错误只替换当前路由 %s', async (message) => {
  const error = await loadChunk(() => Promise.reject(new TypeError(message))).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ChunkLoadError);
  expect(RouteBoundary.getDerivedStateFromError(error)).toEqual({ failed: true });
});

it('普通渲染异常或模块初始化失败仍交全局处理', async () => {
  const bug = new TypeError('cannot read property of undefined');
  await expect(loadChunk(() => Promise.reject(bug))).rejects.toBe(bug);
  expect(() => RouteBoundary.getDerivedStateFromError(bug)).toThrow(bug);
  expect(() =>
    RouteBoundary.getDerivedStateFromError(new TypeError('Importing a module script failed.')),
  ).toThrow();
});
