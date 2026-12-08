import { projectedInputTokens } from "../kb-qa/live.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface TaskView {
  taskId: string;
  instruction: string;
  supervisor: {
    first_name: string;
    last_name: string;
    email: string;
    phone_number: string;
  };
  appDescriptions: Record<string, string>;
  scenarioId: string;
  /**
   * Account passwords and tokens the task already exposes.
   * Stored traces use these. The model prompt does not.
   */
  credentials?: readonly string[];
}

const CREDENTIAL_PLACEHOLDERS = new Set([
  "string",
  "password",
  "token",
  "none",
  "null",
  "true",
  "false",
  "integer",
  "number",
  "boolean",
]);

/**
 * Exact-match redaction for a task credential.
 * Ordinary words stay in the trace. A value needs a letter and a digit or symbol.
 */
export function taskCredentialValue(value: string): string | null {
  const text = value.trim();
  if (text.length < 6 || CREDENTIAL_PLACEHOLDERS.has(text.toLowerCase())) return null;
  let letter = false;
  let digit = false;
  let symbol = false;
  for (const char of text) {
    if ((char >= "A" && char <= "Z") || (char >= "a" && char <= "z")) letter = true;
    else if (char >= "0" && char <= "9") digit = true;
    else symbol = true;
  }
  if (!letter || (!digit && !symbol)) return null;
  return text;
}

export interface DemoExample {
  taskId: string;
  instruction: string;
  code: string;
}

export function extractPython(text: string): string {
  const fenced = /```python[^\n]*\n([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]?.trim()) return fenced[1].trim();
  const partial = /```python[^\n]*\n([\s\S]*)$/i.exec(text);
  if (partial?.[1]?.trim()) return partial[1].trim();
  const generic = /```[^\n]*\n([\s\S]*?)```/.exec(text);
  if (generic?.[1] && /\bapis\.|\bprint\(/.test(generic[1])) return generic[1].trim();
  return "";
}

export function observationMessage(output: string): string {
  const body = output.endsWith("\n") ? output : `${output}\n`;
  return `Output:\n\`\`\`\n${body}\`\`\`\n\n`;
}

export function taskUserMessage(task: TaskView): string {
  const apps = Object.entries(task.appDescriptions)
    .map(([name, description]) => `- ${name}: ${description}`)
    .join("\n");
  return [
    `Task: ${task.instruction}`,
    `Supervisor: ${task.supervisor.first_name} ${task.supervisor.last_name} <${task.supervisor.email}>`,
    "Apps:",
    apps || "- supervisor: account and task completion",
    "Reply with one python code block.",
  ].join("\n");
}

export function plainMessages(system: string, task: TaskView, extraSystem = ""): ChatMessage[] {
  const body = extraSystem.trim() ? `${system}\n\n${extraSystem.trim()}` : system;
  return [
    { role: "system", content: body },
    { role: "user", content: taskUserMessage(task) },
  ];
}

export function appendSystem(messages: readonly ChatMessage[], extra: string): ChatMessage[] {
  const copy = messages.map((message) => ({ ...message }));
  const addition = extra.trim();
  if (!addition) return copy;
  const system = copy.find((message) => message.role === "system");
  if (system) system.content = `${system.content}\n\n${addition}`;
  else copy.unshift({ role: "system", content: addition });
  return copy;
}

export function demoBlock(demos: readonly DemoExample[]): string {
  if (demos.length === 0) return "";
  return demos
    .map(
      (demo) =>
        `Demonstration ${demo.taskId}\nTask: ${demo.instruction}\nSolution:\n\`\`\`python\n${demo.code}\n\`\`\``,
    )
    .join("\n\n");
}

export function playbookBlock(bullets: readonly string[]): string {
  if (bullets.length === 0) return "";
  return `Playbook:\n${bullets.map((bullet) => `- ${bullet}`).join("\n")}`;
}

/**
 * Greedy pack in the given order. A demo that does not fit is skipped.
 * `exclude` drops that task so a train row never demonstrates itself.
 */
export function packDemos(
  candidates: readonly DemoExample[],
  budgetTokens: number,
  exclude?: string,
): DemoExample[] {
  if (!Number.isInteger(budgetTokens) || budgetTokens < 1)
    throw new Error("Demo token budget must be a positive integer.");
  const packed: DemoExample[] = [];
  for (const demo of candidates) {
    if (demo.taskId === exclude) continue;
    if (!demo.code.trim() || !demo.instruction.trim()) continue;
    const next = [...packed, demo];
    if (projectedInputTokens(demoBlock(next)) > budgetTokens) continue;
    packed.push(demo);
  }
  return packed;
}
