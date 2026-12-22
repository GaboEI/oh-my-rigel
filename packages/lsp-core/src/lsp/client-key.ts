import type { ResolvedServer } from "./types.js";

export type ClientIdentity = Pick<ResolvedServer, "id" | "command">;

export function lspClientKey(root: string, server: ClientIdentity): string {
	return JSON.stringify([root, server.id, server.command]);
}
