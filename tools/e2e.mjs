#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const mode = process.argv.includes('kill') ? 'kill' : 'term';
const keep = process.argv.includes('--keep');
const idle = process.argv.includes('idle');
const unread = process.argv.includes('unread');
const option = (name) => Number(process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? 0);
const others = option('others');
const recent = option('recent');
const root = join(REPO, '.e2e', `run-${mode}${idle ? '-idle' : ''}${unread ? '-unread' : ''}-${Date.now()}`);
const home = join(root, 'home');
const state = join(root, 'state');
const work = join(root, 'work');
const modelLog = join(root, 'model.jsonl');
mkdirSync(work, { recursive: true });
mkdirSync(state, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (line) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}] ${line}`);

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).map((p) => p.text ?? '').join(''));

function decide(body) {
	const messages = body.messages ?? [];
	const all = messages.map((m) => textOf(m.content)).join('\n');
	const users = messages.filter((m) => m.role === 'user');
	const lastUser = textOf(users.at(-1)?.content);
	const last = messages.at(-1);
	const toolNames = (body.tools ?? []).map((t) => t.function?.name);
	if (all.includes('E2E-LATE')) return { who: 'late', text: 'LATE', heard: ['E2E-LATE-CLAIMED', 'E2E-LATE-QUEUED'].filter((word) => all.includes(word)) };
	if (all.includes('E2E-CHILD')) {
		if (lastUser.includes('[Restart Resume]') && last?.role === 'user') return { who: 'child', text: 'CHILD-RESUMED-OK' };
		if (!messages.some((m) => m.tool_calls?.length)) return { who: 'child', tool: ['bash', { command: 'sleep 600', description: 'wait' }] };
		return { who: 'child', text: 'child done' };
	}
	if (all.includes('E2E-ROOT')) {
		if (last?.role === 'user' && lastUser.includes('[Restart Resume]')) return { who: 'root', text: 'ROOT-RESUMED-OK' };
		if (last?.role === 'user' && lastUser.includes('CHILD-RESUMED-OK')) return { who: 'root', text: 'ROOT-SAW-CHILD' };
		const calls = messages.flatMap((m) => m.tool_calls ?? []).map((c) => c.function?.name);
		if (!calls.includes('subagent'))
			return { who: 'root', tool: ['subagent', { description: 'e2e child', prompt: 'E2E-CHILD: wait for the job, then answer.' }], toolNames };
		if (!calls.includes('bash') && !idle) return { who: 'root', tool: ['bash', { command: 'sleep 600', description: 'wait' }] };
		return { who: 'root', text: 'root idle' };
	}
	return { who: 'other', text: 'Title' };
}

function stream(res, decision) {
	res.writeHead(200, { 'content-type': 'text/event-stream' });
	const chunk = (delta, finish = null) =>
		res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm1', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
	if (decision.tool) {
		const [name, args] = decision.tool;
		chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
		chunk({}, 'tool_calls');
	} else {
		chunk({ role: 'assistant', content: decision.text });
		chunk({}, 'stop');
	}
	res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm1', choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
	res.end('data: [DONE]\n\n');
}

const server = createServer((req, res) => {
	let raw = '';
	req.on('data', (c) => (raw += c));
	req.on('end', () => {
		if (req.url?.endsWith('/models')) {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data: [{ id: 'm1', object: 'model' }] }));
			return;
		}
		let body = {};
		try {
			body = JSON.parse(raw);
		} catch {
		}
		const decision = decide(body);
		appendFileSync(modelLog, `${JSON.stringify({ at: Date.now(), ...decision, toolNames: undefined })}\n`);
		stream(res, decision);
	});
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const modelPort = server.address().port;

const env = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	LANG: 'C.UTF-8',
	DSH_HOME: home,
	E2E_MODEL_KEY: 'none',
	DSH_RESTART_RESUME_STATE_DIR: state,
};
execFileSync('dsh', ['--profile', 'acp', '--dump-config'], { env, stdio: 'ignore' });
const profile = join(home, 'profiles', 'acp');
const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'));
manifest.dsh.profile.bundles.push('@soffits/dsh-restart-resume');
writeFileSync(join(profile, 'package.json'), JSON.stringify(manifest, null, 2));
mkdirSync(join(profile, 'node_modules', '@soffits'), { recursive: true });
symlinkSync(REPO, join(profile, 'node_modules', '@soffits', 'dsh-restart-resume'));

const freePort = () =>
	new Promise((done) => {
		const s = createServer();
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => done(port));
		});
	});
const MAX_WAIT_S = 30;
const broken = join(profile, 'node_modules', 'e2e-broken');
mkdirSync(broken);
writeFileSync(join(broken, 'package.json'), JSON.stringify({ name: 'e2e-broken', version: '1.0.0', type: 'module', main: 'index.js' }));
writeFileSync(join(broken, 'index.js'), "export const name = 'e2e-broken';\nexport async function apply() {\n\tthrow new Error('e2e: this plugin fails to load');\n}\n");
const sender = join(profile, 'node_modules', 'e2e-sender');
mkdirSync(sender);
writeFileSync(join(sender, 'package.json'), JSON.stringify({ name: 'e2e-sender', version: '1.0.0', type: 'module', main: 'index.js' }));
writeFileSync(join(sender, 'index.js'), `import { existsSync, readFileSync, rmSync } from 'node:fs';
export const name = 'e2e-sender';
export const inject = ['agents'];
export function apply(ctx) {
	const file = ${JSON.stringify(join(root, 'send.json'))};
	const timer = setInterval(() => {
		if (!existsSync(file)) return;
		const { sessionId, messages } = JSON.parse(readFileSync(file, 'utf8'));
		rmSync(file);
		for (const { id, text } of messages) ctx.agents.get(sessionId).followup({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: id } });
	}, 200);
	ctx.effect(() => () => clearInterval(timer));
	ctx.on('agent/pre-step', async ({ messages, signal }, next) => {
		if (existsSync(${JSON.stringify(join(root, 'hold'))}) && messages.some((m) => m.content?.some((p) => p.text?.includes('E2E-LATE'))))
			await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
		return next();
	}, { global: true });
}
`);
const webPort = await freePort();
const patch = join(root, 'patch.yml');
writeFileSync(
	patch,
	[
		'- id: llm-pi-ai',
		'  config:',
		'    providers:',
		'      e2e:',
		'        displayName: E2E',
		'        apiKeyEnv: E2E_MODEL_KEY',
		'        api: openai-completions',
		`        baseURL: http://127.0.0.1:${modelPort}/v1`,
		'        models:',
		'          - id: m1',
		'            name: Scripted',
		'            contextWindow: 200000',
		'            maxTokens: 8000',
		'- id: acp',
		'  config:',
		'    provider: e2e',
		'    model: m1',
		'- id: agent-default-model',
		'  config:',
		'    provider: e2e',
		'    model: m1',
		'- insert:',
		'    - id: workspace',
		"      name: '@deepseek-ai/dsh-workspace'",
		'    - id: connection',
		"      name: '@deepseek-ai/dsh-client-connection'",
		'    - id: file-upload',
		"      name: '@deepseek-ai/dsh-client-file-upload'",
		'    - id: session-controller',
		"      name: '@deepseek-ai/dsh-api-session-controller'",
		'    - id: webserver',
		"      name: '@deepseek-ai/dsh-host-webserver'",
		'      config:',
		'        host: 127.0.0.1',
		`        port: ${webPort}`,
		'    - id: e2e-broken',
		'      name: e2e-broken',
		'    - id: e2e-sender',
		'      name: e2e-sender',
		'- id: restart-resume',
		'  config:',
		`    maxWaitSeconds: ${MAX_WAIT_S}`,
		'',
	].join('\n'),
);

class Dsh {
	constructor(tag) {
		this.child = spawn('dsh', ['--profile', 'acp', '--patch', patch], { env, cwd: work, stdio: ['pipe', 'pipe', 'pipe'] });
		this.next = 1;
		this.waiting = new Map();
		const errFile = join(root, `dsh-${tag}.stderr`);
		this.child.stderr.on('data', (c) => appendFileSync(errFile, c));
		let buffered = '';
		this.child.stdout.on('data', (c) => {
			buffered += c;
			for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
				const line = buffered.slice(0, at);
				buffered = buffered.slice(at + 1);
				if (line.trim()) this.receive(line);
			}
		});
		this.exited = new Promise((r) => this.child.once('exit', (code, signal) => r({ code, signal })));
	}
	receive(line) {
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			return;
		}
		if (msg.method === undefined && msg.id !== undefined) {
			const w = this.waiting.get(msg.id);
			this.waiting.delete(msg.id);
			if (msg.error) w?.fail(new Error(JSON.stringify(msg.error)));
			else w?.done(msg.result ?? {});
		} else if (msg.method === 'session/request_permission' && msg.id !== undefined) {
			const allow = msg.params?.options?.find((o) => o.kind?.startsWith('allow'));
			this.send({ jsonrpc: '2.0', id: msg.id, result: { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } } });
		} else if (msg.id !== undefined) {
			this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
		}
	}
	send(msg) {
		this.child.stdin.write(`${JSON.stringify(msg)}\n`);
	}
	request(method, params, timeoutMs = 120_000) {
		const id = this.next++;
		return new Promise((done, fail) => {
			const t = setTimeout(() => fail(new Error(`${method}: no answer`)), timeoutMs);
			this.waiting.set(id, {
				done: (r) => (clearTimeout(t), done(r)),
				fail: (e) => (clearTimeout(t), fail(e)),
			});
			this.send({ jsonrpc: '2.0', id, method, params });
		});
	}
	async stop(signal) {
		this.child.kill(signal);
		const timeout = sleep(30_000).then(() => 'timeout');
		if ((await Promise.race([this.exited, timeout])) === 'timeout') {
			this.child.kill('SIGKILL');
			await this.exited;
		}
	}
}

function sessionLogs() {
	const out = new Map();
	const dir = join(home, 'sessions');
	for (const ws of readdirSync(dir)) {
		for (const id of readdirSync(join(dir, ws))) {
			const sdir = join(dir, ws, id);
			if (!statSync(sdir).isDirectory()) continue;
			const file = readdirSync(sdir).find((f) => f.startsWith('session.v'));
			if (!file) continue;
			let buf = readFileSync(join(sdir, file));
			if (file.endsWith('.zstd')) buf = decodeFrames(buf);
			const lines = buf.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
			out.set(lines[0].id, lines);
		}
	}
	return out;
}

function decodeFrames(buf) {
	const parts = [];
	let off = 0;
	while (off + 5 < buf.length) {
		const start = off;
		off += 4;
		const d = buf.readUInt8(off);
		off += 1;
		const fcs = d >>> 6;
		const single = (d & 32) !== 0;
		const dict = d & 3;
		off += (single ? 0 : 1) + (dict === 3 ? 4 : dict) + (fcs === 0 ? (single ? 1 : 0) : 1 << fcs);
		for (;;) {
			if (off + 3 > buf.length) return Buffer.concat(parts);
			const h = buf.readUIntLE(off, 3);
			off += 3;
			off += ((h >>> 1) & 3) === 1 ? 1 : h >>> 3;
			if (h & 1) break;
		}
		if (d & 4) off += 4;
		if (off > buf.length) break;
		parts.push(zstdDecompressSync(buf.subarray(start, off)));
	}
	return Buffer.concat(parts);
}

const RECENT_TURNS = 100;
const RECENT_BYTES = 1_800_000;

function writeOthers(plainId) {
	const dir = join(home, 'sessions');
	const project = readdirSync(dir).find((ws) => readdirSync(join(dir, ws)).includes(plainId));
	const from = join(dir, project, plainId);
	const file = readdirSync(from).find((f) => f.startsWith('session.v'));
	const [header, ...events] = sessionLogs().get(plainId);
	const start = events.findLastIndex((e) => e.type === 'turn/start');
	const end = events.findLastIndex((e) => e.type === 'turn/end');
	const turn = events.slice(start, end + 1);
	const firstTurn = turn[0].data.turn;
	const encode = (lines) => zstdCompressSync(lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
	const now = Date.now();
	for (let n = 0; n < others; n += 1) {
		const isRecent = n < recent;
		const id = randomUUID();
		const age = isRecent ? 3_600_000 + n * 60_000 : 3 * 86_400_000 + n * 1000;
		const log = [...events.slice(0, end + 1)];
		for (let t = 1; isRecent && t <= RECENT_TURNS; t += 1) {
			const ids = new Map();
			for (const e of turn) {
				const copy = JSON.parse(JSON.stringify(e), (key, value) => {
					if (key === 'text' && e.type === 'user/message') return `${value} ${randomBytes(RECENT_BYTES / RECENT_TURNS / 2).toString('hex')}`;
					if (key === 'id' && typeof value === 'string') return ids.get(value) ?? ids.set(value, randomUUID()).get(value);
					return value;
				});
				copy.seq = log.length;
				if (copy.data.turn !== undefined) copy.data.turn = firstTurn + t;
				log.push(copy);
			}
		}
		const last = log.at(-1).time;
		const shifted = log.map((e) => ({ ...e, time: e.time - last + now - age }));
		const to = join(dir, project, id);
		mkdirSync(to);
		const path = join(to, file);
		writeFileSync(path, encode([{ ...header, id, createdAt: shifted[0].time }]));
		for (let at = 0; at < shifted.length; at += 20) appendFileSync(path, encode(shifted.slice(at, at + 20)));
		utimesSync(path, new Date(now - age), new Date(now - age));
	}
}

const userTexts = (events) => events.filter((e) => e.type === 'user/message').map((e) => ({ kind: e.data?.source?.kind, text: textOf(e.data?.content) }));
const turnEnds = (events) => events.filter((e) => e.type === 'turn/end').map((e) => (e.data.reason.kind === 'aborted' ? `aborted/${e.data.reason.reason?.kind}` : e.data.reason.kind));
const modelLines = () => readFileSync(modelLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function until(what, check, timeoutMs = 90_000) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		const v = check();
		if (v) return v;
		await sleep(1000);
	}
	throw new Error(`timed out waiting for ${what}`);
}

const failures = [];
const expect = (ok, line) => {
	say(`${ok ? 'PASS' : 'FAIL'} ${line}`);
	if (!ok) failures.push(line);
};

async function unreadMessages() {
	const words = ['E2E-LATE-CLAIMED', 'E2E-LATE-QUEUED'];
	const first = new Dsh('1');
	await first.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
	const { sessionId } = await first.request('session/new', { cwd: work, mcpServers: [] });
	await first.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'E2E-OTHER: answer.' }] });
	const hold = join(root, 'hold');
	writeFileSync(hold, '');
	writeFileSync(join(root, 'send.json'), JSON.stringify({ sessionId, messages: words.map((text) => ({ id: randomUUID(), text })) }));
	await sleep(2000);
	say(`stopping DSH with ${mode === 'kill' ? 'SIGKILL' : 'SIGTERM'} before the model reads two messages`);
	await first.stop(mode === 'kill' ? 'SIGKILL' : 'SIGTERM');
	rmSync(hold);
	const stopped = existsSafe(join(state, 'stopped.json')) ? JSON.parse(readFileSync(join(state, 'stopped.json'), 'utf8')).at : undefined;
	for (const e of sessionLogs().get(sessionId).slice(-8))
		say(`${e.time - (stopped ?? e.time)} ms from the recorded stop: ${e.type} ${JSON.stringify({ ...e.data, inserted: e.data?.inserted?.map((m) => textOf(m.content)) }).slice(0, 160)}`);
	const second = new Dsh('2');
	const late = () => modelLines().filter((l) => l.who === 'late');
	await until('an answer to the unread messages', () => late().length > 0, 60_000).catch((e) => say(String(e)));
	await sleep(3000);
	await second.stop('SIGTERM');
	if (mode === 'term') expect(late().length > 0 && words.every((w) => late()[0].heard.includes(w)), 'the first answer after the start has read both messages');
	const read = userTexts(sessionLogs().get(sessionId)).map((m) => m.text).filter((text) => words.includes(text));
	expect(read.length === words.length, `each message reached the model once (got ${read.join(', ') || 'none'})`);
	const answers = late().length;
	const third = new Dsh('3');
	await sleep(15_000);
	await third.stop('SIGTERM');
	expect(late().length === answers, 'the third start sends nothing again');
	say(`resume.log:\n${readFileSync(join(state, 'resume.log'), 'utf8')}`);
}

async function cutWork() {
	say(`home ${home}, model on :${modelPort}, mode ${mode}`);
	const first = new Dsh('1');
	await first.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
	const { sessionId: rootId } = await first.request('session/new', { cwd: work, mcpServers: [] });
	say(`root session ${rootId}`);
	let plainId;
	if (others > 0) {
		({ sessionId: plainId } = await first.request('session/new', { cwd: work, mcpServers: [] }));
		for (let n = 0; n < 2; n += 1) await first.request('session/prompt', { sessionId: plainId, prompt: [{ type: 'text', text: 'E2E-OTHER: answer.' }] });
	}
	first.request('session/prompt', { sessionId: rootId, prompt: [{ type: 'text', text: 'E2E-ROOT: start one subagent, then wait.' }] }, 3_600_000).catch(() => {});
	await until('root and child both sleeping', () => {
		const lines = existsSafe(modelLog) ? modelLines() : [];
		const rootWaiting = idle ? lines.some((l) => l.who === 'root' && l.text === 'root idle') : lines.some((l) => l.who === 'root' && l.tool?.[0] === 'bash');
		return rootWaiting && lines.some((l) => l.who === 'child' && l.tool?.[0] === 'bash');
	});
	await sleep(3000);
	say(`stopping DSH with ${mode === 'kill' ? 'SIGKILL' : 'SIGTERM'}`);
	await first.stop(mode === 'kill' ? 'SIGKILL' : 'SIGTERM');

	let logs = sessionLogs();
	const childId = [...logs.keys()].find((id) => logs.get(id)[0].parentSession === rootId);
	expect(Boolean(childId), `a child of the root exists (${childId})`);
	say(`after stop: root ends ${JSON.stringify(turnEnds(logs.get(rootId)))}, child ends ${JSON.stringify(turnEnds(logs.get(childId) ?? []))}`);

	if (others > 0) {
		writeOthers(plainId);
		say(`${others} other sessions in the home, ${recent} of them with a log written in the last hours`);
	}
	const startedAt = Date.now();
	const second = new Dsh('2');
	const beforeSecond = modelLines().length;
	await until('both resumed answers', () => {
		const lines = modelLines().slice(beforeSecond);
		return (idle || lines.some((l) => l.text === 'ROOT-RESUMED-OK')) && lines.some((l) => l.text === 'CHILD-RESUMED-OK') && lines.some((l) => l.text === 'ROOT-SAW-CHILD');
	}, 400_000).catch((e) => say(String(e)));
	const secondsIn = (at) => ((at - startedAt) / 1000).toFixed(1);
	const firstAnswer = (text) => modelLines().slice(beforeSecond).find((l) => l.text === text);
	for (const text of ['CHILD-RESUMED-OK', ...(idle ? [] : ['ROOT-RESUMED-OK'])])
		if (firstAnswer(text)) say(`${text} ${secondsIn(firstAnswer(text).at)} s after the process started`);
	const scanned = await until('the end of the scan', () => {
		const file = join(state, 'last-scan.json');
		const record = existsSafe(file) && JSON.parse(readFileSync(file, 'utf8'));
		return record && Date.parse(record.startedAt) >= startedAt && record;
	}, 300_000);
	say(`scan from ${secondsIn(Date.parse(scanned.startedAt))} s to ${secondsIn(Date.parse(scanned.doneAt))} s`);
	expect(Date.parse(scanned.startedAt) - startedAt < MAX_WAIT_S * 1000, 'the scan did not wait for the plugin that fails to load');
	expect(!scanned.skipped.some((s) => s.why.startsWith('log unreadable')), 'every log was readable');
	await sleep(5000);
	await second.stop('SIGTERM');

	logs = sessionLogs();
	const rootMsgs = userTexts(logs.get(rootId));
	const childMsgs = userTexts(logs.get(childId));
	const rootNotices = rootMsgs.filter((m) => m.text.includes('[Restart Resume]'));
	const childNotices = childMsgs.filter((m) => m.text.includes('[Restart Resume]'));
	if (idle) expect(rootNotices.length === 0, `the idle root got no resume message (got ${rootNotices.length})`);
	else {
		expect(rootNotices.length === 1, `root got one resume message (got ${rootNotices.length}, source ${rootNotices[0]?.kind})`);
		expect(rootNotices[0]?.text.includes(childId), 'the root notice names the child');
	}
	expect(childNotices.length === 1, `child got one resume message (got ${childNotices.length}, source ${childNotices[0]?.kind})`);
	const after = modelLines().slice(beforeSecond);
	expect(after.filter((l) => l.text === 'ROOT-RESUMED-OK').length === (idle ? 0 : 1), 'the root answered a resume only if it was cut');
	expect(after.filter((l) => l.text === 'CHILD-RESUMED-OK').length === 1, 'the child answered the resume once');
	expect(after.some((l) => l.text === 'ROOT-SAW-CHILD'), "the root got the child's result");

	say('third start: nothing left to resume');
	const beforeThird = modelLines().length;
	const third = new Dsh('3');
	await sleep(20_000);
	await third.stop('SIGTERM');
	const third_lines = modelLines().slice(beforeThird).filter((l) => l.who !== 'other');
	expect(third_lines.length === 0, `no model call for root or child after the third start (got ${third_lines.length})`);
	const resumeLog = readFileSync(join(state, 'resume.log'), 'utf8');
	say(`resume.log:\n${resumeLog}`);
}

try {
	await (unread ? unreadMessages() : cutWork());
} catch (error) {
	failures.push(String(error?.stack ?? error));
	say(`error: ${error?.stack ?? error}`);
} finally {
	server.close();
	if (!keep && failures.length === 0) rmSync(root, { recursive: true, force: true });
	else say(`kept ${root}`);
}
say(failures.length === 0 ? 'ALL PASS' : `${failures.length} FAILED`);
process.exit(failures.length === 0 ? 0 : 1);

function existsSafe(path) {
	try {
		statSync(path);
		return true;
	} catch {
		return false;
	}
}
