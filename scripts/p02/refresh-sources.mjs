import { isDeepStrictEqual } from "node:util";
import { checkFullCapture } from "./pipeline-recording.mjs";

export function refreshCapture(previous, found) {
  checkFullCapture(found);
  const updated = refreshSources(previous, found);
  refreshTerrainResolve(previous, found);
  checkDescriptors(previous, found);
  const picks = record => record.picks.map(id => {
    const [, kind, index] = /^(render|compute):(\d+)$/.exec(id) ?? [];
    const entry = record[kind]?.[index];
    if (!entry) throw Error("Invalid pick reference " + id);
    return resolveDescriptor(record, entry);
  });
  const remaining = picks(found);
  for (const descriptor of picks(previous)) {
    const i = remaining.findIndex(p => isDeepStrictEqual(p, descriptor));
    if (i < 0) throw Error("Missing pick lane assignment " + descriptor.label);
    remaining.splice(i, 1);
  }
  if (remaining.length) throw Error("Unexpected pick lane assignment");
  return updated;
}

// Each run numbers resources in creation order. Expand references within its
// own record, including the bind groups nested in a pipeline layout.
function resolveDescriptor(record, value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => resolveDescriptor(record, item));
  if ("$ref" in value) {
    const [, kind, index] = /^(modules|layouts|groups):(\d+)$/.exec(value.$ref) ?? [];
    const entry = record[kind]?.[index];
    if (!entry) throw Error(`Invalid descriptor reference ${value.$ref}`);
    return resolveDescriptor(record, entry);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveDescriptor(record, item)]));
}

export function checkDescriptors(previous, found) {
  const differences = [];
  for (const kind of ["render", "compute"]) {
    const remaining = found[kind].map((entry, index) => ({ index, descriptor: resolveDescriptor(found, entry) }));
    for (const [index, entry] of previous[kind].entries()) {
      const descriptor = resolveDescriptor(previous, entry);
      const slot = remaining.findIndex(item => isDeepStrictEqual(item.descriptor, descriptor));
      if (slot < 0) differences.push(`Missing ${kind}:${index} (${entry.label})`);
      else remaining.splice(slot, 1);
    }
    for (const { index, descriptor } of remaining) {
      differences.push(`Unexpected ${kind}:${index} (${descriptor.label})`);
    }
  }
  if (differences.length) throw Error(differences.join("\n"));
}

// Match the whole multiset before changing any recorded source or digest.
export function refreshSources(previous, found) {
  const remaining = [...found.modules];
  if (remaining.length !== previous.modules.length) {
    throw Error(`Expected ${previous.modules.length} modules, captured ${remaining.length}`);
  }
  const normalize = code => code.replace(/\r\n/g, "\n");
  const matches = previous.modules.map((module, index) => {
    const source = normalize(module.code);
    const slot = remaining.findIndex(entry => normalize(entry.code) === source);
    if (slot < 0) throw Error(`Unmatched shader module ${index} (${module.label})`);
    return remaining.splice(slot, 1)[0];
  });
  const updated = [];
  for (const [index, module] of previous.modules.entries()) {
    if (matches[index].code !== module.code) {
      module.code = matches[index].code;
      updated.push([index, module.label]);
    }
  }
  return updated;
}

// After the inventory check, import only the preview resolve and its layout.
// Capture order differs from the reviewed record, so remap every dependency.
export function refreshTerrainResolve(previous, found) {
  function unique(list, label) {
    const matches = list.filter(entry => entry.label === label);
    if (matches.length !== 1) throw Error(`Expected one ${label}, found ${matches.length}`);
    return matches[0];
  }
  function bind(kind, entry) {
    const entries = previous[kind];
    const index = entries.findIndex(item => item.label === entry.label);
    if (index < 0) return { $ref: `${kind}:${entries.push(entry) - 1}` };
    if (!isDeepStrictEqual(entries[index], entry)) throw Error(`Changed ${entry.label}`);
    return { $ref: `${kind}:${index}` };
  }
  const prefix = "wgpu::util::TextureBlitter::";
  const shader = unique(found.modules, "blit.wgsl");
  const pipeline = unique(found.render.filter(p => p.fragment?.targets[0]?.format === "rgba16float"), prefix + "pipeline");
  const layout = unique(found.layouts, prefix + "pipeline_layout");
  const group = unique(found.groups, prefix + "bind_group_layout");
  const source = `modules:${found.modules.indexOf(shader)}`;
  if (pipeline.vertex.module.$ref !== source || pipeline.fragment.module.$ref !== source ||
      pipeline.layout.$ref !== `layouts:${found.layouts.indexOf(layout)}` ||
      layout.bindGroupLayouts.length !== 1 || layout.bindGroupLayouts[0].$ref !== `groups:${found.groups.indexOf(group)}` ||
      found.picks.includes(`render:${found.render.indexOf(pipeline)}`)) {
    throw Error("Unexpected preview resolve dependencies or lane");
  }
  const recorded = unique(previous.modules, "blit.wgsl");
  if (recorded.code !== shader.code) throw Error("Unmatched preview resolve shader");
  const module = { $ref: `modules:${previous.modules.indexOf(recorded)}` };
  const targetLayout = bind("layouts", { ...layout, bindGroupLayouts: [bind("groups", group)] });
  bind("render", { ...pipeline, layout: targetLayout,
    vertex: { ...pipeline.vertex, module }, fragment: { ...pipeline.fragment, module } });
}
