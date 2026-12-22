import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";

import { ControlledClock } from "../lsp/controlled-clock-test-support.js";
import { aggregateDiagnosticsForDirectory } from "../lsp/directory-diagnostics.js";
import { FakeGroupClient } from "../lsp/directory-diagnostics-test-support.js";
import { LspManager } from "../lsp/manager.js";
import type { ResolvedServer } from "../lsp/types.js";

const tempDirectories: string[] = [];

afterEach(() => {
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("directory diagnostics freshness integration", () => {
	it("#given the client returns stale publish diagnostics as unconfirmed #when directory diagnostics run #then unconfirmed files and the output section are preserved", async () => {
		// given
		const workspace = mkdtempSync(join(tmpdir(), "lsp-directory-freshness-"));
		tempDirectories.push(workspace);
		const file = join(workspace, "source.ts");
		writeFileSync(file, "const value: number = 'text';\n");
		const server: ResolvedServer = {
			id: "typescript",
			command: ["fake-typescript-server"],
			extensions: [".ts"],
			priority: 1,
		};
		const unconfirmed = {
			kind: "not_republished" as const,
			message: "Diagnostics were not republished after the latest change.",
		};
		const manager = new LspManager({
			timerProvider: new ControlledClock(),
			reaperIntervalMs: 60_000,
			idleTimeoutMs: 60_000_000,
			clientFactory: (root, resolvedServer) =>
				new FakeGroupClient(root, resolvedServer, () => ({
					items: [
						{
							range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
							severity: 1,
							message: "stale error",
						},
					],
					unconfirmed,
				})),
		});

		// when
		const result = await aggregateDiagnosticsForDirectory(workspace, ".ts", "all", 10, {
			manager,
			server,
			workspaceRoot: workspace,
			listFiles: () => [file],
		});

		// then
		expect(result.totalDiagnostics).toBe(1);
		expect(result.fileFailures).toEqual([]);
		expect(result.unconfirmedFiles).toEqual([{ file, kind: "not_republished", message: unconfirmed.message }]);
		expect(result.output).toContain("Unconfirmed diagnostics:");
		expect(result.output).toContain(file);
		expect(result.output).toContain(unconfirmed.message);
		await manager.stopAll();
	});
});
