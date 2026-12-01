import { expect, it } from 'vitest';
import { CallTurnTiming } from '../src/features/call-turn-timing.js';

it('只测每轮的第一段回复，快速首音后的长回复不会变成慢通话', () => {
  const timing = new CallTurnTiming();
  timing.input(0, true);
  timing.input(60, false);
  expect(timing.firstAudio(300)).toBeUndefined();
  expect(timing.firstAudio(1800)).toBeUndefined();
  timing.input(3000, false);
  timing.input(5000, true);
  timing.input(5050, true);
  timing.input(5130, false);
  expect(timing.firstAudio(6250)).toEqual({ stopToAudioMs: 1200, uploadGapMs: 80 });
  expect(timing.firstAudio(8000)).toBeUndefined();
});
