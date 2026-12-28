// Run compiled tests on Node.js 20 and later, across Linux, macOS and Windows.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const dir = path.join("dist", "test");
const files = fs.readdirSync(dir)
  .filter((name) => name.endsWith(".test.js"))
  .sort()
  .map((name) => path.join(dir, name));

if (files.length === 0) {
  console.error("No compiled tests found in dist/test.");
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
