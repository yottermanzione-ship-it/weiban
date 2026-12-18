import { defineConfig } from '@playwright/test';

// 只连接本机已启动的隔离夹具。测试本身不启动服务器，也不重置任何数据库。
export default defineConfig({
  testDir: './test',
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5196',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1360, height: 860 },
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
