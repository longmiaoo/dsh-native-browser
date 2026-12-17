import assert from 'node:assert/strict';
import test from 'node:test';
import { pointerMotionProgress } from '../dist/packages/extension-core/src/pointer-motion.js';

test('pointer motion keeps an intermediate first frame when the browser delays the first animation callback', () => {
  assert.equal(pointerMotionProgress(0, 420, true), 0.05);
  assert.equal(pointerMotionProgress(210, 420, true), 0.5);
  assert.equal(pointerMotionProgress(420, 420, true), 0.5);
  assert.equal(pointerMotionProgress(420, 420, false), 1);
});
