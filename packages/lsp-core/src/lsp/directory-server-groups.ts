import { dirname } from "node:path";

import { findWorkspaceRoot } from "./client-wrapper.js";
import { lspClientKey } from "./client-key.js";
import { findServerForExtension } from "./server-resolution.js";
import type { ResolvedServer, ServerLookupResult } from "./types.js";

export type UnservedLookupResult = Exclude<ServerLookupResult, { status: "found" }>;

export interface DirectoryServerGroupFixed {
	readonly server?: ResolvedServer;
	readonly workspaceRoot?: string;
}

export interface ServedDirectoryGroup {
	readonly key: string;
	readonly root: string;
	readonly server: ResolvedServer;
	readonly files: string[];
}

export interface UnservedDirectoryFile {
	readonly file: string;
	readonly reason: UnservedLookupResult;
}

export interface DirectoryServerGroups {
	readonly served: ServedDirectoryGroup[];
	readonly unserved: UnservedDirectoryFile[];
}

type CachedDirectoryResolution =
	| { readonly status: "served"; readonly root: string; readonly server: ResolvedServer }
	| { readonly status: "unserved"; readonly reason: UnservedLookupResult };

export function groupFilesByClient(
	files: readonly string[],
	extension: string,
	fixed: DirectoryServerGroupFixed = {},
): DirectoryServerGroups {
	const served: ServedDirectoryGroup[] = [];
	const unserved: UnservedDirectoryFile[] = [];
	const groupsByKey = new Map<string, ServedDirectoryGroup>();
	const resolutions = new Map<string, CachedDirectoryResolution>();

	for (const file of files) {
		const directory = dirname(file);
		let resolution = resolutions.get(directory);
		if (resolution === undefined) {
			const serverResult =
				fixed.server === undefined
					? findServerForExtension(extension, directory)
					: { status: "found" as const, server: fixed.server };
			if (serverResult.status === "found") {
				resolution = {
					status: "served",
					root: fixed.workspaceRoot ?? findWorkspaceRoot(directory),
					server: serverResult.server,
				};
			} else {
				resolution = { status: "unserved", reason: serverResult };
			}
			resolutions.set(directory, resolution);
		}

		if (resolution.status === "unserved") {
			unserved.push({ file, reason: resolution.reason });
			continue;
		}

		const key = lspClientKey(resolution.root, resolution.server);
		let group = groupsByKey.get(key);
		if (group === undefined) {
			group = { key, root: resolution.root, server: resolution.server, files: [] };
			groupsByKey.set(key, group);
			served.push(group);
		}
		group.files.push(file);
	}

	return { served, unserved };
}
