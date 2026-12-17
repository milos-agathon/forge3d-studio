import { isDeepStrictEqual } from "node:util";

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
