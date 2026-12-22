import { realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { canonicalizeExistingOrNearestAncestor, isPathInside } from "../request-context.js";
import type { ServerWithSource } from "./config-loader.js";
import {
	executableSuffixes,
	NODE_LOCAL_BIN_DIR,
	NODE_PROJECT_MARKERS,
	probe,
	probeWithSuffixes,
} from "./server-installation.js";

export interface ProjectTypeScript {
	readonly tsc: string;
	readonly typescriptDirectory: string;
}

/**
 * Locates the directory whose project compiler should serve `targetPath`. A target outside the
 * request cwd is never allowed to redirect resolution away from the session.
 */
export function nativeTypescriptSearchDirectory(targetPath: string | undefined, workingDirectory: string): string {
	let cwd = resolve(workingDirectory);
	try {
		cwd = realpathSync(workingDirectory);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	if (targetPath === undefined) return cwd;
	const target = canonicalizeExistingOrNearestAncestor(resolve(workingDirectory, targetPath));
	if (!isPathInside(cwd, target)) return cwd;
	let targetIsDirectory = false;
	try {
		targetIsDirectory = statSync(target).isDirectory();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	return targetIsDirectory ? target : dirname(target);
}

/**
 * Walks from `searchDirectory` up to its git root looking for an installed project TypeScript
 * executable. PATH is never consulted, and an eligible project install stops the walk so an
 * installed TypeScript 5/6 keeps owning its syntax server.
 */
export function findProjectTsc(searchDirectory: string): ProjectTypeScript | null {
	const suffixes = executableSuffixes(process.platform, process.env["PATHEXT"]);
	let current = resolve(searchDirectory);

	while (true) {
		if (hasNodeMarker(current)) {
			const candidate = projectTscAt(current, suffixes);
			if (candidate !== null) return candidate;
		}

		if (probe(join(current, ".git"))) return null;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function nativeTypescriptCommand(
	server: Pick<ServerWithSource, "id" | "inheritsBuiltinCommand">,
	searchDirectory: string,
): string[] | null {
	if (server.id !== "typescript" || !server.inheritsBuiltinCommand) return null;
	const found = findProjectTsc(searchDirectory);
	if (found === null) return null;
	if (probe(join(found.typescriptDirectory, "lib", "tsserver.js"))) return null;
	return [found.tsc, "--lsp", "--stdio"];
}

function hasNodeMarker(directory: string): boolean {
	return NODE_PROJECT_MARKERS.some((marker) => probe(join(directory, marker)));
}

function projectTscAt(directory: string, suffixes: readonly string[]): ProjectTypeScript | null {
	const binDir = join(directory, NODE_LOCAL_BIN_DIR);
	let binDirIsReal = false;
	try {
		binDirIsReal = statSync(binDir).isDirectory() && realpathSync(binDir) === binDir;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	if (!binDirIsReal) return null;
	const tsc = probeWithSuffixes(binDir, "tsc", suffixes);
	if (tsc === null) return null;
	const typescriptDirectory = join(directory, "node_modules", "typescript");
	if (!probe(join(typescriptDirectory, "package.json"))) return null;
	return { tsc, typescriptDirectory };
}
