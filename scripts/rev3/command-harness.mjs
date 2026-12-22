import { createHash } from "node:crypto";
import { CommandFailure, parsePipeline, registry } from "../../src/state/agentCommands.ts";

const VERSION = 1;
const MAX_BYTES = 2048;
const byteSize = value => Buffer.byteLength(JSON.stringify(value));
const short = (value, limit = 48) => typeof value === "string"
  ? [...value.slice(0, limit * 2)].slice(0, limit).join("") : null;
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

function compactState(state, executing) {
  const session = state.session;
  const project = session?.project;
  const selection = project?.selection ?? [];
  const counts = Object.fromEntries(["objects", "layers"].map(kind => [kind, collection(state, kind).length]));
  const jobs = Object.fromEntries(states.map(status => [
    status, (state.jobs ?? []).filter(job => job.status === status).length,
  ]));
  let clipped = false;
  const compact = (value, limit) => {
    const result = short(value, limit);
    clipped ||= result !== (value ?? null);
    return result;
  };
  const ids = selection.slice(0, 4).map(id => compact(id, 64));
  const moreSelected = clipped || selection.length > ids.length;
  const summary = {
    version: VERSION, executing,
    sessionId: finite(session?.sessionId), revision: finite(session?.revision),
    projectSequence: finite(session?.projectSequence), dirty: !!session?.dirty,
    name: compact(project?.name, 64), counts, selection: ids,
    mode: compact(project?.viewport?.mode), tool: compact(state.tool), tab: compact(state.tab),
    camera: { owner: compact(state.camera?.owner), eye: vec3(state.camera?.eye), target: vec3(state.camera?.target) },
    jobs, backend: compact(state.backend), requestedProfile: compact(state.requestedTier), effectiveProfile: compact(state.effectiveTier),
    continuation: { objects: counts.objects > 0, layers: counts.layers > 0, jobs: !!state.jobs?.length, selection: moreSelected },
    truncated: clipped || moreSelected,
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
  if (byteSize(summary) > MAX_BYTES) throw new CommandFailure("invalid", "State exceeds the byte limit.");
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

// Capture the whole envelope once. Neither an accessor nor mutation during
// the asynchronous state read may change what is dispatched after preflight.
function commandInput(request) {
  const invalid = () => new CommandFailure("invalid", "Pass a version 1 command string and an optional atomic flag.");
  if (!request || typeof request !== "object" || Array.isArray(request)) throw invalid();
  const fields = Object.getOwnPropertyDescriptors(request);
  if (Reflect.ownKeys(fields).some(key => !["version", "text", "atomic"].includes(key) ||
      !Object.hasOwn(fields[key], "value"))) throw invalid();
  const text = fields.text?.value, atomic = fields.atomic?.value;
  if (fields.version?.value !== VERSION || typeof text !== "string" ||
      (atomic !== undefined && typeof atomic !== "boolean")) throw invalid();
  return { text, atomic: atomic ?? false };
}

export function createCommandHarness(runtime, permittedCommands) {
  const allowed = new Set(permittedCommands);
  let executing = 0;
  return {
    async getState() {
      return compactState(await runtime.read(), executing);
    },
    help({ cursor } = {}) {
      const entries = registry.filter(item => allowed.has(item.capability))
        .map(({ parse, ...spec }) => spec);
      const fingerprint = createHash("sha256").update(JSON.stringify(entries)).digest("base64url");
      const start = decodeCursor(cursor, "help", fingerprint);
      if (cursor && start >= entries.length) throw new CommandFailure("invalid", "Invalid help cursor.");
      const page = { version: VERSION, commands: [], next: null, truncated: false };
      for (let i = start; i < entries.length; i++) {
        const more = i + 1 < entries.length;
        const candidate = { ...page, commands: [...page.commands, entries[i]],
          next: more ? cursorFor("help", fingerprint, i + 1) : null, truncated: more };
        if (byteSize(candidate) > MAX_BYTES) {
          if (!page.commands.length) throw new CommandFailure("invalid", "Command help exceeds the byte limit.");
          break;
        }
        Object.assign(page, candidate);
      }
      return page;
    },
    async exec(request) {
      const { text, atomic } = commandInput(request);
      const steps = parsePipeline(text, atomic, allowed);
      const { session } = await runtime.read();
      let dirty = !!session?.dirty;
      let savePath = session?.terrainCompatibility?.saveRequiresCopy ? null : session?.path;
      for (const [index, step] of steps.entries()) {
        if (step.id === "save") {
          if (typeof runtime.authorizePath !== "function") {
            throw new CommandFailure("permission_denied", "Choose an explicitly granted local path.", index);
          }
          savePath = step.value ?? savePath;
          if (!savePath) throw new CommandFailure("path_required", "Choose an explicit project path.", index);
        }
        // A pathless save still writes the current file. Catalog entries and
        // automatic render destinations have no reviewed local path here.
        const path = step.id === "save" ? savePath :
          ["open", "render"].includes(step.id) ? step.value :
          step.effect === "file" ? step.value.path : undefined;
        if (step.id === "dataset" || (step.id === "render" && !path) ||
            (path && runtime.authorizePath?.(step.id, path) !== true)) {
          throw new CommandFailure("permission_denied", "Choose an explicitly granted local path.", index);
        }
        if (step.id === "open") savePath = step.value;
        if (["new", "close"].includes(step.id)) savePath = null;
        if (dirty && ["new", "open", "close"].includes(step.id))
          throw new CommandFailure("confirmation_required", "Resolve unsaved changes in Studio first.", index);
        if (["save", "open", "close"].includes(step.id)) dirty = false;
        if (step.effect === "edit" || step.effect === "object" || step.effect === "file" ||
          ["new", "undo", "redo", "solar", "map-look", "camera-capture"].includes(step.id)) dirty = true;
      }
      executing++;
      try {
        return await runtime.execute({ text, atomic });
      } finally {
        executing--;
      }
    },
    async list(kind, { cursor, limit = 20 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw new CommandFailure("invalid", "Request between 1 and 32 entries.");
      const state = await runtime.read();
      const entries = [...collection(state, kind)].sort((a, b) => a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
      if (entries.some((entry, index) => entry.id == null || (index && entry.id === entries[index - 1].id))) {
        throw new CommandFailure("invalid", "Collection entries require unique IDs.");
      }
      const fingerprint = createHash("sha256").update(JSON.stringify([
        state.session?.sessionId, state.session?.revision, state.session?.projectSequence, state.session?.snapshotSequence, entries,
      ])).digest("base64url");
      const offset = decodeCursor(cursor, kind, fingerprint);
      if (cursor && offset >= entries.length) throw new CommandFailure("invalid", "Invalid page offset.");
      const page = { version: VERSION, kind, total: entries.length, items: [], next: null, truncated: false };
      for (const entry of entries.slice(offset, offset + limit)) {
        const label = entry.name ?? entry.label ?? "";
        const type = entry.kind?.type ?? entry.type ?? entry.status ?? null;
        const item = { id: entry.id, name: short(label, 64), kind: short(type) };
        page.items.push(item);
        const end = offset + page.items.length;
        page.next = end < entries.length ? cursorFor(kind, fingerprint, end) : null;
        if (byteSize(page) > MAX_BYTES - 64) {
          page.items.pop();
          break;
        }
        if (item.name !== label || item.kind !== type) page.truncated = true;
      }
      const end = offset + page.items.length;
      if (end < entries.length && end === offset) throw new CommandFailure("invalid", "A result exceeds the page byte limit.");
      page.next = end < entries.length ? cursorFor(kind, fingerprint, end) : null;
      page.truncated ||= !!page.next;
      return page;
    },
  };
}
