import { describe, expect, it } from "bun:test"

import { postEditOutcomeFromDaemonResult } from "./post-edit-outcome"

describe("omo-senpi post-edit daemon outcome", () => {
  it("#given unconfirmed diagnostic details #when the daemon result is converted #then an unconfirmed outcome is returned", () => {
    const outcome = postEditOutcomeFromDaemonResult({
      content: [{ type: "text", text: "No diagnostics found" }],
      details: { unconfirmed: "Diagnostics were not republished.", totalDiagnostics: 0 },
    })

    expect(outcome).toEqual({
      kind: "unconfirmed",
      text: "No diagnostics found",
      totalDiagnostics: 0,
    })
  })

  it("#given unconfirmed diagnostics with an error count #when the daemon result is converted #then the count and text are preserved", () => {
    const outcome = postEditOutcomeFromDaemonResult({
      content: [{ type: "text", text: "error[typescript] (2322) at 1:1: stale error" }],
      details: { unconfirmed: "Diagnostics were not republished.", totalDiagnostics: 1 },
    })

    expect(outcome).toEqual({
      kind: "unconfirmed",
      text: "error[typescript] (2322) at 1:1: stale error",
      totalDiagnostics: 1,
    })
  })

  it("#given regular diagnostic content without unconfirmed details #when converted #then plain text is kept", () => {
    expect(
      postEditOutcomeFromDaemonResult({
        content: [{ type: "text", text: "error[typescript] (2322) at 1:1: broken" }],
        details: { totalDiagnostics: 1 },
      }),
    ).toBe("error[typescript] (2322) at 1:1: broken")
  })
})
