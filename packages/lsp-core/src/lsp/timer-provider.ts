export type TimerHandle = ReturnType<typeof setTimeout>;

export interface TimerProvider {
	readonly now: () => number;
	readonly setTimeout: (callback: () => void, delayMs: number) => TimerHandle;
	readonly clearTimeout: (handle: TimerHandle) => void;
	readonly repeatEvery: (callback: () => void, intervalMs: number) => () => void;
}

export const realTimerProvider: TimerProvider = {
	now: () => Date.now(),
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle),
	repeatEvery: (callback, intervalMs) => {
		const handle = setInterval(callback, intervalMs);
		if (typeof handle.unref === "function") handle.unref();
		return () => clearInterval(handle);
	},
};
