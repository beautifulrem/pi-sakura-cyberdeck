// Test-only module hooks: map Pi host packages to the dev install in .dev/ and
// resolve extensionless relative imports (Pi loads extensions through jiti).
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolve } from "./resolve-hooks.mjs";

// Cold-start subprocess fixtures may supply an explicit profile. Never default to ~/.pi.
if (!process.env.PI_CODING_AGENT_DIR) {
	const agentDir = mkdtempSync(join(tmpdir(), "sakura-test-agent-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
}

registerHooks({ resolve });
