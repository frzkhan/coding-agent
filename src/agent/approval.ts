export type ToolApprovalRequest = {
  toolName: string;
  arguments: Record<string, unknown>;
  step: number;
};

export type ToolApprovalDecision = {
  approved: boolean;
  /** Free-text reason from the human, passed back to the model on denial. */
  feedback?: string;
};

export type ToolApprover = (request: ToolApprovalRequest) => Promise<ToolApprovalDecision>;

export type ApprovalAnswer =
  | { kind: "approve" }
  | { kind: "always" }
  | { kind: "deny"; feedback?: string };

const PREVIEW_MAX_LINES = 20;

function previewLines(text: string, prefix: string, maxLines = PREVIEW_MAX_LINES): string[] {
  const lines = text.split("\n");
  const shown = lines.slice(0, maxLines).map((line) => `${prefix}${line}`);
  if (lines.length > maxLines) shown.push(`${prefix}... (${lines.length - maxLines} more lines)`);
  return shown;
}

/** Human-readable description of what a mutating tool call is about to do. */
export function formatApprovalRequest(request: ToolApprovalRequest): string {
  const args = request.arguments;
  const path = String(args.path ?? "");

  if (request.toolName === "shell") {
    return [`Run shell command:`, `  $ ${String(args.command ?? "")}`].join("\n");
  }

  if (request.toolName === "writeFile") {
    const content = String(args.content ?? "");
    const lineCount = content ? content.split("\n").length : 0;
    return [`Write file ${path} (${lineCount} lines):`, ...previewLines(content, "  + ")].join("\n");
  }

  if (request.toolName === "str_replace") {
    const oldString = String(args.old_string ?? args.oldString ?? "");
    const newString = String(args.new_string ?? args.newString ?? "");
    return [`Edit file ${path}:`, ...previewLines(oldString, "  - "), ...previewLines(newString, "  + ")].join("\n");
  }

  return `Call ${request.toolName} with ${JSON.stringify(args)}`;
}

/**
 * y / yes            → approve once
 * a / always         → approve this tool for the rest of the session
 * n / no / (empty)   → deny
 * anything else      → deny, and pass the text to the model as feedback
 */
export function parseApprovalAnswer(answer: string): ApprovalAnswer {
  const text = answer.trim();
  const lower = text.toLowerCase();
  if (lower === "y" || lower === "yes") return { kind: "approve" };
  if (lower === "a" || lower === "always") return { kind: "always" };
  if (lower === "" || lower === "n" || lower === "no") return { kind: "deny" };
  return { kind: "deny", feedback: text };
}

export type InteractiveApproverOptions = {
  ask: (prompt: string) => Promise<string>;
  print: (text: string) => void;
  /** Tool names approved with "always"; shared across turns in a session. */
  alwaysApproved: Set<string>;
};

export function createInteractiveApprover(options: InteractiveApproverOptions): ToolApprover {
  return async (request) => {
    if (options.alwaysApproved.has(request.toolName)) return { approved: true };

    options.print(formatApprovalRequest(request));
    let answer: string;
    try {
      answer = await options.ask("Allow? [y]es / [n]o / [a]lways for this tool / or type feedback: ");
    } catch {
      return { approved: false, feedback: "Approval prompt was interrupted." };
    }

    const parsed = parseApprovalAnswer(answer);
    if (parsed.kind === "always") {
      options.alwaysApproved.add(request.toolName);
      return { approved: true };
    }
    if (parsed.kind === "approve") return { approved: true };
    return { approved: false, feedback: parsed.feedback };
  };
}

export const autoApprover: ToolApprover = async () => ({ approved: true });

export function denyAllApprover(reason: string): ToolApprover {
  return async () => ({ approved: false, feedback: reason });
}
