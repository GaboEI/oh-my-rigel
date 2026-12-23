import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import picomatch from "picomatch"
import { createNativeRulesInjector, matchesGlob } from "./rigel-v2-native-rules.mjs"

const temporary = []
afterEach(() => { while (temporary.length > 0) fs.rmSync(temporary.pop(), { recursive: true, force: true }) })

const PICOMATCH_OPTIONS = { dot: true, bash: true }

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-v2-rules-"))
  temporary.push(root)
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  fs.mkdirSync(path.join(root, ".omo", "rules"), { recursive: true })
  fs.writeFileSync(path.join(root, "src", "subject.ts"), "export const subject = 1\n")
  return root
}

function readEvent(filePath, sessionID, content = "read output") {
  return { status: "completed", tool: "read", sessionID, input: { path: filePath }, result: { content } }
}

function transcriptMessage(text) {
  return { type: "assistant", content: [{ type: "text", text }] }
}

function transcript(relativePaths) {
  return {
    data: relativePaths.map((relativePath) => transcriptMessage(`\n\n[Rule: ${relativePath}]\n[Match: alwaysApply]\nPRIOR_BODY`)),
  }
}

describe("Rigel native V2 rules injector", () => {
  test("appends a matching project rule to the same V2 read result once", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "typescript.md"), "---\nglobs:\n  - src/**/*.ts\n---\nUSE_TYPESCRIPT_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = { status: "completed", tool: "read", sessionID: "ses_rule", input: { path: "src/subject.ts" }, result: { content: "read output" } }
    expect(await rules.after(input)).toBe(true)
    expect(input.result.content).toContain("USE_TYPESCRIPT_RULE")
    expect(await rules.after(input)).toBe(false)
  })

  test("honors alwaysApply and ignores a rule outside the current path", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "always.md"), "---\nalwaysApply: true\n---\nALWAYS_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "python.md"), "---\nglobs: '**/*.py'\n---\nPYTHON_ONLY\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = { status: "completed", tool: "read", sessionID: "ses_rule", input: { path: "src/subject.ts" }, result: { content: "read output" } }
    await rules.after(input)
    expect(input.result.content).toContain("ALWAYS_RULE")
    expect(input.result.content).not.toContain("PYTHON_ONLY")
  })

  test("#given rules at different ancestor distances #when reading a nested file #then the closer rule is emitted first", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rigel-v2-rules-proximity-"))
    temporary.push(root)
    fs.mkdirSync(path.join(root, ".git"), { recursive: true })
    fs.mkdirSync(path.join(root, "a", "b", ".omo", "rules"), { recursive: true })
    fs.mkdirSync(path.join(root, ".omo", "rules"), { recursive: true })
    fs.writeFileSync(path.join(root, "a", "b", "subject.ts"), "export const subject = 1\n")
    fs.writeFileSync(path.join(root, "a", "b", ".omo", "rules", "near.md"), "---\nalwaysApply: true\n---\nNEAR_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "far.md"), "---\nalwaysApply: true\n---\nFAR_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = readEvent("a/b/subject.ts", "ses_proximity")

    expect(await rules.after(input)).toBe(true)

    const content = String(input.result.content)
    expect(content).toContain("NEAR_RULE")
    expect(content).toContain("FAR_RULE")
    expect(content.indexOf("NEAR_RULE")).toBeLessThan(content.indexOf("FAR_RULE"))
  })

  test("#given rule globs #when matching #then the native matcher agrees with picomatch dot+bash mode", () => {
    const corpus = [
      ["src/**/*.ts", "src/a/b.ts"],
      ["src/**/*.ts", "src/b.ts"],
      ["src/**/*.ts", "src/a/b.py"],
      ["**/*.py", "a/b/foo.py"],
      ["**/*.py", "foo.py"],
      ["**/*.py", "src/subject.ts"],
      ["*.ts", "src/a/b.ts"],
      ["src/*.ts", "src/a/b.ts"],
      ["a/**/b", "a/x/y/b"],
      ["a/**/b", "a/x/c"],
      ["**/{index,main}.ts", "src/index.ts"],
      ["**/{index,main}.ts", "src/other.ts"],
      ["**/*.{ts,tsx}", "a/x.tsx"],
      ["**/*.{ts,tsx}", "a/x.js"],
      ["src/?.ts", "src/a.ts"],
      ["src/?.ts", "src/ab.ts"],
      ["[ab]/*.ts", "a/x.ts"],
      ["[ab]/*.ts", "c/z.ts"],
      ["**/.*", ".hidden"],
      ["**/.*", "src/.hidden"],
      ["**/.*", "src/x.ts"],
      ["**/test/**", "src/test/y.js"],
      ["**/test/**", "src/test.js"],
      ["src/**", "src"],
      ["src/**", "src/a/b.ts"],
      ["!src/**/gen/*.ts", "src/gen/x.ts"],
      ["!src/**/gen/*.ts", "src/x.ts"],
      ["!**/*.ts", "foo.py"],
      ["!**/*.ts", "a/x.ts"],
    ]

    for (const [pattern, candidate] of corpus) {
      expect({ pattern, candidate, matches: matchesGlob(pattern, candidate) }).toEqual({
        pattern,
        candidate,
        matches: picomatch(pattern, PICOMATCH_OPTIONS)(candidate),
      })
    }
  })

  test("#given a rule with a negative glob #when the negative matches #then the rule is excluded", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "negatives.md"), '---\nglobs: ["**/*.ts", "!**/gen/**"]\n---\nNEGATIVE_RULE\n')
    const excluded = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const excludedInput = readEvent("src/gen/subject.ts", "ses_negative")
    const included = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const includedInput = readEvent("src/subject.ts", "ses_positive")

    expect(await excluded.after(excludedInput)).toBe(false)
    expect(excludedInput.result.content).not.toContain("NEGATIVE_RULE")
    expect(await included.after(includedInput)).toBe(true)
    expect(String(includedInput.result.content)).toContain("NEGATIVE_RULE")
  })

  test("#given a rule larger than the token budget #when appended #then the V1 truncation notice is emitted", async () => {
    const root = fixture()
    const bodyLines = ["HEADER_ONE", "HEADER_TWO", "HEADER_THREE"]
    for (let index = 0; index < 120; index += 1) bodyLines.push(`BODY_${index}_${"y".repeat(1990)}`)
    const bigBody = bodyLines.join("\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "big.md"), `---\nalwaysApply: true\n---\n${bigBody}\n`)
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = readEvent("src/subject.ts", "ses_truncation")

    expect(await rules.after(input)).toBe(true)

    const content = String(input.result.content)
    expect(content).toContain("[Note: Content was truncated to save context window space. For full context, please read the file directly: .omo/rules/big.md]")
    expect(content).toMatch(/\[\d+ more lines truncated due to context window limit\]/)
    expect(content.length).toBeLessThan(bigBody.length)
  })

  test("#given a rule already injected #when the session state is cleared #then the rule is appended again", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "always.md"), "---\nalwaysApply: true\n---\nCLEARABLE_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })

    expect(await rules.after(readEvent("src/subject.ts", "ses_clear"))).toBe(true)
    expect(await rules.after(readEvent("src/subject.ts", "ses_clear"))).toBe(false)
    rules.clear("ses_clear")
    expect(await rules.after(readEvent("src/subject.ts", "ses_clear"))).toBe(true)
    rules.clearAll()
    expect(await rules.after(readEvent("src/subject.ts", "ses_clear"))).toBe(true)
  })

  test("#given a rule marker already present in the transcript #when the same rule matches #then hydration suppresses the duplicate emission", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "always.md"), "---\nalwaysApply: true\n---\nHYDRATED_RULE\n")
    const rules = createNativeRulesInjector({
      directory: root,
      home: path.join(root, "home"),
      getSessionMessages: async () => transcript([".omo/rules/always.md"]),
    })
    const input = readEvent("src/subject.ts", "ses_hydrated")

    expect(await rules.after(input)).toBe(false)
    expect(String(input.result.content)).not.toContain("HYDRATED_RULE")
  })

  test("#given one hydrated rule #when another rule matches #then only the unseen rule is emitted", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "seen.md"), "---\nalwaysApply: true\n---\nSEEN_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "unseen.md"), "---\nalwaysApply: true\n---\nFRESH_RULE\n")
    const rules = createNativeRulesInjector({
      directory: root,
      home: path.join(root, "home"),
      getSessionMessages: async () => transcript([".omo/rules/seen.md"]),
    })
    const input = readEvent("src/subject.ts", "ses_partial")

    expect(await rules.after(input)).toBe(true)
    expect(String(input.result.content)).not.toContain("SEEN_RULE")
    expect(String(input.result.content)).toContain("FRESH_RULE")
  })

  test("#given the transcript read throws #when a rule matches #then hydration degrades to empty and the rule is emitted", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "always.md"), "---\nalwaysApply: true\n---\nFALLBACK_RULE\n")
    const rules = createNativeRulesInjector({
      directory: root,
      home: path.join(root, "home"),
      getSessionMessages: async () => { throw new Error("transcript unavailable") },
    })
    const input = readEvent("src/subject.ts", "ses_throw")

    expect(await rules.after(input)).toBe(true)
    expect(String(input.result.content)).toContain("FALLBACK_RULE")
  })

  test("#given a hydrated rule #when the session is cleared #then hydration re-reads the transcript and still suppresses", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "always.md"), "---\nalwaysApply: true\n---\nHYDRATED_RULE\n")
    let transcriptReads = 0
    const rules = createNativeRulesInjector({
      directory: root,
      home: path.join(root, "home"),
      getSessionMessages: async () => { transcriptReads += 1; return transcript([".omo/rules/always.md"]) },
    })

    expect(await rules.after(readEvent("src/subject.ts", "ses_rehydrate"))).toBe(false)
    rules.clear("ses_rehydrate")
    expect(await rules.after(readEvent("src/subject.ts", "ses_rehydrate"))).toBe(false)
    expect(transcriptReads).toBe(2)
  })

  test("#given patch metadata with added, modified, and deleted files #when after runs #then only live target rules are injected once", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "added.md"), "---\nglobs: 'src/added.ts'\n---\nADDED_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "modified.md"), "---\nglobs: 'src/modified.ts'\n---\nMODIFIED_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "deleted.md"), "---\nglobs: 'src/deleted.ts'\n---\nDELETED_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_metadata",
      input: { patchText: "*** Begin Patch\n*** Add File: src/added.ts\n+added\n*** Update File: src/modified.ts\n+modified\n*** Delete File: src/deleted.ts\n*** End Patch" },
      result: {
        output: "patch output",
        content: "patch output",
        metadata: {
          files: [
            { file: "src/added.ts", status: "added", patch: "..." },
            { file: "src/modified.ts", status: "modified", patch: "..." },
            { file: "src/deleted.ts", status: "deleted", patch: "..." },
          ],
        },
      },
    }

    expect(await rules.after(input)).toBe(true)

    const content = String(input.result.content)
    expect(content.split("ADDED_RULE").length - 1).toBe(1)
    expect(content.split("MODIFIED_RULE").length - 1).toBe(1)
    expect(content).not.toContain("DELETED_RULE")
  })

  test("#given patch input without metadata #when patchText adds, moves, and deletes files #then only added and moved destination rules inject", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "added.md"), "---\nglobs: 'src/added.ts'\n---\nADDED_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "origin.md"), "---\nglobs: 'src/origin.ts'\n---\nORIGIN_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "destination.md"), "---\nglobs: 'src/destination.ts'\n---\nDESTINATION_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "deleted.md"), "---\nglobs: 'src/deleted.ts'\n---\nDELETED_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_text",
      input: {
        patchText: [
          "*** Begin Patch",
          "*** Add File: src/added.ts",
          "+added",
          "*** Update File: src/origin.ts",
          "*** Move to: src/destination.ts",
          "@@",
          "-origin",
          "+destination",
          "*** Delete File: src/deleted.ts",
          "*** End Patch",
        ].join("\n"),
      },
      result: { output: "patch output", content: "patch output", metadata: {} },
    }

    expect(await rules.after(input)).toBe(true)

    const content = String(input.result.content)
    expect(content.split("ADDED_RULE").length - 1).toBe(1)
    expect(content.split("DESTINATION_RULE").length - 1).toBe(1)
    expect(content).not.toContain("ORIGIN_RULE")
    expect(content).not.toContain("DELETED_RULE")
  })

  test("#given conflicting patch metadata and patchText #when after runs #then metadata targets win", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "metadata.md"), "---\nglobs: 'src/metadata.ts'\n---\nMETADATA_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "text.md"), "---\nglobs: 'src/text.ts'\n---\nPATCH_TEXT_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_precedence",
      input: { patchText: "*** Begin Patch\n*** Add File: src/text.ts\n+text\n*** End Patch" },
      result: {
        output: "patch output",
        content: "patch output",
        metadata: { files: [{ file: "src/metadata.ts", status: "modified", patch: "..." }] },
      },
    }

    expect(await rules.after(input)).toBe(true)

    const content = String(input.result.content)
    expect(content.split("METADATA_RULE").length - 1).toBe(1)
    expect(content).not.toContain("PATCH_TEXT_RULE")
  })

  test("#given patch metadata whose only targets are deletions #when patchText names a live file #then nothing falls back and nothing is injected", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "removed.md"), "---\nglobs: 'src/removed.ts'\n---\nREMOVED_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "fallback.md"), "---\nglobs: 'src/fallback.ts'\n---\nFALLBACK_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_deleted_only",
      input: { patchText: "*** Begin Patch\n*** Add File: src/fallback.ts\n+fallback\n*** End Patch" },
      result: {
        output: "patch output",
        content: "patch output",
        metadata: {
          files: [
            { file: "src/removed.ts", status: "deleted", patch: "..." },
            { file: "src/removed.ts", type: "delete", patch: "..." },
          ],
        },
      },
    }

    expect(await rules.after(input)).toBe(false)
    expect(input.result.content).toBe("patch output")
  })

  test("#given one patch touching two files that share a rule #when after runs #then the shared rule is injected once", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "shared.md"), "---\nglobs: 'src/*.ts'\n---\nSHARED_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_shared_once",
      input: { patchText: "*** Begin Patch\n*** Update File: src/a.ts\n+a\n*** Update File: src/b.ts\n+b\n*** End Patch" },
      result: {
        output: "first output",
        content: "first output",
        metadata: {
          files: [
            { file: "src/a.ts", status: "modified", patch: "..." },
            { file: "src/b.ts", status: "modified", patch: "..." },
          ],
        },
      },
    }

    expect(await rules.after(input)).toBe(true)
    expect(String(input.result.content).split("SHARED_RULE").length - 1).toBe(1)
  })

  test("#given a session that already injected a shared rule #when a second patch touches the same file #then the rule is not repeated and the result is unchanged", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "shared.md"), "---\nglobs: 'src/*.ts'\n---\nSHARED_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const first = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_dedup",
      input: { patchText: "*** Begin Patch\n*** Update File: src/a.ts\n+a\n*** End Patch" },
      result: {
        output: "first output",
        content: "first output",
        metadata: { files: [{ file: "src/a.ts", status: "modified", patch: "..." }] },
      },
    }
    expect(await rules.after(first)).toBe(true)
    expect(String(first.result.content).split("SHARED_RULE").length - 1).toBe(1)

    const second = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_dedup",
      input: { patchText: "*** Begin Patch\n*** Update File: src/a.ts\n+a\n*** End Patch" },
      result: {
        output: "second output",
        content: "second output",
        metadata: { files: [{ file: "src/a.ts", status: "modified", patch: "..." }] },
      },
    }

    expect(await rules.after(second)).toBe(false)
    expect(second.result.content).toBe("second output")
  })

  test("#given a patch event that is not completed #when after runs #then it returns false without mutating the result", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "always.md"), "---\nalwaysApply: true\n---\nALWAYS_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "error",
      tool: "patch",
      sessionID: "ses_patch_status",
      input: { patchText: "*** Begin Patch\n*** Add File: src/status.ts\n+x\n*** End Patch" },
      result: {
        output: "failed output",
        content: "failed output",
        metadata: { files: [{ file: "src/status.ts", status: "added", patch: "..." }] },
      },
    }

    expect(await rules.after(input)).toBe(false)
    expect(input.result.content).toBe("failed output")
  })

  test("#given a patch event without a session id #when after runs #then it returns false without mutating the result", async () => {
    const root = fixture()
    fs.writeFileSync(path.join(root, ".omo", "rules", "always.md"), "---\nalwaysApply: true\n---\nALWAYS_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "completed",
      tool: "patch",
      input: { patchText: "*** Begin Patch\n*** Add File: src/session.ts\n+x\n*** End Patch" },
      result: {
        output: "no session output",
        content: "no session output",
        metadata: { files: [{ file: "src/session.ts", status: "added", patch: "..." }] },
      },
    }

    expect(await rules.after(input)).toBe(false)
    expect(input.result.content).toBe("no session output")
  })

  test("#given a rule created while transcript hydration is pending #when a read event runs #then rules discovered before hydration are kept", async () => {
    const root = fixture()
    const rules = createNativeRulesInjector({
      directory: root,
      home: path.join(root, "home"),
      getSessionMessages: async () => {
        fs.writeFileSync(path.join(root, ".omo", "rules", "created-during-hydration.md"), "---\nalwaysApply: true\n---\nORDERING_RULE\n")
        return []
      },
    })
    const input = readEvent("src/subject.ts", "ses_ordering")

    expect(await rules.after(input)).toBe(false)
    expect(input.result.content).toBe("read output")
  })

  test("#given one patch touching a far and a near target listed far first #when after runs #then rules append once ordered by distance", async () => {
    const root = fixture()
    fs.mkdirSync(path.join(root, "a", "b", ".omo", "rules"), { recursive: true })
    fs.mkdirSync(path.join(root, "far"), { recursive: true })
    fs.writeFileSync(path.join(root, "a", "b", "near.ts"), "export const near = 1\n")
    fs.writeFileSync(path.join(root, "far", "far.ts"), "export const far = 1\n")
    fs.writeFileSync(path.join(root, "a", "b", ".omo", "rules", "near.md"), "---\nglobs: 'a/b/near.ts'\n---\nNEAR_RULE\n")
    fs.writeFileSync(path.join(root, ".omo", "rules", "far.md"), "---\nglobs: 'far/far.ts'\n---\nFAR_RULE\n")
    const rules = createNativeRulesInjector({ directory: root, home: path.join(root, "home") })
    const input = {
      status: "completed",
      tool: "patch",
      sessionID: "ses_patch_order",
      input: {
        patchText: "*** Begin Patch\n*** Update File: far/far.ts\n+far\n*** Update File: a/b/near.ts\n+near\n*** End Patch",
      },
      result: {
        output: "patch output",
        content: [],
        metadata: {
          files: [
            { file: "far/far.ts", status: "modified", patch: "..." },
            { file: "a/b/near.ts", status: "modified", patch: "..." },
          ],
        },
      },
    }

    expect(await rules.after(input)).toBe(true)

    expect(input.result.content).toHaveLength(1)
    const combined = String(input.result.content[0]?.text)
    expect(combined).toContain("NEAR_RULE")
    expect(combined).toContain("FAR_RULE")
    expect(combined.indexOf("NEAR_RULE")).toBeLessThan(combined.indexOf("FAR_RULE"))
  })
})
