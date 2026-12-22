import { LspClient } from "./client.js";
import type { LspDiagnosticsResult } from "./client.js";
import type { ResolvedServer } from "./types.js";

export type FakeGroupDiagnosticsHandler = (
	filePath: string,
	signal?: AbortSignal,
) => Promise<LspDiagnosticsResult> | LspDiagnosticsResult;

export class FakeGroupClient extends LspClient {
	constructor(root: string, server: ResolvedServer, private readonly handler: FakeGroupDiagnosticsHandler) {
		super(root, server);
	}

	override async start(): Promise<void> {}

	override async initialize(): Promise<void> {}

	override isAlive(): boolean {
		return true;
	}

	override async stop(): Promise<void> {}

	override async diagnostics(filePath: string, signal?: AbortSignal): Promise<LspDiagnosticsResult> {
		return this.handler(filePath, signal);
	}
}
