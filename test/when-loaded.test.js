import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { whenLoaded } from '../src/when-loaded.js';

const LONG_MS = 60_000;

test('runs once as soon as the loader has settled', async () => {
	let runs = 0;
	whenLoaded({ await: async () => {} }, LONG_MS, () => (runs += 1));
	assert.equal(runs, 0);
	await sleep(5);
	assert.equal(runs, 1);
});

test('runs when the wait for the loader fails', async () => {
	let runs = 0;
	whenLoaded({ await: async () => { throw new Error('a plugin failed to load'); } }, LONG_MS, () => (runs += 1));
	await sleep(5);
	assert.equal(runs, 1);
});

test('runs after the longest wait when loading never ends, or there is no loader', async () => {
	let runs = 0;
	whenLoaded({ await: () => new Promise(() => {}) }, 10, () => (runs += 1));
	whenLoaded(undefined, 10, () => (runs += 1));
	await sleep(50);
	assert.equal(runs, 2);
});

test('does not run once disposed', async () => {
	let runs = 0;
	whenLoaded({ await: async () => {} }, 10, () => (runs += 1))();
	await sleep(50);
	assert.equal(runs, 0);
});
