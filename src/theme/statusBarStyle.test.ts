import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveStatusBarStyle } from './statusBarStyle';

test('status bar icons follow dark and light mode, staying light over dark hero scrims', () => {
  assert.equal(resolveStatusBarStyle('dark'), 'light');
  assert.equal(resolveStatusBarStyle('light'), 'dark');
  assert.equal(resolveStatusBarStyle('light', true), 'light');
  assert.equal(resolveStatusBarStyle('dark', true), 'light');
});
