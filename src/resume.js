import { assess, NOTICE_KIND, parentShutDown } from './detect.js';

const CAUSES = {
	restart: { what: 'The harness restarted', down: 'the harness was down (a tool server not connected, a connection refused)' },
	reload: { what: 'Part of the harness was reloaded after a profile change', down: 'the reload ran (a tool server not connected, a connection refused)' },
};

export function cutText(cause, child) {
	const { what, down } = CAUSES[cause];
	return child
		? `[Restart Resume] ${what} while you were working, and your turn was cut off. `
			+ 'Continue your task from where it stopped and report to your parent as before. A tool call that was cut off '
			+ `may or may not have taken effect: check its effects before running it again. Tool calls that failed while ${down} work again now.`
		: `[Restart Resume] ${what} while this turn was running, and the turn was cut off. `
			+ 'Continue the task from where it stopped. A tool call that was cut off may or may not have taken effect: '
			+ `check its effects before running it again. Tool calls that failed while ${down} work again now.`;
}

export const ROOT_TEXT = cutText('restart', false);
export const CHILD_TEXT = cutText('restart', true);

export function jobsText(jobs, child) {
	const list = jobs.map((job) => `${job.id} (${job.label || 'no label'})`).join('; ');
	const one = jobs.length === 1;
	return `[Restart Resume] The harness restarted while ${one ? 'a background job' : 'background jobs'} of ${child ? 'yours' : 'this session'} `
		+ `${one ? 'was' : 'were'} running, and the restart killed ${one ? 'it' : 'them'}: ${list}. `
		+ `${one ? 'It' : 'They'} will not report back. Check what ${one ? 'it was' : 'each was'} doing or waiting for, `
		+ `and start again what still matters${child ? ', then report to your parent as before' : ''}.`;
}

export function unreadText(cause, count) {
	const one = count === 1;
	return `[Restart Resume] ${CAUSES[cause].what} before you had read the ${one ? 'message' : `${count} messages`} just above this notice. `
		+ `Read ${one ? 'it' : 'them'} as new and answer ${one ? 'it' : 'them'} now.`;
}

export function noticeTexts(item, cause = 'restart') {
	const texts = [];
	if (item.cut && !(item.unread && item.unstarted)) texts.push(cutText(cause, item.child));
	if (item.unread) texts.push(unreadText(cause, item.unread.length));
	if (item.jobs?.length) texts.push(jobsText(item.jobs, item.child));
	return texts;
}

function what(item) {
	const parts = [];
	if (item.cut) parts.push(`turn ${item.cut.turn} ${item.cut.open ? 'left open' : `ended ${item.cut.kind}`}`);
	if (item.unread) parts.push(`${item.unread.length} unread message(s) put back`);
	if (item.jobs?.length) parts.push(`lost job(s) ${item.jobs.map((job) => job.id).join(', ')}`);
	return parts.join('; ');
}

export function childrenText(ids) {
	const one = ids.length === 1;
	return `[Restart Resume] The harness also continued ${one ? 'this subagent' : 'these subagents'} of yours where `
		+ `${one ? 'it' : 'they'} stopped: ${ids.join(', ')}. ${one ? 'Its result comes' : 'Their results come'} back `
		+ 'to you as a message when finished; do not send the task again.';
}

export async function scan(deps) {
	const { config, log } = deps;
	const now = deps.now();
	const maxAgeMs = config.maxAgeMinutes * 60_000;
	const listAgeMs = Math.max(maxAgeMs, (config.jobMaxAgeHours ?? 24) * 3_600_000);
	const listed = await deps.listSessions();
	const summaries = listed.filter((s) => now - lastWrite(s) <= listAgeMs + 5 * 60_000);
	const stop = deps.previousStop === undefined ? 'unknown' : new Date(deps.previousStop).toISOString();
	await log(`scan: ${summaries.length} of ${listed.length} sessions changed recently; previous DSH stop ${stop}`);
	const archived = deps.archived();
	const skipped = [];
	const skip = async (id, why) => {
		skipped.push({ id, why });
		await log(`skip ${id}: ${why}`);
	};
	for (const s of summaries.filter((s) => s.running)) await skip(s.sessionId, 'a turn runs in this process');
	const wanted = summaries.filter((s) => !s.running && !(s.parentSessionId === undefined && archived.has(s.sessionId)));
	const read = limited(READ_CONCURRENCY, deps.readSession);
	const judge = (snapshot) => assess({
		header: snapshot.session,
		events: snapshot.events,
		now,
		maxAgeMs,
		maxResumes: config.maxResumes,
		bootTime: deps.bootTime ?? now,
		previousStop: deps.previousStop,
		previousStart: deps.previousStart,
		cutNotBefore: deps.cutNotBefore,
	});
	const outcome = { roots: [], children: [], claimed: [], skipped };
	const each = { read, judge, skip, outcome };
	await Promise.all(families(wanted, listed).map((ids) => continueFamily(deps, ids, each)));
	return outcome;
}

function families(wanted, listed) {
	const parentOf = new Map(listed.map((s) => [s.sessionId, s.parentSessionId]));
	const topOf = (id) => {
		const seen = new Set();
		let top = id;
		while (parentOf.get(top) !== undefined && !seen.has(top)) {
			seen.add(top);
			top = parentOf.get(top);
		}
		return top;
	};
	const byTop = new Map();
	for (const summary of [...wanted].sort((a, b) => lastWrite(b) - lastWrite(a))) {
		const top = topOf(summary.sessionId);
		byTop.set(top, [...(byTop.get(top) ?? []), summary.sessionId]);
	}
	return [...byTop.values()];
}

async function continueFamily(deps, ids, { read, judge, skip, outcome }) {
	const snapshots = new Map();
	const snapshotOf = (id) => {
		if (!snapshots.has(id)) snapshots.set(id, read(id));
		return snapshots.get(id);
	};
	const plan = (await Promise.all(ids.map((id) => verdictOf(deps, id, { snapshotOf, judge, skip })))).filter((item) => item !== undefined);

	const continuedByParent = new Map();
	for (const item of plan.filter((p) => p.child)) {
		if (await resumeChild(deps, item, skip)) {
			outcome.children.push(item.id);
			continuedByParent.set(item.parentId, [...(continuedByParent.get(item.parentId) ?? []), item.id]);
		}
	}
	for (const item of plan.filter((p) => !p.child)) {
		const handler = item.cut && item.principal?.kind !== undefined ? deps.claims?.get(item.principal.kind) : undefined;
		if (handler !== undefined) {
			if (await handOver(deps, item, handler, skip)) outcome.claimed.push(item.id);
			const unread = item.unread?.filter((message) => message.source.principal?.kind !== item.principal.kind) ?? [];
			if (unread.length > 0) await resumeRoot(deps, { id: item.id, child: false, unread }, undefined, skip);
			continue;
		}
		if (await resumeRoot(deps, item, continuedByParent.get(item.id), skip)) {
			outcome.roots.push(item.id);
			continuedByParent.delete(item.id);
		}
	}
	for (const [parentId, children] of continuedByParent) await tellParent(deps, parentId, children);
}

async function verdictOf(deps, id, { snapshotOf, judge, skip }) {
	let verdict;
	try {
		verdict = judge(await snapshotOf(id));
	} catch (error) {
		await skip(id, `log unreadable: ${String(error)}`);
		return undefined;
	}
	if (!verdict.resume) {
		if (verdict.why !== 'no turn has ended yet' && !verdict.why.startsWith('last turn ended completed')) await skip(id, verdict.why);
		return undefined;
	}
	if (verdict.child && verdict.cut?.kind === 'parent') {
		let parent;
		try {
			parent = await snapshotOf(verdict.parentId);
		} catch (error) {
			await skip(id, `parent ${verdict.parentId} unreadable: ${String(error)}`);
			return undefined;
		}
		if (!parentShutDown(parent.events, verdict.cut.time, deps.previousStop)) {
			await skip(id, 'its parent was stopped, not shut down');
			return undefined;
		}
	}
	return { id, ...verdict };
}

const lastWrite = (summary) => Math.max(summary.updatedAt ?? 0, summary.writtenAt ?? 0);

const READ_CONCURRENCY = 2;

function limited(limit, fn) {
	const waiting = [];
	let free = limit;
	return async (...args) => {
		if (free > 0) free -= 1;
		else await new Promise((go) => waiting.push(go));
		try {
			return await fn(...args);
		} finally {
			const go = waiting.shift();
			if (go) go();
			else free += 1;
		}
	};
}

async function handOver(deps, item, handler, skip) {
	const kind = item.principal.kind;
	try {
		const answer = await handler({ sessionId: item.id, principal: item.principal, cut: item.cut, jobs: item.jobs });
		if (answer?.continued) {
			await deps.log(`handed ${item.id} to its ${kind} owner, which continued it (${what(item)})`);
			return true;
		}
		await skip(item.id, `its ${kind} owner did not continue it: ${answer?.why ?? 'no reason given'}`);
	} catch (error) {
		await skip(item.id, `its ${kind} owner failed: ${String(error)}`);
	}
	return false;
}

async function agentOf(deps, id) {
	const live = deps.liveAgent(id);
	if (live !== undefined) return live;
	return deps.resolveAgent(id);
}

function notice(deps, texts) {
	return deps.createUserMessage({
		content: texts.map((text) => ({ type: 'text', text })),
		source: { kind: NOTICE_KIND, form: 'notice', summary: texts[0] },
	});
}

async function resumeRoot(deps, item, children, skip) {
	const { log } = deps;
	try {
		const agent = await agentOf(deps, item.id);
		const texts = noticeTexts(item, deps.cause);
		const message = notice(deps, children ? [...texts, childrenText(children)] : texts);
		const running = agent.status === 'running';
		for (const unread of item.unread ?? []) agent.inject(unread);
		if (running) agent.steer(message);
		else agent.followup(message);
		if (deps.flush && !(await deps.flush(agent.session))) throw new Error('the session log did not take the notice');
		await log(`resumed ${item.id}${running ? ' (into its running turn)' : ''} (${what(item)})${children ? `, told of ${children.join(', ')}` : ''}`);
		rearmGoal(deps, agent, item.id);
		return true;
	} catch (error) {
		await skip(item.id, `resume failed: ${String(error)}`);
		return false;
	}
}

async function resumeChild(deps, item, skip) {
	const { log } = deps;
	if (deps.liveAgent(item.id)?.status === 'running') {
		await skip(item.id, 'a turn already runs');
		return false;
	}
	if (deps.subagents === undefined) {
		await skip(item.id, 'no subagent service to reach it through');
		return false;
	}
	try {
		const parent = await agentOf(deps, item.parentId);
		const content = noticeTexts(item, deps.cause).map((text) => ({ type: 'text', text }));
		await deps.subagents.sendMessage(parent, item.id, content, { signal: AbortSignal.timeout(30_000) });
		await log(`resumed ${item.id} through parent ${item.parentId} (${what(item)})`);
		return true;
	} catch (error) {
		await skip(item.id, `resume through parent ${item.parentId} failed: ${String(error)}`);
		return false;
	}
}

async function tellParent(deps, parentId, ids) {
	const agent = deps.liveAgent(parentId);
	if (agent?.status !== 'running') return;
	try {
		agent.steer(notice(deps, [childrenText(ids)]));
		await deps.log(`told running parent ${parentId} of ${ids.join(', ')}`);
	} catch (error) {
		await deps.log(`telling parent ${parentId} failed: ${String(error)}`);
	}
}

function rearmGoal(deps, agent, id) {
	const goals = deps.goals;
	if (goals === undefined || !deps.config.resumeGoals) return;
	try {
		const goal = goals.get(agent);
		if (goal === undefined || goal.phase !== 'active' || goal.activation !== 'disarmed') return;
		if (goal.roundsStarted >= goal.maxGoalRounds) return;
		goals.resume(agent, { id: goal.id, revision: goal.revision });
		void deps.log(`re-armed goal ${goal.id} of ${id}`);
	} catch (error) {
		void deps.log(`goal re-arm for ${id} failed: ${String(error)}`);
	}
}
