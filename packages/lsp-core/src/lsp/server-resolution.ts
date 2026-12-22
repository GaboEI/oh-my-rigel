import { contextCwd } from "../request-context.js";
import { getDisabledServerIds, getMergedServers, type ServerWithSource } from "./config-loader.js";
import { withHostJsRuntime } from "./host-js-runtime.js";
import { nativeTypescriptCommand, nativeTypescriptSearchDirectory } from "./native-typescript.js";
import { BUILTIN_SERVERS, LSP_INSTALL_HINTS } from "./server-definitions.js";
import { isServerInstalled, resolveServerBinary } from "./server-installation.js";
import type { ServerLookupResult } from "./types.js";

/**
 * Replaces the command name with the absolute binary path so the client spawns the exact
 * binary that was resolved -- in particular a repo-local one that is absent from PATH.
 */
function withResolvedCommand(command: string[], binaryPath: string): string[] {
	return [binaryPath, ...command.slice(1)];
}

function usesBuiltinCommand(server: ServerWithSource): boolean {
	if (!server.inheritsBuiltinCommand) return false;
	const builtin = BUILTIN_SERVERS[server.id]?.command;
	return (
		builtin !== undefined &&
		builtin.length === server.command.length &&
		builtin.every((part, index) => part === server.command[index])
	);
}

function foundServerResult(
	server: ServerWithSource,
	command: string[],
	initialization: Record<string, unknown> | undefined,
): ServerLookupResult {
	return {
		status: "found",
		server: {
			id: server.id,
			command,
			extensions: server.extensions,
			priority: server.priority,
			...(server.env === undefined ? {} : { env: server.env }),
			...(initialization === undefined ? {} : { initialization }),
		},
	};
}

export function findServerForExtension(ext: string, targetPath?: string): ServerLookupResult {
	const servers = getMergedServers();
	const workingDirectory = contextCwd();
	const searchDirectory = nativeTypescriptSearchDirectory(targetPath, workingDirectory);

	for (const server of servers) {
		if (!server.extensions.includes(ext)) continue;
		const nativeCommand = nativeTypescriptCommand(server, searchDirectory);
		if (nativeCommand !== null) {
			return foundServerResult(
				server,
				usesBuiltinCommand(server) ? withHostJsRuntime(server.id, nativeCommand) : nativeCommand,
				server.configuredInitialization,
			);
		}
		const binaryPath = resolveServerBinary(server.command, workingDirectory);
		if (binaryPath !== null) {
			const resolvedCommand = withResolvedCommand(server.command, binaryPath);
			const command = usesBuiltinCommand(server)
				? withHostJsRuntime(server.id, resolvedCommand)
				: resolvedCommand;
			return foundServerResult(server, command, server.initialization);
		}
	}

	for (const server of servers) {
		if (server.extensions.includes(ext)) {
			const installHint =
				LSP_INSTALL_HINTS[server.id] ?? `Install '${server.command[0]}' and ensure it's in your PATH`;
			return {
				status: "not_installed",
				server: {
					id: server.id,
					command: server.command,
					extensions: server.extensions,
				},
				installHint,
			};
		}
	}

	const availableServers = [...new Set(servers.map((s) => s.id))];
	return {
		status: "not_configured",
		extension: ext,
		availableServers,
	};
}

export interface ServerStatus {
	id: string;
	installed: boolean;
	extensions: string[];
	disabled: boolean;
	source: string;
	priority: number;
}

export function getAllServers(): ServerStatus[] {
	const servers = getMergedServers();
	const disabled = getDisabledServerIds();
	const workingDirectory = contextCwd();
	const searchDirectory = nativeTypescriptSearchDirectory(undefined, workingDirectory);

	const result: ServerStatus[] = [];
	const seen = new Set<string>();

	for (const server of servers) {
		if (seen.has(server.id)) continue;
		result.push({
			id: server.id,
			installed:
				isServerInstalled(server.command, workingDirectory) ||
				nativeTypescriptCommand(server, searchDirectory) !== null,
			extensions: server.extensions,
			disabled: false,
			source: server.source,
			priority: server.priority,
		});
		seen.add(server.id);
	}

	for (const id of disabled) {
		if (seen.has(id)) continue;
		const builtin = BUILTIN_SERVERS[id];
		result.push({
			id,
			installed: builtin ? isServerInstalled(builtin.command, workingDirectory) : false,
			extensions: builtin?.extensions ?? [],
			disabled: true,
			source: "disabled",
			priority: 0,
		});
	}

	return result;
}
