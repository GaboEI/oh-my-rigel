import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "bun:test";

import { ControlledClock } from "./controlled-clock-test-support.js";
import type { Diagnostic } from "./types.js";
import {
	createWorkspaceEditTestHarness,
	diagnostic,
	waitForEventCount,
} from "./workspace-apply-edit-test-support.js";

const harness = createWorkspaceEditTestHarness();

afterEach(async () => {
	await harness.cleanup();
});

async function diagnosticsFromStalePublish(previous: readonly Diagnostic[]) {
	const clock = new ControlledClock();
	const context = await harness.makeClient(
		{
			publishDiagnostics: [
				{
					trigger: "didOpen",
					diagnostics: [...previous],
					awaitClientDelivery: true,
				},
			],
		},
		{ diagnosticsFreshnessTimeoutMs: 300, versionlessPublishQuiescenceMs: 5, timerProvider: clock },
	);
	await context.client.openFile(context.source);
	await waitForEventCount(
		context.events,
		(event) => event.type === "clientResponse" && event.method === "workspace/configuration",
		1,
	);
	writeFileSync(context.source, "const changed = 1;\n", "utf-8");
	await context.client.openFile(context.source);

	const pending = context.client.diagnostics(context.source);
	await clock.waitForTimer(300);
	expect(clock.scheduledDelays.at(-1)).toBe(300);
	clock.advanceBy(300);
	return pending;
}

describe("LspClient unconfirmed diagnostics from a previous publish", () => {
	it("#given the previous publish was empty #when the current version is not republished #then the empty result is marked unconfirmed", async () => {
		const result = await diagnosticsFromStalePublish([]);

		expect(result.items).toEqual([]);
		expect(result.unconfirmed?.kind).toBe("not_republished");
		expect(result.transientError).toBeUndefined();
	});

	it("#given the previous publish had only a warning #when the current version is not republished #then the warning is returned as unconfirmed", async () => {
		const warning: Diagnostic = { ...diagnostic("previous-warning"), severity: 2 };
		const result = await diagnosticsFromStalePublish([warning]);

		expect(result.items).toEqual([warning]);
		expect(result.unconfirmed?.kind).toBe("not_republished");
		expect(result.transientError).toBeUndefined();
	});

	it("#given the previous publish had an error #when the current version is not republished #then the error is returned as unconfirmed", async () => {
		const error: Diagnostic = { ...diagnostic("previous-error"), severity: 1 };
		const result = await diagnosticsFromStalePublish([error]);

		expect(result.items).toEqual([error]);
		expect(result.unconfirmed?.kind).toBe("not_republished");
		expect(result.transientError).toBeUndefined();
	});
});
