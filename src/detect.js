export const NOTICE_KIND = 'restart-resume';

const ACTIVITY = new Set(['turn/start']);

export function endKind(event) {
	const reason = event?.data?.reason;
	if (reason?.kind === 'aborted') return reason.reason?.kind ?? 'aborted';
	return reason?.kind;
}

export function lastCut(events) {
	const waiting = [];
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const event = events[i];
		if (ACTIVITY.has(event.type)) return undefined;
		if (event.type === 'agent/inbox/spliced')
			for (const m of event.data?.inserted ?? []) if (m?.source?.kind) waiting.push(m.source.kind);
		if (event.type === 'turn/end')
			return { seq: event.seq, time: event.time ?? 0, turn: event.data?.turn, kind: endKind(event), index: i, waiting };
	}
	return undefined;
}

export const shutdownCut = (kind) => kind === 'interrupted' || kind === 'disposed';

function turnStartBefore(events, endIndex) {
	for (let i = endIndex - 1; i >= 0; i -= 1) if (events[i].type === 'turn/start') return i;
	return -1;
}

const CONTEXT_KINDS = new Set(['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'compact-checkpoint', 'message-context', 'telegram-post']);

export function turnSources(events, endIndex) {
	const start = turnStartBefore(events, endIndex);
	const kinds = [];
	for (let i = start + 1; i < endIndex; i += 1) {
		const event = events[i];
		if (event.type !== 'user/message') continue;
		const kind = event.data?.source?.kind;
		if (kind !== undefined && !CONTEXT_KINDS.has(kind)) kinds.push(kind);
	}
	return kinds;
}

export function turnPrincipal(events, endIndex) {
	const start = turnStartBefore(events, endIndex);
	for (let i = start + 1; i < endIndex; i += 1) {
		const event = events[i];
		if (event.type !== 'user/message') continue;
		const source = event.data?.source;
		if (source?.kind !== undefined && !CONTEXT_KINDS.has(source.kind)) return source.principal;
	}
	return undefined;
}

const WRITTEN_KINDS = new Set(['user', 'agent-message']);

export function unreadMessages(events, cut, previousStop = cut.time) {
	if (cut.kind !== 'disposed') return [];
	const queues = { 'next-turn': [], 'next-step': [] };
	let claimed = [];
	let cleared = [];
	for (const event of events.slice(0, cut.index)) {
		if (event.type === 'turn/start' || event.type === 'step/start') {
			claimed = [];
			cleared = [];
		}
		if (event.type !== 'agent/inbox/spliced') continue;
		const { target, start, removedCount = 0, inserted, outcome } = event.data;
		const removed = queues[target].splice(start, removedCount, ...inserted);
		if (outcome !== 'canceled') claimed.push(...removed);
		else if (inserted.length === 0 && Math.abs(event.time - previousStop) <= SAME_CUT_MS) cleared.push(...removed);
	}
	const queued = new Set(Object.values(queues).flat().map((message) => message.id));
	return [...claimed, ...cleared].filter((message) => WRITTEN_KINDS.has(message.source?.kind) && !queued.has(message.id));
}

function neverStepped(events, cut) {
	return !events.slice(turnStartBefore(events, cut.index), cut.index).some((event) => event.type === 'step/start');
}

export function resumeStreak(events) {
	let streak = 0;
	let end = events.length;
	for (;;) {
		let endIndex = -1;
		for (let i = end - 1; i >= 0; i -= 1)
			if (events[i].type === 'turn/end') {
				endIndex = i;
				break;
			}
		if (endIndex < 0) return streak;
		if (!shutdownCut(endKind(events[endIndex]))) return streak;
		if (!turnSources(events, endIndex).includes(NOTICE_KIND)) return streak;
		streak += 1;
		end = turnStartBefore(events, endIndex);
		if (end < 0) return streak;
	}
}

export const JOB_STOP_WINDOW_MS = 120_000;

export function lostJobs(events, bootTime, previousStop, previousStart) {
	const open = new Map();
	const killed = [];
	for (const event of events) {
		const data = event.data ?? {};
		if (event.type === 'user/message' && data.source?.kind === NOTICE_KIND) {
			const text = (data.content ?? []).map((part) => part?.text ?? '').join(' ');
			for (const id of [...open.keys()]) if (text.includes(id)) open.delete(id);
			continue;
		}
		if (event.type === 'job/registered' && data.jobId) open.set(data.jobId, data);
		else if (event.type === 'job/settled' && open.has(data.jobId)) {
			const job = open.get(data.jobId);
			open.delete(data.jobId);
			const atStop = previousStop !== undefined && Math.abs((data.finishedAt ?? event.time ?? 0) - previousStop) <= JOB_STOP_WINDOW_MS;
			if (data.cause === 'teardown' && atStop) killed.push(job);
		}
	}
	const cuts = cutTurns(events);
	const tail = lastCut(events);
	const tailCut = tail !== undefined && cuts.length > 0 && cuts[cuts.length - 1].end === tail.time ? cuts[cuts.length - 1] : undefined;
	const olderCut = Math.max(0, ...cuts.filter((c) => c !== tailCut).map((c) => c.end));
	const ofPreviousProcess = (job) => {
		const at = job.startedAt ?? 0;
		if (at >= bootTime || at < olderCut) return false;
		return previousStart === undefined || at >= previousStart;
	};
	return [...killed, ...[...open.values()].filter(ofPreviousProcess)]
		.map((job) => ({ id: job.jobId, label: String(job.label ?? '').split(/\s+/).join(' ').trim().slice(0, 160) }));
}

function cutTurns(events) {
	const out = [];
	let start = 0;
	for (const event of events) {
		if (event.type === 'turn/start') start = event.time ?? 0;
		else if (event.type === 'turn/end' && (shutdownCut(endKind(event)) || endKind(event) === 'parent'))
			out.push({ start, end: event.time ?? 0 });
	}
	return out;
}

function lastTurnStart(events) {
	for (let i = events.length - 1; i >= 0; i -= 1) if (events[i].type === 'turn/start') return events[i].time ?? 0;
	return 0;
}

function noticeWaiting(events) {
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const event = events[i];
		if (event.type === 'turn/start' || event.type === 'turn/end') return false;
		if (event.type === 'agent/inbox/spliced' && (event.data?.inserted ?? []).some((m) => m?.source?.kind === NOTICE_KIND)) return true;
	}
	return false;
}

function openTurn(events) {
	for (let i = events.length - 1; i >= 0; i -= 1) {
		if (events[i].type === 'turn/end') return undefined;
		if (events[i].type === 'turn/start') return events[i].data?.turn;
	}
	return undefined;
}

function closeOpenTurn(events, bootTime, previousStop, previousStart) {
	const turn = openTurn(events);
	if (turn === undefined) return { events };
	const last = events[events.length - 1];
	const written = last.time ?? 0;
	if (written >= bootTime) return { events, running: true };
	const ranUntilStop = previousStop > written && lastTurnStart(events) >= previousStart;
	const end = { type: 'turn/end', seq: last.seq + 1, time: ranUntilStop ? previousStop : written, data: { turn, reason: { kind: 'interrupted' } } };
	return { events: [...events, end], closed: true };
}

export function assess({ header, events: logged, now, maxAgeMs, maxResumes, bootTime = now, previousStop, previousStart, cutNotBefore }) {
	const { events, running, closed } = closeOpenTurn(logged, bootTime, previousStop, previousStart);
	if (running) return { resume: false, why: 'its turn is open and was written in this process' };
	const child = header.origin === 'subagent' && Boolean(header.parentSession);
	const jobs = lostJobs(events, bootTime, previousStop, previousStart);
	const tail = lastCut(events);
	const cut = closed ? { ...tail, open: true } : tail;
	const turnCut = cut !== undefined && (shutdownCut(cut.kind) || (child && cut.kind === 'parent'));
	if (!turnCut) {
		if (jobs.length > 0 && lastTurnStart(events) < bootTime && !noticeWaiting(events))
			return child ? { resume: true, child, parentId: header.parentSession, jobs } : { resume: true, child, jobs };
		if (cut === undefined) return { resume: false, why: 'no turn has ended yet' };
		return { resume: false, why: `last turn ended ${cut.kind}` };
	}
	const unread = child ? [] : unreadMessages(events, cut, previousStop);
	if (now - cut.time > maxAgeMs && unread.length === 0) return { resume: false, why: 'cut too long ago' };
	if (cutNotBefore !== undefined && cut.time < cutNotBefore) return { resume: false, why: 'cut before the reload' };
	if (cut.waiting.includes(NOTICE_KIND)) return { resume: false, why: 'a resume notice is already waiting' };
	if (resumeStreak(events) >= maxResumes)
		return { resume: false, why: `already resumed ${maxResumes} times in a row` };
	if (child) return { resume: true, child, parentId: header.parentSession, cut, jobs };
	const unstarted = neverStepped(events, cut);
	const principal = turnPrincipal(events, cut.index) ?? (unstarted ? unread[0]?.source.principal : undefined);
	return {
		resume: true, child, cut, jobs,
		...(principal === undefined ? {} : { principal }),
		...(unread.length === 0 ? {} : { unread, unstarted }),
	};
}

export const SAME_CUT_MS = 5_000;
export const STOP_WINDOW_MS = 120_000;

export function parentShutDown(parentEvents, childCutTime, previousStop) {
	let nearest;
	for (const event of parentEvents) {
		if (event.type !== 'turn/end') continue;
		const reason = event.data?.reason?.kind;
		if (reason !== 'aborted' && reason !== 'interrupted') continue;
		const gap = Math.abs((event.time ?? 0) - childCutTime);
		if (gap <= SAME_CUT_MS && (nearest === undefined || gap < nearest.gap)) nearest = { gap, event };
	}
	if (nearest !== undefined) return shutdownCut(endKind(nearest.event));
	return previousStop !== undefined && Math.abs(previousStop - childCutTime) <= STOP_WINDOW_MS;
}
