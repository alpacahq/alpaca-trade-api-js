import path from "node:path";
import { pathToFileURL } from "node:url";

import { auditGeneratedTrees } from "./generatedCodeAudit.js";

function main(): void {
  const toolingRoot = process.cwd();
  const repoRoot = path.resolve(toolingRoot, "..");
  const { filesChecked } = auditGeneratedTrees(repoRoot);
  console.log(`Generated code security audit passed (${filesChecked} files checked).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
