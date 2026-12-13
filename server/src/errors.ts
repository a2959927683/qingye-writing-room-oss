import { randomUUID } from "node:crypto";
import {
  AI_ERROR_MESSAGES,
  AppError,
  PERMANENT_AI_ERROR_CODES,
  TRANSIENT_AI_ERROR_CODES,
  describeUnknownError,
  formatInternalErrorMessage,
  isAppError,
  isPermanentAiErrorCode,
  isTransientAiErrorCode,
  type AiErrorCode,
  type ApiErrorBody,
  type ApiErrorDetail,
} from "../../shared/errors.js";

export {
  AI_ERROR_MESSAGES,
  AppError,
  PERMANENT_AI_ERROR_CODES,
  TRANSIENT_AI_ERROR_CODES,
  describeUnknownError,
  formatInternalErrorMessage,
  isAppError,
  isPermanentAiErrorCode,
  isTransientAiErrorCode,
  type AiErrorCode,
  type ApiErrorBody,
  type ApiErrorDetail,
};

export function serializeApiError(
  error: unknown,
  log: (message: string, diagnostic: object) => void = console.error,
): { status: number; body: ApiErrorBody } {
  if (isAppError(error)) {
    const detail: ApiErrorDetail = { code: error.code, message: error.message };
    const rawOutputPreview = error.details?.rawOutputPreview;
    const diagnostics = error.details?.diagnostics;
    if (typeof rawOutputPreview === "string") detail.rawOutputPreview = rawOutputPreview;
    if (Array.isArray(diagnostics)) {
      detail.diagnostics = diagnostics.filter((item): item is string => typeof item === "string");
    }
    return { status: error.status, body: { error: detail } };
  }

  const errorId = randomUUID();

  const stackFrames = error instanceof Error
    ? error.stack?.split("\n").filter((line) => /^\s+at /.test(line))
    : undefined;
  log(`[api] 未预料的错误 ${errorId}`, { stackFrames });
  return {
    status: 500,
    body: {
      error: { code: "internal", message: formatInternalErrorMessage(errorId), errorId },
    },
  };
}
