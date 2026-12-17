import type { ActionStep, DatasetQueryInput } from "@wa11y/protocol";

export interface Wa11yExecutorBridge {
  observe(): Promise<unknown>;
  act(steps: ActionStep[]): Promise<unknown>;
  queryDataset(input: DatasetQueryInput): Promise<unknown> | unknown;
}

export interface LlmRequestTelemetry {
  step: number;
  durationMs: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  reasoningTokens: number;
}

export interface AgentRunSummary {
  status: "completed" | "error" | "max_steps";
  output: string;
  error?: string;
  durationMs: number;
  llmRequests: number;
  toolCalls: string[];
  telemetry: LlmRequestTelemetry[];
  totals: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    reasoningTokens: number;
  };
}

export interface RunWa11yAgentOptions {
  apiKey: string;
  baseURL?: string;
  model?: string;
  maxSteps?: number;
  bridge: Wa11yExecutorBridge;
  prompt: string;
  fetchImpl?: typeof fetch;
}

const SYSTEM_PROMPT = `You operate a React web application through wa11y structured Page IR tools.

Rules:
1. The initial Page IR of the starting view is provided in context. Use page_act directly with refs from the latest Page IR; call page_observe only if you need to re-check uncertain state.
2. You can batch multiple deterministic steps on the SAME page in one page_act call (e.g., filling all fields of a form, toggling checkboxes, checking a confirmation box, and clicking the submit button in order).
3. For checkbox/radio fields, pass boolean true (check) or false (uncheck). For select fields, pass an option's "value" or exact "label" (for multi-select, pass an array of values/labels; for large selects with "optionsDatasetHandle", you can pass the known value directly or inspect options via dataset_query). For range slider fields (kind="slider"), pass [min, max]. For date fields pass "YYYY-MM-DD", and for date range pickers pass ["YYYY-MM-DD", "YYYY-MM-DD"].
4. Pay attention to "disabledBecause" on disabled buttons—satisfy the precondition (such as checking a confirmation checkbox or modifying a field) in earlier steps before clicking submit.
5. Every click that navigates to another page stops the current batch and automatically waits for async loading to settle, returning the new page's fresh Page IR in "snapshot". Always use refs from the latest snapshot.
6. When activeModal is present, interact with the modal's form/actions first.
7. Summarized tables/lists include exact "totalRows", "numericStats" (min/max/sum), and "enumCounts" across ALL items even when "rows" only shows a sample. Answer counts/min/max directly from these stats, or call dataset_query with its "datasetHandle" (e.g., sortBy: "price", limit: 3) to inspect specific items in <1ms without extra UI clicks.
8. Never repeat writes unnecessarily; once all requested business actions and verifications are confirmed in the latest snapshot, reply concisely to the user.`;

const TOOLS = [
  {
    type: "function",
    function: {
      name: "page_observe",
      description:
        "Observe the current page's structured React Fiber + DOM Page IR (URL, active modal, info sections, tables, forms with full options/values, and action refs).",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "page_act",
      description:
        "Execute one or more ordered UI steps (fill form controls or click buttons/links) on the current page and receive an updated Page IR snapshot after async transitions settle.",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            description: "Ordered list of operations to run on the current page.",
            items: {
              type: "object",
              properties: {
                op: {
                  type: "string",
                  enum: ["fill", "click"],
                  description: "'fill' sets input/textarea/select/checkbox value; 'click' activates a button or link.",
                },
                ref: {
                  type: "string",
                  description: "Target ref from the latest Page IR snapshot (e.g., 'f1', 'a3').",
                },
                value: {
                  description: "Required when op is 'fill'. String/number for inputs/selects/dates, boolean true/false for checkboxes/radios, or [min, max] number array for range sliders.",
                },
              },
              required: ["op", "ref"],
              additionalProperties: false,
            },
          },
        },
        required: ["steps"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "dataset_query",
      description:
        "Filter, range-search, or sort ALL in-memory rows of a virtualized or truncated table by datasetHandle in <1ms. Set revealTopMatchInDom=true if you need to scroll the top matching virtual row into the real DOM to click its row action.",
      parameters: {
        type: "object",
        properties: {
          datasetHandle: { type: "string" },
          containsText: { type: "string" },
          whereEquals: {
            type: "object",
            description: "Exact field value filters, e.g. { \"status\": \"anomaly\", \"region\": \"华东\" }",
          },
          whereRange: {
            type: "object",
            description: "Numeric range filters, e.g. { \"amount\": { \"min\": 10000 } }",
          },
          sortBy: {
            type: "string",
            description: "Column key to sort by; prefix '-' for descending (e.g. '-amount').",
          },
          limit: { type: "integer" },
          offset: { type: "integer" },
          revealTopMatchInDom: {
            type: "boolean",
            description: "When true, scrolls the virtual table container to mount the #1 matched row in DOM and returns an updated Page IR snapshot with its clickable row action ref.",
          },
        },
        required: ["datasetHandle"],
        additionalProperties: false,
      },
    },
  },
];

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  _rawToolPayload?: Record<string, unknown>;
}

function buildCompactedMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  // Keep the latest 3 Page IR snapshots intact so multi-page / paginated comparisons retain recent context;
  // compact only older superseded snapshots to prevent O(N^2) prompt growth on long journeys.
  const snapshotMsgIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "tool" && m._rawToolPayload) {
      if ("snapshotVersion" in m._rawToolPayload || "snapshot" in m._rawToolPayload) {
        snapshotMsgIndices.push(i);
      }
    }
  }
  const keepSnapshotIndices = new Set(snapshotMsgIndices.slice(-2));

  return messages.map((m, idx) => {
    if (m.role === "tool" && m._rawToolPayload && !keepSnapshotIndices.has(idx)) {
      const payload = m._rawToolPayload;
      if ("snapshot" in payload && payload.snapshot && typeof payload.snapshot === "object") {
        const snap = payload.snapshot as { snapshotVersion?: number; page?: { pathname?: string } };
        const rest = { ...payload };
        delete rest.snapshot;
        const compactReceipt = {
          ...rest,
          snapshotNote: `[Superseded snapshot v${snap.snapshotVersion ?? "?"} at ${snap.page?.pathname ?? ""} compacted]`,
        };
        return {
          role: "tool",
          tool_call_id: m.tool_call_id,
          content: JSON.stringify(compactReceipt),
        };
      }
      if ("snapshotVersion" in payload) {
        const page = payload.page as { pathname?: string } | undefined;
        return {
          role: "tool",
          tool_call_id: m.tool_call_id,
          content: JSON.stringify({
            snapshotNote: `[Superseded initial snapshot v${payload.snapshotVersion} at ${page?.pathname ?? ""} compacted]`,
          }),
        };
      }
    }

    const out: Record<string, unknown> = {
      role: m.role,
      content: m.content,
    };
    if (m.role === "assistant") {
      out.reasoning_content = m.reasoning_content ?? "";
      if (m.tool_calls) out.tool_calls = m.tool_calls;
    }
    if (m.role === "tool" && m.tool_call_id) {
      out.tool_call_id = m.tool_call_id;
    }
    return out;
  });
}

export async function runWa11yAgent(
  options: RunWa11yAgentOptions,
): Promise<AgentRunSummary> {
  const started = performance.now();
  const baseURL = (options.baseURL ?? "https://api.deepseek.com").replace(/\/$/, "");
  const endpoint = baseURL.endsWith("/chat/completions")
    ? baseURL
    : `${baseURL}/chat/completions`;
  const model = options.model ?? "deepseek-flash";
  const maxSteps = options.maxSteps ?? 24;
  const fetchFn = options.fetchImpl ?? fetch;

  const initialSnapshot = await options.bridge.observe();

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: `[Initial Page IR]\n${JSON.stringify(initialSnapshot)}\n\n[User Task]\n${options.prompt}`,
      ...(initialSnapshot && typeof initialSnapshot === "object"
        ? { _rawToolPayload: initialSnapshot as Record<string, unknown> }
        : {}),
    },
  ];

  const telemetry: LlmRequestTelemetry[] = [];
  const toolCalls: string[] = [];

  for (let step = 1; step <= maxSteps; step++) {
    const reqStarted = performance.now();
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: buildCompactedMessages(messages),
        tools: TOOLS,
        tool_choice: "auto",
        max_tokens: 2048,
      }),
    });

    const reqDuration = Math.round(performance.now() - reqStarted);
    if (!res.ok) {
      const errText = await res.text();
      return {
        status: "error",
        output: "",
        error: `HTTP ${res.status}: ${errText}`,
        durationMs: Math.round(performance.now() - started),
        llmRequests: telemetry.length + 1,
        toolCalls,
        telemetry,
        totals: sumTelemetry(telemetry),
      };
    }

    const json = (await res.json()) as {
      model?: string;
      choices?: Array<{
        message?: {
          role: "assistant";
          content: string | null;
          reasoning_content?: string;
          tool_calls?: ChatMessage["tool_calls"];
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_cache_hit_tokens?: number;
        prompt_cache_miss_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    const u = json.usage ?? {};
    const inputTokens = u.prompt_tokens ?? 0;
    const outputTokens = u.completion_tokens ?? 0;
    const cacheHitTokens = u.prompt_cache_hit_tokens ?? 0;
    const cacheMissTokens = u.prompt_cache_miss_tokens ?? Math.max(0, inputTokens - cacheHitTokens);
    const reasoningTokens = u.completion_tokens_details?.reasoning_tokens ?? 0;

    telemetry.push({
      step,
      durationMs: reqDuration,
      model: json.model ?? model,
      inputTokens,
      outputTokens,
      cacheHitTokens,
      cacheMissTokens,
      reasoningTokens,
    });

    const assistantMsg = json.choices?.[0]?.message;
    if (!assistantMsg) {
      return {
        status: "error",
        output: "",
        error: "Empty choices in model response.",
        durationMs: Math.round(performance.now() - started),
        llmRequests: telemetry.length,
        toolCalls,
        telemetry,
        totals: sumTelemetry(telemetry),
      };
    }

    messages.push({
      role: "assistant",
      content: assistantMsg.content ?? null,
      reasoning_content: assistantMsg.reasoning_content ?? "",
      ...(assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0
        ? { tool_calls: assistantMsg.tool_calls }
        : {}),
    });

    if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
      return {
        status: "completed",
        output: assistantMsg.content ?? "",
        durationMs: Math.round(performance.now() - started),
        llmRequests: telemetry.length,
        toolCalls,
        telemetry,
        totals: sumTelemetry(telemetry),
      };
    }

    for (const tc of assistantMsg.tool_calls) {
      const fnName = tc.function.name;
      toolCalls.push(fnName);
      let args: Record<string, unknown> = {};
      try {
        args = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
      } catch (err) {
        const errPayload = { error: `Invalid JSON arguments: ${(err as Error).message}` };
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(errPayload),
        });
        continue;
      }

      try {
        let result: unknown;
        if (fnName === "page_observe") {
          result = await options.bridge.observe();
        } else if (fnName === "page_act") {
          const steps = Array.isArray(args.steps) ? (args.steps as ActionStep[]) : [];
          result = await options.bridge.act(steps);
        } else if (fnName === "dataset_query") {
          result = await options.bridge.queryDataset(args as unknown as DatasetQueryInput);
        } else {
          result = { error: `Unknown tool "${fnName}"` };
        }

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(result),
          ...(result && typeof result === "object"
            ? { _rawToolPayload: result as Record<string, unknown> }
            : {}),
        });
      } catch (err) {
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        });
      }
    }
  }

  return {
    status: "max_steps",
    output: "",
    error: `Exceeded maxSteps (${maxSteps})`,
    durationMs: Math.round(performance.now() - started),
    llmRequests: telemetry.length,
    toolCalls,
    telemetry,
    totals: sumTelemetry(telemetry),
  };
}

function sumTelemetry(items: LlmRequestTelemetry[]): AgentRunSummary["totals"] {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let reasoningTokens = 0;
  for (const t of items) {
    inputTokens += t.inputTokens;
    outputTokens += t.outputTokens;
    cacheHitTokens += t.cacheHitTokens;
    cacheMissTokens += t.cacheMissTokens;
    reasoningTokens += t.reasoningTokens;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheHitTokens,
    cacheMissTokens,
    reasoningTokens,
  };
}
