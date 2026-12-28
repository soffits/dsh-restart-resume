import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assess } from '../src/detect.js';

const STOP = 1_000_000;
const message = (id, source = { kind: 'user', rpcId: id }) => ({ id, role: 'user', content: [{ type: 'text', text: id }], source });
const put = (time, inserted, target = 'next-turn', start = 0) => ({ type: 'agent/inbox/spliced', time, data: { target, start, inserted } });
const take = (time, removedCount = 1, target = 'next-turn', start = 0) => ({ type: 'agent/inbox/spliced', time, data: { target, start, removedCount, inserted: [] } });
const cancel = (...args) => {
	const event = take(...args);
	return { ...event, data: { ...event.data, outcome: 'canceled' } };
};
const start = (time) => ({ type: 'turn/start', time, data: { turn: 1 } });
const step = (time) => ({ type: 'step/start', time, data: { turn: 1, step: 1 } });
const end = (time, reason = { kind: 'aborted', reason: { kind: 'disposed' } }) => ({ type: 'turn/end', time, data: { turn: 1, reason } });
const judge = (events, options = {}) => assess({
	header: {}, events: events.map((event, seq) => ({ seq, ...event })), now: STOP + 10_000, bootTime: STOP + 5_000,
	previousStop: STOP, maxAgeMs: 120 * 60_000, maxResumes: 3, ...options,
});
const ids = (verdict) => verdict.unread?.map((m) => m.id);

test('a message taken by a turn that never reached a step is unread', () => {
	const verdict = judge([put(STOP - 300, [message('a')]), start(STOP - 299), take(STOP - 298), end(STOP + 50)]);
	assert.equal(verdict.resume, true);
	assert.equal(verdict.unstarted, true);
	assert.deepEqual(ids(verdict), ['a']);
});

test('messages the stop cleared behind a running turn are unread, in the order they were written', () => {
	const verdict = judge([
		put(STOP - 9000, [message('read')]), start(STOP - 8999), take(STOP - 8998), step(STOP - 8000),
		put(STOP - 5000, [message('b')], 'next-step'), put(STOP - 4000, [message('c')]),
		cancel(STOP - 40, 1, 'next-step'), cancel(STOP - 40), end(STOP - 20),
	]);
	assert.equal(verdict.unstarted, false);
	assert.deepEqual(ids(verdict), ['b', 'c']);
});

test('a message withdrawn or steered into the model before the stop stays gone', () => {
	const verdict = judge([start(STOP - 60_000), step(STOP - 59_000), put(STOP - 30_000, [message('a')]), cancel(STOP - 28_000), end(STOP)]);
	assert.equal(ids(verdict), undefined);
	const earlierStep = judge([start(STOP - 4000), put(STOP - 3000, [message('a')]), cancel(STOP - 2000), step(STOP - 1000), end(STOP)]);
	assert.equal(ids(earlierStep), undefined);
});

test('what DSH keeps or returns itself is not put back twice', () => {
	const hard = judge([put(STOP - 300, [message('a')]), start(STOP - 299), take(STOP - 298), end(STOP, { kind: 'interrupted' })]);
	assert.equal(hard.resume, true);
	assert.equal(ids(hard), undefined);
	const returned = judge([put(STOP - 300, [message('a')]), start(STOP - 299), take(STOP - 298), put(STOP, [message('a')]), end(STOP)]);
	assert.equal(ids(returned), undefined);
});

test('a stop by a person puts nothing back', () => {
	const verdict = judge([put(STOP - 300, [message('a')]), start(STOP - 299), take(STOP - 298), end(STOP, { kind: 'aborted', reason: { kind: 'user' } })]);
	assert.equal(verdict.resume, false);
});

test('only what somebody wrote is put back', () => {
	const verdict = judge([
		start(STOP - 500), step(STOP - 499),
		put(STOP - 300, [message('n', { kind: 'subagent-settled' }), message('i', { kind: 'agent-instructions' }), message('h', { kind: 'agent-message' })], 'next-step'),
		cancel(STOP - 40, 3, 'next-step'), end(STOP),
	]);
	assert.deepEqual(ids(verdict), ['h']);
});

test('an unread message outlives the age limit of a cut turn', () => {
	const events = [put(STOP - 300, [message('a')]), start(STOP - 299), take(STOP - 298), end(STOP)];
	assert.deepEqual(ids(judge(events, { now: STOP + 5 * 3_600_000 })), ['a']);
});

test('a scheduled prompt cut before its first step names its job', () => {
	const principal = { kind: 'cron-job', id: 'job-1' };
	const verdict = judge([put(STOP - 300, [message('p', { kind: 'user', principal })]), start(STOP - 299), take(STOP - 298), end(STOP)]);
	assert.deepEqual(verdict.principal, principal);
});
