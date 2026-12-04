import { RECIPES } from "./recipes.ts";
import type { AssetKind, Command, Project, ViewportMode } from "../bridge/types";
import type { DatasetKind } from "./datasets";
import type { PerformanceTier } from "./performanceProfile";

export type CameraMove = { kind: "snap"; direction: "iso" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw" | "north" | "top" | "x" | "y" | "z" }
  | { kind: "orbit"; bearing: number; tilt: number; distance?: number }
  | { kind: "zoom"; factor: number } | { kind: "fit" };

const starters = ["empty", "bryce", "swiss", "swiss-landcover", "luxembourg-rail", "fuji-labels"];
export const tabs = ["render", "scene", "light", "atmosphere", "map", "object", "animation"] as const;
const recipeId = (id: string) => id.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
export type FailureCode = "invalid" | "ambiguous" | "unavailable" | "busy" | "stale" | "io"
  | "path_required" | "permission_denied" | "confirmation_required" | "rejected" | "timeout" | "cancelled";

export class CommandFailure extends Error {
  readonly code: FailureCode;
  readonly index?: number;
  constructor(code: FailureCode, message: string, index?: number) {
    super(message);
    this.code = code;
    this.index = index;
  }
}

function atStep<T>(index: number, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw new CommandFailure(error instanceof CommandFailure ? error.code : "invalid",
      error instanceof Error ? error.message : String(error), index);
  }
}

function check(ok: unknown, message: string, code: FailureCode = "invalid"): asserts ok {
  if (!ok) throw new CommandFailure(code, message);
}
function numeric(name: string, min: number, max: number, unit: string, type: "integer" | "number" = "number") {
  return { name, min, max, unit, type };
}
const numbers = {
  azimuth: numeric("azimuth", 0, 360, "°"),
  elevation: numeric("elevation", -90, 90, "°"),
  intensity: numeric("intensity", 0, 1e6, "×"),
  latitude: numeric("latitude", -90, 90, "°"),
  longitude: numeric("longitude", -180, 180, "°"),
  exposure: numeric("exposure", .05, 8, "×"),
  scale: numeric("zscale", .1, 50, "×"),
  width: numeric("width", 64, 4096, "px", "integer"),
  height: numeric("height", 64, 4096, "px", "integer"),
  zoom: numeric("zoom", .01, 100, "×"),
  bearing: numeric("bearing", -Number.MAX_VALUE, Number.MAX_VALUE, "°"),
  tilt: numeric("tilt", -89.99, 89.99, "°"),
  distance: numeric("distance", .01, 1e7, "scene units"),
  tab: numeric("tab number", 1, tabs.length, "index", "integer"),
};
function range(value: string, { min, max, type }: ReturnType<typeof numeric>) {
  const n = Number(value);
  check(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value) && n >= min && n <= max,
    "Expected a number from "+min+" to "+max);
  if (type === "integer") check(Number.isInteger(n), "Use whole pixels");
  return n;
}
function choice<T extends string>(value: string, values: readonly T[]): T {
  check(values.includes(value as T), "Choose "+values.join(", "));
  return value as T;
}
function path(value: string, suffix: string | readonly string[]) {
  const extensions = typeof suffix === "string" ? [suffix] : suffix;
  const drive = /^[a-z]:[\\/]/i.exec(value);
  const windowsDevice = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])(?:\s*\.|$)/i;
  const tail = value.slice(drive?.[0].length ?? 0);
  const parts = tail.split(/[\\/]/);
  check(/^(?:[a-z]:[\\/]|\/)/i.test(value) && extensions.some(ext => value.length > ext.length && value.toLowerCase().endsWith(ext)) &&
    !/[\x00-\x1f\x7f"<>|?*]/.test(value) && !/^[\\/]{2}/.test(value) && !tail.includes(":") &&
    !parts.includes("..") && !(drive && parts.some(part => /[ .]$/.test(part) || windowsDevice.test(part))),
    "Use an absolute local " + extensions.join(" or ") + " file path");
  return value;
}
function enabled([value]: string[]) {
  return choice(value, ["on","off"]) === "on";
}

function camera(args: string[]): CameraMove {
  const [op, a, b, c] = args;
  if (op === "fit" && args.length === 1) return { kind: "fit" };
  if (op === "snap" && args.length === 2) return { kind: "snap", direction: choice(a, directions) };
  if (op === "zoom" && args.length === 2) return { kind: "zoom", factor: range(a, numbers.zoom) };
  if (op === "orbit" && (args.length === 3 || args.length === 4)) return {
    kind: "orbit", bearing: ((range(a, numbers.bearing) % 360) + 360) % 360, tilt: range(b, numbers.tilt), distance: c === undefined ? undefined : range(c, numbers.distance),
  };
  throw new Error("Use cam fit, snap, zoom or orbit with the listed arguments");
}

const importFormats = {
  dem: [".tif", ".tiff"],
  gltf: [".gltf", ".glb"],
  hdri: [".hdr"],
  material: [".png", ".jpg", ".jpeg"],
} as const;
export type ImportKind = keyof typeof importFormats;
export function validateImportPath(value: string, kind: ImportKind): string {
  return path(value, importFormats[kind]);
}
const importKinds = Object.keys(importFormats) as ImportKind[];
const assetExtensions: Record<AssetKind, readonly string[]> = {
  dem: importFormats.dem,
  gltf: [".gltf"],
  glb: [".glb"],
  hdr: importFormats.hdri,
  orthophoto: [...importFormats.material, ...importFormats.dem],
  vector: [".gpkg", ".geojson", ".json"],
};

const MAX_LABEL_BYTES = 256;
function name(value: string) {
  check(value.trim() && new TextEncoder().encode(value).length <= MAX_LABEL_BYTES, "Enter a name or stable ID of at most 256 bytes");
  return value;
}

export function resolveNamedTarget<T extends { id: string; name: string }>(
  candidates: readonly T[], target: string, label: string,
): T {
  const identifier = candidates.find(item => item.id === target);
  if (identifier) return identifier;
  const normal = (value: string) => value.normalize("NFC").toLowerCase();
  const matches = candidates.filter(item => normal(item.name) === normal(target));
  check(matches.length, label + " no longer exists. Check its ID or name.", "unavailable");
  check(matches.length === 1, "Ambiguous " + label.toLowerCase() + ". Use its ID.", "ambiguous");
  return matches[0];
}

export function resolveSelectedTarget<T extends { id: string; name: string }>(
  candidates: readonly T[], selection: readonly string[], label: string, target?: string,
): T {
  if (target !== undefined) return resolveNamedTarget(candidates, target, label);
  const selected = candidates.filter(item => selection.includes(item.id));
  if (selected.length === 1) return selected[0];
  if (candidates.length === 1) return candidates[0];
  check(candidates.length, "No eligible " + label.toLowerCase(), "unavailable");
  throw new CommandFailure("ambiguous", "Ambiguous target. Select one " + label.toLowerCase() + " or use its ID.");
}

export function validateAssetPath(value: string, kind: AssetKind): string {
  return path(value, assetExtensions[kind]);
}

export function materialTarget(project?: Project) {
  if (project?.selection.length !== 1) return;
  return project.scene.objects.find(item =>
    item.id === project.selection[0] && item.kind.type === "mesh" && !item.locked);
}

export type LayerCommand =
  | { operation: "add"; kind: "imagery" | "vector" | "polygon" | "buildings"; path: string }
  | { operation: "add"; kind: "ramp"; colormap: "viridis" | "magma" | "vik" }
  | { operation: "add"; kind: "graticule" }
  | { operation: "add"; kind: "plate"; title: string }
  | { operation: "visibility"; target: string; visible: boolean }
  | { operation: "remove"; target: string };

function layerCommand([operation, kind, value]: string[]): LayerCommand {
  if (operation === "remove" && value === undefined) return { operation, target: name(kind) };
  if (operation === "visibility" && value !== undefined) {
    return { operation, target: name(kind), visible: enabled([value]) };
  }
  if (operation === "add") {
    if (kind === "graticule" && value === undefined) return { operation, kind };
    if (value !== undefined) {
      if (kind === "ramp") return { operation, kind, colormap: choice(value, ["viridis", "magma", "vik"]) };
      if (kind === "plate") return { operation, kind, title: name(value) };
      if (kind === "imagery") return { operation, kind, path: validateAssetPath(value, "orthophoto") };
      if (kind === "vector" || kind === "polygon" || kind === "buildings") return { operation, kind, path: validateAssetPath(value, "vector") };
    }
  }
  throw new CommandFailure("invalid", "Use layer add, visibility or remove with the listed arguments.");
}

function solarTime(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.exec(value);
  check(match, "Use an ISO date and time with Z or an explicit timezone offset.");
  const day = new Date(match[1] + "T00:00:00Z");
  const timestamp = new Date(value);
  check(Number.isFinite(day.valueOf()) && day.toISOString().startsWith(match[1] + "T") &&
    Number.isFinite(timestamp.valueOf()), "Use a real calendar date and time.");
  return timestamp.toISOString();
}

type Argument = ReturnType<typeof numeric> | {
  name: string; type: "choice" | "path" | "target" | "date" | "uuid" | "text"; values?: readonly string[]; maxBytes?: number;
};
const option = (name: string, ...values: string[]): Argument => ({ name, type: "choice", values });
const filename = (name: string, ...values: string[]): Argument => ({ name, type: "path", values });
const target = (name: string): Argument => ({ name, type: "target", maxBytes: MAX_LABEL_BYTES });
const toggle = option("enabled", "on", "off");
const projectPath = filename("project", ".studio3d");
const directions = ["iso","top","north","n","ne","e","se","s","sw","w","nw","x","y","z"] as const;
function contract(result: string, args: Argument[] = [], aliases: string[] = []) {
  return { result, args, aliases };
}
const contracts = {
  new: contract("session", [option("starter", ...starters)]),
  open: contract("session", [projectPath]),
  save: contract("saved path", [projectPath]),
  close: contract("closed session"),
  import: contract("asset", [option("format", ...importKinds), filename("source", ...Object.values(importFormats).flat())]),
  relink: contract("asset", [target("asset"), filename("source", ...Object.values(assetExtensions).flat())]),
  dataset: contract("asset", [option("kind", "dem", "overlay", "vector", "buildings"), target("cached dataset")]),
  layer: contract("layer", [option("operation", "add", "remove", "visibility"), target("kind or layer"),
    { name: "source, ramp, title or visibility", type: "text" }]),
  select: contract("selection", [option("kind", "object", "layer"), target("item")]),
  delete: contract("revision", [target("object")]),
  duplicate: contract("new object", [target("object"), {name: "name", type: "text", maxBytes: 256}]),
  solar: contract("sun angles", [numbers.latitude, numbers.longitude, {name:"time with offset", type:"date"}, target("light")]),
  "map-look": contract("terrain look", [target("terrain")]),
  "camera-view": contract("camera owner", [option("view", "saved", "free")]),
  "camera-capture": contract("camera revision"),
  cancel: contract("cancellation", [{ name:"job", type:"uuid" }]),
  preset: contract("revision", [option("recipe", ...RECIPES.map(r => recipeId(r.id)))], RECIPES.map(r => r.id)),
  sun: contract("revision", [numbers.azimuth, numbers.elevation, numbers.intensity]),
  zscale: contract("revision", [numbers.scale]),
  mode: contract("revision", [option("mode", "solid", "material", "rendered")]),
  exposure: contract("revision", [numbers.exposure]),
  size: contract("revision", [numbers.width, numbers.height]),
  shadows: contract("revision", [toggle]),
  fog: contract("revision", [toggle]),
  water: contract("revision", [toggle]),
  clouds: contract("revision", [toggle]),
  cam: contract("free view", [option("operation", "snap", "fit", "zoom", "orbit"), option("snap", ...directions),
    numbers.bearing, numbers.tilt, numbers.distance, numbers.zoom], ["north"]),
  tab: contract("active panel", [option("panel", ...tabs), numbers.tab], tabs.map((_, i) => String(i + 1))),
  perf: contract("preview budget", [option("tier", "auto", "eco", "high")]),
  undo: contract("revision"),
  redo: contract("revision"),
  render: contract("job ID and output", [filename("output", ".png")]),
  hibernate: contract("renderer status"),
};

function entry<K extends keyof typeof contracts, E extends "edit" | "project" | "history" | "ui" | "output" | "file" | "object", T>(
  id: K, effect: E, syntax: string, min: number, max: number, parse: (a: string[]) => T,
) {
  const definition = contracts[id];
  const ranges = definition.args.filter((argument): argument is ReturnType<typeof numeric> => "unit" in argument);
  const help = [syntax, ...ranges.map(arg =>
    arg.name + " " + (arg.max === Number.MAX_VALUE ? "wraps at 360" : arg.min + "–" + arg.max) + arg.unit,
  )].join(" · ");
  const requiresProject = !["new", "open", "perf", "hibernate"].includes(id);
  return { ...definition, id, effect, syntax, help, ranges, requiresProject, capability: id, minArgs: min, maxArgs: max, parse(args: string[]) {
    check(args.length >= min && args.length <= max, "Use "+syntax);
    return { id, effect, value: parse(args) };
  }};
}
export const registry = [
  entry("new","project","new "+starters.join(" | "),1,1,([id]) => choice(id, starters)),
  entry("open","project",'open "C:/Maps/scene.studio3d"',1,1,([p]) => path(p,".studio3d")),
  entry("save","project",'save ["C:/Maps/scene.studio3d"]',0,1,([p]) => p === undefined ? p : path(p,".studio3d")),
  entry("close","project","close",0,0,() => undefined),
  entry("import", "file", 'import dem | gltf | hdri | material "C:/Maps/asset.ext"', 2, 2, ([format, source]) => {
    const kind = choice(format, importKinds);
    return { kind, path: validateImportPath(source, kind) };
  }),
  entry("relink", "file", 'relink "asset name or ID" "C:/Maps/asset.ext"', 2, 2, ([target, source]) =>
    ({ target: name(target), path: path(source, Object.values(assetExtensions).flat()) })),
  entry("dataset", "file", "dataset dem | overlay | vector | buildings name", 2, 2, ([kind, source]) =>
    ({ kind: choice<DatasetKind>(kind, ["dem", "overlay", "vector", "buildings"]), name: name(source) })),
  entry("layer", "file", "layer add imagery/vector/polygon/buildings path | ramp viridis/magma/vik | graticule | plate title, visibility target on/off, remove target", 2, 3, layerCommand),
  entry("select", "ui", "select object | layer target", 2, 2, ([kind, target]) =>
    ({ kind: choice(kind, ["object", "layer"] as const), target: name(target) })),
  entry("delete", "object", "delete object-name-or-ID", 1, 1, ([target]) => ({ target: name(target), name: undefined })),
  entry("duplicate", "object", "duplicate object-name-or-ID [name]", 1, 2, ([target, newName]) =>
    ({ target: name(target), name: newName === undefined ? undefined : name(newName) })),
  entry("solar", "ui", "solar latitude° longitude° date-time-with-timezone [light-name-or-ID]", 3, 4,
    ([latitude, longitude, datetime, target]) => ({
      latitude: range(latitude, numbers.latitude), longitude: range(longitude, numbers.longitude),
      datetimeUtc: solarTime(datetime), target: target === undefined ? undefined : name(target),
    })),
  entry("map-look", "ui", "map-look [terrain-name-or-ID]", 0, 1, ([target]) => target === undefined ? undefined : name(target)),
  entry("camera-view", "ui", "camera-view saved | free", 1, 1, ([mode]) => choice(mode, ["saved", "free"]) === "saved"),
  entry("camera-capture", "ui", "camera-capture", 0, 0, () => undefined),
  entry("cancel", "output", "cancel job-UUID", 1, 1, ([job]) => {
    check(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(job), "Enter the render job's ID.");
    return job.toLowerCase();
  }),
  entry("preset","edit","preset "+RECIPES.map(r=>recipeId(r.id)).join(" | "),1,1,([id]) => {
    const recipe = RECIPES.find(r => recipeId(r.id) === id || r.id === id);
    check(recipe, "Unknown lighting preset");
    return recipe;
  }),
  entry("sun","edit","sun azimuth° elevation° [intensity]",2,3,([az,el,i]) =>
    ({ azimuthDeg: range(az,numbers.azimuth), elevationDeg: range(el,numbers.elevation), intensity: i === undefined ? undefined : range(i,numbers.intensity) })),
  entry("zscale","edit","zscale factor",1,1,([v]) => range(v,numbers.scale)),
  entry("mode","edit","mode solid | material | rendered",1,1,([v]) => choice<ViewportMode>(v,["solid","material","rendered"])),
  entry("exposure","edit","exposure value",1,1,([v])=>range(v,numbers.exposure)),
  entry("size","edit","size width height",2,2,([w,h])=>({width:range(w,numbers.width),height:range(h,numbers.height)})),
  entry("shadows","edit","shadows on | off",1,1,enabled),
  entry("fog","edit","fog on | off",1,1,enabled),
  entry("water","edit","water on | off",1,1,enabled),
  entry("clouds","edit","clouds on | off",1,1,enabled),
  entry("cam","ui","cam snap iso | top | n/ne/e/se/s/sw/w/nw | x | y | z, orbit bearing° tilt° [distance], zoom factor, fit",1,4,camera),
  entry("tab","ui","tab 1–"+numbers.tab.max+" | "+tabs.join(" | "),1,1,([v]) => /^\d$/.test(v) ? tabs[range(v,numbers.tab)-1] : choice(v,tabs)),
  entry("perf","ui","perf auto | eco | high",1,1,([v]) => choice<PerformanceTier>(v,["auto","eco","high"])),
  entry("undo","history","undo",0,0,() => undefined),
  entry("redo","history","redo",0,0,() => undefined),
  entry("render","output",'render ["C:/Maps/view.png"]',0,1,([p]) => p === undefined ? p : path(p,".png")),
  entry("hibernate","ui","hibernate",0,0,() => undefined),
];
export type Step = ReturnType<typeof registry[number]["parse"]>;
export type Edit = Extract<Step,{ effect:"edit" }>;

// Keep the focus description meaningful when the input still contains the
// command. Never echo paths or user-entered names in the announcement.
const completed: Record<Step["id"],string> = {
  new:"Project created", open:"Project opened", save:"Project saved", close:"Project closed",
  import:"Asset imported", relink:"Asset relinked", dataset:"Dataset added", layer:"Layers updated",
  select:"Selection updated", delete:"Object deleted", duplicate:"Object duplicated",
  solar:"Sun position updated", "map-look":"Map look applied", "camera-view":"Camera view changed",
  "camera-capture":"Camera captured", cancel:"Cancellation requested", preset:"Lighting preset applied",
  sun:"Sun updated", zscale:"Relief scale updated", mode:"Viewport mode changed", exposure:"Exposure updated",
  size:"Render size updated", shadows:"Shadows updated", fog:"Fog updated", water:"Water updated",
  clouds:"Clouds updated", cam:"Camera updated", tab:"Inspector tab changed", perf:"Performance profile updated",
  undo:"Edit undone", redo:"Edit redone", render:"Render queued", hibernate:"Renderer hibernated",
};

export function completedMessage(steps: readonly Pick<Step,"id">[], queued: boolean) {
  if (steps.length === 1) return completed[steps[0].id];
  return steps.length+" steps completed"+(queued ? " · Render queued" : "");
}

export function commandSuggestions(term: string) {
  const search = term.trim().toLowerCase();
  return registry.filter(r => [r.help, ...r.aliases, ...r.args.flatMap(arg => "values" in arg ? arg.values ?? [] : [])]
    .some(value => value.toLowerCase().includes(search)));
}

// Completion also consumes unfinished input. Only execution requires closed quotes.
function scan(input: string, emit?: (args: string[]) => void, allowIncomplete = false) {
  let start = 0, quote = "", word = "", active = false;
  const args: string[] = [];
  function push() {
    if (active) args.push(word);
    active = false;
    word = "";
  }
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c !== quote) word += c;
      else if (input[i+1] === quote) { word += c; i++; }
      else quote = "";
    } else if (c === '"' || c === "'") { active = true; quote = c; }
    else if (c === ";") {
      push();
      emit?.(args);
      args.length = 0;
      start = i + 1;
    } else if (/\s/.test(c)) push();
    else { word += c; active = true; }
  }
  if (emit) {
    check(allowIncomplete || !quote, "Unterminated quote");
    push();
    emit(args);
  }
  return start;
}

export function completionStart(input: string) {
  return scan(input);
}

export function commandMatches(input: string, allowed?: ReadonlySet<Step["id"]>) {
  const term = input.slice(completionStart(input)).trim().toLowerCase().split(/\s/)[0];
  return commandSuggestions(term).filter(r => !allowed || allowed.has(r.capability));
}

// Keep a bounded, argument-free inventory even when preflight rejects a step.
export function pipelineIds(input: string) {
  const ids: string[] = [];
  scan(input.slice(0, 8193), ([id]) => {
    if (ids.length < 33) ids.push(registry.find(r => r.id === id)?.id ?? "unknown");
  }, true);
  return ids;
}

export { assertBarrierState, confirmationReceipt, rejectReceipt, startReceipt } from "./commandReceipt.ts";
export type { Receipt } from "./commandReceipt.ts";

export function parsePipeline(input: string, atomic = false, allowed?: ReadonlySet<Step["id"]>) {
  const started = performance.getEntriesByName("forge3d:trace:commands","mark").length ? performance.now() : undefined;
  check(new TextEncoder().encode(input).length <= 8192 && !input.includes("\0"), "Invalid input or more than 8 KiB");
  const steps: Step[] = [];
  try {
    scan(input, args => {
      check(steps.length < 32, "At most 32 steps");
      const item = registry.find(r => r.id === args[0]);
      check(item, "Unknown or empty command at step " + (steps.length+1));
      check(!allowed || allowed.has(item.capability), "This caller cannot run " + item.id, "permission_denied");
      check(!atomic || item.effect === "edit", "Atomic execution requires project edits only");
      steps.push(item.parse(args.slice(1)));
    });
  } catch (error) {
    throw new CommandFailure(error instanceof CommandFailure ? error.code : "invalid",
      error instanceof Error ? error.message : String(error), steps.length);
  } finally {
    if (started !== undefined) {
      const end = performance.now(), name = "forge3d:command:parse";
      if (performance.getEntriesByName(name,"measure").length >= 1024) performance.clearMeasures(name);
      performance.measure(name, {start:started,end});
    }
  }
  return steps;
}

export function expandEditGroup(source: Project, edits: Edit[]) {
  check(edits.length, "No edits");
  const project = structuredClone(source);
  const commands: Command[] = [];
  const stepIndices: number[] = [];
  function target(type: "light" | "terrain") {
    const all = project.scene.objects.filter(o => !o.locked && (type === "light"
      ? o.kind.type === "light" && o.kind.kind === "directional" : o.kind.type === "terrain"));
    return resolveSelectedTarget(all, project.selection, type);
  }
  function add(command: Command) {
    commands.push(command);
    switch (command.type) {
      case "setRenderSettings": project.render = command.render; break;
      case "setViewport": project.viewport = command.viewport; break;
      case "setLight":
      case "setTerrainZScale": {
        const o = project.scene.objects.find(o=>o.id === command.id)!;
        if (command.type === "setLight") Object.assign(o.kind, command.light);
        else Object.assign(o.kind, { zScale: command.zScale });
        break;
      }
      case "setSunAngles": break;
      default: throw new Error("Unsupported recipe edit");
    }
  }
  function append(step: Edit) {
    switch (step.id) {
      case "preset": {
        // Resolve only the targets this recipe actually uses, then let the
        // catalog operate on that subset without changing scene order.
        const changes = step.value.build(project, null);
        const objects = [];
        if (changes.some(c=>c.type === "setSunAngles" || c.type === "setLight")) objects.push(target("light"));
        if (changes.some(c=>c.type === "setTerrainZScale")) objects.push(target("terrain"));
        step.value.build({...project,scene:{...project.scene,objects}},null).forEach(add);
        break;
      }
      case "size": add({type:"setRenderSettings",render:{...project.render,...step.value}}); break;
      case "exposure": add({type:"setRenderSettings",render:{...project.render,exposure:step.value}}); break;
      case "shadows": add({type:"setRenderSettings",render:{...project.render,shadows:step.value}}); break;
      case "clouds":
      case "fog":
      case "water":
        add({type:"setRenderSettings",render:{...project.render,[step.id]:{...project.render[step.id],enabled:step.value}}});
        break;
      case "mode": add({type:"setViewport",viewport:{...project.viewport,mode:step.value}}); break;
      case "zscale": add({type:"setTerrainZScale",id:target("terrain").id,zScale:step.value}); break;
      case "sun": {
        const {id,kind} = target("light");
        const {azimuthDeg,elevationDeg,intensity} = step.value;
        if (kind.type === "light" && intensity !== undefined) add({type:"setLight",id,light:{...kind,intensity}});
        add({type:"setSunAngles",id,azimuthDeg,elevationDeg});
      }
    }
  }
  edits.forEach((step, index) => atStep(index, () => {
    const first = commands.length;
    append(step);
    for (let child = first; child < commands.length; child++) stepIndices.push(index);
  }));
  return { command: { type: "batch" as const, commands }, stepIndices };
}

export function buildGroup(source: Project, edits: Edit[]): Command {
  return expandEditGroup(source, edits).command;
}
