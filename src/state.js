import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function stateDir(env = process.env) {
	if (env.DSH_RESTART_RESUME_STATE_DIR) return env.DSH_RESTART_RESUME_STATE_DIR;
	return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'dsh-restart-resume');
}

export function decisionLog(dir) {
	const file = join(dir, 'resume.log');
	return async (line) => {
		try {
			await mkdir(dir, { recursive: true });
			await appendFile(file, `${new Date().toISOString()} ${line}\n`);
		} catch {
		}
	};
}

export function recordStop(dir, now, started) {
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(`${dir}/stopped.json`, JSON.stringify(started === undefined ? { at: now } : { at: now, started }));
	} catch {
	}
}

export function previousRun(dir) {
	try {
		const { at, started } = JSON.parse(readFileSync(`${dir}/stopped.json`, 'utf8'));
		return { stop: typeof at === 'number' ? at : undefined, start: typeof started === 'number' ? started : undefined };
	} catch {
		return { stop: undefined, start: undefined };
	}
}

export function writeScanRecord(dir, record) {
	try {
		mkdirSync(dir, { recursive: true });
		const tmp = `${dir}/last-scan.json.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(record, null, '\t'));
		renameSync(tmp, `${dir}/last-scan.json`);
	} catch {}
}
