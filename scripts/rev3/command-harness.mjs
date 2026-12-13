import { createHash } from "node:crypto";
import { CommandFailure, parsePipeline, registry } from "../../src/state/agentCommands.ts";

const VERSION = 1;
const MAX_BYTES = 2048;
const byteSize = value => Buffer.byteLength(JSON.stringify(value));
const short = (value, limit = 48) => typeof value === "string" ? [...value].slice(0, limit).join("") : null;
const finite = value => Number.isFinite(value) ? value : null;
const vec3 = value => Array.isArray(value) ? value.slice(0, 3).map(finite) : null;
const states = ["queued", "running", "done", "cancelled", "failed"];

function collection(state, kind) {
  const project = state.session?.project;
  switch (kind) {
    case "objects": return project?.scene.objects ?? [];
    case "layers": return project?.cartography ?? [];
    case "jobs": return state.jobs ?? [];
    case "selection": {
      const selected = new Set(project?.selection);
      return project?.scene.objects.filter(object => selected.has(object.id)) ?? [];
    }
    default: throw new CommandFailure("invalid", "Unknown state collection.");
  }
}

function compactState(state) {
  const session = state.session;
  const project = session?.project;
  const selection = project?.selection ?? [];
  const counts = Object.fromEntries(["objects", "layers"].map(kind => [kind, collection(state, kind).length]));
  const jobs = Object.fromEntries(states.map(status => [
    status, (state.jobs ?? []).filter(job => job.status === status).length,
  ]));
  const name = short(project?.name, 64);
  const summary = {
    version: VERSION,
    sessionId: finite(session?.sessionId), revision: finite(session?.revision),
    projectSequence: finite(session?.projectSequence), dirty: !!session?.dirty,
    name, counts, selection: selection.slice(0, 4).map(id => short(id, 64)),
    mode: short(project?.viewport?.mode), tool: short(state.tool), tab: short(state.tab),
    camera: { owner: short(state.camera?.owner), eye: vec3(state.camera?.eye), target: vec3(state.camera?.target) },
    jobs, backend: short(state.backend), requestedProfile: short(state.requestedTier), effectiveProfile: short(state.effectiveTier),
    continuation: { objects: counts.objects > 0, layers: counts.layers > 0, jobs: !!state.jobs?.length, selection: selection.length > 4 },
    truncated: name !== (project?.name ?? null) || selection.length > 4,
  };
  while (byteSize(summary) > MAX_BYTES && summary.selection.length) {
    summary.selection.pop();
    summary.continuation.selection = summary.truncated = true;
  }
  if (byteSize(summary) > MAX_BYTES) {
    for (const key of ["name", "mode", "tool", "tab", "backend", "requestedProfile", "effectiveProfile"]) {
      summary[key] = short(summary[key], 12);
    }
    summary.camera.owner = short(summary.camera.owner, 12);
    summary.truncated = true;
  }
  return summary;
}

function cursorFor(kind, fingerprint, offset) {
  return Buffer.from(JSON.stringify([kind, fingerprint, offset])).toString("base64url");
}

function decodeCursor(cursor, kind, fingerprint) {
  if (cursor === undefined) return 0;
  let decoded;
  try {
    if (typeof cursor === "string" && cursor.length <= 256) {
      decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    }
  } catch {
    // Validation below uses the same error for every malformed encoding.
  }
  if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== kind ||
    !Number.isSafeInteger(decoded[2]) || decoded[2] <= 0 ||
    cursorFor(...decoded) !== cursor) {
    throw new CommandFailure("invalid", "Invalid page cursor.");
  }
  if (decoded[1] !== fingerprint) throw new CommandFailure("stale", "The collection changed. Start at its first page.");
  return decoded[2];
}

export function createCommandHarness(runtime, permittedCommands) {
  const allowed = new Set(permittedCommands);
  return {
    async getState() {
      return compactState(await runtime.read());
    },
    help() {
      return {
        version: VERSION,
        commands: registry.filter(item => allowed.has(item.capability)).map(({ parse, ...spec }) => spec),
      };
    },
    async exec(request) {
      if (request?.version !== VERSION || typeof request.text !== "string" ||
        (request.atomic !== undefined && typeof request.atomic !== "boolean")) {
        throw new CommandFailure("invalid", "Pass a version 1 command string and an optional atomic flag.");
      }
      const atomic = request.atomic ?? false;
      const steps = parsePipeline(request.text, atomic, allowed);
      // This in-process harness has no file-grant broker. A verb allowlist
      // must never double as authority to read or write a caller's paths.
      for (const [index, step] of steps.entries()) {
        if (["open","save","render","import","relink","dataset"].includes(step.id) ||
            (step.id === "layer" && "path" in step.value)) {
          throw new CommandFailure("permission_denied", "This operation requires a scoped file grant in Studio.", index);
        }
      }
      const { session } = await runtime.read();
      let dirty = !!session?.dirty;
      for (const [index, step] of steps.entries()) {
        if (dirty && ["new", "open", "close"].includes(step.id))
          throw new CommandFailure("confirmation_required", "Resolve unsaved changes in Studio first.", index);
        if (["save", "open", "close"].includes(step.id)) dirty = false;
        if (step.effect === "edit" || step.effect === "object" || step.effect === "file" ||
          ["new", "undo", "redo", "solar", "map-look", "camera-capture"].includes(step.id)) dirty = true;
      }
      return runtime.execute({ text: request.text, atomic });
    },
    async list(kind, { cursor, limit = 20 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw new CommandFailure("invalid", "Request between 1 and 32 entries.");
      const state = await runtime.read();
      const entries = [...collection(state, kind)].sort((a, b) => a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
      const fingerprint = createHash("sha256").update(JSON.stringify([
        state.session?.sessionId, state.session?.projectSequence, state.session?.snapshotSequence, entries,
      ])).digest("base64url");
      const offset = decodeCursor(cursor, kind, fingerprint);
      const page = { version: VERSION, kind, total: entries.length, items: [], next: null, truncated: false };
      for (const entry of entries.slice(offset, offset + limit)) {
        const label = entry.name ?? entry.label ?? "";
        const item = { id: entry.id, name: short(label, 64), kind: short(entry.kind?.type ?? entry.type ?? entry.status) };
        page.items.push(item);
        const end = offset + page.items.length;
        page.next = end < entries.length ? cursorFor(kind, fingerprint, end) : null;
        if (byteSize(page) > MAX_BYTES - 64) {
          page.items.pop();
          break;
        }
        if (item.name !== label) page.truncated = true;
      }
      const end = offset + page.items.length;
      if (end < entries.length && end === offset) throw new CommandFailure("invalid", "A result exceeds the page byte limit.");
      page.next = end < entries.length ? cursorFor(kind, fingerprint, end) : null;
      page.truncated ||= !!page.next;
      return page;
    },
  };
}
