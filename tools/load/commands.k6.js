// Load test of the reserve-once service with its SIMULATED battery, both on this machine.
// No chain, no outside server, no money. See tools/load/README.md for the commands.
//
// Each virtual caller sends a new command, then sends the same command again, as an agent that
// got no answer would do. The second answer must name the same command and the same device record.

import http from "k6/http";
import { check } from "k6";

const BASE = __ENV.BASE_URL || "http://127.0.0.1:8200";
// Ids are unique for each run, so a second run does not only replay the first one.
const RUN = Date.now().toString(36);

export const options = {
  vus: Number(__ENV.VUS || 20),
  duration: __ENV.DURATION || "60s",
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
  thresholds: {
    // These fail the run on a wrong answer, not on speed.
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.999"],
  },
};

export default function () {
  const body = JSON.stringify({
    commandId: `load-${RUN}-${__VU}-${__ITER}`,
    batteryId: "sim-battery-1",
    action: "CHARGE",
    powerKw: 1.5,
  });
  const params = { headers: { "content-type": "application/json" } };
  if (__ENV.RK_API_TOKEN) params.headers.authorization = `Bearer ${__ENV.RK_API_TOKEN}`;

  const first = http.post(`${BASE}/api/commands`, body, params);
  check(first, { "first send is SUCCEEDED": (r) => r.status === 200 && r.json("state") === "SUCCEEDED" });

  const again = http.post(`${BASE}/api/commands`, body, params);
  check(again, {
    "retry gives the same device record": (r) => r.status === 200 && r.json("deviceRef") === first.json("deviceRef"),
  });
}
