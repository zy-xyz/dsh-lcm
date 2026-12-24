import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

const roots = ["src", "gate"];
const files = ["client.js"];

function collect(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(file);
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(file);
  }
}

for (const directory of roots) collect(directory);

let failed = false;
for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status === 0) continue;
  failed = true;
  process.stderr.write(result.stderr || result.stdout || `Syntax check failed: ${file}\n`);
}
process.exitCode = failed ? 1 : 0;
