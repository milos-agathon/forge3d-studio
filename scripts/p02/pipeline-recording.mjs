export function record() {
  // Refuse the current record, so that only the runtime's own requests remain.
  const fetch = window.fetch;
  window.fetch = function (resource, init) {
    return /webgpuPipelines/.test(String(resource?.url ?? resource))
      ? Promise.resolve(new Response("", { status: 404 })) : fetch.call(this, resource, init);
  };
  // Pick jobs are prepared before the first click. Any new job on click is a regression.
  const found = window.__pipelines = { devices: [], modules: [], groups: [], layouts: [], render: [], compute: [], picks: [], late: [], asyncRender: [], phase: "open" };
  const ids = new WeakMap(), seen = new Map();
  const plain = value => {
    if (value === null || typeof value !== "object") return value;
    if (ids.has(value)) return { $ref: ids.get(value) };
    if (typeof value[Symbol.iterator] === "function") return Array.from(value, plain);
    const copy = {};
    for (const key in value) if (value[key] !== undefined) copy[key] = plain(value[key]);
    return copy;
  };
  for (const [name, kind] of Object.entries({ createShaderModule: "modules", createBindGroupLayout: "groups",
    createPipelineLayout: "layouts", createRenderPipeline: "render", createRenderPipelineAsync: "render",
    createComputePipeline: "compute" })) {
    const original = GPUDevice.prototype[name];
    GPUDevice.prototype[name] = function (descriptor) {
      const result = original.call(this, descriptor), entry = plain(descriptor);
      const key = kind + JSON.stringify({ ...entry, label: undefined });
      if (!seen.has(key)) {
        const id = `${kind}:${found[kind].push(entry) - 1}`;
        seen.set(key, id);
        if (kind === "render" && /^pick-(objects|terrain|resolve)$/.test(entry.label)) found.picks.push(id);
        if (found.phase === "pick" && (kind === "render" || kind === "compute")) found.late.push(id);
      }
      const id = seen.get(key);
      // A synchronous call can have recorded this descriptor first.
      if (name === "createRenderPipelineAsync" && !found.asyncRender.includes(id)) found.asyncRender.push(id);
      ids.set(result, id);
      return result;
    };
  }
  const request = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function (descriptor) {
    found.devices.push(plain(descriptor ?? {}));
    return request.call(this, descriptor);
  };
}

export function checkFullCapture(found) {
  if (found.late?.length) throw Error("Unexpected first-use pipeline on click " + found.late);
  if (!found.picks.length) throw Error("No pick pipelines were recorded");
  for (const id of found.asyncRender) {
    const entry = found.render[Number(id.split(":")[1])];
    if (found.picks.includes(id) || entry.label === "scatter-pipeline") continue;
    const source = entry.vertex?.module?.$ref;
    if (entry.label === "wgpu::util::TextureBlitter::pipeline" &&
        entry.fragment?.targets?.[0]?.format === "rgba16float" &&
        source && entry.fragment.module?.$ref === source &&
        found.modules.some((shader, i) => source === `modules:${i}` && shader.label === "blit.wgsl")) continue;
    throw Error(`Async pipeline ${id} (${entry.label}) outside pick or object lanes`);
  }
}
