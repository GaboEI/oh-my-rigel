import { describe, expect, it } from "bun:test";

import { deferred, gatedManager } from "./manager-test-support.js";
import type { ResolvedServer } from "./types.js";

const SERVER: ResolvedServer = {
	id: "typescript",
	command: ["typescript-language-server", "--stdio"],
	extensions: [".ts"],
	priority: 1,
};

describe("LspManager reaping with a controlled clock", () => {
	it("#given an idle resident client #when the reaper passes the idle timeout #then the client is stopped and removed", async () => {
		// given
		const { manager, clients, clock } = gatedManager({
			managerOptions: { reaperIntervalMs: 1_000, idleTimeoutMs: 5_000 },
		});
		const client = await manager.getClient("/root", SERVER);
		manager.releaseClient("/root", SERVER, client);

		// when
		clock.advanceBy(5_000);
		const countAtBoundary = manager.clientCount();
		clock.advanceBy(1_000);

		// then
		expect(countAtBoundary).toBe(1);
		expect(manager.clientCount()).toBe(0);
		expect(clients[0]?.stopCallCount).toBe(1);
		await manager.stopAll();
	});

	it("#given a referenced client #when the idle timeout passes #then only the release starts the idle window", async () => {
		// given
		const { manager, clock } = gatedManager({
			managerOptions: { reaperIntervalMs: 1_000, idleTimeoutMs: 5_000 },
		});
		const client = await manager.getClient("/root", SERVER);

		// when
		clock.advanceBy(20_000);
		const countWhileReferenced = manager.clientCount();
		manager.releaseClient("/root", SERVER, client);
		clock.advanceBy(5_000);
		const countAtReleaseBoundary = manager.clientCount();
		clock.advanceBy(1_000);

		// then
		expect(countWhileReferenced).toBe(1);
		expect(countAtReleaseBoundary).toBe(1);
		expect(manager.clientCount()).toBe(0);
		await manager.stopAll();
	});

	it("#given a warmup startup that outlives the init timeout #when the reaper ticks #then the initializing client is stopped and removed", async () => {
		// given
		const startGate = deferred();
		const startEntered = deferred();
		const { manager, clients, clock } = gatedManager({
			managerOptions: { reaperIntervalMs: 1_000, initTimeoutMs: 5_000, idleTimeoutMs: 60_000 },
			createGates: () => ({
				startGate,
				onStart: () => startEntered.resolve(),
			}),
		});
		manager.warmupClient("/root", SERVER);
		await startEntered.promise;

		// when
		clock.advanceBy(5_000);
		const countAtBoundary = manager.clientCount();
		clock.advanceBy(1_000);

		// then
		expect(countAtBoundary).toBe(1);
		expect(manager.clientCount()).toBe(0);
		expect(clients[0]?.stopCallCount).toBe(1);

		startGate.resolve();
		await manager.stopAll();
	});
});
