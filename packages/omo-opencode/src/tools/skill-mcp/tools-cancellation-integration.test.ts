import { describe, expect, it } from "bun:test"
import type { ToolContext } from "@opencode-ai/plugin/tool"
import type { LoadedSkill } from "../../features/opencode-skill-loader/types"
import { SkillMcpManager } from "../../../../mcp-client-core/src/skill-mcp-manager/manager"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createSkillMcpTool } from "./tools"

function createMockSkillWithMcp(name: string, mcpServers: Record<string, unknown>): LoadedSkill {
  return {
    name,
    path: `/test/skills/${name}/SKILL.md`,
    resolvedPath: `/test/skills/${name}`,
    definition: {
      name,
      description: `Test skill ${name}`,
      template: "Test template",
    },
    scope: "opencode-project",
    mcpConfig: unsafeTestValue<LoadedSkill["mcpConfig"]>(mcpServers),
  }
}

describe("skill_mcp tool cancellation integration", () => {
  it("#given a pre-aborted tool context #when the tool executes through the real manager #then the abort reason reaches the manager", async () => {
    // given
    const manager = new SkillMcpManager()
    const skills = [
      createMockSkillWithMcp("test-skill", {
        "test-server": { command: "nonexistent-mcp-binary-for-cancellation-test" },
      }),
    ]
    const tool = createSkillMcpTool({
      manager,
      getLoadedSkills: () => skills,
      getSessionID: () => "test-session",
    })
    const controller = new AbortController()
    const reason = new Error("integration tool abort")
    controller.abort(reason)
    const context: ToolContext = {
      sessionID: "test-session",
      messageID: "msg-1",
      agent: "test-agent",
      directory: "/test",
      worktree: "/test",
      abort: controller.signal,
      metadata: () => {},
      ask: async () => {},
    }

    // when / then
    await expect(
      tool.execute({ mcp_name: "test-server", tool_name: "slow" }, context),
    ).rejects.toBe(reason)
    expect(manager.getConnectedServers()).toEqual([])
  })
})
