import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
	mkdirSync,
	mkdtempSync,
	lstatSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

const repoRoot = join(import.meta.dir, "..")

// #10137 / PR #12193: no harness gives a reviewer a read tool with a descriptor-relative
// no-follow open, so the old descriptor-first step could never pass on a read-only host and
// every round ended INCONCLUSIVE. The contract now binds review through a SHA-256 the parent
// computes with its provided shell tool before dispatch and on completion, and a content-only
// verdict is rejected. The fork accepts the residual TOCTOU named by the vault and maintainer
// decision (2026-12-22): the binding is hash equality, not one file descriptor, so a swap-and-
// restore of different bytes between the two hashes is not detected. Every observed mismatch,
// symlink, path drift, or missing receipt still fails closed as INCONCLUSIVE.
const surfaces = (
	[
		[
			"shared (OpenCode Ultimate / V2 omoAdapt)",
			["packages", "shared-skills", "skills", "ulw-plan", "references", "full-workflow.md"],
		],
		["omo-senpi", ["packages", "omo-senpi", "skills", "ulw-plan", "references", "full-workflow.md"]],
		[
			"Codex component",
			["packages", "omo-codex", "plugin", "components", "ultrawork", "skills", "ulw-plan", "references", "full-workflow.md"],
		],
	] as const
).map(([name, segments]) => ({ name, workflowPath: join(repoRoot, ...segments) }))

type HashCheck = {
	readonly computed_by: string
	readonly tool: string
	readonly run_from: string
	readonly precheck: string
	readonly precheck_requires: readonly string[]
	readonly commands: readonly string[]
	readonly runs: readonly string[]
	readonly pass_requires: string
	readonly on_mismatch: string
}

type Intake = {
	readonly read_mechanism: string
	readonly pre_read_validation: readonly string[]
	readonly drift_verdict: string
	readonly drift_conditions: readonly string[]
	readonly artifact_hash_check: HashCheck
	readonly reviewer_digest_echo: string
	readonly approval_requires: readonly string[]
	readonly content_only_review: string
}

const PLAN_BYTES = "# Example plan\n\n- [ ] 1. Do the thing\n"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(record: Record<string, unknown>, key: string): string {
	const value = record[key]
	if (typeof value !== "string") throw new Error(`${key} must be a string`)
	return value
}

function texts(record: Record<string, unknown>, key: string): readonly string[] {
	const value = record[key]
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${key} must be a string array`)
	}
	return value.filter((item): item is string => typeof item === "string")
}

function readIntake(workflow: string): Intake {
	const fence = "```"
	const match = workflow.match(new RegExp(`<!-- ulw-plan-review-intake-contract -->\\s*${fence}json\\s*([\\s\\S]*?)\\s*${fence}`))
	const raw = match?.[1]
	if (raw === undefined) throw new Error("missing ulw-plan-review-intake-contract")
	const parsed: unknown = JSON.parse(raw)
	if (!isRecord(parsed)) throw new Error("intake contract must be an object")
	const hashCheck = parsed["artifact_hash_check"]
	if (!isRecord(hashCheck)) throw new Error("artifact_hash_check must be an object")
	return {
		read_mechanism: text(parsed, "read_mechanism"),
		pre_read_validation: texts(parsed, "pre_read_validation"),
		drift_verdict: text(parsed, "drift_verdict"),
		drift_conditions: texts(parsed, "drift_conditions"),
		artifact_hash_check: {
			computed_by: text(hashCheck, "computed_by"),
			tool: text(hashCheck, "tool"),
			run_from: text(hashCheck, "run_from"),
			precheck: text(hashCheck, "precheck"),
			precheck_requires: texts(hashCheck, "precheck_requires"),
			commands: texts(hashCheck, "commands"),
			runs: texts(hashCheck, "runs"),
			pass_requires: text(hashCheck, "pass_requires"),
			on_mismatch: text(hashCheck, "on_mismatch"),
		},
		reviewer_digest_echo: text(parsed, "reviewer_digest_echo"),
		approval_requires: texts(parsed, "approval_requires"),
		content_only_review: text(parsed, "content_only_review"),
	}
}

function isApproved(intake: Intake, evidence: Readonly<Record<string, boolean>>): boolean {
	return intake.approval_requires.length > 0 && intake.approval_requires.every((item) => evidence[item] === true)
}

const PRECHECK_TOKEN = "all_ancestors_real_directories_and_final_regular_file_no_symlink"
const PRECHECK_REQUIREMENTS = [
	"workspace_relative_canonical_equality",
	"every_ancestor_segment_real_directory_not_symlink",
	"final_segment_regular_file_not_symlink",
] as const

function checkWorkspaceRelativeCanonicalEquality(workspaceRoot: string, target: string): "ok" | "INCONCLUSIVE" {
	if (target.length === 0 || isAbsolute(target) || target.includes("\0")) return "INCONCLUSIVE"
	const segments = target.split("/")
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return "INCONCLUSIVE"
	const resolvedRoot = resolve(workspaceRoot)
	const resolvedTarget = resolve(resolvedRoot, target)
	if (relative(resolvedRoot, resolvedTarget).split(sep).join("/") !== target) return "INCONCLUSIVE"
	return "ok"
}

function checkEveryAncestorSegmentRealDirectory(workspaceRoot: string, target: string): "ok" | "INCONCLUSIVE" {
	const resolvedRoot = resolve(workspaceRoot)
	const segments = target.split("/")
	let current = resolvedRoot
	try {
		for (const segment of segments.slice(0, -1)) {
			current = join(current, segment)
			const stats = lstatSync(current)
			if (stats.isSymbolicLink() || !stats.isDirectory()) return "INCONCLUSIVE"
		}
	} catch (error) {
		if (error instanceof Error) return "INCONCLUSIVE"
		throw error
	}
	return "ok"
}

function checkFinalSegmentRegularFile(workspaceRoot: string, target: string): "ok" | "INCONCLUSIVE" {
	const segments = target.split("/")
	if (segments.length === 0 || segments.at(-1) === undefined) return "INCONCLUSIVE"
	try {
		const stats = lstatSync(join(resolve(workspaceRoot), ...segments))
		if (stats.isSymbolicLink() || !stats.isFile()) return "INCONCLUSIVE"
	} catch (error) {
		if (error instanceof Error) return "INCONCLUSIVE"
		throw error
	}
	return "ok"
}

// The precheck is not invented here: the contract publishes both its token and the ordered
// requirements, and this runner executes exactly that published list through one shared
// implementation per requirement. A requirement without an implementation fails loudly.
const PRECHECK_IMPLEMENTATIONS: Readonly<
	Record<string, (workspaceRoot: string, target: string) => "ok" | "INCONCLUSIVE">
> = {
	workspace_relative_canonical_equality: checkWorkspaceRelativeCanonicalEquality,
	every_ancestor_segment_real_directory_not_symlink: checkEveryAncestorSegmentRealDirectory,
	final_segment_regular_file_not_symlink: checkFinalSegmentRegularFile,
}

function runContractPrecheck(check: HashCheck, workspaceRoot: string, target: string): "ok" | "INCONCLUSIVE" {
	if (check.precheck !== PRECHECK_TOKEN) {
		throw new Error(`contract precheck ${check.precheck} does not name the published non-symlink segment rule`)
	}
	if (check.precheck_requires.length === 0) return "INCONCLUSIVE"
	for (const requirement of check.precheck_requires) {
		const implementation = PRECHECK_IMPLEMENTATIONS[requirement]
		if (implementation === undefined) {
			throw new Error(`contract precheck requirement has no shared implementation: ${requirement}`)
		}
		const verdict = implementation(workspaceRoot, target)
		if (verdict !== "ok") return verdict
	}
	return "ok"
}

async function runProvidedHash(check: HashCheck, workspaceRoot: string, target: string): Promise<string> {
	const command = check.commands.find((candidate) => {
		const executable = candidate.split(" ")[0]
		return executable !== undefined && Bun.which(executable) !== null
	})
	if (command === undefined) throw new Error("no contract hash command is available on this host")
	const proc = Bun.spawn(["sh", "-c", command.replaceAll("<literal-target>", `'${target}'`)], {
		cwd: workspaceRoot,
		stdout: "pipe",
		stderr: "pipe",
	})
	const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
	expect(exitCode).toBe(0)
	return stdout.trim().split(/\s+/)[0] ?? ""
}

function writePlan(workspaceRoot: string): string {
	const target = ".omo/plans/example.md"
	mkdirSync(join(workspaceRoot, ".omo", "plans"), { recursive: true })
	writeFileSync(join(workspaceRoot, target), PLAN_BYTES)
	return target
}

describe("#given a reviewer whose provided read tool has no descriptor-relative no-follow open (#10137)", () => {
	for (const surface of surfaces) {
		const intake = readIntake(readFileSync(surface.workflowPath, "utf8"))
		const check = intake.artifact_hash_check

		test(`#then ${surface.name} asks only for the provided read tool on the exact target and keeps drift INCONCLUSIVE`, () => {
			expect(intake.read_mechanism).toBe("provided_read_tool_exact_target")
			expect(intake.pre_read_validation).toEqual(["workspace_relative_canonical_equality"])
			expect(intake.drift_verdict).toBe("INCONCLUSIVE")
			expect(intake.drift_conditions).not.toContain("ancestor_descriptor_mismatch")
		})

		test(`#then ${surface.name} delegates pre/post SHA-256 to the parent's shell tool and rejects content-only review`, () => {
			expect(check.computed_by).toBe("parent")
			expect(check.tool).toBe("provided_shell_tool")
			expect(check.run_from).toBe("workspace_root")
			expect(check.precheck).toBe(PRECHECK_TOKEN)
			expect(check.runs).toEqual(["before_dispatch", "on_completion"])
			expect(check.pass_requires).toBe("live_sha256_equals_artifact_identity")
			expect(check.on_mismatch).toBe("INCONCLUSIVE")
			expect(intake.reviewer_digest_echo).toBe("binding_echo_not_verification")
			expect(intake.content_only_review).toBe("rejected")
			expect(intake.approval_requires).toContain("receipt_identity_match")
			expect(intake.approval_requires).toContain("artifact_hash_check_pass")
			expect(isApproved(intake, { reviewer_okay: true })).toBe(false)
			expect(isApproved(intake, { reviewer_okay: true, required_echo_matches: true })).toBe(false)
		})

		test(`#then ${surface.name} contract itself requires real non-symlink ancestor directories and a regular non-symlink final file`, () => {
			expect(check.precheck).toBe(PRECHECK_TOKEN)
			expect(check.precheck_requires).toEqual([...PRECHECK_REQUIREMENTS])
			expect(intake.drift_conditions).toContain("symlink_in_artifact_path")
			expect(check.on_mismatch).toBe("INCONCLUSIVE")
		})

		test(`#when ${surface.name} hashes an unchanged plan #then pre/post match and approval passes`, async () => {
			const workspaceRoot = mkdtempSync(join(tmpdir(), "ulw-plan-hash-check-"))
			try {
				const target = writePlan(workspaceRoot)
				expect(runContractPrecheck(check, workspaceRoot, target)).toBe("ok")
				const beforeDispatch = await runProvidedHash(check, workspaceRoot, target)
				expect(beforeDispatch).toBe(createHash("sha256").update(PLAN_BYTES).digest("hex"))
				const onCompletion = await runProvidedHash(check, workspaceRoot, target)
				expect(onCompletion).toBe(beforeDispatch)
				const evidence = {
					reviewer_okay: true,
					required_echo_matches: true,
					receipt_identity_match: true,
					artifact_hash_check_pass: onCompletion === beforeDispatch,
				}
				expect(isApproved(intake, evidence)).toBe(true)
			} finally {
				rmSync(workspaceRoot, { recursive: true, force: true })
			}
		})

		test(`#when ${surface.name} plan bytes change after dispatch #then the live hash mismatch is INCONCLUSIVE`, async () => {
			const workspaceRoot = mkdtempSync(join(tmpdir(), "ulw-plan-hash-drift-"))
			try {
				const target = writePlan(workspaceRoot)
				const approvedDigest = await runProvidedHash(check, workspaceRoot, target)
				writeFileSync(join(workspaceRoot, target), `${PLAN_BYTES}- [ ] 2. Added after dispatch\n`)
				const liveDigest = await runProvidedHash(check, workspaceRoot, target)
				expect(liveDigest).not.toBe(approvedDigest)
				expect(check.on_mismatch).toBe("INCONCLUSIVE")
				expect(isApproved(intake, { reviewer_okay: true, artifact_hash_check_pass: liveDigest === approvedDigest })).toBe(false)
			} finally {
				rmSync(workspaceRoot, { recursive: true, force: true })
			}
		})

		test(`#when ${surface.name} target or ancestor is a symlink #then precheck rejects it even if hashed bytes match`, async () => {
			const workspaceRoot = mkdtempSync(join(tmpdir(), "ulw-plan-hash-symlink-"))
			const outside = mkdtempSync(join(tmpdir(), "ulw-plan-hash-symlink-outside-"))
			try {
				const target = writePlan(workspaceRoot)
				const outsideFile = join(outside, "example.md")
				writeFileSync(outsideFile, PLAN_BYTES)
				rmSync(join(workspaceRoot, target))
				symlinkSync(outsideFile, join(workspaceRoot, target))
				expect(runContractPrecheck(check, workspaceRoot, target)).toBe("INCONCLUSIVE")
				expect(await runProvidedHash(check, workspaceRoot, target)).toBe(
					createHash("sha256").update(PLAN_BYTES).digest("hex"),
				)
				rmSync(join(workspaceRoot, ".omo"), { recursive: true, force: true })
				symlinkSync(outside, join(workspaceRoot, ".omo"))
				expect(runContractPrecheck(check, workspaceRoot, target)).toBe("INCONCLUSIVE")
			} finally {
				rmSync(workspaceRoot, { recursive: true, force: true })
				rmSync(outside, { recursive: true, force: true })
			}
		})

		test(`#when ${surface.name} target path drifts from the recorded literal path #then precheck rejects it`, () => {
			const workspaceRoot = mkdtempSync(join(tmpdir(), "ulw-plan-hash-path-"))
			try {
				const target = writePlan(workspaceRoot)
				for (const drifted of [
					resolve(workspaceRoot, target),
					".omo/plans/../plans/example.md",
					".omo/./plans/example.md",
					"../outside.md",
				]) {
					expect(runContractPrecheck(check, workspaceRoot, drifted)).toBe("INCONCLUSIVE")
				}
				renameSync(join(workspaceRoot, target), join(workspaceRoot, ".omo", "plans", "moved.md"))
				expect(runContractPrecheck(check, workspaceRoot, target)).toBe("INCONCLUSIVE")
			} finally {
				rmSync(workspaceRoot, { recursive: true, force: true })
			}
		})
	}
})
