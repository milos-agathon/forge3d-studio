import { laneWorker, type LaneRequest } from "./compatibilityLanes.ts";

const receive = laneWorker();
addEventListener("message", (event: MessageEvent<LaneRequest>) => receive(event.data));
// The pool only counts threads that have loaded their code.
postMessage("ready");
