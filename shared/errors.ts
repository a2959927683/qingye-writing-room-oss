export type AiErrorCode =
  | "not_configured"
  | "invalid_key"
  | "rate_limited"
  | "network"
  | "timeout"
  | "model_not_found"
  | "content_blocked"
  | "context_too_long"
  | "relay_error";

export const AI_ERROR_MESSAGES: Record<AiErrorCode, string> = {
  not_configured: "还没有配置中转站，先去设置填写中转站",
  invalid_key: "密钥无效",
  rate_limited: "中转站限流了，请稍后再试",
  network: "连不上中转站，请检查地址和网络",
  timeout: "中转站响应超时，请稍后再试",
  model_not_found: "模型不存在，请检查设置里的模型名",
  content_blocked: "提示词被中转站关键词拦截了，请换一种说法再试",
  context_too_long: "内容太长，模型放不下",
  relay_error: "中转站出错了，请稍后再试",
};

export const TRANSIENT_AI_ERROR_CODES: ReadonlySet<string> = new Set([
  "network",
  "timeout",
  "rate_limited",
  "relay_error",
]);

export const PERMANENT_AI_ERROR_CODES: ReadonlySet<string> = new Set([
  "not_configured",
  "invalid_key",
  "model_not_found",
  "content_blocked",
  "context_too_long",
  "unsupported_protocol",
  "invalid_task_models",
  "settings_corrupt",
  "invalid_base_url",
  "private_relay_blocked",
  "invalid_model",
  "missing_key",
  "missing_model",
]);

export function isTransientAiErrorCode(code: string): boolean {
  return TRANSIENT_AI_ERROR_CODES.has(code);
}

export function isPermanentAiErrorCode(code: string): boolean {
  return PERMANENT_AI_ERROR_CODES.has(code);
}

export interface ApiErrorDetail {
  code: string;
  message: string;
  errorId?: string;
  rawOutputPreview?: string;
  diagnostics?: string[];
}

export interface ApiErrorBody {
  error: ApiErrorDetail;
}

export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    status = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function formatInternalErrorMessage(errorId: string): string {
  return `服务器出错了，请稍后再试（错误编号：${errorId}）`;
}

export function describeUnknownError(error: unknown, fallback = "未知错误"): string {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === "object") {
    const obj = error as { message?: unknown; error?: { message?: unknown } };
    if (typeof obj.error?.message === "string" && obj.error.message) return obj.error.message;
    if (typeof obj.message === "string" && obj.message) return obj.message;
  }
  return fallback;
}

export function parseApiErrorBody(
  body: unknown,
  httpStatus = 0,
): { code: string; message: string; errorId?: string; details: Record<string, unknown> } {
  const errorBody =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as { error?: Partial<ApiErrorDetail> } & Record<string, unknown>)
      : null;
  const { error, ...details } = errorBody ?? {};
  const mergedDetails: Record<string, unknown> = { ...details };
  if (typeof error?.rawOutputPreview === "string" && mergedDetails.rawOutputPreview === undefined) {
    mergedDetails.rawOutputPreview = error.rawOutputPreview;
  }
  if (Array.isArray(error?.diagnostics) && mergedDetails.diagnostics === undefined) {
    mergedDetails.diagnostics = error.diagnostics;
  }
  const message =
    (typeof error?.message === "string" && error.message) ||
    (httpStatus >= 500 ? "服务器出错了，请稍后再试" : "请求没有成功，请稍后再试");
  const code = typeof error?.code === "string" && error.code ? error.code : "unknown";
  const errorId = typeof error?.errorId === "string" && error.errorId ? error.errorId : undefined;
  return { code, message, errorId, details: mergedDetails };
}
