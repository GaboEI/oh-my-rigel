import type { LspClient } from "./client.js";
import { realTimerProvider, type TimerHandle, type TimerProvider } from "./timer-provider.js";

export interface ManagedClient {
	readonly root: string;
	readonly serverId: string;
	readonly client: LspClient;
	refCount: number;
	pendingWaiters: number;
	lastUsedAt: number;
	initPromise: Promise<void> | null;
	isInitializing: boolean;
	initializingSince: number | null;
}

export interface StartupRequest {
	readonly key: string;
	readonly managed: ManagedClient;
}

export function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		};
		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

export class ClientStartups {
	constructor(private readonly timerProvider: TimerProvider = realTimerProvider) {}

	begin(key: string, managed: ManagedClient): StartupRequest {
		managed.pendingWaiters += 1;
		return { key, managed };
	}

	async wait(request: StartupRequest, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
		const promise = request.managed.initPromise;
		if (promise === null) return;
		if (timeoutMs === undefined) {
			await awaitWithSignal(promise, signal);
			return;
		}

		const controller = new AbortController();
		let timeoutHandle: TimerHandle | undefined;
		const onAbort = (): void => controller.abort(signal?.reason);
		if (signal?.aborted) {
			controller.abort(signal.reason);
		} else {
			signal?.addEventListener("abort", onAbort, { once: true });
			if (timeoutMs <= 0) {
				controller.abort();
			} else {
				timeoutHandle = this.timerProvider.setTimeout(() => controller.abort(), timeoutMs);
			}
		}
		try {
			await awaitWithSignal(promise, controller.signal);
		} finally {
			if (timeoutHandle !== undefined) this.timerProvider.clearTimeout(timeoutHandle);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	detach(request: StartupRequest): void {
		if (request.managed.pendingWaiters > 0) request.managed.pendingWaiters -= 1;
	}
}
