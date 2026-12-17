/** Only closed, non-content fields may cross the diagnostics boundary. */
type Backend = "webgpu" | "compatibility";
export type HealthEvent =
  | { type: "ready" | "active" | "sleeping" | "deviceLost" }
  | { type: "frame"; backend: Backend; number: number };

const clock = {
  now: () => performance.now(),
  schedule: (fn: () => void) => window.setTimeout(fn, 400),
  cancel: (id: number) => window.clearTimeout(id),
};

/** A navigation starts a deadline in the shell. Only a submitted frame can
 * clear pending work. An on-demand viewport can sleep indefinitely. */
export function viewportHealth(send: (event: HealthEvent) => void, time = clock) {
  let number = 0, sent = 0, last = -Infinity;
  let backend: Backend | undefined;
  let active = false, pending = false;
  let timer: number | undefined;
  const report = () => {
    if (number === sent || !backend) return;
    sent = number;
    last = time.now();
    send({ type: "frame", backend, number });
  };
  const cancel = () => {
    if (timer !== undefined) time.cancel(timer);
    timer = undefined;
  };
  const sleep = () => {
    cancel();
    report();
    active = pending = false;
    send({ type: "sleeping" });
  };
  const quiet = () => {
    timer = undefined;
    if (pending) return;
    if (time.now() - lastFrameAt < 400) {
      timer = time.schedule(quiet);
      return;
    }
    if (active) sleep();
    else report();
  };
  let lastFrameAt = -Infinity;
  return {
    moving() {
      pending = true;
      if (!active) {
        report();
        active = true;
        send({ type: "active" });
      }
    },
    frame(next: Backend) {
      pending = false;
      number++;
      lastFrameAt = time.now();
      const changed = backend !== next;
      backend = next;
      if (changed || lastFrameAt - last >= 1000) report();
      if (timer === undefined) timer = time.schedule(quiet);
    },
    lost() {
      report();
      last = -Infinity;
      send({ type: "deviceLost" });
    },
    dispose: sleep,
  };
}
