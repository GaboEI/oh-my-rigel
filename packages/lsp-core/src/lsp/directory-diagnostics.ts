import { existsSync, lstatSync, readdirSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import { contextCwd } from "../request-context.js";
import { formatServerLookupError } from "./client-wrapper.js";
import { DEFAULT_MAX_DIAGNOSTICS, DEFAULT_MAX_DIRECTORY_FILES } from "./constants.js";
import { scanServedGroups } from "./directory-group-scan.js";
import { groupFilesByClient } from "./directory-server-groups.js";
import { effectiveExtension } from "./effective-extension.js";
import { LspInvalidPathError } from "./errors.js";
import { filterDiagnosticsBySeverity, formatDiagnostic } from "./formatters.js";
import { getLspManager, type LspManager } from "./manager.js";
import type { TimerProvider } from "./timer-provider.js";
import type { Diagnostic, ResolvedServer, SeverityFilter } from "./types.js";

const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", ".next", "out"]);

interface FileDiagnostic {
	filePath: string;
	diagnostic: Diagnostic;
}

export interface DirectoryDiagnosticsFileFailure {
	readonly file: string;
	readonly error: string;
}

export interface DirectoryDiagnosticsUnconfirmedFile {
	readonly file: string;
	readonly kind: "not_republished";
	readonly message: string;
}

export interface DirectoryDiagnosticsResult {
	readonly output: string;
	readonly totalDiagnostics: number;
	readonly fileFailures: readonly DirectoryDiagnosticsFileFailure[];
	readonly unconfirmedFiles: readonly DirectoryDiagnosticsUnconfirmedFile[];
}

export interface DirectoryDiagnosticsOptions {
	readonly listFiles?: (directory: string, extension: string, maxFiles: number) => string[];
	readonly manager?: LspManager;
	readonly maxConcurrency?: number;
	readonly workspaceRoot?: string;
	readonly server?: ResolvedServer;
	readonly signal?: AbortSignal;
	readonly timerProvider?: TimerProvider;
}

export function collectFilesWithExtension(dir: string, extension: string, maxFiles: number): string[] {
	const files: string[] = [];

	function walk(currentDir: string): void {
		if (files.length >= maxFiles) return;

		let entries: string[] = [];
		try {
			entries = readdirSync(currentDir);
		} catch {
			return;
		}

		for (const entry of entries) {
			if (files.length >= maxFiles) return;

			const fullPath = join(currentDir, entry);

			let stat: Stats | undefined;
			try {
				stat = lstatSync(fullPath);
			} catch {
				continue;
			}

			if (!stat || stat.isSymbolicLink()) continue;

			if (stat.isDirectory()) {
				if (!SKIP_DIRECTORIES.has(entry)) {
					walk(fullPath);
				}
			} else if (stat.isFile() && effectiveExtension(fullPath) === extension) {
				files.push(fullPath);
			}
		}
	}

	walk(dir);
	return files;
}

export async function aggregateDiagnosticsForDirectory(
	directory: string,
	extension: string,
	severity?: SeverityFilter,
	maxFiles: number = DEFAULT_MAX_DIRECTORY_FILES,
	options: DirectoryDiagnosticsOptions = {},
): Promise<DirectoryDiagnosticsResult> {
	if (!extension.startsWith(".")) {
		throw new LspInvalidPathError(
			`Extension must start with a dot (e.g., ".ts", not "${extension}"). Use ".${extension}" instead.`,
		);
	}

	const absDir = resolve(options.workspaceRoot ?? contextCwd(), directory);
	if (!existsSync(absDir)) {
		throw new LspInvalidPathError(`Directory does not exist: ${absDir}`);
	}

	const allFiles = (options.listFiles ?? collectFilesWithExtension)(absDir, extension, maxFiles + 1);
	const wasCapped = allFiles.length > maxFiles;
	const filesToProcess = allFiles.slice(0, maxFiles);

	if (filesToProcess.length === 0) {
		const output = [
			`Directory: ${absDir}`,
			`Extension: ${extension}`,
			"Files scanned: 0",
			`No files found with extension "${extension}".`,
		].join("\n");
		return { output, totalDiagnostics: 0, fileFailures: [], unconfirmedFiles: [] };
	}

	options.signal?.throwIfAborted();
	const grouped = groupFilesByClient(filesToProcess, extension, {
		...(options.server === undefined ? {} : { server: options.server }),
		...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
	});
	const manager = options.manager ?? getLspManager();
	const scan = await scanServedGroups(grouped.served, {
		manager,
		...(options.maxConcurrency === undefined ? {} : { maxConcurrency: options.maxConcurrency }),
		...(options.signal === undefined ? {} : { signal: options.signal }),
		...(options.timerProvider === undefined ? {} : { timerProvider: options.timerProvider }),
	});

	const fileOrder = new Map(filesToProcess.map((file, index) => [file, index]));
	const allDiagnostics: FileDiagnostic[] = [];
	const fileErrors: DirectoryDiagnosticsFileFailure[] = grouped.unserved.map(({ file, reason }) => ({
		file,
		error: formatServerLookupError(reason),
	}));
	const unconfirmedFiles: DirectoryDiagnosticsUnconfirmedFile[] = [];

	for (const outcome of scan.files) {
		const { file, result } = outcome;
		if (result.unconfirmed !== undefined) {
			unconfirmedFiles.push({
				file,
				kind: result.unconfirmed.kind,
				message: result.unconfirmed.message,
			});
		}
		if (result.transientError !== undefined) {
			fileErrors.push({ file, error: result.transientError.message });
			continue;
		}
		const filtered = filterDiagnosticsBySeverity(result.items, severity);
		allDiagnostics.push(
			...filtered.map((diagnostic) => ({
				filePath: file,
				diagnostic,
			})),
		);
	}
	for (const failure of scan.failures) {
		fileErrors.push({ file: failure.file, error: failure.error });
	}

	const byFileOrder = (a: { readonly file: string }, b: { readonly file: string }): number =>
		(fileOrder.get(a.file) ?? Number.MAX_SAFE_INTEGER) - (fileOrder.get(b.file) ?? Number.MAX_SAFE_INTEGER);
	fileErrors.sort(byFileOrder);
	unconfirmedFiles.sort(byFileOrder);
	const orderedDiagnostics = [...allDiagnostics].sort(
		(a, b) =>
			(fileOrder.get(a.filePath) ?? Number.MAX_SAFE_INTEGER) -
			(fileOrder.get(b.filePath) ?? Number.MAX_SAFE_INTEGER),
	);

	const displayDiagnostics = orderedDiagnostics.slice(0, DEFAULT_MAX_DIAGNOSTICS);
	const wasDiagCapped = orderedDiagnostics.length > DEFAULT_MAX_DIAGNOSTICS;

	const lines: string[] = [
		`Directory: ${absDir}`,
		`Extension: ${extension}`,
		`Files scanned: ${filesToProcess.length}${wasCapped ? ` (capped at ${maxFiles})` : ""}`,
		`Files with errors: ${fileErrors.length}`,
		`Total diagnostics: ${orderedDiagnostics.length}`,
	];

	if (fileErrors.length > 0) {
		lines.push("", "File processing errors:");
		for (const { file, error } of fileErrors) {
			lines.push(`  ${file}: ${error}`);
		}
	}

	if (unconfirmedFiles.length > 0) {
		lines.push("", "Unconfirmed diagnostics:");
		for (const { file, message } of unconfirmedFiles) {
			lines.push(`  ${file}: ${message}`);
		}
	}

	if (displayDiagnostics.length > 0) {
		lines.push("");
		for (const { filePath, diagnostic } of displayDiagnostics) {
			lines.push(`${filePath}: ${formatDiagnostic(diagnostic)}`);
		}
		if (wasDiagCapped) {
			lines.push("", `... (${orderedDiagnostics.length - DEFAULT_MAX_DIAGNOSTICS} more diagnostics not shown)`);
		}
	}

	return {
		output: lines.join("\n"),
		totalDiagnostics: orderedDiagnostics.length,
		fileFailures: fileErrors,
		unconfirmedFiles,
	};
}
