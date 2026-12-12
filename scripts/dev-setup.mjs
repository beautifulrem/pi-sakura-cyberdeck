// Installs dev-only tooling (Pi host packages for types/tests, TypeScript) into .dev/.
// Nothing here is shipped or required at runtime.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dev = resolve(root, ".dev");
const piVersion = process.env.PI_VERSION;
// An override is for a compatibility run only. Never rewrite the pinned host or lock.
const install = piVersion
	? [
			"install",
			"--no-save",
			`@earendil-works/pi-coding-agent@${piVersion}`,
			`@earendil-works/pi-tui@${piVersion}`,
		]
	: ["ci"];
execFileSync("npm", [...install, "--ignore-scripts", "--no-audit", "--no-fund"], {
	cwd: dev,
	stdio: "inherit",
});
