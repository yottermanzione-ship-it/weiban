import { defineConfig } from '@playwright/test';
import config from './playwright.config.js';

// Run against a tree containing the #208 announcement receipt states and #211 dialogs.
export default defineConfig({ ...config, testDir: 'test/combo' });
