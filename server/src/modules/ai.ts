import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { RelayText } from "./relay-text.js";
import { assertOutboundUrlSafe, normalizeBaseUrl, requireKeyForRelay } from "./relay-url.js";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  Api, AssistantMessage, Context, Model, SimpleStreamOptions, Usage,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  AI_PROTOCOLS,
  AI_TASK_TYPES,
  type AiProtocol,
  type AiSettingsPublic,
  type AiTaskModel,
  type AiTaskType,
  type AiTestResult,
  type AiThinking,
} from "../../../shared/types.js";
import { getSetting, setSetting } from "../db.js";
import { AI_ERROR_MESSAGES, AppError, type AiErrorCode } from "../errors.js";

export type { AiErrorCode };

export class AiError extends AppError {
  declare readonly code: AiErrorCode;
  constructor(
    code: AiErrorCode,
    message = AI_ERROR_MESSAGES[code],
    status = 502,
    readonly stopReason: "error" | "aborted" = "error",
    readonly rawStopReason: string | null = null,
  ) {
    super(code, message, status);
    this.name = "AiError";
  }
}

export interface AiSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol: AiProtocol;
  taskModels?: Partial<Record<AiTaskType, AiTaskModel>>;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompleteOptions {
  messages: ChatMessage[];
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  taskType?: AiTaskType;
}

export interface CompleteResult {
  text: string;
  firstTokenMs: number;
  stopReason: AssistantMessage["stopReason"];
  rawStopReason: string | null;
  usage: Usage;
}

const SETTINGS_KEY = "ai_settings";
const RELAY_PROVIDER_ID = "relay";
const MODEL_MAX_LENGTH = 200;
const DEFAULT_SETTINGS: AiSettings = {
  baseUrl: "",
  apiKey: "",
  model: "",
  protocol: "openai-chat",
};
const DEFAULT_THINKING: Record<AiTaskType, AiThinking> = {
  write: "high",
  review: "high",
  chat: "medium",
  memory: "low",
  "book-analysis": "low",
};

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readProtocol(value: unknown): AiProtocol {
  if (value === undefined) return DEFAULT_SETTINGS.protocol;
  const protocol = AI_PROTOCOLS.find((item) => item === value);
  if (!protocol) throw new AppError("unsupported_protocol", "请选择有效的中转站协议", 400);
  return protocol;
}

function parseTaskModels(
  value: unknown,
  existing: AiSettings["taskModels"] = {},
): NonNullable<AiSettings["taskModels"]> {
  if (value === undefined) return existing;
  if (value === null) return {};
  const entries = jsonObject(value);
  if (!entries || Object.keys(entries).some((key) => !AI_TASK_TYPES.some((task) => task === key))) {
    throw new AppError("invalid_task_models", "任务模型设置格式不对", 400);
  }
  const result = { ...existing };
  for (const task of AI_TASK_TYPES) {
    if (!Object.hasOwn(entries, task)) continue;
    const rawEntry = entries[task];
    if (rawEntry === null || rawEntry === undefined) {
      delete result[task];
      continue;
    }
    const entry = jsonObject(rawEntry);
    if (!entry) {
      throw new AppError("invalid_task_models", "任务模型设置格式不对", 400);
    }
    const rawModel = entry.model;
    if (rawModel !== undefined && rawModel !== null && typeof rawModel !== "string") {
      throw new AppError("invalid_task_models", "每类任务模型名请填写文字", 400);
    }
    const thinking = entry.thinking ?? existing[task]?.thinking ?? DEFAULT_THINKING[task];
    if (thinking !== "low" && thinking !== "medium" && thinking !== "high") {
      throw new AppError("invalid_task_models", "思考强度请选择低、中或高", 400);
    }
    const trimmedModel = typeof rawModel === "string" ? rawModel.trim() : "";
    if (!trimmedModel) {
      if (thinking === DEFAULT_THINKING[task]) delete result[task];
      else result[task] = { model: "", thinking };
      continue;
    }
    result[task] = { model: normalizeModelName(trimmedModel), thinking };
  }
  return result;
}

function taskModel(settings: AiSettings, task: AiTaskType): AiTaskModel {
  const override = settings.taskModels?.[task];
  return {
    model: override?.model || settings.model,
    thinking: override?.thinking ?? DEFAULT_THINKING[task],
  };
}

interface SettingsState {
  settings: AiSettings;

  corrupt: boolean;

  repairHint?: string;
}

const CORRUPT_MESSAGE =
  "保存的中转站设置读不出来，请在设置页重新填写地址、密钥和模型，再保存一次";

function rescueStoredTaskModels(
  value: unknown,
  corruptFields: string[],
): NonNullable<AiSettings["taskModels"]> {
  if (value === undefined || value === null) return {};
  const entries = jsonObject(value);
  if (!entries) {
    corruptFields.push("各类任务模型");
    return {};
  }
  const rescued: NonNullable<AiSettings["taskModels"]> = {};
  let bad = Object.keys(entries).some((key) => !AI_TASK_TYPES.some((task) => task === key));
  for (const task of AI_TASK_TYPES) {
    if (!Object.hasOwn(entries, task) || entries[task] === null || entries[task] === undefined) continue;
    const entry = jsonObject(entries[task]);
    if (!entry) {
      bad = true;
      continue;
    }
    const thinking = entry.thinking;
    if (thinking !== "low" && thinking !== "medium" && thinking !== "high") {
      bad = true;
      continue;
    }
    const rawModel = entry.model;
    if (rawModel !== undefined && rawModel !== null && typeof rawModel !== "string") {
      bad = true;
      continue;
    }
    const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
    try {
      const model = trimmed ? normalizeModelName(trimmed) : "";
      if (model || thinking !== DEFAULT_THINKING[task]) {
        rescued[task] = { model, thinking };
      }
    } catch {
      bad = true;
    }
  }
  if (bad) corruptFields.push("各类任务模型");
  return rescued;
}

function readSettingsState(): SettingsState {
  const raw = getSetting(SETTINGS_KEY);
  if (!raw) return { settings: { ...DEFAULT_SETTINGS }, corrupt: false };
  try {
    const parsed = jsonObject(JSON.parse(raw));
    if (!parsed) {
      return { settings: { ...DEFAULT_SETTINGS }, corrupt: true, repairHint: CORRUPT_MESSAGE };
    }
    const corruptFields: string[] = [];
    let baseUrl = "";
    if (Object.hasOwn(parsed, "baseUrl")) {
      if (typeof parsed.baseUrl === "string") {
        const trimmed = parsed.baseUrl.trim();
        if (trimmed) {
          try {
            baseUrl = normalizeBaseUrl(trimmed);
          } catch {
            corruptFields.push("中转站地址");
          }
        }
      } else {
        corruptFields.push("中转站地址");
      }
    }
    let apiKey = "";
    if (Object.hasOwn(parsed, "apiKey")) {
      if (typeof parsed.apiKey === "string") {
        apiKey = parsed.apiKey.trim();
      } else {
        corruptFields.push("密钥");
      }
    }
    let model = "";
    if (Object.hasOwn(parsed, "model")) {
      if (typeof parsed.model === "string") {
        const trimmed = parsed.model.trim();
        if (trimmed) {
          try {
            model = normalizeModelName(trimmed);
          } catch {
            corruptFields.push("模型");
          }
        }
      } else {
        corruptFields.push("模型");
      }
    }
    let protocol: AiProtocol = DEFAULT_SETTINGS.protocol;
    if (Object.hasOwn(parsed, "protocol")) {
      try {
        protocol = readProtocol(parsed.protocol);
      } catch {
        corruptFields.push("协议");
      }
    }
    const taskModels = rescueStoredTaskModels(parsed.taskModels, corruptFields);
    return {
      corrupt: corruptFields.length > 0,
      repairHint: corruptFields.length > 0
        ? `保存的中转站设置中「${corruptFields.join("、")}」格式损坏或越界，已暂按安全默认值显示，请检查修改后重新保存（原记录未清空）`
        : undefined,
      settings: { baseUrl, apiKey, model, protocol, taskModels },
    };
  } catch {

    return { settings: { ...DEFAULT_SETTINGS }, corrupt: true, repairHint: CORRUPT_MESSAGE };
  }
}

function readSettings(): AiSettings {
  const state = readSettingsState();
  if (state.corrupt && !isConfigured(state.settings)) {
    throw new AppError("settings_corrupt", state.repairHint ?? CORRUPT_MESSAGE, 400);
  }
  return state.settings;
}

export function isConfigured(settings?: AiSettings): boolean {
  const target = settings ?? readSettingsState().settings;
  return Boolean(target.baseUrl && target.apiKey && target.model);
}

export type PublicSettingsView = AiSettingsPublic & {
  corrupt?: boolean;
  repairHint?: string;
};

export function publicSettings(): PublicSettingsView {
  const state = readSettingsState();
  const settings = state.settings;
  return {
    configured: isConfigured(settings),
    baseUrl: settings.baseUrl,
    model: settings.model,
    protocol: settings.protocol,
    keyMasked: maskKey(settings.apiKey),
    taskModels: Object.fromEntries(AI_TASK_TYPES.map((task) => [task, taskModel(settings, task)])),
    ...(state.corrupt ? { corrupt: true, repairHint: state.repairHint ?? CORRUPT_MESSAGE } : {}),
  };
}

export function maskKey(key: string): string {
  if (!key) return "";
  return key.length > 4 ? `••••${key.slice(-4)}` : "••••";
}

function splitBaseUrl(baseUrl: string): { originPath: string; queryParams: Array<[string, string]> } {
  const url = new URL(baseUrl);
  const originPath = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return { originPath, queryParams: [...url.searchParams.entries()] };
}

export function normalizeModelName(value: string): string {
  const model = value.trim();
  if (!model) throw new AppError("missing_model", "请填写模型名", 400);

  if (/[\u0000-\u001f\u007f]/.test(model)) {
    throw new AppError("invalid_model", "模型名里有换行或制表符，请重新填写", 400);
  }
  if (model.length > MODEL_MAX_LENGTH) {
    throw new AppError(
      "invalid_model",
      `模型名太长了，最多 ${MODEL_MAX_LENGTH} 个字符，请检查是否多贴了一段`,
      400,
    );
  }
  return model;
}

export function saveSettings(input: {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  protocol?: string;
  taskModels?: unknown;
}): PublicSettingsView {
  const existing = readSettingsState();
  const baseUrl = normalizeBaseUrl(input.baseUrl ?? existing.settings.baseUrl);
  const typedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!typedKey && existing.corrupt && !existing.settings.apiKey) {
    throw new AppError(
      "settings_corrupt",
      "原来保存的密钥读不出来，请重新填写密钥再保存",
      400,
    );
  }
  const apiKey = requireKeyForRelay(existing.settings, baseUrl, typedKey);
  if (!apiKey) throw new AppError("missing_key", "请填写密钥", 400);
  const model = normalizeModelName(input.model ?? existing.settings.model);
  const protocol = readProtocol(input.protocol ?? existing.settings.protocol);
  const taskModels = parseTaskModels(input.taskModels, existing.settings.taskModels);
  const settings: AiSettings = { baseUrl, apiKey, model, protocol, taskModels };
  setSetting(SETTINGS_KEY, JSON.stringify(settings));
  return publicSettings();
}

export function configuredSettings(): AiSettings {
  return readSettings();
}

interface RawErrorBody {
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
  message?: string;
}

function parseErrorBody(body: string): RawErrorBody {
  try {
    return (jsonObject(JSON.parse(body)) ?? {}) as RawErrorBody;
  } catch {
    return { message: body.slice(0, 300) };
  }
}

export function classifyHttpError(status: number, body: string): AiError {
  const parsed = parseErrorBody(body);
  const type = String(parsed.error?.type ?? "").toLowerCase();
  const code = String(parsed.error?.code ?? "").toLowerCase();
  const message = String(parsed.error?.message ?? parsed.message ?? "").toLowerCase();
  const all = `${type} ${code} ${message}`;

  if (status === 401) return new AiError("invalid_key");
  if (status === 429) return new AiError("rate_limited");
  if (status === 404) {
    if (
      all.includes("model_not_found") ||
      all.includes("model not found") ||
      all.includes("does not exist") ||
      all.includes("no such model") ||
      all.includes("model")
    ) {
      return new AiError("model_not_found");
    }
    return new AiError("model_not_found", "请求的接口或模型不存在（404），请检查中转站地址和模型名");
  }
  if (
    type.includes("content_policy_violation") ||
    all.includes("content_policy") ||
    all.includes("content policy") ||
    all.includes("关键词") ||
    all.includes("敏感") ||
    all.includes("拦截") ||
    all.includes("blocked") ||
    all.includes("moderation")
  ) {
    return new AiError("content_blocked");
  }
  if (
    all.includes("model_not_found") ||
    all.includes("model not found") ||
    all.includes("does not exist") ||
    all.includes("no such model")
  ) {
    return new AiError("model_not_found");
  }
  if (
    all.includes("context_length") ||
    all.includes("maximum context") ||
    all.includes("too many tokens") ||
    all.includes("token limit") ||
    all.includes("context window") ||
    all.includes("内容太长")
  ) {
    return new AiError("context_too_long");
  }
  if (status === 403) {
    return new AiError("relay_error", "中转站拒绝了这次请求（403），请检查密钥权限");
  }
  if (status >= 500) {
    return new AiError("relay_error", `中转站暂时出错了（HTTP ${status}），请稍后再试`);
  }
  return new AiError("relay_error", `中转站返回了错误（HTTP ${status}），请检查设置`);
}

const NETWORK_HINTS = [
  "econnrefused",
  "enotfound",
  "eai_again",
  "econnreset",
  "ehostunreach",
  "etimedout",
  "fetch failed",
  "connection error",
  "network",
  "socket",
  "terminated",
];

const TIMEOUT_HINTS = ["timeout", "timed out", "aborted", "aborterror"];

function classifyFetchError(error: unknown): AiError {
  if (error instanceof AiError) return error;
  const name = (error as { name?: string })?.name ?? "";
  const message = ((error as { message?: string })?.message ?? "").toLowerCase();
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  const detail = `${message} ${(cause?.code ?? "").toLowerCase()} ${(cause?.message ?? "").toLowerCase()}`;
  if (name === "AbortError" || TIMEOUT_HINTS.some((hint) => detail.includes(hint))) {
    return new AiError("timeout");
  }
  if (name === "TypeError" || NETWORK_HINTS.some((hint) => detail.includes(hint))) {
    return new AiError("network");
  }
  return new AiError("network");
}

interface HttpRecord {
  status?: number;
  body?: string;
  blockedError?: AppError;
}

function appendQueryParams(
  input: string | URL | Request,
  queryParams: ReadonlyArray<[string, string]>,
): string | URL | Request {
  if (!queryParams.length) return input;
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const url = new URL(rawUrl);
  const existingKeys = new Set(url.searchParams.keys());
  for (const [key, value] of queryParams) {
    if (!existingKeys.has(key)) url.searchParams.append(key, value);
  }
  const nextUrl = url.toString();
  if (typeof input === "string") return nextUrl;
  if (input instanceof URL) return new URL(nextUrl);
  return new Request(nextUrl, input);
}

function recordingFetch(record: HttpRecord, queryParams: ReadonlyArray<[string, string]> = []): typeof fetch {
  return async (input, init) => {
    const nextInput = appendQueryParams(input, queryParams);
    const targetUrl = typeof nextInput === "string"
      ? nextInput
      : nextInput instanceof URL
        ? nextInput.toString()
        : nextInput.url;
    try {
      await assertOutboundUrlSafe(targetUrl);
    } catch (error) {
      if (error instanceof AppError) record.blockedError = error;
      throw error;
    }
    const response = await fetch(nextInput, { ...init, redirect: "error" });
    record.status = response.status;
    if (!response.ok) {
      try {
        record.body = await response.clone().text();
      } catch {

      }
    }
    return response;
  };
}

function classifyStreamError(error: unknown, record: HttpRecord): AiError {
  if (error instanceof AiError) return error;
  if (record.status && record.status >= 400) {
    return classifyHttpError(record.status, record.body ?? "");
  }
  const message = ((error as { message?: string })?.message ?? "").toLowerCase();
  if (message.includes("content_filter") || message.includes("content filter")) {
    return new AiError("content_blocked");
  }
  if (message.includes("context") && message.includes("length")) {
    return new AiError("context_too_long");
  }
  return classifyFetchError(error);
}

const RELAY_APIS = {
  "openai-chat": { id: "openai-completions", create: openAICompletionsApi },
  "openai-responses": { id: "openai-responses", create: openAIResponsesApi },
  "anthropic-messages": { id: "anthropic-messages", create: anthropicMessagesApi },
} as const;

function supportsThinking(model: string, protocol: AiProtocol): boolean {
  if (protocol === "anthropic-messages") return /(?:^|\/)claude-(?:3[-.]7|(?:opus|sonnet|haiku)-4)/i.test(model);
  return /(?:^|\/)(?:gpt-5|o[134](?:[-.]|$))/i.test(model);
}

function buildRelay(settings: AiSettings, selection: AiTaskModel) {
  const api = RELAY_APIS[settings.protocol];
  const { originPath, queryParams } = splitBaseUrl(settings.baseUrl);

  const baseUrl = settings.protocol === "anthropic-messages"
    ? originPath.replace(/\/v1$/, "")
    : originPath;
  const reasoning = supportsThinking(selection.model, settings.protocol);
  const model: Model<Api> = {
    id: selection.model,
    name: selection.model,
    api: api.id,
    provider: RELAY_PROVIDER_ID,
    baseUrl,
    reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
    ...(api.id === "openai-completions" ? {
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: reasoning,
        supportsUsageInStreaming: false,
        maxTokensField: reasoning ? "max_completion_tokens" as const : "max_tokens" as const,
      },
    } : {}),
  };
  const provider = createProvider({
    id: RELAY_PROVIDER_ID,
    name: "中转站",
    baseUrl,
    auth: { apiKey: { name: "中转站密钥", resolve: async () => ({ auth: {} }) } },
    models: [model],
    api: api.create(),
  });
  const models = createModels();
  models.setProvider(provider);
  return { models, model, queryParams };
}

function emptyUsage(): Usage {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function toContext(model: Model<Api>, messages: ChatMessage[]): Context {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  const rest: Context["messages"] = messages
    .filter((message) => message.role !== "system")
    .map((message) => message.role === "assistant" ? {
      role: "assistant",
      content: [{ type: "text", text: message.content }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: "stop",
      timestamp: Date.now(),
    } : { role: "user", content: message.content, timestamp: Date.now() });
  return { ...(system ? { systemPrompt: system } : {}), messages: rest };
}

export interface StreamOptions extends CompleteOptions {
  signal?: AbortSignal;

  onDelta?: (delta: string, fullText: string) => void;
}

function relayRequest(
  settings: AiSettings,
  selection: AiTaskModel,
  options: StreamOptions,
  queryParams: ReadonlyArray<[string, string]>,
) {
  const record: HttpRecord = {};
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const started = Date.now();
  let firstTokenMs: number | null = null;
  const output = new RelayText(options.onDelta);
  const request: SimpleStreamOptions = {
    apiKey: settings.apiKey,
    temperature: options.temperature ?? 0.7,
    maxTokens: options.maxTokens,
    reasoning: options.taskType ? selection.thinking : undefined,
    maxRetries: 0,
    cacheRetention: "none",
    signal,
    fetch: recordingFetch(record, queryParams),
  };
  return {
    request,
    record,
    signal,
    onDelta(delta: string) {
      if (firstTokenMs === null) firstTokenMs = Date.now() - started;
      output.append(delta);
    },
    error(error: unknown, rawStopReason?: string) {
      if (record.blockedError) return record.blockedError;
      if (options.signal?.aborted) {
        return new AiError("network", "已停止生成，已收到的文字已保留", 502, "aborted", rawStopReason);
      }
      if (timeout.aborted) return new AiError("timeout", undefined, 502, "aborted", rawStopReason);
      const classified = classifyStreamError(error, record);
      return rawStopReason
        ? new AiError(classified.code, classified.message, classified.status, "error", rawStopReason)
        : classified;
    },
    result(final: AssistantMessage): CompleteResult {
      if (final.stopReason === "error" || final.stopReason === "aborted") {
        throw this.error({ message: final.errorMessage ?? final.rawStopReason }, final.rawStopReason);
      }
      if (output.isRelayError()) throw new AiError("relay_error", "中转站返回了错误提示，未生成有效内容。可重试或切换模型。");
      const text = output.finish();
      if (!text.trim() && (final.stopReason === "stop" || final.stopReason === "length")) {
        throw new AiError(
          "relay_error",
          final.stopReason === "length"
            ? "模型思考占满了本次输出上限，未能返回正文，请稍后再试"
            : "中转站没有返回内容，请稍后再试",
        );
      }
      return {
        text,
        firstTokenMs: firstTokenMs ?? Date.now() - started,
        stopReason: final.stopReason,
        rawStopReason: final.rawStopReason ?? null,
        usage: final.usage,
      };
    },
  };
}

function assertNotInsideBookLock(): void {
}

async function runChat(settings: AiSettings, options: StreamOptions): Promise<CompleteResult> {
  assertNotInsideBookLock();
  await assertOutboundUrlSafe(settings.baseUrl);
  const selection = options.taskType ? taskModel(settings, options.taskType) :
    { model: settings.model, thinking: DEFAULT_THINKING.write };
  const { models, model, queryParams } = buildRelay(settings, selection);
  const relay = relayRequest(settings, selection, options, queryParams);
  if (relay.signal.aborted) throw relay.error(undefined);
  const stream = models.streamSimple(model, toContext(model, options.messages), relay.request);
  for await (const event of stream) {
    if (event.type === "text_delta") relay.onDelta(event.delta);
  }
  return relay.result(await stream.result());
}

export async function complete(options: CompleteOptions): Promise<CompleteResult> {
  return streamComplete(options);
}

export async function streamComplete(options: StreamOptions): Promise<CompleteResult> {
  assertNotInsideBookLock();
  const settings = readSettings();
  if (!isConfigured(settings)) throw new AiError("not_configured");
  return runChat(settings, { ...options, taskType: options.taskType ?? "write" });
}

export type AiToolField = {
  kind: "text" | "boolean" | "integer" | "number" | "text-list";
  description: string;
  optional?: boolean;
};

export interface AiConversationTool {
  name: string;
  description: string;
  parameters: Readonly<Record<string, AiToolField>>;
  execute: (args: unknown, signal?: AbortSignal) => Promise<unknown>;
}

export interface ToolCallSummary {
  name: string;
  ok: boolean;
}

export interface ConversationOptions extends StreamOptions {
  tools: readonly AiConversationTool[];
  onTool?: (call: ToolCallSummary) => void;
}

type SchemaBuilder = typeof import("@earendil-works/pi-ai").Type;

function toolSchema(Type: SchemaBuilder, field: AiToolField) {
  switch (field.kind) {
    case "text": return Type.String({ description: field.description });
    case "boolean": return Type.Boolean({ description: field.description });
    case "integer": return Type.Integer({ description: field.description });
    case "number": return Type.Number({ description: field.description });
    case "text-list": return Type.Array(Type.String(), { description: field.description });
  }
}

const FORBIDDEN_ARG_KEY_RE =
  /^(?:book_?id|line_?id|series_?id|scard_?id|.*path|file(?:name)?|dir(?:ectory)?|cwd|command|cmd|shell|exec|url|uri|endpoint|base_?url|api_?key|token|headers|env)$/i;

function agentTool(Type: SchemaBuilder, tool: AiConversationTool): AgentTool {
  const fields = Object.entries(tool.parameters).map(([name, field]) => {
    const schema = toolSchema(Type, field);
    return [name, field.optional ? Type.Optional(schema) : schema];
  });
  return {
    name: tool.name,
    label: tool.description,
    description: tool.description,
    parameters: Type.Object(Object.fromEntries(fields), { additionalProperties: false }),
    prepareArguments(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
      const cleaned: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const field = tool.parameters[key];
        if (field) {
          if ((value === null || value === undefined) && field.optional) continue;
          cleaned[key] = value;
        } else if (FORBIDDEN_ARG_KEY_RE.test(key)) {
          cleaned[key] = value;
        }
      }
      return cleaned;
    },
    execute: async (_id, args, signal) => {
      signal?.throwIfAborted();
      try {
        const result = await tool.execute(args, signal);
        return { content: [{ type: "text", text: JSON.stringify(result ?? null) }], details: undefined };
      } catch (error) {
        if (error instanceof AppError) {
          return { content: [{ type: "text", text: error.message }], details: undefined, isError: true };
        }
        signal?.throwIfAborted();
        throw new AppError("tool_failed", "这项操作现在做不了，请稍后再试", 500);
      }
    },
  };
}

export async function runConversation(options: ConversationOptions): Promise<CompleteResult> {
  assertNotInsideBookLock();
  const settings = readSettings();
  if (!isConfigured(settings)) throw new AiError("not_configured");
  await assertOutboundUrlSafe(settings.baseUrl);
  const taskType = options.taskType ?? "chat";
  const selection = taskModel(settings, taskType);
  const { models, model, queryParams } = buildRelay(settings, selection);
  const relay = relayRequest(settings, selection, { ...options, taskType }, queryParams);
  const context = toContext(model, options.messages);
  const latest = context.messages.pop();
  if (latest?.role !== "user") throw new AppError("invalid_chat", "对话最后需要有一条用户消息", 400);
  if (relay.signal.aborted) throw relay.error(undefined);
  const [{ runAgentLoop }, { Type }] = await Promise.all([
    import("@earendil-works/pi-agent-core"),
    import("@earendil-works/pi-ai"),
  ]);
  const tools = options.tools.map(tool => agentTool(Type, tool));
  let turns = 0;
  let toolCalls = 0;
  const maxToolCalls = 24;
  const result = await runAgentLoop(
    [latest],
    {
      messages: [
        ...(context.systemPrompt ? [{ role: "system" as const, content: context.systemPrompt, timestamp: Date.now() }] : []),
        ...context.messages,
      ],
      tools,
    },
    {
      ...relay.request,
      model,
      convertToLlm: (messages) => messages.map((item) => {
        if (item.role !== "toolResult" || !item.isError) return item;
        const detail = item.content.find((block) => block.type === "text")?.text;
        if (detail && /[\u3400-\u9fff]/.test(detail)) return item;
        if (detail && /validation failed|required|must be|must have|additional propert/i.test(detail)) {
          return {
            ...item,
            content: [{ type: "text", text: `工具参数校验未通过，请根据以下明细修正参数后重试：\n${detail}` }],
          };
        }
        return { ...item, content: [{ type: "text", text: "这项工具不可用或参数不对，请核对当前书的工具和参数" }] };
      }),
      toolExecution: "sequential",
      beforeToolCall: async ({ toolCall }) => {
        toolCalls += 1;
        if (toolCalls > maxToolCalls) return { block: true, reason: "这一轮能执行的操作已到上限" };
        if (!tools.some((tool) => tool.name === toolCall.name)) {
          return { block: true, reason: "只能使用当前书提供的工具" };
        }
        return undefined;
      },
      finishTurn: () => ++turns >= 10 ? { action: "end" } : undefined,
    },
    (event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        relay.onDelta(event.assistantMessageEvent.delta);
      } else if (event.type === "tool_execution_end") {
        const name = tools.some((tool) => tool.name === event.toolName) ? event.toolName : "不可用工具";
        options.onTool?.({ name, ok: !event.isError });
      }
    },
    relay.signal,
    (target, transcript, config) => {

      relay.record.status = undefined;
      relay.record.body = undefined;
      return models.streamSimple(target, transcript, config);
    },
  );
  if (relay.signal.aborted) throw relay.error(undefined);
  const final = [...result].reverse().find((item): item is AssistantMessage => item.role === "assistant");
  if (!final) throw new AiError("relay_error", "中转站没有返回回复，请稍后再试");
  if (turns >= 10 && final.stopReason === "toolUse") {
    throw new AiError("relay_error", "这轮对话的操作较多，请把要求分成几次再试");
  }
  return relay.result(final);
}

interface RelayOverrides {
  baseUrl?: string;
  apiKey?: string;
  protocol?: string;
}

function resolveRelay(overrides?: RelayOverrides) {
  const existing = readSettingsState();
  if (existing.corrupt && !overrides?.apiKey?.trim() && !existing.settings.apiKey) {
    throw new AppError("settings_corrupt", existing.repairHint ?? CORRUPT_MESSAGE, 400);
  }
  const overrideUrl = overrides?.baseUrl?.trim();
  const baseUrl = normalizeBaseUrl(overrideUrl || existing.settings.baseUrl);
  const overrideKey = overrides?.apiKey?.trim();
  return {
    baseUrl,
    apiKey: requireKeyForRelay(existing.settings, baseUrl, overrideKey),
    protocol: readProtocol(overrides?.protocol ?? existing.settings.protocol),
    model: existing.settings.model,
  };
}

export async function testConnection(overrides?: RelayOverrides & { model?: string }): Promise<AiTestResult> {
  try {
    const relay = resolveRelay(overrides);
    const model = overrides?.model?.trim() || relay.model;
    if (!relay.apiKey || !model) {
      return { ok: false, code: "not_configured", message: "请先填写地址、密钥和模型" };
    }
    const result = await runChat(
      { ...relay, model: normalizeModelName(model) },
      {
        messages: [{ role: "user", content: "请用一句简短的中文回复：连接成功。" }],
        timeoutMs: 20_000, temperature: 0, maxTokens: 1024,
      },
    );
    return { ok: true, firstTokenMs: result.firstTokenMs, message: "连接成功" };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { ok: false, code: error.code, message: error.message };
  }
}

export async function listModels(overrides?: RelayOverrides): Promise<{
  models: string[];
  message?: string;
}> {
  assertNotInsideBookLock();
  const relay = resolveRelay(overrides);
  if (!relay.apiKey) return { models: [], message: "填写密钥后才能获取模型，也可以手动填写模型名" };
  const anthropic = relay.protocol === "anthropic-messages";
  const parsed = new URL(relay.baseUrl);
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (anthropic && !pathname.endsWith("/v1")) pathname += "/v1";
  parsed.pathname = `${pathname}/models`;
  const headers = anthropic
    ? { "x-api-key": relay.apiKey, "anthropic-version": "2023-06-01" }
    : { authorization: `Bearer ${relay.apiKey}` };
  const unavailable = { models: [], message: "无法从中转站获取模型列表，请手动填写模型名" };
  try {
    await assertOutboundUrlSafe(parsed.toString());
    const response = await fetch(parsed.toString(), {
      redirect: "error",
      headers: new Headers(Object.entries(headers).filter((item): item is [string, string] => typeof item[1] === "string")),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return unavailable;
    const data = jsonObject(await response.json())?.data;
    if (!Array.isArray(data)) return unavailable;
    const models = [...new Set(
      data.map((item) => jsonObject(item)?.id).filter((id): id is string =>
        typeof id === "string" && id.length > 0 && id.length <= MODEL_MAX_LENGTH),
    )].sort();
    return models.length ? { models } : unavailable;
  } catch (error) {
    if (error instanceof SyntaxError || classifyFetchError(error).code === "network" ||
        classifyFetchError(error).code === "timeout") return unavailable;
    throw error;
  }
}
