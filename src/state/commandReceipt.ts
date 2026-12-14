import type { SessionState } from "../bridge/types";
import { CommandFailure, pipelineIds, type Step } from "./agentCommands.ts";

type Outcome = "running" | "applied" | "queued" | "completed" | "skipped" | "uncommitted" | "cancelled" | "failed" | "awaiting_confirmation";
type Group = { first: number; end: number };
type Identity = Pick<SessionState, "sessionId" | "revision" | "projectSequence">;
export type Receipt = {
  version: 1; requestId: string; sessionId: number | null; revision: number | null; projectSequence: number | null;
  completedGroups: number; groups: Group[]; failedGroup?: Group;
  failedIndex: number | null; status: Outcome; code: string | null; message: string;
  jobId?: string; publishedFiles?: string[]; stateVerified: boolean;
  steps: {
    id: string; status: Outcome; jobId?: string; jobStatus?: Outcome;
    outputFiles?: string[]; publishedFiles?: string[]; partial?: boolean; output?: string;
    errorCode?: string | null; error?: string; remediation?: string | null;
  }[];
};

export { completedMessage } from "./agentCommands.ts";

export function newReceipt(input: string, requestId: string = crypto.randomUUID()): Receipt {
  return {
    version: 1, requestId, status: "applied", completedGroups: 0,
    sessionId: null, revision: null, projectSequence: null, failedIndex: null, code: null,
    message: "", steps: pipelineIds(input).map(id => ({ id, status: "skipped" })), groups: [], stateVerified: false,
  };
}

export function identify(receipt: Receipt, state: Identity | null | undefined): Receipt {
  return { ...receipt, sessionId: state?.sessionId ?? null, revision: state?.revision ?? null,
    projectSequence: state?.projectSequence ?? null, stateVerified: state !== undefined };
}

export function inProgress(receipt: Receipt, index: number, waiting: boolean): Receipt {
  const status = waiting ? "awaiting_confirmation" : "running";
  return { ...receipt, status, code: waiting ? "confirmation_required" : null,
    message: waiting ? "Choose how to handle unsaved changes." : "Running…",
    steps: receipt.steps.map((step, i) => i === index ? { ...step, status } : { ...step }) };
}

export function isEditRejection(cause: unknown): cause is { code: "invalid" | "stale" | "rejected"; message: string; childIndex?: number } {
  return typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string" &&
    "code" in cause && (cause.code === "invalid" || cause.code === "stale" || cause.code === "rejected");
}

export function recordFailure(result: Receipt, err: unknown, i: number, groupEnd: number, synchronizing: boolean) {
  const nativeRejection = isEditRejection(err) ? err : null;
  let msg = err instanceof Error ? err.message : nativeRejection?.message ?? String(err);
  const cancelled = err instanceof DOMException && err.name === "AbortError";
  result.code = cancelled ? "cancelled" :
    err instanceof CommandFailure ? err.code : nativeRejection?.code ?? "rejected";
  for (const [marker, code] of [
    ["studio.session_mismatch: ", "stale"],
    ["studio.confirmation_required: ", "confirmation_required"],
  ]) {
    if (msg.startsWith(marker)) {
      result.code = code;
      msg = msg.slice(marker.length);
      break;
    }
  }
  if (result.code === "rejected") {
    if (/os error|access (is )?denied|disk full|permission denied|no space|failed to (write|read|open)|already exists|I\/O/i.test(msg)) result.code = "io";
    else if (/busy|already pending/i.test(msg)) result.code = "busy";
    else if (/timed? out|timeout/i.test(msg)) result.code = "timeout";
  }
  result.status = result.code === "confirmation_required" ? "awaiting_confirmation" :
    result.code === "cancelled" ? "cancelled" : "failed";
  const offset = err instanceof CommandFailure ? err.index : undefined;
  let prefix = "";
  for (let j = i; j < groupEnd && result.steps[j]; j++) result.steps[j].status = "uncommitted";
  if (!synchronizing && groupEnd > i + 1 && (offset === undefined || i + offset >= groupEnd)) {
    result.failedGroup = { first: i, end: groupEnd };
    prefix = "Steps " + (i + 1) + "–" + groupEnd + " · ";
  } else if (!synchronizing && result.steps[i + (offset ?? 0)]) {
    const failed = i + (offset ?? 0);
    result.failedIndex = failed;
    result.steps[failed].status = result.status;
    prefix = "Step " + (failed + 1) + " · ";
  }
  result.message = prefix + msg;
}

export function verifyBarrierReply(id: string, before: Identity | null, after: Identity | null) {
  if (id === "close" ? after !== null : !after) {
    throw new CommandFailure("stale", "Studio did not confirm the project transition. Check the current project.");
  }
  if (after && (id === "new" || id === "open" ? before?.sessionId === after.sessionId :
    before?.sessionId !== after.sessionId || after.projectSequence < before.projectSequence)) {
    throw new CommandFailure("stale", "Unexpected project session or sequence. Check the current project.");
  }
}

export function startReceipt(input: string, requestId: string, state: Identity | null): Receipt {
  const receipt = newReceipt(input, requestId);
  return identify({ ...receipt, steps: receipt.steps.map(step => step.id === "unknown" ? { ...step, id: "invalid" } : step) }, state);
}

export function confirmationReceipt(receipt: Receipt, index: number, current: Identity | null): Receipt {
  const next = inProgress(identify(receipt, current), index, true);
  return { ...next, groups: [...next.groups], message: "Step " + (index + 1) + " · " + next.message };
}

export function assertBarrierState(id: Step["id"], state: Identity | null) {
  if (id === "perf" || id === "hibernate") return;
  if (id === "close" ? state !== null : state === null) {
    throw new CommandFailure("stale", "Project changed. Review the current session.");
  }
}

export function rejectReceipt(receipt: Receipt, error: unknown, index: number, end = 0, synchronizing = false): Receipt {
  const next = { ...receipt, steps: receipt.steps.map(step => ({ ...step })), failedGroup: undefined };
  recordFailure(next, error, index, end, synchronizing);
  return next;
}
