import { describe, expect, it } from "bun:test";

import type { LspClient } from "./client.js";
import { ControlledClock } from "./controlled-clock-test-support.js";
import { scanServedGroups, type DirectoryGroupScanManager } from "./directory-group-scan.js";
import type { ServedDirectoryGroup } from "./directory-server-groups.js";
import { FakeGroupClient } from "./directory-diagnostics-test-support.js";
import { deferred, flushMicrotasks } from "./manager-test-support.js";
import { INIT_TIMEOUT_MS } from "./constants.js";
import type { ResolvedServer } from "./types.js";

function makeGroup(root: string, files: readonly string[], command?: string[]): ServedDirectoryGroup {
	const server: ResolvedServer = {
		id: "typescript",
		command: command ?? ["typescript-language-server", "--stdio"],
		extensions: [".ts"],
		priority: 1,
	};
	return {
		key: `${root}:${server.command.join(" ")}`,
		root,
		server,
		files: [...files],
	};
}

class TestScanManager implements DirectoryGroupScanManager {
	readonly acquireCalls: Array<{ readonly root: string; readonly server: ResolvedServer }> = [];
	readonly releases: Array<{ readonly root: string; readonly server: ResolvedServer; readonly client: LspClient | undefined }> = [];

	constructor(
		private readonly acquire: (root: string, server: ResolvedServer, signal?: AbortSignal) => Promise<LspClient>,
		private readonly onRelease?: (root: string) => void,
	) {}

	getClient(root: string, server: ResolvedServer, signal?: AbortSignal): Promise<LspClient> {
		this.acquireCalls.push({ root, server });
		return this.acquire(root, server, signal);
	}

	releaseClient(root: string, server: ResolvedServer, client?: LspClient): void {
		this.releases.push({ root, server, client });
		this.onRelease?.(root);
	}
}

function diagnosticResult(message: string) {
	return {
		items: [
			{
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
				message,
			},
		],
	};
}

describe("directory group scan lifecycle", () => {
	it("#given three groups and a FIFO semaphore of one #when groups run #then they start in order and each client is released after its last file", async () => {
		// given
		const firstFile = deferred();
		const secondFile = deferred();
		const firstStarted = deferred();
		const secondStarted = deferred();
		const thirdStarted = deferred();
		const firstGroup = makeGroup("/one", ["/one/a.ts", "/one/b.ts"]);
		const secondGroup = makeGroup("/two", ["/two/c.ts"]);
		const thirdGroup = makeGroup("/three", ["/three/d.ts"]);
		const clients = new Map<string, FakeGroupClient>();
		const manager = new TestScanManager(async (root, server) => {
			const client = new FakeGroupClient(root, server, async (filePath) => {
				if (root === "/one" && filePath === "/one/a.ts") {
					firstStarted.resolve();
					await firstFile.promise;
				} else if (root === "/one" && filePath === "/one/b.ts") {
					await secondFile.promise;
				} else if (root === "/two") {
					secondStarted.resolve();
				} else if (root === "/three") {
					thirdStarted.resolve();
				}
				return diagnosticResult(`diag:${filePath}`);
			});
			clients.set(root, client);
			return client;
		});

		// when
		const scan = scanServedGroups([firstGroup, secondGroup, thirdGroup], { manager, maxConcurrency: 1 });
		await firstStarted.promise;
		await flushMicrotasks();
		const startedAfterFirst = manager.acquireCalls.map((call) => call.root);
		const releasesAfterFirstFile = manager.releases.length;
		firstFile.resolve();
		await flushMicrotasks();
		const releasesAfterFirstFileWithSecondPending = manager.releases.length;
		secondFile.resolve();
		await secondStarted.promise;
		await thirdStarted.promise;
		const result = await scan;

		// then
		expect(startedAfterFirst).toEqual(["/one"]);
		expect(releasesAfterFirstFile).toBe(0);
		expect(releasesAfterFirstFileWithSecondPending).toBe(0);
		expect(manager.acquireCalls.map((call) => call.root)).toEqual(["/one", "/two", "/three"]);
		expect(manager.releases.map((release) => release.root)).toEqual(["/one", "/two", "/three"]);
		expect(manager.releases[0]?.client).toBe(clients.get("/one"));
		expect(manager.releases[1]?.client).toBe(clients.get("/two"));
		expect(manager.releases[2]?.client).toBe(clients.get("/three"));
		expect(result.files).toHaveLength(4);
		expect(result.failures).toEqual([]);
	});

	it("#given a startup failure in one group #when groups scan #then only that group's files fail and other groups still report diagnostics", async () => {
		// given
		const failing = makeGroup("/broken", ["/broken/a.ts", "/broken/b.ts"]);
		const healthy = makeGroup("/healthy", ["/healthy/c.ts"]);
		const manager = new TestScanManager(async (root, server) => {
			if (root === "/broken") throw new Error("startup exploded");
			return new FakeGroupClient(root, server, (filePath) => diagnosticResult(`diag:${filePath}`));
		});

		// when
		const result = await scanServedGroups([failing, healthy], { manager, maxConcurrency: 2 });

		// then
		expect(result.files.map((entry) => entry.file)).toEqual(["/healthy/c.ts"]);
		expect(result.failures).toEqual([
			{ file: "/broken/a.ts", error: "startup exploded" },
			{ file: "/broken/b.ts", error: "startup exploded" },
		]);
		expect(manager.releases.map((release) => release.root)).toEqual(["/healthy"]);
	});

	it("#given a group that exceeds the init deadline #when the clock advances #then only that group's files fail and the other group completes", async () => {
		// given
		const clock = new ControlledClock();
		const slowStarted = deferred();
		const fastReleased = deferred();
		const slow = makeGroup("/slow", ["/slow/a.ts", "/slow/b.ts"]);
		const fast = makeGroup("/fast", ["/fast/c.ts"]);
		const manager = new TestScanManager(
			async (root, server) => {
				if (root !== "/slow") {
					return new FakeGroupClient(root, server, (filePath) => diagnosticResult(`diag:${filePath}`));
				}
				const client = new FakeGroupClient(root, server, (_filePath, signal) => {
					slowStarted.resolve();
					return new Promise((_resolve, reject) => {
						signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
					});
				});
				return client;
			},
			(root) => {
				if (root === "/fast") fastReleased.resolve();
			},
		);

		// when
		const scan = scanServedGroups([slow, fast], { manager, maxConcurrency: 2, timerProvider: clock });
		await slowStarted.promise;
		await fastReleased.promise;
		clock.advanceBy(INIT_TIMEOUT_MS);
		const result = await scan;

		// then
		expect(result.files.map((entry) => entry.file)).toEqual(["/fast/c.ts"]);
		expect(result.failures).toEqual([
			{ file: "/slow/a.ts", error: `LSP diagnostics timed out after ${INIT_TIMEOUT_MS}ms for /slow` },
			{ file: "/slow/b.ts", error: `LSP diagnostics timed out after ${INIT_TIMEOUT_MS}ms for /slow` },
		]);
		expect(manager.releases.map((release) => release.root).sort()).toEqual(["/fast", "/slow"]);
	});

	it("#given an outer abort during diagnostics #when the signal aborts #then the scan rethrows the exact reason without returning partial results", async () => {
		// given
		const controller = new AbortController();
		const started = deferred();
		const reason = new Error("caller cancelled the directory scan");
		const first = makeGroup("/first", ["/first/a.ts", "/first/b.ts"]);
		const second = makeGroup("/second", ["/second/c.ts"]);
		const clients: FakeGroupClient[] = [];
		const manager = new TestScanManager(async (root, server) => {
			const client = new FakeGroupClient(root, server, (_filePath, signal) => {
				started.resolve();
				return new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
				});
			});
			clients.push(client);
			return client;
		});

		// when
		const scan = scanServedGroups([first, second], {
			manager,
			maxConcurrency: 1,
			signal: controller.signal,
		});
		await started.promise;
		controller.abort(reason);
		const outcome = await scan.then(
			() => ({ kind: "resolved" as const }),
			(error: unknown) => ({ kind: "rejected" as const, error }),
		);

		// then
		expect(outcome.kind).toBe("rejected");
		if (outcome.kind !== "rejected") throw new Error("expected scan abort");
		expect(outcome.error).toBe(reason);
		expect(manager.acquireCalls.map((call) => call.root)).toEqual(["/first"]);
		expect(manager.releases).toHaveLength(1);
		expect(manager.releases[0]?.root).toBe("/first");
		expect(manager.releases[0]?.client).toBe(clients[0]);
	});
});
