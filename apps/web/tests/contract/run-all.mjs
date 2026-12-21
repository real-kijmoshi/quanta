import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { timeoutMs } from "./harness.mjs";

const names = ["api-shape", "relay-transport", "transport-sync", "validate-sync", "config-transport", "library-sync"];
const rows = [];
for (const name of names) {
  // A separate process also bounds imports, cleanup and stuck browser calls.
  const child = spawnSync(process.execPath, [join(import.meta.dirname, name + "-test.mjs")], {
    timeout: timeoutMs + 5000, killSignal: "SIGKILL", encoding: "utf8",
  });
  const lines = child.stdout?.trim().split("\n") ?? [];
  const last = lines.at(-1);
  const status = child.status !== 0 ? "FAIL"
    : last === "PASS " + name ? "PASS" : last?.startsWith("SKIP " + name + " missing ") ? "SKIP" : "FAIL";
  if (status === "FAIL") {
    process.exitCode = 1;
    console.error(name, child.error || child.signal || "", child.stdout, child.stderr);
  } else if (lines.length > 1) console.log(lines.slice(0, -1).join("\n"));
  rows.push([name, status, status === "SKIP" ? last.slice(name.length + 6) : ""]);
}
console.log("Test              Result  Detail");
for (const [name, status, detail] of rows) console.log(name.padEnd(17), status.padEnd(7), detail);
