import type { SessionState } from "../bridge/types";
import { CommandFailure, pipelineIds } from "./agentCommands.ts";

type Outcome = "running" | "applied" | "queued" | "skipped" | "uncommitted" | "cancelled" | "failed" | "awaiting_confirmation";
type Group = { first: number; end: number };
type Identity = Pick<SessionState, "sessionId" | "revision" | "projectSequence">;
export type Receipt = {
  version: 1; requestId: string; sessionId: number | null; revision: number | null; projectSequence: number | null;
  completedGroups: number; groups: Group[]; failedGroup?: Group;
  failedIndex: number | null; status: Outcome; code: string | null; message: string;
  jobId?: string; stateVerified: boolean;
  steps: { id: string; status: Outcome; jobId?: string; outputFiles?: string[] }[];
};

export function completedMessage(steps: readonly {id: string}[], queued: boolean): string {
  if (steps.length !== 1) return steps.length+" steps completed"+(queued ? " · Render queued" : "");
  if (queued) return "Render queued";
  switch (steps[0].id) {
    case "open": return "Project opened";
    case "save": return "Project saved";
    case "close": return "Project closed";
    case "new": return "Project created";
    case "exposure": return "Exposure updated";
    default: return "1 step completed";
  }
}

export function newReceipt(input: string): Receipt {
  return {
    version: 1, requestId: crypto.randomUUID(), status: "applied", completedGroups: 0,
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
  result.status = result.code === "confirmation_required" ? "awaiting_confirmation" :
    result.code === "cancelled" ? "cancelled" : "failed";
  const offset = err instanceof CommandFailure ? err.index : undefined;
  let prefix = "";
  for (let j = i; j < groupEnd; j++) result.steps[j].status = "uncommitted";
  if (!synchronizing && groupEnd > i + 1 && offset === undefined) {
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
