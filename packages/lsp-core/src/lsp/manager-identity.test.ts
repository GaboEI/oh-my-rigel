import { describe, expect, it } from "bun:test";

import { gatedManager } from "./manager-test-support.js";
import type { ResolvedServer } from "./types.js";

const NATIVE_SERVER: ResolvedServer = {
	id: "typescript",
	command: ["tsc", "--lsp", "--stdio"],
	extensions: [".ts"],
	priority: 1,
};

const SYNTAX_SERVER: ResolvedServer = {
	id: "typescript",
	command: ["typescript-language-server", "--stdio"],
	extensions: [".ts"],
	priority: 1,
};

describe("LspManager client identity", () => {
	it("#given two commands for the same server id and root #when both clients are acquired #then both resident clients stay distinct", async () => {
		// given
		const { manager, clients } = gatedManager();

		try {
			// when
			const nativeClient = await manager.getClient("/root", NATIVE_SERVER);
			const syntaxClient = await manager.getClient("/root", SYNTAX_SERVER);

			// then
			expect(manager.clientCount()).toBe(2);
			expect(clients).toHaveLength(2);
			expect(nativeClient).not.toBe(syntaxClient);
			expect(manager.hasClient("/root", NATIVE_SERVER)).toBe(true);
			expect(manager.hasClient("/root", SYNTAX_SERVER)).toBe(true);
		} finally {
			await manager.stopAll();
		}
	});

	it("#given the same command under the same root #when acquired twice #then the resident client is shared", async () => {
		// given
		const { manager, clients } = gatedManager();
		const sameCommand: ResolvedServer = { ...NATIVE_SERVER, command: [...NATIVE_SERVER.command] };

		try {
			// when
			const first = await manager.getClient("/root", NATIVE_SERVER);
			const second = await manager.getClient("/root", sameCommand);

			// then
			expect(second).toBe(first);
			expect(manager.clientCount()).toBe(1);
			expect(clients).toHaveLength(1);
		} finally {
			await manager.stopAll();
		}
	});

	it("#given a replacement client exists #when the stale instance is released #then the replacement reference count is unchanged", async () => {
		// given
		const { manager } = gatedManager();
		const stale = await manager.getClient("/root", NATIVE_SERVER);
		manager.invalidateClient("/root", NATIVE_SERVER, stale);
		const replacement = await manager.getClient("/root", NATIVE_SERVER);

		try {
			// when
			manager.releaseClient("/root", NATIVE_SERVER, stale);

			// then
			expect(replacement).not.toBe(stale);
			const snapshot = manager.getSnapshot().find((entry) => entry.root === "/root");
			expect(snapshot?.refCount).toBe(1);
		} finally {
			await manager.stopAll();
		}
	});
});
