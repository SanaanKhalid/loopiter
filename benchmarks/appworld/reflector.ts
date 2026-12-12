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

const REFLECTION_FORMAT =
  "You are the reflector. Read each train task. You will see the agent's code, the environment output, and the requirement checks that passed or failed. " +
  'Return only JSON: {"tasks":[{"taskId":"...","error":"...","rootCause":"...","correctApproach":"...","keyInsight":"...","bullets":[{"id":"...","tag":"helpful"}]}]}. ' +
  "tag is helpful, harmful, or neutral for a playbook bullet this task used. ";

export const REFLECTOR_SYSTEM = REFLECTION_FORMAT +
  "Phrase every field in terms the agent could observe. Do not mention private_data, ground truth, or expected outputs.";

const EVALUATOR_LINE =
  /private_data|ground[\s-]?truth|expected\s+(?:output|answer|null|result|value)/i;

const GENERIC_REQUIREMENT_HEADINGS = [
  /^(?:task requirement|answers match|answer matches|no extra writes|task completed)$/i,
  /^(?:(?:selected|removed|added|created|updated|deleted|kept|remaining|returned|new) )?(?:(?:songs?|albums?|playlists?|files?|notes?|tasks?|items?|contacts?|messages?|events?|transactions?|tiles?|accounts?|orders?|users?) )?ids? must match the requested set\.?$/i,
];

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
  /** Stored for auditing only. Both trace renderers use action and raw output exclusively. */
  injectedNotes?: string;
}

export interface ReflectorCheck {
  requirement: string;
  passed: boolean;
  /** Failure message. Empty when the check passed. */
  message: string;
  label?: string;
}

/** Use only the requirement heading as prose. Diagnostics and labels can classify
 * a failure but are never interpolated into the anchored prompt. */
export function sanitizeCheck(check: ReflectorCheck): ReflectorCheck {
  const diagnostic = [check.requirement, check.label, check.message].join(" ");
  let category = "other";
  if (/changed_model_names|model[ _-]change/i.test(diagnostic)) category = "model_change_mismatch";
  else if (/execution[ _-]error|exception|http [45]\d\d|(?:type|name|runtime)error/i.test(diagnostic)) category = "execution_error";
  else if (/answer|assertionerror|\bmatch/i.test(diagnostic)) category = "answer_mismatch";

  const prose = check.requirement.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "\n").trim();
  const heading = prose.split(/[\r\n]|```|~~~|\bwith\s+test\s*\(|\b(?:assertionerror|original values|in (?:left|right) but not|left\s*\/\s*right|expected\b|actual\b|left\s*:|right\s*:)/i)[0]!;
  const summary = heading
    .replace(/^assert\s+(?:all\s+)?/i, "")
    .replace(/\b(?:must\s+)?match(?:es)?\s+(?:private_data|ground[ _-]truth)\b.*/i, "must match the requested set")
    .replace(/\b(?:private_data|ground[ _-]truth)\b.*/i, "")
    .replace(/\b(?:test_|assert_)\w+|changed_model_names|test\.case/gi, "")
    .replace(/\[[^\]]*(?:\]|$)/g, "the requested set")
    .replace(/(?:[$£€]\s*|\b(?:usd|eur|gbp)\s*)\d[\d,.]*/gi, "the requested amount")
    .replace(/\b\d[\w-]{5,}\b/g, "the requested item")
    .replace(/_ids?\b/g, (word) => word.replace("_", " "))
    .trim();
  // Fail closed on code, literal values, identifiers and long opaque strings.
  const safe = /^[a-z][a-z ,.-]*$/i.test(summary) && !/\w\.\w|\S{32}|\b(?:assert|left|right|import|lambda|yield|raise|def|return)\b/i.test(summary);
  const normalized = summary.replace(/\s+/g, " ");
  const allowListed = GENERIC_REQUIREMENT_HEADINGS.some((re) => re.test(normalized));
  return {
    requirement: safe && allowListed ? summary.slice(0, 160) : "Task requirement",
    passed: check.passed,
    message: "",
    ...(check.passed ? {} : { label: category }),
  };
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

export interface PackingStats {
  totalChars: number;
  traceChars: number;
  checkChars: number;
  otherChars: number;
  traceShare: number;
  checkShare: number;
}

export interface ReflectorPrompt {
  packing: PackingStats;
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
  options?: {
    sanitizeChecks?: boolean;
    traceShare?: number;
    maxChars?: number;
    minTaskChars?: number;
    bullets?: readonly { id: string; section: string; text: string }[];
  },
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
  const instructions = options?.sanitizeChecks
    ? REFLECTION_FORMAT + "Use the action, output, and short requirement summaries. Phrase each lesson in terms the agent can observe."
    : REFLECTOR_SYSTEM;
  const system = fitText(instructions, maxChars);
  const bulletText = formatBullets(options?.bullets ?? []);
  const userBudget = maxChars - codePoints(system);
  const counts = { traceChars: 0, checkChars: 0 };
  const traceShare = options?.sanitizeChecks ? options.traceShare ?? 0.6 : undefined;
  if (traceShare !== undefined && !(traceShare >= 0 && traceShare <= 1))
    throw new Error("Trace share must be between zero and one.");
  const ordered = orderTasks(tasks).map((task) =>
    options?.sanitizeChecks && task.checks ? { ...task, checks: task.checks.map(sanitizeCheck) } : task,
  );
  const taskBudget = Math.max(0, userBudget - codePoints(bulletText) - (bulletText ? 2 : 0));
  const userBody = renderTasks(ordered, taskBudget, minTaskChars, counts, traceShare);
  const user = fitText(bulletText && userBody ? `${bulletText}\n\n${userBody}` : bulletText || userBody, userBudget);
  const total = codePoints(system) + codePoints(user);
  const packing = {
    totalChars: total,
    ...counts,
    otherChars: total - counts.traceChars - counts.checkChars,
    traceShare: counts.traceChars / total,
    checkShare: counts.checkChars / total,
  };
  return { system, user, packing };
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

function renderTasks(tasks: readonly ReflectorTask[], budget: number, floor: number, counts: ExcerptCounts, traceShare?: number): string {
  if (budget <= 0) return "";
  if (tasks.length === 0) return fitText("No train tasks.", budget);
  const naturalCounts = { traceChars: 0, checkChars: 0 };
  const full = tasks.map((task) => renderTask(task, Number.MAX_SAFE_INTEGER, naturalCounts, traceShare));
  const separator = "\n\n";
  const gaps = separator.length * Math.max(0, tasks.length - 1);
  const natural = full.reduce((sum, section) => sum + codePoints(section), 0) + gaps;
  if (natural <= budget) {
    Object.assign(counts, naturalCounts);
    return full.join(separator);
  }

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
  const sections = tasks.map((task, index) => renderTask(task, shares[index] ?? 0, counts, traceShare));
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

type ExcerptCounts = Pick<PackingStats, "traceChars" | "checkChars">;

function renderTask(task: ReflectorTask, budget: number, counts: ExcerptCounts, traceShare?: number): string {
  if (budget <= 0) return "";
  const header = `Task ${task.taskId}\nsuccess=${task.success ? 1 : 0} steps=${task.steps}`;
  const headerText = codePoints(header) <= budget ? header : fitText(header, budget);
  if (codePoints(headerText) >= budget) return headerText;
  const body = packBody(budget - codePoints(headerText) - 1, task, counts, traceShare);
  if (!body) return headerText;
  const combined = `${headerText}\n${body}`;
  return codePoints(combined) <= budget ? combined : fitText(combined, budget);
}

function packBody(budget: number, task: ReflectorTask, counts: ExcerptCounts, traceShare?: number): string {
  if (budget <= 0) return "";
  const fails = formatFailures(task.checks);
  const passes = formatPasses(task.checks);
  let checks = joinParts([fails, passes]);
  let trace: string;
  if (traceShare !== undefined && task.trace?.length) {
    const reserve = Math.floor(budget * traceShare);
    const available = Math.min(budget, Math.max(reserve, budget - codePoints(checks) - 1));
    trace = prioritizedTrace(task.trace, available);
    checks = fitText(checks, budget - codePoints(trace) - 1);
  } else {
    trace = formatTrace(task.trace);
    if (codePoints(checks) >= budget) {
      checks = fails && codePoints(fails) < budget
        ? joinParts([fails, fitLines(passes, budget - codePoints(fails) - 1)])
        : fitText(fails || passes, budget);
      trace = "";
    } else {
      trace = fitText(trace, budget - codePoints(checks) - Number(Boolean(checks)));
    }
  }
  if (task.checks?.length) counts.checkChars += codePoints(checks);
  if (task.trace?.length) counts.traceChars += codePoints(trace);
  return joinParts([checks, trace]);
}

function prioritizedTrace(steps: readonly ReflectorStep[], budget: number): string {
  const error = /traceback|exception|\w+error\b|HTTP[^\n]{0,12}[45]\d\d/i;
  const ranked = steps.map(({ action, output }, index) => ({ action, output, index, error: error.test(output) }))
    .sort((a, b) => Number(b.error) - Number(a.error) || b.index - a.index);
  const parts: string[] = [];
  let remaining = budget;
  for (const step of ranked) {
    const action = `Step ${step.index + 1} action:\n${step.action}`;
    const output = `Step ${step.index + 1} output:\n${step.output}`;
    const actionBudget = Math.max(Math.floor(remaining / 2), remaining - codePoints(output) - 1);
    const excerpt = fitText(action, actionBudget);
    const block = joinParts([excerpt, fitText(output, remaining - codePoints(excerpt) - 1)]);
    if (!block) break;
    parts.push(block);
    remaining -= codePoints(block) + 1;
    if (remaining <= 0) break;
  }
  return joinParts(parts);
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
