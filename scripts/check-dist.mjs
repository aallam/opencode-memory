import { readFileSync } from "node:fs";

const cli = readFileSync(new URL("../dist/cli.js", import.meta.url), "utf8");
if (!cli.startsWith("#!/usr/bin/env node\n")) {
  throw new Error("dist/cli.js must start with the node shebang");
}
