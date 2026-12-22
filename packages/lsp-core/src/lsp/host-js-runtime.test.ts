import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { runWithRequestContext, type LspRequestContext } from "../request-context.js";
import { withHostJsRuntime } from "./host-js-runtime.js";
import { __resetServerBinaryResolutionCacheForTests } from "./server-installation.js";
import { findServerForExtension } from "./server-resolution.js";

const tempDirectories: string[] = [];
let previousPath: string | undefined;
const BUN = "/opt/bun/bin/bun";

function makeTempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "lsp-host-js-"));
	tempDirectories.push(root);
	return root;
}

function writeFile(path: string, content: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
	chmodSync(path, 0o755);
	return path;
}

function installTypescriptLanguageServer(root: string): { bin: string; cli: string } {
	writeFileSync(join(root, "package.json"), "{}\n");
	const cli = writeFile(
		join(root, "node_modules", "typescript-language-server", "lib", "cli.mjs"),
		"#!/usr/bin/env node\nexport {};\n",
	);
	const bin = join(root, "node_modules", ".bin", "typescript-language-server");
	mkdirSync(dirname(bin), { recursive: true });
	symlinkSync(join("..", "typescript-language-server", "lib", "cli.mjs"), bin);
	return { bin, cli: realpathSync(cli) };
}

function contextFor(root: string): LspRequestContext {
	return {
		cwd: root,
		projectConfigPaths: [join(root, ".codex", "lsp-client.json")],
		userConfigPath: join(root, "home-config", "lsp-client.json"),
		installDecisionsPath: join(root, "home-config", "lsp-install-decisions.json"),
		capabilities: { installDecisionTool: false },
	};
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

describe("withHostJsRuntime", () => {
	test("#given a Bun host and the npm bin link of typescript-language-server #when rewriting #then it runs the real script with Bun", () => {
		// given
		const { bin, cli } = installTypescriptLanguageServer(makeTempRoot());

		// when
		const command = withHostJsRuntime("typescript", [bin, "--stdio"], { bunExecPath: BUN });

		// then
		expect(command).toEqual([BUN, cli, "--stdio"]);
	});

	test("#given a Node host #when rewriting #then the command is unchanged", () => {
		// given
		const { bin } = installTypescriptLanguageServer(makeTempRoot());

		// when
		const command = withHostJsRuntime("typescript", [bin, "--stdio"], { bunExecPath: undefined });

		// then
		expect(command).toEqual([bin, "--stdio"]);
	});

	test("#given another node-based server #when rewriting #then the command is unchanged", () => {
		// given
		const root = makeTempRoot();
		const eslint = writeFile(join(root, "eslint-ls.js"), "#!/usr/bin/env node\n");

		// when
		const command = withHostJsRuntime("eslint", [eslint, "--stdio"], { bunExecPath: BUN });

		// then
		expect(command).toEqual([eslint, "--stdio"]);
	});

	test("#given a typescript command that is a native binary or shell shim #when rewriting #then the command is unchanged", () => {
		// given
		const root = makeTempRoot();
		const shim = writeFile(join(root, "typescript-language-server"), "#!/bin/sh\nexec node cli.mjs \"$@\"\n");

		// when
		const command = withHostJsRuntime("typescript", [shim, "--stdio"], { bunExecPath: BUN });

		// then
		expect(command).toEqual([shim, "--stdio"]);
	});

	test("#given a bare command that is not on PATH #when rewriting #then the command is unchanged instead of throwing", () => {
		// given
		const command = ["node", "/x/cli.mjs", "--stdio"];

		// when
		const rewritten = withHostJsRuntime("typescript", command, { bunExecPath: BUN });

		// then
		expect(rewritten).toEqual(command);
	});

	test("#given a resolved path that no longer exists #when rewriting #then the command is unchanged instead of throwing", () => {
		// given
		const missing = join(makeTempRoot(), "gone", "typescript-language-server");

		// when
		const rewritten = withHostJsRuntime("typescript", [missing, "--stdio"], { bunExecPath: BUN });

		// then
		expect(rewritten).toEqual([missing, "--stdio"]);
	});
});

describe("findServerForExtension on a Bun host", () => {
	test("#given a user typescript entry whose command matches the builtin #when looking up #then the configured command is not moved to Bun", () => {
		// given
		const root = makeTempRoot();
		const { bin } = installTypescriptLanguageServer(root);
		process.env["PATH"] = join(root, "definitely-empty");
		const userConfig = join(root, "home-config", "lsp-client.json");
		writeFile(
			userConfig,
			JSON.stringify({ lsp: { typescript: { command: ["typescript-language-server", "--stdio"] } } }),
		);

		// when
		const result = runWithRequestContext(contextFor(root), () => findServerForExtension(".ts"));

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.command).toEqual([bin, "--stdio"]);
	});

	test("#given the builtin typescript server resolved locally #when looking up #then it is spawned by the host Bun", () => {
		// given
		const root = makeTempRoot();
		const { cli } = installTypescriptLanguageServer(root);
		process.env["PATH"] = join(root, "definitely-empty");

		// when
		const result = runWithRequestContext(contextFor(root), () => findServerForExtension(".ts"));

		// then
		expect(result.status).toBe("found");
		if (result.status !== "found") throw new Error("expected a found server");
		expect(result.server.id).toBe("typescript");
		expect(result.server.command).toEqual([process.execPath, cli, "--stdio"]);
	});
});
