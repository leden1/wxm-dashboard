import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveTheme, toggleTheme } from '../web/src/theme';

test('a stored theme overrides the OS preference', () => {
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('light', true), 'light');
});

test('without a stored theme the OS preference wins', () => {
  assert.equal(resolveTheme(null, true), 'dark');
  assert.equal(resolveTheme(null, false), 'light');
  // A corrupt/old localStorage value must not blank the theme.
  assert.equal(resolveTheme('sepia', true), 'dark');
  assert.equal(resolveTheme('', false), 'light');
});

test('the toggle flips between the two themes', () => {
  assert.equal(toggleTheme('light'), 'dark');
  assert.equal(toggleTheme('dark'), 'light');
});
