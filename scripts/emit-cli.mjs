// Write dist/cli.js, a thin entry that runs the compiled command line in dist/src/cli.js.
import fs from "node:fs";
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/cli.js", '#!/usr/bin/env node\nimport { main } from "./src/cli.js";\nmain().then((code) => { process.exitCode = code; });\n');
try { fs.chmodSync("dist/cli.js", 0o755); } catch { /* Windows has no executable bit */ }
