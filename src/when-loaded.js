export function whenLoaded(loader, maxWaitMs, run) {
	let started = false;
	const start = () => {
		if (started) return;
		started = true;
		clearTimeout(timer);
		run();
	};
	const timer = setTimeout(start, maxWaitMs);
	void loader?.await().then(start, start);
	return () => {
		started = true;
		clearTimeout(timer);
	};
}
