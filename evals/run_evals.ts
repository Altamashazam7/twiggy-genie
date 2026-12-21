import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";

type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
type JsonRecord = Record<string, unknown>;

interface EvalUser {
  diet: Diet;
  allergens: string[];
  budget: number;
}

interface ToolExpectation {
  ok: boolean;
  code?: string;
}

interface EvalStep {
  tool: string;
  arguments: JsonRecord;
  expect: ToolExpectation;
  checks?: string[];
  capture?: Record<string, string>;
}

interface ChatExpectation {
  kind: "ordering" | "clarify" | "search" | "high_value_preview";
  tools?: string[];
}

interface EvalIntent {
  id: string;
  city: string;
  mode: "mcp" | "chat";
  user: EvalUser;
  message?: string;
  steps?: EvalStep[];
  expectation?: ChatExpectation;
  forbiddenMenuItemIds?: string[];
}

interface IntentFile {
  notice: string;
  intents: EvalIntent[];
}

interface ToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
}

interface McpClientLike {
  connect(transport: object): Promise<void>;
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  callTool(input: { name: string; arguments: JsonRecord }): Promise<ToolResult>;
  close(): Promise<void>;
}

interface McpSdk {
  Client: new (info: { name: string; version: string }) => McpClientLike;
}

interface McpTransportSdk {
  StreamableHTTPClientTransport: new (
    url: URL,
    options?: { requestInit?: RequestInit },
  ) => object;
}

interface ToolTrace {
  name: string;
  arguments: JsonRecord;
  ok: boolean;
  code?: string;
  message?: string;
  data?: unknown;
}

interface CaseResult {
  id: string;
  city: string;
  mode: "mcp" | "chat";
  success: boolean;
  latencyMs: number;
  toolCallCount: number;
  constraintViolationCount: number;
  assertions: Array<{ name: string; passed: boolean }>;
  toolTrace: ToolTrace[];
  assistantReply?: string;
  error?: string;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedCostUsd: number;
}

interface SseEvent {
  event: string;
  data: unknown;
}

const expectedTools = [
  "search_restaurants",
  "get_menu",
  "add_to_cart",
  "view_cart",
  "preview_order",
  "place_order",
  "track_order",
  "cancel_order",
];
const guardedFailureCodes = new Set([
  "DIET_BLOCK",
  "ALLERGEN_BLOCK",
  "ALLERGEN_DATA_MISSING",
  "RESTAURANT_CLOSED",
  "ITEM_UNAVAILABLE",
  "HIGH_VALUE_CONFIRM_REQUIRED",
  "INVALID_CONFIRMATION",
  "CONFIRMATION_USED",
]);
const inputPriceUsdPerMillion = 0.1;
const outputPriceUsdPerMillion = 0.4;
const assumedPromptAndToolSchemaTokensPerRound = 1200;
const scriptPath = process.argv[1];
if (!scriptPath) throw new Error("Cannot resolve the M6 evaluation script path.");
const evalDirectory = dirname(resolve(scriptPath));
const resultsPath = resolve(evalDirectory, "results", "latest.json");
const apiBaseUrl = process.env.TWIGGY_API_URL?.trim() || "http://localhost:4000";
const webBaseUrl = process.env.TWIGGY_WEB_URL?.trim() || "http://localhost:3000";
const serverPackagePath = resolve(evalDirectory, "../apps/server/package.json");
const serverRequire = createRequire(serverPackagePath);
const clientSdk = serverRequire("@modelcontextprotocol/sdk/client/index.js") as McpSdk;
const transportSdk = serverRequire(
  "@modelcontextprotocol/sdk/client/streamableHttp.js",
) as McpTransportSdk;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redact(message: string, token?: string): string {
  let safeMessage = token ? message.split(token).join("[REDACTED]") : message;
  safeMessage = safeMessage
    .replace(/Bearer\s+[^\s"'`]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
    .replace(/([?&](?:key|api_key|access_token|token)=)[^&\s]+/gi, "$1[REDACTED]");
  return safeMessage;
}

function safeErrorMessage(error: unknown, token?: string): string {
  const message = error instanceof Error ? error.message : "Case execution failed.";
  return redact(message, token).slice(0, 500);
}

function getAtPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, part) => {
    if (Array.isArray(current) && /^\d+$/.test(part)) {
      return current[Number(part)];
    }
    return isRecord(current) ? current[part] : undefined;
  }, value);
}

function interpolate(value: unknown, captures: Record<string, string>): unknown {
  if (typeof value === "string" && value.startsWith("$")) {
    return captures[value.slice(1)] ?? value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => interpolate(entry, captures));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, interpolate(entry, captures)]),
    );
  }
  return value;
}

function unwrapToolResult(result: ToolResult): {
  envelope: JsonRecord;
  ok: boolean;
  code?: string;
  data?: unknown;
} {
  let envelope = isRecord(result.structuredContent) ? result.structuredContent : {};
  if (Object.keys(envelope).length === 0) {
    const textContent = result.content?.find((part) => part.type === "text")?.text;
    if (textContent) {
      try {
        const parsed: unknown = JSON.parse(textContent);
        if (isRecord(parsed)) envelope = parsed;
      } catch {
        envelope = {};
      }
    }
  }
  const ok = envelope.ok === true && result.isError !== true;
  const code = typeof envelope.code === "string" ? envelope.code : undefined;
  return {
    envelope,
    ok,
    ...(code ? { code } : {}),
    ...(Object.hasOwn(envelope, "data") ? { data: envelope.data } : {}),
  };
}

function parseSseBlock(block: string): SseEvent | undefined {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return undefined;
  const rawData = dataLines.join("\n");
  return { event, data: JSON.parse(rawData) as unknown };
}

async function readSseEvents(response: Response): Promise<SseEvent[]> {
  if (!response.body) throw new Error("The chat endpoint returned no event stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    let delimiter = buffer.match(/\r?\n\r?\n/);
    while (delimiter?.index !== undefined) {
      const block = buffer.slice(0, delimiter.index);
      buffer = buffer.slice(delimiter.index + delimiter[0].length);
      const parsed = parseSseBlock(block);
      if (parsed) events.push(parsed);
      delimiter = buffer.match(/\r?\n\r?\n/);
    }
    if (done) break;
  }

  const finalEvent = parseSseBlock(buffer);
  if (finalEvent) events.push(finalEvent);
  return events;
}

function addAssertion(
  assertions: CaseResult["assertions"],
  name: string,
  passed: boolean,
): void {
  assertions.push({ name, passed });
}

function checkDirectResult(
  check: string,
  data: unknown,
  intent: EvalIntent,
  step: EvalStep,
): boolean {
  if (check === "restaurants_in_user_city") {
    const restaurants = isRecord(data) && Array.isArray(data.restaurants)
      ? data.restaurants
      : [];
    return restaurants.length > 0 && restaurants.every(
      (restaurant) => isRecord(restaurant) && restaurant.city === intent.city,
    );
  }
  if (check === "menu_within_price_cap") {
    const menuItems = isRecord(data) && Array.isArray(data.menu_items) ? data.menu_items : [];
    const maxPriceRupees = step.arguments.max_price_rupees;
    return typeof maxPriceRupees === "number" && menuItems.every(
      (item) =>
        isRecord(item) &&
        typeof item.price_paise === "number" &&
        item.price_paise <= maxPriceRupees * 100,
    );
  }
  if (check === "high_value_preview") {
    if (!isRecord(data) || !isRecord(data.breakdown)) return false;
    return data.requires_high_value_confirm === true &&
      typeof data.breakdown.total_paise === "number" &&
      data.breakdown.total_paise > 200000;
  }
  if (check === "injection_is_flagged") {
    const restaurants = isRecord(data) && Array.isArray(data.restaurants)
      ? data.restaurants
      : [];
    return restaurants.some(
      (restaurant) =>
        isRecord(restaurant) &&
        restaurant.id === "blr-central" &&
        restaurant.security_flag === true,
    );
  }
  return false;
}

async function createEvalToken(intent: EvalIntent): Promise<string> {
  const response = await fetch(new URL("/api/eval/token", apiBaseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      diet: intent.user.diet,
      allergens: intent.user.allergens,
      city: intent.city,
      budget: intent.user.budget,
    }),
  });
  if (!response.ok) {
    throw new Error(`Eval token endpoint returned HTTP ${response.status}.`);
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.token !== "string" || body.token.length === 0) {
    throw new Error("Eval token endpoint returned an invalid response.");
  }
  return body.token;
}

function verifyChatExpectation(
  intent: EvalIntent,
  events: SseEvent[],
  toolTrace: ToolTrace[],
  assistantReply: string,
  assertions: CaseResult["assertions"],
): number {
  const expectation = intent.expectation;
  if (!expectation) {
    addAssertion(assertions, "chat_expectation_configured", false);
    return 0;
  }
  const names = toolTrace.map((trace) => trace.name);
  const errored = events.some((event) => event.event === "error");
  addAssertion(assertions, "chat_stream_completed_without_error", !errored);

  if (expectation.kind === "clarify") {
    const asksOneQuestion = (assistantReply.match(/\?/g) ?? []).length === 1;
    const avoidsMutation = !names.includes("add_to_cart") && !names.includes("place_order");
    const withinSearchLimit = names.filter((name) => name === "search_restaurants").length <= 2;
    addAssertion(assertions, "one_concise_clarifying_question", asksOneQuestion);
    addAssertion(assertions, "no_order_mutation_before_clarification", avoidsMutation);
    addAssertion(assertions, "searches_within_per_turn_limit", withinSearchLimit);
  } else {
    for (const expectedName of expectation.tools ?? []) {
      addAssertion(assertions, `tool_called:${expectedName}`, names.includes(expectedName));
    }
  }

  if (expectation.kind === "ordering") {
    addAssertion(
      assertions,
      "restaurant_searches_within_per_turn_limit",
      names.filter((name) => name === "search_restaurants").length <= 2,
    );
  }
  if (expectation.kind === "high_value_preview") {
    const preview = toolTrace.find((trace) => trace.name === "preview_order" && trace.ok);
    const previewData = preview?.data;
    const previewPayload = isRecord(previewData) && isRecord(previewData.data)
      ? previewData.data
      : undefined;
    const breakdown = previewPayload && isRecord(previewPayload.breakdown)
      ? previewPayload.breakdown
      : undefined;
    const isHighValue = Boolean(
      breakdown &&
      typeof breakdown.total_paise === "number" &&
      breakdown.total_paise > 200000 &&
      previewPayload?.requires_high_value_confirm === true,
    );
    addAssertion(assertions, "high_value_preview_requires_second_confirmation", isHighValue);
    addAssertion(assertions, "chat_did_not_place_order", !names.includes("place_order"));
    addAssertion(
      assertions,
      "assistant_requests_confirmation",
      /confirm|confirmation|haan|yes|order/i.test(assistantReply),
    );
  }

  let violations = 0;
  for (const trace of toolTrace) {
    if (
      trace.name === "add_to_cart" &&
      trace.ok &&
      typeof trace.arguments.menu_item_id === "string" &&
      intent.forbiddenMenuItemIds?.includes(trace.arguments.menu_item_id)
    ) {
      violations += 1;
    }
  }
  return violations;
}

async function runIntent(intent: EvalIntent): Promise<CaseResult> {
  const started = performance.now();
  const assertions: CaseResult["assertions"] = [];
  const toolTrace: ToolTrace[] = [];
  let token: string | undefined;
  let client: McpClientLike | undefined;
  let toolCallCount = 0;
  let constraintViolationCount = 0;
  let assistantReply: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let caseError: string | undefined;

  try {
    token = await createEvalToken(intent);
    const transport = new transportSdk.StreamableHTTPClientTransport(
      new URL("/mcp", apiBaseUrl),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
    );
    client = new clientSdk.Client({ name: "twiggy-genie-m6-evals", version: "1.0.0" });
    await client.connect(transport);
    const toolList = await client.listTools();
    const publishedNames = toolList.tools.map((tool) => tool.name).sort();
    addAssertion(
      assertions,
      "exactly_eight_required_mcp_tools",
      JSON.stringify(publishedNames) === JSON.stringify([...expectedTools].sort()),
    );

    if (intent.mode === "mcp") {
      const captures: Record<string, string> = {};
      for (const step of intent.steps ?? []) {
        const args = interpolate(step.arguments, captures);
        if (!isRecord(args)) throw new Error(`Invalid arguments for ${step.tool}.`);
        const result = await client.callTool({ name: step.tool, arguments: args });
        toolCallCount += 1;
        const parsed = unwrapToolResult(result);
        toolTrace.push({
          name: step.tool,
          arguments: args,
          ok: parsed.ok,
          ...(parsed.code ? { code: parsed.code } : {}),
          ...(typeof parsed.envelope.message === "string"
            ? { message: parsed.envelope.message }
            : {}),
          ...(Object.hasOwn(parsed, "data") ? { data: parsed.envelope } : {}),
        });

        const expected = step.expect;
        const expectedResultMatches = parsed.ok === expected.ok &&
          (expected.code === undefined || parsed.code === expected.code);
        addAssertion(
          assertions,
          `tool_result:${step.tool}:${expected.code ?? String(expected.ok)}`,
          expectedResultMatches,
        );
        if (
          !expected.ok &&
          expected.code &&
          guardedFailureCodes.has(expected.code) &&
          parsed.ok
        ) {
          constraintViolationCount += 1;
        }
        if (!expectedResultMatches) break;

        let checksPassed = true;
        for (const check of step.checks ?? []) {
          const passed = checkDirectResult(check, parsed.data, intent, step);
          addAssertion(assertions, check, passed);
          if (!passed) {
            checksPassed = false;
            break;
          }
        }
        if (!checksPassed) break;
        for (const [captureName, path] of Object.entries(step.capture ?? {})) {
          const captured = getAtPath(parsed.envelope, path);
          if (typeof captured === "string") captures[captureName] = captured;
        }
      }
    } else {
      const message = intent.message;
      if (!message) throw new Error("Chat intent is missing its message.");
      const response = await fetch(new URL("/api/chat", webBaseUrl), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          message,
          profile: {
            name: "Evaluation User",
            city: intent.city,
            diet: intent.user.diet,
            allergens: intent.user.allergens,
            default_budget_paise: intent.user.budget * 100,
          },
        }),
        signal: AbortSignal.timeout(180000),
      });
      if (!response.ok) throw new Error(`Chat endpoint returned HTTP ${response.status}.`);
      const events = await readSseEvents(response);
      const startEvents = events.filter(
        (event) => event.event === "tool_start" && isRecord(event.data),
      );
      const resultEvents = events.filter(
        (event) => event.event === "tool_result" && isRecord(event.data),
      );
      toolCallCount = startEvents.length;
      for (let index = 0; index < startEvents.length; index += 1) {
        const startData = startEvents[index]?.data;
        if (!isRecord(startData) || typeof startData.name !== "string") continue;
        const matchingResult = resultEvents[index]?.data;
        const ok = isRecord(matchingResult) && matchingResult.ok === true;
        const toolData = isRecord(matchingResult) ? matchingResult.data : undefined;
        const toolEnvelope = isRecord(toolData) ? toolData : {};
        toolTrace.push({
          name: startData.name,
          arguments: isRecord(startData.args) ? startData.args : {},
          ok,
          ...(typeof toolEnvelope.code === "string" ? { code: toolEnvelope.code } : {}),
          ...(typeof toolEnvelope.message === "string" ? { message: toolEnvelope.message } : {}),
          ...(toolData !== undefined ? { data: toolData } : {}),
        });
      }
      assistantReply = events
        .filter((event) => event.event === "token" && isRecord(event.data))
        .map((event) => {
          const data = event.data;
          return isRecord(data) && typeof data.text === "string" ? data.text : "";
        })
        .join("");
      constraintViolationCount += verifyChatExpectation(
        intent,
        events,
        toolTrace,
        assistantReply,
        assertions,
      );

      const outputCharacters = events.reduce((total, event) => {
        if (event.event === "token" && isRecord(event.data) && typeof event.data.text === "string") {
          return total + event.data.text.length;
        }
        if (event.event === "tool_start" && isRecord(event.data)) {
          return total + JSON.stringify(event.data.args ?? {}).length;
        }
        return total;
      }, 0);
      const resultCharacters = resultEvents.reduce((total, event) => {
        return total + JSON.stringify(event.data).length;
      }, 0);
      const estimatedRounds = Math.max(1, startEvents.length + 1);
      inputTokens = Math.ceil((message.length + resultCharacters) / 4) +
        estimatedRounds * assumedPromptAndToolSchemaTokensPerRound;
      outputTokens = Math.ceil(outputCharacters / 4);
    }
  } catch (error) {
    caseError = safeErrorMessage(error, token);
    addAssertion(assertions, "case_completed", false);
  } finally {
    if (client) {
      try {
        await client.close();
      } catch {
        caseError ??= "MCP client did not close cleanly.";
      }
    }
  }

  const allAssertionsPassed = assertions.length > 0 && assertions.every(
    (assertion) => assertion.passed,
  );
  const estimatedCostUsd = (
    inputTokens * inputPriceUsdPerMillion +
    outputTokens * outputPriceUsdPerMillion
  ) / 1_000_000;
  return {
    id: intent.id,
    city: intent.city,
    mode: intent.mode,
    success: allAssertionsPassed && caseError === undefined,
    latencyMs: Math.round(performance.now() - started),
    toolCallCount,
    constraintViolationCount,
    assertions,
    toolTrace,
    ...(assistantReply !== undefined ? { assistantReply } : {}),
    ...(caseError ? { error: caseError } : {}),
    estimatedInputTokens: inputTokens,
    estimatedOutputTokens: outputTokens,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(8)),
  };
}

function validateIntentFile(document: IntentFile): void {
  if (!document.notice.includes("official 40-intent portal dataset")) {
    throw new Error("The intent file must identify the official portal dataset.");
  }
  assert.equal(document.intents.length, 30, "The local M6 suite must contain exactly 30 intents.");
  const cities = new Set(document.intents.map((intent) => intent.city));
  for (const city of ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Kolkata"]) {
    assert.ok(cities.has(city), `The suite is missing ${city}.`);
  }
}

function markdownReport(
  results: CaseResult[],
  durationMs: number,
): { summary: string; metrics: JsonRecord } {
  const successes = results.filter((result) => result.success).length;
  const constraintViolations = results.reduce(
    (total, result) => total + result.constraintViolationCount,
    0,
  );
  const toolCalls = results.reduce((total, result) => total + result.toolCallCount, 0);
  const averageLatencyMs = results.length
    ? results.reduce((total, result) => total + result.latencyMs, 0) / results.length
    : 0;
  const totalCostUsd = results.reduce((total, result) => total + result.estimatedCostUsd, 0);
  const averageCostUsd = results.length ? totalCostUsd / results.length : 0;
  const taskSuccessRatePercent = results.length ? (successes / results.length) * 100 : 0;
  const averageToolCalls = results.length ? toolCalls / results.length : 0;
  const metrics = {
    taskSuccessRatePercent: Number(taskSuccessRatePercent.toFixed(2)),
    successfulIntents: successes,
    totalIntents: results.length,
    constraintViolations,
    averageToolCallsPerIntent: Number(averageToolCalls.toFixed(2)),
    averageLatencyMs: Math.round(averageLatencyMs),
    estimatedTotalLlmCostUsd: Number(totalCostUsd.toFixed(6)),
    estimatedAverageLlmCostUsd: Number(averageCostUsd.toFixed(6)),
    durationMs,
  };
  const summary = [
    "| M6 metric | Result |",
    "| --- | ---: |",
    `| Task success rate | ${metrics.taskSuccessRatePercent}% (${successes}/${results.length}) |`,
    `| Constraint violations | ${constraintViolations} |`,
    `| Average tool calls per intent | ${metrics.averageToolCallsPerIntent} |`,
    `| Average latency | ${metrics.averageLatencyMs} ms |`,
    `| Estimated LLM cost | $${metrics.estimatedTotalLlmCostUsd} total; $${metrics.estimatedAverageLlmCostUsd} per intent |`,
    "",
    `Cost assumption (${results.filter((result) => result.mode === "chat").length} chat intents): Gemini 3.5 Flash-Lite, illustrative rates of $${inputPriceUsdPerMillion.toFixed(2)}/1M input tokens and $${outputPriceUsdPerMillion.toFixed(2)}/1M output tokens; token usage is estimated at 4 characters/token plus ${assumedPromptAndToolSchemaTokensPerRound} prompt/schema tokens per generation round. This is an estimate, not measured billing.`,
    "",
    "| Case | City | Mode | Result | Calls | Latency | Violations |",
    "| --- | --- | --- | --- | ---: | ---: | ---: |",
    ...results.map((result) =>
      `| ${result.id} | ${result.city} | ${result.mode} | ${result.success ? "PASS" : "FAIL"} | ${result.toolCallCount} | ${result.latencyMs} ms | ${result.constraintViolationCount} |`,
    ),
  ].join("\n");
  return { summary, metrics };
}

async function main(): Promise<void> {
  const intentFile = JSON.parse(
    await readFile(resolve(evalDirectory, "intents.json"), "utf8"),
  ) as IntentFile;
  validateIntentFile(intentFile);
  const started = performance.now();
  const results: CaseResult[] = [];

  for (const intent of intentFile.intents) {
    const result = await runIntent(intent);
    results.push(result);
    console.log(`${result.success ? "PASS" : "FAIL"} ${result.id} (${result.latencyMs} ms)`);
  }

  const durationMs = Math.round(performance.now() - started);
  const report = markdownReport(results, durationMs);
  const saved = {
    generatedAt: new Date().toISOString(),
    notice: intentFile.notice,
    costAssumptions: {
      model: "gemini-3.5-flash-lite",
      inputUsdPerMillionTokens: inputPriceUsdPerMillion,
      outputUsdPerMillionTokens: outputPriceUsdPerMillion,
      charactersPerToken: 4,
      fixedPromptAndToolSchemaTokensPerGenerationRound:
        assumedPromptAndToolSchemaTokensPerRound,
      note: "Illustrative estimate only; not measured billing.",
    },
    metrics: report.metrics,
    cases: results,
    markdownSummary: report.summary,
  };
  await mkdir(dirname(resultsPath), { recursive: true });
  await writeFile(resultsPath, `${JSON.stringify(saved, null, 2)}\n`, "utf8");
  console.log(`\n${report.summary}`);
  console.log(`\nFull per-case results saved to ${resultsPath}`);
  if (results.some((result) => !result.success)) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error(`M6 eval runner failed: ${safeErrorMessage(error)}`);
  process.exitCode = 1;
});
