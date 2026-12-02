import { describe, expect, it } from "vitest";
import { runAgentLoop } from "./loop.js";
import {
  createInteractiveApprover,
  formatApprovalRequest,
  parseApprovalAnswer,
  type ToolApprovalRequest
} from "./approval.js";
import type { ChatMessage, LlmClient, LlmResponse } from "../llm/client.js";
import { ToolRegistry, type Tool } from "../tools/types.js";

class SequenceClient implements LlmClient {
  private index = 0;
  readonly seen: ChatMessage[][] = [];

  constructor(private readonly responses: LlmResponse[]) {}

  async generate(messages: ChatMessage[]): Promise<LlmResponse> {
    this.seen.push([...messages]);
    const response = this.responses[this.index];
    this.index += 1;
    return response;
  }
}

class GatedShellTool implements Tool {
  readonly name = "shell";
  readonly requiresApproval = true;
  readonly commands: string[] = [];

  async run(args: Record<string, unknown>) {
    this.commands.push(String(args.command));
    return { ok: true, output: "ran" };
  }
}

class ReadTool implements Tool {
  readonly name = "readFile";
  calls = 0;

  async run() {
    this.calls += 1;
    return { ok: true, output: "contents" };
  }
}

function shellCall(command: string): LlmResponse {
  return { text: "run it", done: false, toolCall: { name: "shell", arguments: { command } } };
}

describe("parseApprovalAnswer", () => {
  it("parses approve, always, deny and feedback", () => {
    expect(parseApprovalAnswer("y")).toEqual({ kind: "approve" });
    expect(parseApprovalAnswer(" YES ")).toEqual({ kind: "approve" });
    expect(parseApprovalAnswer("a")).toEqual({ kind: "always" });
    expect(parseApprovalAnswer("")).toEqual({ kind: "deny" });
    expect(parseApprovalAnswer("n")).toEqual({ kind: "deny" });
    expect(parseApprovalAnswer("use pnpm instead")).toEqual({ kind: "deny", feedback: "use pnpm instead" });
  });
});

describe("formatApprovalRequest", () => {
  it("shows the shell command", () => {
    expect(formatApprovalRequest({ toolName: "shell", arguments: { command: "npm test" }, step: 1 })).toContain(
      "$ npm test"
    );
  });

  it("shows a diff-like preview for str_replace", () => {
    const text = formatApprovalRequest({
      toolName: "str_replace",
      arguments: { path: "src/a.ts", old_string: "foo", new_string: "bar" },
      step: 1
    });
    expect(text).toContain("src/a.ts");
    expect(text).toContain("  - foo");
    expect(text).toContain("  + bar");
  });

  it("truncates long writeFile previews", () => {
    const content = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n");
    const text = formatApprovalRequest({ toolName: "writeFile", arguments: { path: "x.txt", content }, step: 1 });
    expect(text).toContain("(30 lines)");
    expect(text).toContain("10 more lines");
    expect(text).not.toContain("line25");
  });
});

describe("createInteractiveApprover", () => {
  const request: ToolApprovalRequest = { toolName: "shell", arguments: { command: "ls" }, step: 1 };

  it("remembers 'always' for the tool", async () => {
    const answers = ["a"];
    let asked = 0;
    const alwaysApproved = new Set<string>();
    const approver = createInteractiveApprover({
      ask: async () => {
        asked += 1;
        return answers.shift() ?? "n";
      },
      print: () => {},
      alwaysApproved
    });

    expect(await approver(request)).toEqual({ approved: true });
    expect(await approver(request)).toEqual({ approved: true });
    expect(asked).toBe(1);
    expect(alwaysApproved.has("shell")).toBe(true);
  });

  it("denies when the prompt throws", async () => {
    const approver = createInteractiveApprover({
      ask: async () => {
        throw new Error("closed");
      },
      print: () => {},
      alwaysApproved: new Set()
    });
    expect((await approver(request)).approved).toBe(false);
  });
});

describe("runAgentLoop approval gate", () => {
  it("does not run a denied tool and feeds feedback to the model", async () => {
    const registry = new ToolRegistry();
    const shell = new GatedShellTool();
    registry.register(shell);
    const client = new SequenceClient([shellCall("rm -rf build"), { text: "ok, skipped", done: true }]);
    const steps: string[] = [];

    const result = await runAgentLoop({
      llmClient: client,
      toolRegistry: registry,
      maxSteps: 3,
      systemPrompt: "system",
      task: "clean up",
      approveToolCall: async () => ({ approved: false, feedback: "don't delete build" }),
      onStep: (_step, info) => steps.push(info)
    });

    expect(shell.commands).toEqual([]);
    expect(result.stopReason).toBe("done");
    const observation = client.seen[1].at(-1)!;
    expect(observation.role).toBe("tool");
    expect(observation.content).toContain("denied");
    expect(observation.content).toContain("don't delete build");
    expect(steps.some((s) => s.startsWith("Tool denied by user:"))).toBe(true);
  });

  it("runs an approved tool", async () => {
    const registry = new ToolRegistry();
    const shell = new GatedShellTool();
    registry.register(shell);
    const requests: ToolApprovalRequest[] = [];

    await runAgentLoop({
      llmClient: new SequenceClient([shellCall("npm test"), { text: "done", done: true }]),
      toolRegistry: registry,
      maxSteps: 3,
      systemPrompt: "system",
      task: "run tests",
      approveToolCall: async (req) => {
        requests.push(req);
        return { approved: true };
      }
    });

    expect(shell.commands).toEqual(["npm test"]);
    expect(requests).toEqual([{ toolName: "shell", arguments: { command: "npm test" }, step: 1 }]);
  });

  it("does not ask for tools that do not require approval", async () => {
    const registry = new ToolRegistry();
    const read = new ReadTool();
    registry.register(read);
    let asked = 0;

    await runAgentLoop({
      llmClient: new SequenceClient([
        { text: "read", done: false, toolCall: { name: "readFile", arguments: { path: "a" } } },
        { text: "done", done: true }
      ]),
      toolRegistry: registry,
      maxSteps: 3,
      systemPrompt: "system",
      task: "what is in a",
      approveToolCall: async () => {
        asked += 1;
        return { approved: false };
      }
    });

    expect(asked).toBe(0);
    expect(read.calls).toBe(1);
  });

  it("treats an approver error as a denial", async () => {
    const registry = new ToolRegistry();
    const shell = new GatedShellTool();
    registry.register(shell);

    await runAgentLoop({
      llmClient: new SequenceClient([shellCall("ls"), { text: "done", done: true }]),
      toolRegistry: registry,
      maxSteps: 3,
      systemPrompt: "system",
      task: "list",
      approveToolCall: async () => {
        throw new Error("tty gone");
      }
    });

    expect(shell.commands).toEqual([]);
  });
});
