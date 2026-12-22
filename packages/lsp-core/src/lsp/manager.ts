import { reportBestEffortCleanupError } from "./cleanup-errors.js";
import { type ClientIdentity, lspClientKey } from "./client-key.js";
import { awaitWithSignal, ClientStartups, type ManagedClient, type StartupRequest } from "./client-startup.js";
import { LspClient } from "./client.js";
import {
	CLIENT_RESPAWN_COOLDOWN_MS,
	CLIENT_RESPAWN_RETRY_LIMIT,
	IDLE_TIMEOUT_MS,
	INIT_TIMEOUT_MS,
	MAX_RESIDENT_CLIENTS,
	REAPER_INTERVAL_MS,
} from "./constants.js";
import { LspClientRespawnBudgetExceededError } from "./errors.js";
import { installProcessSignalCleanup } from "./process-signal-cleanup.js";
import { realTimerProvider, type TimerProvider } from "./timer-provider.js";
import type { ResolvedServer } from "./types.js";

interface RespawnBudget {
	deadGenerations: number;
	exhaustedAt: number | null;
}

export interface ClientSnapshot {
	root: string;
	serverId: string;
	refCount: number;
	pendingWaiters: number;
	lastUsedAt: number;
	isInitializing: boolean;
	alive: boolean;
	command: string[];
}

export interface LspManagerOptions {
	idleTimeoutMs?: number;
	initTimeoutMs?: number;
	maxResidentClients?: number;
	reaperIntervalMs?: number;
	clientFactory?: (root: string, server: ResolvedServer) => LspClient;
	now?: () => number;
	timerProvider?: TimerProvider;
}

async function stopClientBestEffort(client: LspClient): Promise<void> {
	try {
		await client.stop();
	} catch (error) {
		if (error instanceof Error) {
			reportBestEffortCleanupError("client stop", error);
		} else {
			reportBestEffortCleanupError("client stop", String(error));
		}
	}
}

export class LspManager {
	private readonly clients = new Map<string, ManagedClient>();
	/** In-flight stops per key; getClient awaits these instead of spawning a duplicate client. */
	private readonly pendingStops = new Map<string, Promise<void>>();
	private readonly respawnBudgets = new Map<string, RespawnBudget>();
	private readonly startups: ClientStartups;
	private readonly timerProvider: TimerProvider;
	private reaperDispose: (() => void) | null = null;
	private signalDisposer: (() => void) | null = null;
	private disposed = false;

	private readonly idleTimeoutMs: number;
	private readonly initTimeoutMs: number;
	private readonly maxResidentClients: number;
	private readonly reaperIntervalMs: number;
	private readonly clientFactory: (root: string, server: ResolvedServer) => LspClient;
	private readonly now: () => number;

	constructor(options: LspManagerOptions = {}) {
		this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
		this.initTimeoutMs = options.initTimeoutMs ?? INIT_TIMEOUT_MS;
		this.maxResidentClients = options.maxResidentClients ?? MAX_RESIDENT_CLIENTS;
		this.reaperIntervalMs = options.reaperIntervalMs ?? REAPER_INTERVAL_MS;
		this.clientFactory = options.clientFactory ?? ((root, server) => new LspClient(root, server));
		this.timerProvider = options.timerProvider ?? realTimerProvider;
		this.startups = new ClientStartups(this.timerProvider);
		this.now = options.now ?? (() => this.timerProvider.now());

		this.startReaper();
		this.signalDisposer = installProcessSignalCleanup(() => this.stopAll());
	}

	private startReaper(): void {
		if (this.reaperDispose !== null) return;
		this.reaperDispose = this.timerProvider.repeatEvery(() => {
			this.reapStale();
		}, this.reaperIntervalMs);
	}

	private getKey(root: string, server: ClientIdentity): string {
		return lspClientKey(root, server);
	}

	/**
	 * Deletes-then-stops with a tombstone: the pending stop is recorded so a concurrent getClient
	 * for the same key awaits it instead of spawning a duplicate client while the old one lingers
	 * (production stops reach ~21s). The tombstone removes itself once the stop settles.
	 */
	private tombstoneStop(key: string, client: LspClient): Promise<void> {
		const stop = stopClientBestEffort(client);
		this.pendingStops.set(key, stop);
		void stop.finally(() => {
			if (this.pendingStops.get(key) === stop) {
				this.pendingStops.delete(key);
			}
		});
		return stop;
	}

	private recordDeadGeneration(key: string): void {
		let budget = this.respawnBudgets.get(key);
		if (budget === undefined) {
			budget = { deadGenerations: 0, exhaustedAt: null };
			this.respawnBudgets.set(key, budget);
		}
		budget.deadGenerations += 1;
	}

	private markHealthyGeneration(key: string): void {
		this.respawnBudgets.delete(key);
	}

	/** Throws while the respawn budget is spent and the cooldown has not elapsed. */
	private ensureRespawnAllowed(key: string, root: string, serverId: string): void {
		const budget = this.respawnBudgets.get(key);
		if (budget === undefined || budget.deadGenerations < CLIENT_RESPAWN_RETRY_LIMIT) return;
		if (budget.exhaustedAt === null) {
			budget.exhaustedAt = this.now();
			throw new LspClientRespawnBudgetExceededError(serverId, root, CLIENT_RESPAWN_RETRY_LIMIT);
		}
		if (this.now() - budget.exhaustedAt < CLIENT_RESPAWN_COOLDOWN_MS) {
			throw new LspClientRespawnBudgetExceededError(serverId, root, CLIENT_RESPAWN_RETRY_LIMIT);
		}
		budget.deadGenerations = 0;
		budget.exhaustedAt = null;
	}

	private reapStale(): void {
		const t = this.now();
		for (const [key, managed] of this.clients) {
			if (
				managed.isInitializing &&
				managed.initializingSince !== null &&
				t - managed.initializingSince > this.initTimeoutMs
			) {
				this.clients.delete(key);
				void this.tombstoneStop(key, managed.client);
				continue;
			}

			if (
				!managed.isInitializing &&
				managed.refCount === 0 &&
				managed.pendingWaiters === 0 &&
				t - managed.lastUsedAt > this.idleTimeoutMs
			) {
				this.clients.delete(key);
				void this.tombstoneStop(key, managed.client);
			}
		}
	}

	/**
	 * Frees capacity for one new client by stopping the least recently used idle client.
	 *
	 * Only clients with no in-flight work are eligible, so a resident server is never torn down
	 * underneath a live request; when every resident client is busy the cap is exceeded instead.
	 */
	private evictForAdmission(): void {
		while (this.clients.size >= this.maxResidentClients) {
			const victim = this.leastRecentlyUsedIdleClient();
			if (!victim) return;
			this.clients.delete(victim.key);
			void this.tombstoneStop(victim.key, victim.managed.client);
		}
	}

	private leastRecentlyUsedIdleClient(): { readonly key: string; readonly managed: ManagedClient } | null {
		let candidate: { readonly key: string; readonly managed: ManagedClient } | null = null;
		for (const [key, managed] of this.clients) {
			if (managed.refCount > 0 || managed.pendingWaiters > 0 || managed.isInitializing) continue;
			if (candidate === null || managed.lastUsedAt < candidate.managed.lastUsedAt) {
				candidate = { key, managed };
			}
		}
		return candidate;
	}

	private startClient(key: string, root: string, server: ResolvedServer): ManagedClient {
		const client = this.clientFactory(root, server);
		const initStartedAt = this.now();
		const managed: ManagedClient = {
			root,
			serverId: server.id,
			client,
			refCount: 0,
			pendingWaiters: 0,
			lastUsedAt: initStartedAt,
			initPromise: null,
			isInitializing: true,
			initializingSince: initStartedAt,
		};
		const initPromise = (async () => {
			await client.start();
			await client.initialize();
		})();
		managed.initPromise = initPromise;
		this.clients.set(key, managed);
		void initPromise.then(
			() => this.settleStartup(key, managed, true),
			() => this.settleStartup(key, managed, false),
		);
		return managed;
	}

	private settleStartup(key: string, managed: ManagedClient, succeeded: boolean): void {
		if (this.clients.get(key) !== managed) return;
		if (succeeded) {
			managed.isInitializing = false;
			managed.initializingSince = null;
			managed.initPromise = null;
			managed.lastUsedAt = this.now();
			return;
		}
		managed.isInitializing = false;
		managed.initializingSince = null;
		managed.initPromise = null;
		this.clients.delete(key);
		void this.tombstoneStop(key, managed.client);
	}

	private releaseOrphanedStartup(key: string, managed: ManagedClient): void {
		if (managed.refCount > 0 || managed.pendingWaiters > 0) return;
		if (this.clients.get(key) !== managed) return;
		this.clients.delete(key);
		void this.tombstoneStop(key, managed.client);
	}

	private startupTimeoutMs(managed: ManagedClient): number | undefined {
		if (managed.initializingSince === null) return undefined;
		return Math.max(0, managed.initializingSince + this.initTimeoutMs - this.now());
	}

	private async waitForStartup(
		key: string,
		managed: ManagedClient,
		request: StartupRequest,
		signal: AbortSignal | undefined,
	): Promise<void> {
		try {
			await this.startups.wait(request, signal, this.startupTimeoutMs(managed));
		} catch (error) {
			this.startups.detach(request);
			this.releaseOrphanedStartup(key, managed);
			throw error;
		}
		this.startups.detach(request);
		if (signal?.aborted) {
			this.releaseOrphanedStartup(key, managed);
			signal.throwIfAborted();
		}
	}

	async getClient(root: string, server: ResolvedServer, signal?: AbortSignal): Promise<LspClient> {
		const key = this.getKey(root, server);
		for (;;) {
			if (this.disposed) {
				throw new Error("LspManager has been disposed");
			}
			signal?.throwIfAborted();

			const pendingStop = this.pendingStops.get(key);
			if (pendingStop !== undefined) {
				await awaitWithSignal(pendingStop, signal);
				continue;
			}

			let managed = this.clients.get(key);
			if (managed) {
				const t = this.now();
				if (
					managed.isInitializing &&
					managed.initializingSince !== null &&
					t - managed.initializingSince > this.initTimeoutMs
				) {
					this.clients.delete(key);
					void this.tombstoneStop(key, managed.client);
					continue;
				}
			}

			if (managed) {
				if (managed.initPromise !== null) {
					const request = this.startups.begin(key, managed);
					await this.waitForStartup(key, managed, request, signal);
				}
				if (this.clients.get(key) !== managed) continue;
				if (!managed.client.isAlive()) {
					this.recordDeadGeneration(key);
					this.clients.delete(key);
					void this.tombstoneStop(key, managed.client);
					continue;
				}
				this.markHealthyGeneration(key);
				managed.refCount += 1;
				managed.lastUsedAt = this.now();
				return managed.client;
			}

			this.evictForAdmission();
			this.ensureRespawnAllowed(key, root, server.id);

			const newManaged = this.startClient(key, root, server);
			const request = this.startups.begin(key, newManaged);
			await this.waitForStartup(key, newManaged, request, signal);
			if (this.clients.get(key) !== newManaged) continue;
			if (!newManaged.client.isAlive()) {
				this.recordDeadGeneration(key);
				this.clients.delete(key);
				void this.tombstoneStop(key, newManaged.client);
				continue;
			}

			this.markHealthyGeneration(key);
			newManaged.refCount += 1;
			newManaged.lastUsedAt = this.now();
			return newManaged.client;
		}
	}

	releaseClient(root: string, server: ClientIdentity, client?: LspClient): void {
		const key = this.getKey(root, server);
		const managed = this.clients.get(key);
		if (!managed) return;
		if (client !== undefined && managed.client !== client) return;
		if (managed.refCount > 0) {
			managed.refCount--;
			managed.lastUsedAt = this.now();
		}
	}

	invalidateClient(root: string, server: ClientIdentity, client?: LspClient): void {
		const key = this.getKey(root, server);
		const managed = this.clients.get(key);
		if (!managed) return;
		if (client !== undefined && managed.client !== client) return;
		this.clients.delete(key);
		void this.tombstoneStop(key, managed.client);
	}

	warmupClient(root: string, server: ResolvedServer): void {
		if (this.disposed) return;
		const key = this.getKey(root, server);
		if (this.clients.has(key) || this.pendingStops.has(key)) return;

		this.evictForAdmission();
		try {
			this.ensureRespawnAllowed(key, root, server.id);
		} catch (error) {
			if (error instanceof LspClientRespawnBudgetExceededError) return;
			throw error;
		}

		this.startClient(key, root, server);
	}

	isServerInitializing(root: string, server: ClientIdentity): boolean {
		const managed = this.clients.get(this.getKey(root, server));
		return managed?.isInitializing ?? false;
	}

	getSnapshot(): ClientSnapshot[] {
		const snapshots: ClientSnapshot[] = [];
		for (const managed of this.clients.values()) {
			snapshots.push({
				root: managed.root,
				serverId: managed.serverId,
				refCount: managed.refCount,
				pendingWaiters: managed.pendingWaiters,
				lastUsedAt: managed.lastUsedAt,
				isInitializing: managed.isInitializing,
				alive: managed.client.isAlive(),
				command: managed.client.command(),
			});
		}
		return snapshots;
	}

	hasClient(root: string, server: ClientIdentity): boolean {
		return this.clients.has(this.getKey(root, server));
	}

	clientCount(): number {
		return this.clients.size;
	}

	async stopAll(): Promise<void> {
		this.disposed = true;

		if (this.reaperDispose) {
			this.reaperDispose();
			this.reaperDispose = null;
		}

		if (this.signalDisposer) {
			this.signalDisposer();
			this.signalDisposer = null;
		}

		const stopPromises: Promise<void>[] = [];
		for (const managed of this.clients.values()) {
			stopPromises.push(stopClientBestEffort(managed.client));
		}
		const tombstonedStops = [...this.pendingStops.values()];
		this.clients.clear();
		this.respawnBudgets.clear();
		await Promise.allSettled([...stopPromises, ...tombstonedStops]);
		this.pendingStops.clear();
	}
}

let _defaultInstance: LspManager | null = null;

export function getLspManager(): LspManager {
	if (!_defaultInstance) {
		_defaultInstance = new LspManager();
	}
	return _defaultInstance;
}

export async function disposeDefaultLspManager(): Promise<void> {
	if (_defaultInstance) {
		const m = _defaultInstance;
		_defaultInstance = null;
		await m.stopAll();
	}
}
