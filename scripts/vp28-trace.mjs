// Serialized into the WebView before Studio loads.
export function gpuTrace() {
  const trace = { submits: 0, resizes: [], creates: [], attempts: [], healthChecks: 0 };
  const queues = new WeakSet();
  const submit = GPUQueue.prototype.submit;
  GPUQueue.prototype.submit = function (...args) {
    if (queues.has(this)) trace.submits++;
    return submit.apply(this, args);
  };
  trace.ready = import("/forge3d-web/index.js").then(({ Forge3DRuntime }) => {
    const create = Forge3DRuntime.create;
    Forge3DRuntime.create = async function (canvas, options) {
      if (!canvas.classList?.contains("viewport-canvas--terrain")) return create.call(this, canvas, options);
      const { width, height, devicePixelRatio } = options;
      const size = { width, height, devicePixelRatio };
      const attempt = { id: trace.attempts.length + 1, ...size, outcome: "pending" };
      trace.attempts.push(attempt);
      try {
        trace.beforeCreate?.();
        const runtime = await create.call(this, canvas, options);
        trace.runtime = runtime;
        trace.runtimeId = attempt.id;
        trace.device = canvas.getContext("webgpu").getConfiguration().device;
        trace.queue = trace.device.queue;
        queues.add(trace.queue);
        trace.creates.push(size);
        attempt.outcome = "created";
        return runtime;
      } catch (error) {
        attempt.outcome = "rejected";
        attempt.error = String(error);
        throw error;
      }
    };
    const resize = Forge3DRuntime.prototype.resize;
    Forge3DRuntime.prototype.resize = function (size) {
      if (this === trace.runtime) trace.resizes.push({ ...size });
      return resize.call(this, size);
    };
    const getCapabilities = Forge3DRuntime.prototype.getCapabilities;
    Forge3DRuntime.prototype.getCapabilities = function () {
      if (this === trace.runtime) trace.healthChecks++;
      return getCapabilities.call(this);
    };
    const render = Forge3DRuntime.prototype.render;
    Forge3DRuntime.prototype.render = function () {
      if (this === trace.runtime && trace.beforeRender?.() === false) return false;
      return render.call(this);
    };
    const readRgba = Forge3DRuntime.prototype.readRgba;
    Forge3DRuntime.prototype.readRgba = async function () {
      const barrier = this === trace.runtime && trace.readBarrier;
      const pixels = await readRgba.call(this);
      if (barrier) {
        barrier.started = true;
        await barrier.promise;
      }
      return pixels;
    };
  });
  trace.counts = () => ({ submits: trace.submits, resizes: trace.resizes.length, healthChecks: trace.healthChecks });
  trace.observe = async ticks => {
    const before = trace.counts();
    const start = performance.now();
    for (let i = 0; i < ticks; i++) await new Promise(requestAnimationFrame);
    return { ticks, elapsedMs: performance.now() - start, before, after: trace.counts() };
  };
  return trace;
}

export const delta = (before, after) => Object.fromEntries(Object.keys(before).map(key => [key, after[key] - before[key]]));
export const noWork = { submits: 0, resizes: 0, healthChecks: 0 };
