import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createStandaloneMcpRequestContext, runWithRequestContext } from "../request-context.js";
import { ControlledClock } from "./controlled-clock-test-support.js";
import { aggregateDiagnosticsForDirectory } from "./directory-diagnostics.js";
import { FakeGroupClient } from "./directory-diagnostics-test-support.js";
import { LspManager } from "./manager.js";
import { __resetServerBinaryResolutionCacheForTests } from "./server-installation.js";
import type { ResolvedServer } from "./types.js";

const tempDirectories: string[] = [];
let previousPath: string | undefined;

afterEach(() => {
	if (previousPath === undefined) delete process.env["PATH"];
	else process.env["PATH"] = previousPath;
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
	__resetServerBinaryResolutionCacheForTests();
});

beforeEach(() => {
	previousPath = process.env["PATH"];
	__resetServerBinaryResolutionCacheForTests();
});

function makeTempRoot(prefix = "lsp-mixed-ts-"): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(root);
	return root;
}

function writeFile(path: string, content: string, mode = 0o644): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	chmodSync(path, mode);
	return path;
}

function installTypeScriptProject(root: string, kind: "ts5" | "ts7"): string {
	writeFile(join(root, "package.json"), "{}\n");
	const typescriptDirectory = join(root, "node_modules", "typescript");
	writeFile(join(typescriptDirectory, "package.json"), JSON.stringify({ name: "typescript" }));
	writeFile(join(typescriptDirectory, "bin", "tsc"), "#!/bin/sh\nexit 0\n", 0o755);
	if (kind === "ts5") {
		writeFile(join(typescriptDirectory, "lib", "tsserver.js"), "// legacy tsserver\n");
	}
	const tsc = join(root, "node_modules", ".bin", "tsc");
	mkdirSync(dirname(tsc), { recursive: true });
	symlinkSync(join("..", "typescript", "bin", "tsc"), tsc);
	return tsc;
}

function installLanguageServerOnPath(): string {
	const pathDirectory = makeTempRoot("lsp-mixed-path-");
	return writeFile(join(pathDirectory, "typescript-language-server"), "#!/bin/sh\nexit 0\n", 0o755);
}

function requestContext(root: string) {
	return createStandaloneMcpRequestContext({
		cwd: root,
		homeDir: join(root, "home"),
		env: {},
	});
}

describe("directory diagnostics grouped by TypeScript project", () => {
	it("#given TypeScript 7 and TypeScript 5 packages under one workspace #when directory diagnostics run #then each project uses its own client", async () => {
		// given
		const root = makeTempRoot();
		mkdirSync(join(root, ".git"), { recursive: true });
		writeFile(join(root, "package.json"), "{}\n");
		const ts7Root = join(root, "packages", "ts7");
		const ts5Root = join(root, "packages", "ts5");
		const ts7Tsc = installTypeScriptProject(ts7Root, "ts7");
		installTypeScriptProject(ts5Root, "ts5");
		const languageServer = installLanguageServerOnPath();
		process.env["PATH"] = dirname(languageServer);
		const ts7File = writeFile(join(ts7Root, "src", "a.ts"), "export const a = 1;\n");
		const ts5File = writeFile(join(ts5Root, "src", "b.ts"), "export const b = 2;\n");
		const spawned: Array<{ readonly root: string; readonly command: string[] }> = [];
		const manager = new LspManager({
			timerProvider: new ControlledClock(),
			reaperIntervalMs: 60_000,
			idleTimeoutMs: 60_000_000,
			clientFactory: (workspaceRoot: string, server: ResolvedServer) => {
				spawned.push({ root: workspaceRoot, command: server.command });
				return new FakeGroupClient(workspaceRoot, server, (filePath) => ({
					items: [
						{
							range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
							message: `diag:${basename(filePath)}`,
						},
					],
				}));
			},
		});

		try {
			// when
			const result = await runWithRequestContext(requestContext(root), () =>
				aggregateDiagnosticsForDirectory(root, ".ts", "all", 10, {
					manager,
					listFiles: () => [ts5File, ts7File],
					workspaceRoot: root,
				}),
			);

			// then
			expect(spawned).toHaveLength(2);
			expect(spawned.some((entry) => entry.command[0] === ts7Tsc)).toBe(true);
			expect(spawned.some((entry) => entry.command[0] === languageServer)).toBe(true);
			expect(spawned.every((entry) => entry.root === root)).toBe(true);
			expect(manager.clientCount()).toBe(2);
			expect(result.totalDiagnostics).toBe(2);
			expect(result.fileFailures).toEqual([]);
			expect(result.unconfirmedFiles).toEqual([]);
			expect(result.output).toContain("diag:a.ts");
			expect(result.output).toContain("diag:b.ts");
			expect(manager.getSnapshot().every((snapshot) => snapshot.refCount === 0)).toBe(true);
		} finally {
			await manager.stopAll();
		}
	});

	it("#given a directory whose files have no installed server #when directory diagnostics run #then only those files report NOT INSTALLED", async () => {
		// given
		const root = makeTempRoot("lsp-unserved-");
		mkdirSync(join(root, ".git"), { recursive: true });
		writeFile(join(root, "package.json"), "{}\n");
		const file = writeFile(join(root, "src", "a.ts"), "export const a = 1;\n");
		process.env["PATH"] = join(root, "definitely-empty");
		let factoryCalls = 0;
		const manager = new LspManager({
			timerProvider: new ControlledClock(),
			clientFactory: () => {
				factoryCalls += 1;
				throw new Error("client factory must not start for unserved files");
			},
		});

		try {
			// when
			const result = await runWithRequestContext(requestContext(root), () =>
				aggregateDiagnosticsForDirectory(root, ".ts", "all", 10, {
					manager,
					listFiles: () => [file],
					workspaceRoot: root,
				}),
			);

			// then
			expect(factoryCalls).toBe(0);
			expect(result.totalDiagnostics).toBe(0);
			expect(result.fileFailures).toHaveLength(1);
			expect(result.fileFailures[0]?.file).toBe(file);
			expect(result.fileFailures[0]?.error).toContain("NOT INSTALLED");
			expect(result.output).toContain("NOT INSTALLED");
			expect(result.output).toContain(file);
			expect(result.unconfirmedFiles).toEqual([]);
		} finally {
			await manager.stopAll();
		}
	});
});
