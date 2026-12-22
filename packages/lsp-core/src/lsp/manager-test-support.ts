import { LspClient } from "./client.js";
import { ControlledClock } from "./controlled-clock-test-support.js";
import { LspManager, type LspManagerOptions } from "./manager.js";
import type { ResolvedServer } from "./types.js";

export interface Deferred {
	readonly promise: Promise<void>;
	resolve(): void;
}

export function deferred(): Deferred {
	let resolvePromise: () => void = () => undefined;
	const promise = new Promise<void>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: () => resolvePromise() };
}

export async function flushMicrotasks(rounds = 8): Promise<void> {
	for (let index = 0; index < rounds; index += 1) {
		await Promise.resolve();
	}
}

export interface GatedClientGates {
	readonly startGate?: Deferred;
	readonly initializeGate?: Deferred;
	readonly stopGate?: Deferred;
	readonly onStart?: () => void;
	readonly onInitialize?: () => void;
	readonly onStop?: () => void;
	readonly alive?: boolean;
}

export class GatedClient extends LspClient {
	alive: boolean;
	stopCallCount = 0;

	constructor(root: string, server: ResolvedServer, private readonly gates: GatedClientGates) {
		super(root, server);
		this.alive = gates.alive ?? true;
	}

	override async start(): Promise<void> {
		this.gates.onStart?.();
		if (this.gates.startGate !== undefined) await this.gates.startGate.promise;
	}

	override async initialize(): Promise<void> {
		this.gates.onInitialize?.();
		if (this.gates.initializeGate !== undefined) await this.gates.initializeGate.promise;
	}

	override isAlive(): boolean {
		return this.alive;
	}

	override command(): string[] {
		return [...this.server.command];
	}

	override async stop(): Promise<void> {
		this.stopCallCount += 1;
		this.alive = false;
		this.gates.onStop?.();
		if (this.gates.stopGate !== undefined) await this.gates.stopGate.promise;
	}
}

export interface GatedManagerOptions {
	readonly managerOptions?: Omit<Partial<LspManagerOptions>, "clientFactory" | "timerProvider">;
	readonly createGates?: (generation: number, root: string, server: ResolvedServer) => GatedClientGates;
}

export interface GatedManager {
	readonly manager: LspManager;
	readonly clients: GatedClient[];
	readonly gates: GatedClientGates[];
	readonly clock: ControlledClock;
}

export function gatedManager(options: GatedManagerOptions = {}): GatedManager {
	const clock = new ControlledClock();
	const clients: GatedClient[] = [];
	const gates: GatedClientGates[] = [];
	const manager = new LspManager({
		timerProvider: clock,
		reaperIntervalMs: 60_000,
		idleTimeoutMs: 60_000_000,
		initTimeoutMs: 60_000,
		...options.managerOptions,
		clientFactory: (root, server) => {
			const generation = clients.length;
			const gate = options.createGates?.(generation, root, server) ?? {};
			gates.push(gate);
			const client = new GatedClient(root, server, gate);
			clients.push(client);
			return client;
		},
	});
	return { manager, clients, gates, clock };
}
