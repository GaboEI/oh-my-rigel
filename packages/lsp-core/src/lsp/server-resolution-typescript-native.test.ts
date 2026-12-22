import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { runWithRequestContext, type LspRequestContext } from "../request-context.js";
import { __resetServerBinaryResolutionCacheForTests } from "./server-installation.js";
import { findServerForExtension, getAllServers } from "./server-resolution.js";

const tempDirectories: string[] = [];
let previousPath: string | undefined;

function makeTempRoot(prefix = "lsp-ts-native-"): string {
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

function writeProjectMarker(root: string): void {
	writeFile(join(root, "package.json"), "{}\n");
}

function installTypeScript(root: string, kind: "ts5" | "ts7"): { tsc: string; typescriptDirectory: string } {
	const typescriptDirectory = join(root, "node_modules", "typescript");
	writeFile(join(typescriptDirectory, "package.json"), JSON.stringify({ name: "typescript" }));
	writeFile(join(typescriptDirectory, "bin", "tsc"), "#!/bin/sh\nexit 0\n", 0o755);
	if (kind === "ts5") {
		writeFile(join(typescriptDirectory, "lib", "tsserver.js"), "// legacy tsserver\n");
	}
	const tsc = join(root, "node_modules", ".bin", "tsc");
	mkdirSync(dirname(tsc), { recursive: true });
	symlinkSync(join("..", "typescript", "bin", "tsc"), tsc);
	return { tsc, typescriptDirectory };
}

function installLanguageServerOnPath(): string {
	const pathDirectory = makeTempRoot("lsp-ts-native-path-");
	return writeFile(join(pathDirectory, "typescript-language-server"), "#!/bin/sh\nexit 0\n", 0o755);
}

function contextFor(root: string, configs: { project?: unknown; user?: unknown } = {}): LspRequestContext {
	const projectConfigPath = join(root, ".codex", "lsp-client.json");
	const userConfigPath = join(root, "home-config", "lsp-client.json");
	if (configs.project !== undefined) writeFile(projectConfigPath, JSON.stringify(configs.project));
	if (configs.user !== undefined) writeFile(userConfigPath, JSON.stringify(configs.user));
	return {
		cwd: root,
		projectConfigPaths: [projectConfigPath],
		userConfigPath,
		installDecisionsPath: join(root, "home-config", "lsp-install-decisions.json"),
		capabilities: { installDecisionTool: false },
	};
}

function findTsServer(root: string, targetPath?: string, configs: { project?: unknown; user?: unknown } = {}) {
	const context = contextFor(root, configs);
	return runWithRequestContext(context, () => findServerForExtension(".ts", targetPath));
}

beforeEach(() => {
	previousPath = process.env["PATH"];
	__resetServerBinaryResolutionCacheForTests();
});

afterEach(() => {
	if (previousPath === undefined) delete process.env["PATH"];
	else process.env["PATH"] = previousPath;
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
	__resetServerBinaryResolutionCacheForTests();
});

describe("TypeScript native compiler resolution", () => {
	test("#given a repo-local TypeScript 7 without tsserver.js #when looking up a .ts file #then the native compiler handles LSP over stdio", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		const { tsc } = installTypeScript(root, "ts7");
		process.env["PATH"] = join(root, "definitely-empty");

		// when
		const result = findTsServer(root);

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.id).toBe("typescript");
		expect(result.server.command).toEqual([tsc, "--lsp", "--stdio"]);
		expect(result.server.initialization).toBeUndefined();
	});

	test("#given a repo-local TypeScript 5 with tsserver.js #when looking up a .ts file #then typescript-language-server stays selected", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		installTypeScript(root, "ts5");
		const languageServer = installLanguageServerOnPath();
		process.env["PATH"] = dirname(languageServer);

		// when
		const result = findTsServer(root);

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.command).toEqual([languageServer, "--stdio"]);
	});

	test("#given a user typescript entry whose command equals the builtin #when a TypeScript 7 project exists #then the configured command is not replaced", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		installTypeScript(root, "ts7");
		const languageServer = installLanguageServerOnPath();
		process.env["PATH"] = dirname(languageServer);
		const user = { lsp: { typescript: { command: ["typescript-language-server", "--stdio"] } } };

		// when
		const result = findTsServer(root, undefined, { user });

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.command).toEqual([languageServer, "--stdio"]);
		expect(result.server.initialization).toBeUndefined();
	});

	test("#given only a global tsc on PATH #when looking up a .ts file #then it is ignored and the server is reported not installed", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		const pathDirectory = makeTempRoot("lsp-ts-native-global-");
		writeFile(join(pathDirectory, "tsc"), "#!/bin/sh\nexit 0\n", 0o755);
		process.env["PATH"] = pathDirectory;

		// when
		const result = findTsServer(root);

		// then
		expect(result.status).toBe("not_installed");
		if (result.status !== "not_installed") throw new Error("expected not_installed");
		expect(result.server.id).toBe("typescript");
	});

	test("#given a node_modules/.bin directory that is a symlink #when looking up a .ts file #then the linked tsc is rejected", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		writeFile(join(root, "node_modules", "typescript", "package.json"), JSON.stringify({ name: "typescript" }));
		const externalBin = join(makeTempRoot("lsp-ts-native-bin-"), "bin");
		writeFile(join(externalBin, "tsc"), "#!/bin/sh\nexit 0\n", 0o755);
		mkdirSync(join(root, "node_modules"), { recursive: true });
		symlinkSync(externalBin, join(root, "node_modules", ".bin"), "dir");
		process.env["PATH"] = join(root, "definitely-empty");

		// when
		const result = findTsServer(root);

		// then
		expect(result.status).toBe("not_installed");
	});

	test("#given a .bin tsc shim without a sibling typescript package #when looking up a .ts file #then the orphan shim is rejected", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		writeFile(join(root, "node_modules", ".bin", "tsc"), "#!/bin/sh\nexit 0\n", 0o755);
		process.env["PATH"] = join(root, "definitely-empty");

		// when
		const result = findTsServer(root);

		// then
		expect(result.status).toBe("not_installed");
	});

	test("#given a hoisted TypeScript 5 in a repository and a TypeScript 7 above its git root #when looking up a repository file #then the repository TypeScript 5 stays authoritative", () => {
		// given
		const outer = makeTempRoot("lsp-ts-native-outer-");
		writeProjectMarker(outer);
		installTypeScript(outer, "ts7");
		const repository = join(outer, "repository");
		mkdirSync(join(repository, ".git"), { recursive: true });
		writeProjectMarker(repository);
		installTypeScript(repository, "ts5");
		const targetPath = writeFile(join(repository, "src", "file.ts"), "export const value = 1;\n");
		const languageServer = installLanguageServerOnPath();
		process.env["PATH"] = dirname(languageServer);

		// when
		const result = findTsServer(repository, targetPath);

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.command).toEqual([languageServer, "--stdio"]);
	});

	test("#given a targetPath outside the session #when looking up #then resolution stays anchored at the session cwd", () => {
		// given
		const session = makeTempRoot("lsp-ts-native-session-");
		writeProjectMarker(session);
		const { tsc } = installTypeScript(session, "ts7");
		const outside = makeTempRoot("lsp-ts-native-outside-");
		writeProjectMarker(outside);
		installTypeScript(outside, "ts5");
		const outsideFile = writeFile(join(outside, "src", "file.ts"), "export const value = 1;\n");
		process.env["PATH"] = join(session, "definitely-empty");

		// when
		const result = findTsServer(session, outsideFile);

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.command).toEqual([tsc, "--lsp", "--stdio"]);
	});

	test("#given a TypeScript 7 project with configured initialization #when looking up a .ts file #then only configured initialization reaches the native compiler", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		const { tsc } = installTypeScript(root, "ts7");
		process.env["PATH"] = join(root, "definitely-empty");
		const project = {
			lsp: {
				typescript: {
					initialization: { tsserver: { useSyntaxServer: "auto" }, hostInfo: "x" },
				},
			},
		};

		// when
		const result = findTsServer(root, undefined, { project });

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.command).toEqual([tsc, "--lsp", "--stdio"]);
		expect(result.server.initialization).toEqual({
			tsserver: { useSyntaxServer: "auto" },
			hostInfo: "x",
		});
	});

	test("#given a missing working directory #when looking up a .ts file #then resolution degrades instead of throwing", () => {
		// given
		const root = makeTempRoot("lsp-ts-native-missing-cwd-");
		const missingCwd = join(root, "gone");
		process.env["PATH"] = join(root, "definitely-empty");
		const context = contextFor(missingCwd);

		// when
		const result = runWithRequestContext(context, () => findServerForExtension(".ts"));

		// then
		expect(result.status).toBe("not_installed");
		if (result.status !== "not_installed") throw new Error("expected not_installed");
		expect(result.server.id).toBe("typescript");
	});

	test("#given a TypeScript 7 project without any language server #when listing servers #then typescript is reported installed", () => {
		// given
		const root = makeTempRoot();
		writeProjectMarker(root);
		installTypeScript(root, "ts7");
		process.env["PATH"] = join(root, "definitely-empty");
		const context = contextFor(root);

		// when
		const statuses = runWithRequestContext(context, () => getAllServers());

		// then
		const typescript = statuses.find((status) => status.id === "typescript");
		expect(typescript?.installed).toBe(true);
	});
});
