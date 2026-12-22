import { describe, expect, it } from "bun:test";

import { deferred, flushMicrotasks, gatedManager } from "./manager-test-support.js";
import type { ResolvedServer } from "./types.js";

const SERVER: ResolvedServer = {
	id: "typescript",
	command: ["typescript-language-server", "--stdio"],
	extensions: [".ts"],
	priority: 1,
};

describe("LspManager client acquisition lifecycle", () => {
	it("#given a waiter aborts while startup and shutdown are gated #when it detaches #then it rejects immediately and the next acquisition waits for the tracked stop", async () => {
		// given
		const startGate = deferred();
		const stopGate = deferred();
		const startEntered = deferred();
		const stopEntered = deferred();
		const { manager, clients } = gatedManager({
			createGates: (generation) =>
				generation === 0
					? {
							startGate,
							stopGate,
							onStart: () => startEntered.resolve(),
							onStop: () => stopEntered.resolve(),
						}
					: {},
		});
		const controller = new AbortController();
		let abortedWaiterSettled = false;
		const abortedWaiter = manager.getClient("/root", SERVER, controller.signal).then(
			() => {
				abortedWaiterSettled = true;
				return { kind: "resolved" as const };
			},
			(error: unknown) => {
				abortedWaiterSettled = true;
				return { kind: "rejected" as const, error };
			},
		);
		await startEntered.promise;

		// when
		controller.abort();
		await stopEntered.promise;
		await flushMicrotasks();

		// then
		expect(abortedWaiterSettled).toBe(true);
		const outcome = await abortedWaiter;
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected" || !(outcome.error instanceof DOMException)) {
			throw new Error("expected the aborted waiter to reject with AbortError");
		}
		expect(outcome.error.name).toBe("AbortError");
		expect(manager.clientCount()).toBe(0);
		expect(manager.getSnapshot()).toEqual([]);
		expect(clients[0]?.stopCallCount).toBe(1);

		let nextWaiterSettled = false;
		const nextWaiter = manager.getClient("/root", SERVER);
		void nextWaiter.then(
			() => {
				nextWaiterSettled = true;
			},
			() => {
				nextWaiterSettled = true;
			},
		);
		await flushMicrotasks();
		expect(nextWaiterSettled).toBe(false);
		expect(clients).toHaveLength(1);

		stopGate.resolve();
		const replacement = await nextWaiter;
		const replacementClient = clients[1];
		expect(replacementClient).toBeDefined();
		if (replacementClient === undefined) throw new Error("expected a replacement client");
		expect(replacement).toBe(replacementClient);
		expect(clients).toHaveLength(2);
		expect(clients[0]?.stopCallCount).toBe(1);
		await manager.stopAll();
	});

	it("#given one aborted waiter and one live neighbor #when startup finishes #then the neighbor receives the shared client and no waiter stays counted", async () => {
		// given
		const startGate = deferred();
		const startEntered = deferred();
		const { manager, clients } = gatedManager({
			createGates: (generation) =>
				generation === 0
					? {
							startGate,
							onStart: () => startEntered.resolve(),
						}
					: {},
		});
		const controller = new AbortController();
		const abortedWaiter = manager.getClient("/root", SERVER, controller.signal).then(
			() => ({ kind: "resolved" as const }),
			(error: unknown) => ({ kind: "rejected" as const, error }),
		);
		const neighbor = manager.getClient("/root", SERVER);
		await startEntered.promise;
		expect(manager.getSnapshot()[0]?.pendingWaiters).toBe(2);

		// when
		controller.abort();
		await flushMicrotasks();
		const abortedOutcome = await abortedWaiter;

		// then
		expect(abortedOutcome.kind).toBe("rejected");
		expect(clients[0]?.stopCallCount).toBe(0);
		expect(manager.clientCount()).toBe(1);

		startGate.resolve();
		const shared = await neighbor;
		const firstClient = clients[0];
		expect(firstClient).toBeDefined();
		if (firstClient === undefined) throw new Error("expected the shared client");
		expect(shared).toBe(firstClient);
		expect(clients).toHaveLength(1);
		expect(manager.getSnapshot()[0]?.pendingWaiters).toBe(0);
		manager.releaseClient("/root", SERVER, shared);
		await manager.stopAll();
	});

	it("#given a custom abort reason #when a cold startup waiter aborts #then the exact reason propagates", async () => {
		// given
		const startGate = deferred();
		const startEntered = deferred();
		const stopEntered = deferred();
		const { manager, clients } = gatedManager({
			createGates: (generation) =>
				generation === 0
					? {
							startGate,
							onStart: () => startEntered.resolve(),
							onStop: () => stopEntered.resolve(),
						}
					: {},
		});
		const controller = new AbortController();
		const reason = new Error("custom abort reason");
		const waiter = manager.getClient("/root", SERVER, controller.signal).then(
			() => ({ kind: "resolved" as const }),
			(error: unknown) => ({ kind: "rejected" as const, error }),
		);
		await startEntered.promise;

		// when
		controller.abort(reason);
		await stopEntered.promise;
		const outcome = await waiter;

		// then
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected") throw new Error("expected the waiter to reject");
		expect(outcome.error).toBe(reason);
		expect(manager.clientCount()).toBe(0);
		expect(clients[0]?.stopCallCount).toBe(1);
		startGate.resolve();
		await manager.stopAll();
	});

	it("#given a waiter times out on a stuck startup with gated shutdown #when the init deadline elapses #then it detaches immediately without waiting for the stop", async () => {
		// given
		const startGate = deferred();
		const stopGate = deferred();
		const startEntered = deferred();
		const stopEntered = deferred();
		const { manager, clients, clock } = gatedManager({
			managerOptions: { initTimeoutMs: 5_000, reaperIntervalMs: 60_000 },
			createGates: () => ({
				startGate,
				stopGate,
				onStart: () => startEntered.resolve(),
				onStop: () => stopEntered.resolve(),
			}),
		});
		let waiterSettled = false;
		const waiter = manager.getClient("/root", SERVER).then(
			() => {
				waiterSettled = true;
				return { kind: "resolved" as const };
			},
			(error: unknown) => {
				waiterSettled = true;
				return { kind: "rejected" as const, error };
			},
		);
		await startEntered.promise;

		// when
		clock.advanceBy(5_000);
		await stopEntered.promise;
		await flushMicrotasks();

		// then
		expect(waiterSettled).toBe(true);
		const outcome = await waiter;
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected" || !(outcome.error instanceof DOMException)) {
			throw new Error("expected the timed out waiter to reject with AbortError");
		}
		expect(outcome.error.name).toBe("AbortError");
		expect(manager.clientCount()).toBe(0);
		expect(manager.getSnapshot()).toEqual([]);
		expect(clients[0]?.stopCallCount).toBe(1);
		stopGate.resolve();
		await manager.stopAll();
	});

	it("#given a tracked stop from an aborted last waiter #when stopAll runs #then it waits for that stop to settle", async () => {
		// given
		const startGate = deferred();
		const stopGate = deferred();
		const startEntered = deferred();
		const stopEntered = deferred();
		const { manager } = gatedManager({
			createGates: (generation) =>
				generation === 0
					? {
							startGate,
							stopGate,
							onStart: () => startEntered.resolve(),
							onStop: () => stopEntered.resolve(),
						}
					: {},
		});
		const controller = new AbortController();
		const waiter = manager.getClient("/root", SERVER, controller.signal).catch((error: unknown) => error);
		await startEntered.promise;
		controller.abort();
		await stopEntered.promise;
		await waiter;

		// when
		let stopAllDone = false;
		const stopping = manager.stopAll().then(() => {
			stopAllDone = true;
		});
		await flushMicrotasks();
		const doneBeforeRelease = stopAllDone;
		stopGate.resolve();
		await stopping;

		// then
		expect(doneBeforeRelease).toBe(false);
		expect(stopAllDone).toBe(true);
	});
});
