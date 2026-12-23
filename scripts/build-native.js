import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux") process.exit(0);
if (process.versions.node.split(".")[0] !== "22") {
  throw new Error("The peer credentials addon is supported on Node.js 22 only");
}

const nodeGyp = fileURLToPath(new URL("../node_modules/node-gyp/bin/node-gyp.js", import.meta.url));
const result = spawnSync(process.execPath, [nodeGyp, "rebuild", "--release"], { stdio: "inherit" });

if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
