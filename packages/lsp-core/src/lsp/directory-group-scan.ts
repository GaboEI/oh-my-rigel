import type { LspClient } from "./client.js";
import { awaitWithSignal } from "./client-startup.js";
import { INIT_TIMEOUT_MS, MAX_RESIDENT_CLIENTS } from "./constants.js";
import type { ServedDirectoryGroup } from "./directory-server-groups.js";
import type { LspDiagnosticsResult } from "./client.js";
import { realTimerProvider, type TimerHandle, type TimerProvider } from "./timer-provider.js";
import type { ResolvedServer } from "./types.js";

const DEFAULT_GROUP_SCAN_CONCURRENCY = 4;

export interface DirectoryGroupScanManager {
	getClient(root: string, server: ResolvedServer, signal?: AbortSignal): Promise<LspClient>;
	releaseClient(root: string, server: ResolvedServer, client?: LspClient): void;
}

export interface DirectoryGroupScanOptions {
	readonly manager: DirectoryGroupScanManager;
	readonly maxConcurrency?: number;
	readonly signal?: AbortSignal;
	readonly timerProvider?: TimerProvider;
}

export interface GroupScanFileOutcome {
	readonly file: string;
	readonly result: LspDiagnosticsResult;
}

export interface GroupScanFailure {
	readonly file: string;
	readonly error: string;
}

export interface GroupScanResult {
	readonly files: GroupScanFileOutcome[];
	readonly failures: GroupScanFailure[];
}

interface SemaphoreWaiter {
	readonly resolve: () => void;
}

class FifoSemaphore {
	private active = 0;
	private readonly waiters: SemaphoreWaiter[] = [];

	constructor(private readonly limit: number) {}

	async acquire(signal: AbortSignal | undefined): Promise<void> {
		if (signal?.aborted) signal.throwIfAborted();
		if (this.active < this.limit) {
			this.active += 1;
			return;
		}
		await new Promise<void>((resolve, reject) => {
			let waiter: SemaphoreWaiter | undefined;
			const onAbort = (): void => {
				if (waiter !== undefined) {
					const index = this.waiters.indexOf(waiter);
					if (index >= 0) this.waiters.splice(index, 1);
				}
				reject(abortReason(signal));
			};
			waiter = {
				resolve: () => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				},
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.waiters.push(waiter);
		});
	}

	release(): void {
		const next = this.waiters.shift();
		if (next === undefined) {
			this.active -= 1;
			return;
		}
		next.resolve();
	}
}

export async function scanServedGroups(
	groups: readonly ServedDirectoryGroup[],
	options: DirectoryGroupScanOptions,
): Promise<GroupScanResult> {
	options.signal?.throwIfAborted();
	const maxConcurrency = Math.min(
		Math.max(1, options.maxConcurrency ?? DEFAULT_GROUP_SCAN_CONCURRENCY),
		MAX_RESIDENT_CLIENTS - 1,
	);
	const timerProvider = options.timerProvider ?? realTimerProvider;
	const semaphore = new FifoSemaphore(maxConcurrency);
	const resultsByGroup: GroupScanResult[] = groups.map(() => ({ files: [], failures: [] }));

	const tasks = groups.map(async (group, index) => {
		if (group.files.length === 0) return;
		await semaphore.acquire(options.signal);
		const result = resultsByGroup[index];
		if (result === undefined) {
			semaphore.release();
			return;
		}
		await scanGroup(group, result, options.manager, timerProvider, options.signal).finally(() => {
			semaphore.release();
		});
	});

	await Promise.all(tasks);

	const files: GroupScanFileOutcome[] = [];
	const failures: GroupScanFailure[] = [];
	for (const result of resultsByGroup) {
		files.push(...result.files);
		failures.push(...result.failures);
	}
	return { files, failures };
}

async function scanGroup(
	group: ServedDirectoryGroup,
	result: GroupScanResult,
	manager: DirectoryGroupScanManager,
	timerProvider: TimerProvider,
	outerSignal: AbortSignal | undefined,
): Promise<void> {
	const controller = new AbortController();
	const timeoutReason = new Error(`LSP diagnostics timed out after ${INIT_TIMEOUT_MS}ms for ${group.root}`);
	let timeoutHandle: TimerHandle | undefined;
	const onOuterAbort = (): void => controller.abort(abortReason(outerSignal));
	const removeOuterListener = (): void => {
		outerSignal?.removeEventListener("abort", onOuterAbort);
	};

	if (outerSignal?.aborted) throw abortReason(outerSignal);
	outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
	try {
		timeoutHandle = timerProvider.setTimeout(() => controller.abort(timeoutReason), INIT_TIMEOUT_MS);
		let client: LspClient | undefined;
		try {
			client = await acquireGroupClient(manager, group, controller.signal);
		} catch (error) {
			if (!(error instanceof Error)) {
				if (outerSignal?.aborted) throw abortReason(outerSignal);
				const message = controller.signal.aborted ? reasonMessage(controller.signal.reason) : String(error);
				recordGroupFailures(group.files, message, result);
				return;
			}
			if (outerSignal?.aborted) throw abortReason(outerSignal);
			const message = controller.signal.aborted
				? reasonMessage(controller.signal.reason)
				: errorMessage(error);
			recordGroupFailures(group.files, message, result);
			return;
		}

		try {
			for (let index = 0; index < group.files.length; index += 1) {
				const file = group.files[index];
				if (file === undefined) continue;
				if (outerSignal?.aborted) throw abortReason(outerSignal);
				if (controller.signal.aborted) {
					recordGroupFailures(group.files.slice(index), reasonMessage(controller.signal.reason), result);
					return;
				}
				try {
					const diagnostics = await awaitWithSignal(
						client.diagnostics(file, controller.signal),
						controller.signal,
					);
					if (outerSignal?.aborted) throw abortReason(outerSignal);
					if (controller.signal.aborted) {
						recordGroupFailures(group.files.slice(index), reasonMessage(controller.signal.reason), result);
						return;
					}
					result.files.push({ file, result: diagnostics });
				} catch (error) {
					if (!(error instanceof Error)) {
						if (outerSignal?.aborted) throw abortReason(outerSignal);
						if (controller.signal.aborted) {
							recordGroupFailures(group.files.slice(index), reasonMessage(controller.signal.reason), result);
							return;
						}
						result.failures.push({ file, error: String(error) });
						continue;
					}
					if (outerSignal?.aborted) throw abortReason(outerSignal);
					if (controller.signal.aborted) {
						recordGroupFailures(group.files.slice(index), reasonMessage(controller.signal.reason), result);
						return;
					}
					result.failures.push({ file, error: errorMessage(error) });
				}
			}
		} finally {
			manager.releaseClient(group.root, group.server, client);
		}
	} finally {
		if (timeoutHandle !== undefined) timerProvider.clearTimeout(timeoutHandle);
		removeOuterListener();
	}
}

async function acquireGroupClient(
	manager: DirectoryGroupScanManager,
	group: ServedDirectoryGroup,
	signal: AbortSignal,
): Promise<LspClient> {
	const clientPromise = manager.getClient(group.root, group.server, signal);
	try {
		return await awaitWithSignal(clientPromise, signal);
	} catch (error) {
		if (signal.aborted) {
			void clientPromise.then(
				(lateClient) => {
					manager.releaseClient(group.root, group.server, lateClient);
				},
				() => {},
			);
		}
		throw error;
	}
}

function recordGroupFailures(files: readonly string[], error: string, result: GroupScanResult): void {
	for (const file of files) result.failures.push({ file, error });
}

function abortReason(signal: AbortSignal | undefined): unknown {
	const reason: unknown = signal?.reason;
	return reason ?? new DOMException("Aborted", "AbortError");
}

function reasonMessage(reason: unknown): string {
	if (reason instanceof Error) return reason.message;
	if (typeof reason === "string" && reason.length > 0) return reason;
	return "LSP diagnostics aborted";
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}
