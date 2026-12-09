/**
 * Prompt the playbook reflector sees for train optimization tasks.
 * The cap is Unicode code points of the system text plus the user text.
 */

export const DEFAULT_REFLECTOR_PROMPT_CHARS = 96_000;
export const REFLECTOR_PROMPT_CHARS_MAX = 2_000_000;
/**
 * Minimum code points reserved for one task when the prompt budget can hold
 * that much for every task. A tighter budget keeps the weighted split.
 */
export const DEFAULT_REFLECTOR_TASK_FLOOR = 1_200;
/** Head-and-tail cap for one stored action, output, or check message. */
export const STORED_TRACE_FIELD_CHARS = 4_000;

export const OMITTED = "\n[...omitted...]\n";

export const REFLECTOR_SYSTEM =
  "You are the reflector. Read each train task. You will see the agent's code, the environment output, and the requirement checks that passed or failed. " +
  'Return only JSON: {"tasks":[{"taskId":"...","error":"...","rootCause":"...","correctApproach":"...","keyInsight":"...","bullets":[{"id":"...","tag":"helpful"}]}]}. ' +
  "tag is helpful, harmful, or neutral for a playbook bullet this task used. " +
  "Phrase every field in terms the agent could observe. Do not mention private_data, ground truth, or expected outputs.";

const EVALUATOR_LINE =
  /private_data|ground[\s-]?truth|expected\s+(?:output|answer|null|result|value)/i;

export interface ReflectionBulletTag {
  id: string;
  tag: "helpful" | "harmful" | "neutral";
}

export interface ReflectionTask {
  taskId: string;
  error: string;
  rootCause: string;
  correctApproach: string;
  keyInsight: string;
  bullets: ReflectionBulletTag[];
}

/** Drop lines that carry evaluator-only fields. Text without those phrases is unchanged. */
export function stripEvaluatorDetail(text: string): string {
  if (!EVALUATOR_LINE.test(text)) return text;
  return text
    .split("\n")
    .filter((line) => !EVALUATOR_LINE.test(line))
    .join("\n")
    .trim();
}

/**
 * Read a structured reflection. Null when the text is not that JSON object.
 * The lesson text omits task ids and evaluator-only lines.
 */
export function parseReflection(text: string): { tasks: ReflectionTask[]; lessons: string } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const tasks = (parsed as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return null;
  const parsedTasks: ReflectionTask[] = [];
  for (const item of tasks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const taskId = typeof row.taskId === "string" ? row.taskId : "";
    const bullets: ReflectionBulletTag[] = [];
    if (Array.isArray(row.bullets)) {
      for (const mark of row.bullets) {
        if (!mark || typeof mark !== "object" || Array.isArray(mark)) continue;
        const tag = (mark as { tag?: unknown }).tag;
        const id = (mark as { id?: unknown }).id;
        if (typeof id !== "string" || (tag !== "helpful" && tag !== "harmful" && tag !== "neutral"))
          continue;
        bullets.push({ id, tag });
      }
    }
    parsedTasks.push({
      taskId,
      error: fieldText(row.error),
      rootCause: fieldText(row.rootCause),
      correctApproach: fieldText(row.correctApproach),
      keyInsight: fieldText(row.keyInsight),
      bullets,
    });
  }
  if (parsedTasks.length === 0) return null;
  const lessons = parsedTasks
    .map((task) => {
      const lines = [
        task.error ? `Error: ${task.error}` : "",
        task.rootCause ? `Root cause: ${task.rootCause}` : "",
        task.correctApproach ? `Correct approach: ${task.correctApproach}` : "",
        task.keyInsight ? `Key insight: ${task.keyInsight}` : "",
      ].filter((line) => line.length > 0);
      return lines.join("\n");
    })
    .filter((block) => block.length > 0)
    .join("\n\n");
  return { tasks: parsedTasks, lessons: stripEvaluatorDetail(lessons) };
}

function fieldText(value: unknown): string {
  return typeof value === "string" ? stripEvaluatorDetail(value) : "";
}

export interface ReflectorStep {
  action: string;
  output: string;
}

export interface ReflectorCheck {
  requirement: string;
  passed: boolean;
  /** Failure message. Empty when the check passed. */
  message: string;
  label?: string;
}

export interface ReflectorTask {
  taskId: string;
  success: boolean;
  steps: number;
  /** Missing when this episode did not record a trajectory. */
  trace?: readonly ReflectorStep[];
  /** Missing when this episode did not record requirement checks. */
  checks?: readonly ReflectorCheck[];
}

export interface ReflectorPrompt {
  system: string;
  user: string;
}

/** Unicode code points, matching the playbook bullet length. */
export function codePoints(text: string): number {
  return [...text].length;
}

/**
 * Keep the start and end of `text` when it is over `budget`.
 * The result is at most `budget` code points.
 */
export function fitText(text: string, budget: number): string {
  const points = [...text];
  if (points.length <= budget) return text;
  if (budget <= 0) return "";
  const marker = [...OMITTED];
  if (budget <= marker.length) return points.slice(0, budget).join("");
  const keep = budget - marker.length;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return points.slice(0, head).join("") + OMITTED + points.slice(points.length - tail).join("");
}

export function assembleReflectorPrompt(
  tasks: readonly ReflectorTask[],
  options?: { maxChars?: number; minTaskChars?: number; bullets?: readonly { id: string; section: string; text: string }[] },
): ReflectorPrompt {
  const maxChars = options?.maxChars ?? DEFAULT_REFLECTOR_PROMPT_CHARS;
  const minTaskChars = options?.minTaskChars ?? DEFAULT_REFLECTOR_TASK_FLOOR;
  if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > REFLECTOR_PROMPT_CHARS_MAX) {
    throw new Error(
      `Reflector prompt cap must be an integer from 1 to ${REFLECTOR_PROMPT_CHARS_MAX}.`,
    );
  }
  if (!Number.isSafeInteger(minTaskChars) || minTaskChars < 0)
    throw new Error("Reflector per-task floor must be a non-negative integer.");
  const system = codePoints(REFLECTOR_SYSTEM) <= maxChars ? REFLECTOR_SYSTEM : fitText(REFLECTOR_SYSTEM, maxChars);
  const bulletText = formatBullets(options?.bullets ?? []);
  const userBudget = maxChars - codePoints(system);
  const userBody = renderTasks(orderTasks(tasks), Math.max(0, userBudget - codePoints(bulletText) - (bulletText ? 2 : 0)), minTaskChars);
  const user = bulletText && userBody ? `${bulletText}\n\n${userBody}` : bulletText || userBody;
  return { system, user: codePoints(user) <= userBudget ? user : fitText(user, userBudget) };
}

function formatBullets(bullets: readonly { id: string; section: string; text: string }[]): string {
  if (bullets.length === 0) return "";
  return ["Playbook bullets:", ...bullets.map((bullet) => `${bullet.id} [${bullet.section}] ${bullet.text}`)].join("\n");
}

export function reflectorPromptSize(prompt: ReflectorPrompt): number {
  return codePoints(prompt.system) + codePoints(prompt.user);
}

function orderTasks(tasks: readonly ReflectorTask[]): ReflectorTask[] {
  return [...tasks].sort((left, right) => {
    const failureFirst = Number(left.success) - Number(right.success);
    if (failureFirst !== 0) return failureFirst;
    if (left.taskId < right.taskId) return -1;
    if (left.taskId > right.taskId) return 1;
    return 0;
  });
}

function renderTasks(tasks: readonly ReflectorTask[], budget: number, floor = 0): string {
  if (budget <= 0) return "";
  if (tasks.length === 0) return fitText("No train tasks.", budget);
  const full = tasks.map((task) => renderTask(task, Number.MAX_SAFE_INTEGER));
  const separator = "\n\n";
  const gaps = separator.length * Math.max(0, tasks.length - 1);
  const natural = full.reduce((sum, section) => sum + codePoints(section), 0) + gaps;
  if (natural <= budget) return full.join(separator);

  const bodyBudget = Math.max(0, budget - gaps);
  // A failed task weighs three times a success so its trace and checks survive first.
  const weights = tasks.map((task) => (task.success ? 1 : 3));
  const useFloor = floor > 0 && tasks.length * floor <= bodyBudget;
  let shares = useFloor
    ? allocate(weights, bodyBudget - tasks.length * floor).map((extra) => floor + extra)
    : allocate(weights, bodyBudget);
  let spare = 0;
  for (let index = 0; index < tasks.length; index += 1) {
    const need = codePoints(full[index] ?? "");
    const share = shares[index] ?? 0;
    if (need < share) {
      spare += share - need;
      shares[index] = need;
    }
  }
  for (let index = 0; index < tasks.length && spare > 0; index += 1) {
    const need = codePoints(full[index] ?? "");
    const share = shares[index] ?? 0;
    if (need > share) {
      const give = Math.min(spare, need - share);
      shares[index] = share + give;
      spare -= give;
    }
  }
  const sections = tasks.map((task, index) => renderTask(task, shares[index] ?? 0));
  const joined = sections.filter((section) => section.length > 0).join(separator);
  return codePoints(joined) <= budget ? joined : fitText(joined, budget);
}

function allocate(weights: readonly number[], budget: number): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0 || budget <= 0) return weights.map(() => 0);
  const shares = weights.map((weight) => Math.floor((budget * weight) / total));
  let used = shares.reduce((sum, share) => sum + share, 0);
  let index = 0;
  while (used < budget) {
    const at = index % shares.length;
    shares[at] = (shares[at] ?? 0) + 1;
    used += 1;
    index += 1;
  }
  return shares;
}

function renderTask(task: ReflectorTask, budget: number): string {
  if (budget <= 0) return "";
  const header = `Task ${task.taskId}\nsuccess=${task.success ? 1 : 0} steps=${task.steps}`;
  const headerText = codePoints(header) <= budget ? header : fitText(header, budget);
  if (codePoints(headerText) >= budget) return headerText;
  const body = packBody(budget - codePoints(headerText) - 1, task);
  if (!body) return headerText;
  const combined = `${headerText}\n${body}`;
  return codePoints(combined) <= budget ? combined : fitText(combined, budget);
}

function packBody(budget: number, task: ReflectorTask): string {
  if (budget <= 0) return "";
  const fails = formatFailures(task.checks);
  const passes = formatPasses(task.checks);
  const trace = formatTrace(task.trace);
  const checks = joinParts([fails, passes]);
  const full = joinParts([checks, trace]);
  if (codePoints(full) <= budget) return full;
  if (!checks) return fitText(trace, budget);
  // Keep requirement checks, failed ones before passes, and give the rest of the task to the trace.
  if (codePoints(checks) >= budget) {
    if (fails && codePoints(fails) < budget) {
      const room = budget - codePoints(fails) - 1;
      return joinParts([fails, fitLines(passes, room)]);
    }
    return fitText(fails || passes, budget);
  }
  const traceBudget = budget - codePoints(checks) - 1;
  return joinParts([checks, fitText(trace, traceBudget)]);
}

function joinParts(parts: readonly string[]): string {
  return parts.filter((part) => part.length > 0).join("\n");
}

/** Keep leading lines that fit. Passed checks are dropped from the end first. */
function fitLines(text: string, budget: number): string {
  if (!text || budget <= 0) return "";
  if (codePoints(text) <= budget) return text;
  const kept: string[] = [];
  for (const line of text.split("\n")) {
    const next = [...kept, line].join("\n");
    if (codePoints(next) > budget) break;
    kept.push(line);
  }
  return kept.join("\n");
}

function formatFailures(checks: readonly ReflectorCheck[] | undefined): string {
  if (checks === undefined) return "Checks: not recorded.";
  const fails = checks.filter((check) => !check.passed);
  if (fails.length === 0) return checks.length === 0 ? "Checks: none." : "";
  return ["Checks:", ...fails.map(formatFail)].join("\n");
}

function formatPasses(checks: readonly ReflectorCheck[] | undefined): string {
  if (!checks) return "";
  const passes = checks.filter((check) => check.passed);
  if (passes.length === 0) return "";
  const lines = passes.map(formatPass);
  if (checks.some((check) => !check.passed)) return lines.join("\n");
  return ["Checks:", ...lines].join("\n");
}

function formatFail(check: ReflectorCheck): string {
  const head = `- FAIL${labelOf(check)}: ${check.requirement}`;
  const message = check.message.trim();
  return message ? `${head}\n  ${message}` : head;
}

function formatPass(check: ReflectorCheck): string {
  return `- PASS${labelOf(check)}: ${check.requirement}`;
}

function labelOf(check: ReflectorCheck): string {
  return check.label ? ` (${check.label})` : "";
}

function formatTrace(trace: readonly ReflectorStep[] | undefined): string {
  if (trace === undefined) return "Trace: not recorded.";
  if (trace.length === 0) return "Trace: none.";
  const blocks = trace.map((step, index) => {
    const number = index + 1;
    return `Step ${number} action:\n${step.action}\nStep ${number} output:\n${step.output}`;
  });
  return `Trace:\n${blocks.join("\n")}`;
}
