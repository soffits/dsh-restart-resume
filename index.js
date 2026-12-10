import { stat } from 'node:fs/promises';
import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { scan } from './src/resume.js';
import { decisionLog, previousRun, recordStop, stateDir, writeScanRecord } from './src/state.js';

export const name = 'dsh-restart-resume';
export const inject = ['sessionController', 'sessionQuery', 'agents', 'sessions'];

export const Config = z.object({
	enabled: z.boolean().default(true).description('Scan for cut-off turns after DSH starts.'),
	delaySeconds: z.natural().max(600).default(10)
		.description('Seconds after start before the scan, so DSH has loaded its sessions and agents.'),
	maxAgeMinutes: z.natural().min(1).max(1440).default(120).description('A turn cut longer ago than this is left alone.'),
	maxResumes: z.natural().min(1).max(10).default(3)
		.description('A session cut off again this many times in a row right after a resume is left alone.'),
	resumeGoals: z.boolean().default(true).description('Arm the active goal of a resumed session again.'),
	resumeAfterReload: z.boolean().default(true)
		.description('Also scan when a profile reload disposed this plugin in a running DSH (the subagent runtime is reloaded with it), and continue the turns that reload cut.'),
	jobMaxAgeHours: z.natural().min(1).max(168).default(24)
		.description('A session that started a background job the restart killed is looked at when it wrote within this many hours.'),
});

async function lastWrites(persistence, signal) {
	const written = new Map();
	if (persistence === undefined) return written;
	for (const snapshot of await persistence.list({ signal })) {
		const path = snapshot.location?.path;
		if (path === undefined) continue;
		try {
			written.set(snapshot.header.id, (await stat(path)).mtimeMs);
		} catch {}
	}
	return written;
}

const SCANNED = Symbol.for('dsh-restart-resume.scanned');
const UNSCANNED_SINCE = Symbol.for('dsh-restart-resume.unscanned-since');
const RELOAD_SLACK_MS = 30_000;
const PREVIOUS_STOP = Symbol.for('dsh-restart-resume.previous-stop');
const BOOT_WINDOW_S = 300;
const CLAIMS = Symbol.for('dsh-restart-resume.claims');

export function apply(ctx, config) {
	if (!config.enabled) return;
	const claims = (globalThis[CLAIMS] ??= new Map());
	ctx.provide?.('restartResume', {
		claim(kind, handler) {
			claims.set(kind, handler);
			return () => {
				if (claims.get(kind) === handler) claims.delete(kind);
			};
		},
	});
	const dir = stateDir();
	if (!(PREVIOUS_STOP in globalThis)) globalThis[PREVIOUS_STOP] = previousRun(dir);
	const bootTime = Date.now() - process.uptime() * 1000;
	ctx.effect(() => () => {
		const now = Date.now();
		recordStop(dir, now, bootTime);
		globalThis[UNSCANNED_SINCE] ??= now;
	});
	const log = decisionLog(dir);
	const scanDeps = (extra) => ({
		config,
		log,
		now: Date.now,
		listSessions: async () => {
			const signal = AbortSignal.timeout(120_000);
			const [listed, written] = await Promise.all([ctx.sessionController.list({}, signal), lastWrites(ctx.get('sessionPersistence'), signal)]);
			return listed.items.map((s) => (written.has(s.sessionId) ? { ...s, writtenAt: written.get(s.sessionId) } : s));
		},
		readSession: (id) => ctx.sessionQuery.readSession(id),
		archived: () => new Set(ctx.get('workspaceRegistry')?.archivedSessionIds ?? []),
		liveAgent: (id) => ctx.agents.get(id),
		resolveAgent: async (id) => {
			const found = await ctx.sessionController.resolveAgent(id);
			if ('error' in found) throw found.error;
			return found.agent;
		},
		subagents: ctx.get('subagents'),
		goals: ctx.get('goals'),
		createUserMessage,
		flush: (session) => ctx.sessions.flush(session),
		claims,
		...extra,
	});
	if (globalThis[SCANNED]) {
		const since = globalThis[UNSCANNED_SINCE];
		if (!config.resumeAfterReload || since === undefined) return;
		ctx.effect(() => {
			const timer = setTimeout(() => {
				globalThis[UNSCANNED_SINCE] = undefined;
				void log(`reload scan: the profile was reloaded at ${new Date(since).toISOString()}`);
				scan(scanDeps({
					cause: 'reload',
					cutNotBefore: since - RELOAD_SLACK_MS,
					previousStop: since,
					bootTime: 0,
				})).then((result) => log(`reload scan done: ${result.roots.length} root(s), ${result.children.length} subagent(s) continued, ${result.claimed.length} handed to their owner`))
					.catch((error) => log(`reload scan failed: ${String(error)}`));
			}, config.delaySeconds * 1000);
			return () => clearTimeout(timer);
		});
		return;
	}
	if (process.uptime() > BOOT_WINDOW_S) {
		void log('not at boot: no scan in this process');
		globalThis[SCANNED] = true;
		return;
	}
	const run = async () => {
		if (globalThis[SCANNED]) return;
		globalThis[SCANNED] = true;
		const startedAt = Date.now();
		const result = await scan(scanDeps({
			previousStop: globalThis[PREVIOUS_STOP].stop,
			previousStart: globalThis[PREVIOUS_STOP].start,
			bootTime,
		}));
		const iso = (ms) => new Date(ms).toISOString();
		writeScanRecord(dir, { boot: iso(bootTime), startedAt: iso(startedAt), doneAt: iso(Date.now()), ...result });
		await log(`scan done: ${result.roots.length} root(s), ${result.children.length} subagent(s) continued, ${result.claimed.length} handed to their owner`);
	};
	ctx.effect(() => {
		const timer = setTimeout(() => {
			run().catch((error) => log(`scan failed: ${String(error)}`));
		}, config.delaySeconds * 1000);
		return () => clearTimeout(timer);
	});
}
