import { randomBytes } from "node:crypto";
import { DECONSTRUCT_JOB_ID_RE } from "../../../shared/deconstruct.js";
import { getDeconstructJobRow } from "../db.js";
import { AppError } from "../errors.js";

export function assertDeconstructJobId(id: string): string {
  if (!DECONSTRUCT_JOB_ID_RE.test(id)) {
    throw new AppError("invalid_deconstruct_job_id", "拆书任务编号格式不对", 400);
  }
  return id;
}

export function newJobId(): string {
  return `djob_${randomBytes(8).toString("hex")}`;
}

export const DECONSTRUCT_FINAL_PHASES = ["style", "map", "techniques"] as const;
export type DeconstructFinalPhase = (typeof DECONSTRUCT_FINAL_PHASES)[number];

export function getPendingDeconstructFinalPhases(jobId: string): DeconstructFinalPhase[] | null {
  const raw = getDeconstructJobRow(assertDeconstructJobId(jobId))?.pending_final_phases_json;
  if (!raw) return null;
  try {
    const decoded: unknown = JSON.parse(raw);
    if (Array.isArray(decoded) && decoded.every((p) => DECONSTRUCT_FINAL_PHASES.some((phase) => p === phase))) {
      return DECONSTRUCT_FINAL_PHASES.filter((phase) => decoded.includes(phase));
    }
  } catch {   }
  return null;
}
