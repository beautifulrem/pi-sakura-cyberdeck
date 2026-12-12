import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("suite setup isolates an inherited Pi profile and a colorless terminal before loading extensions", () => {
	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: root,
		NO_COLOR: "1",
		TERM: "dumb",
		COLORTERM: "truecolor",
		PI_TRUE_COLOR: "1",
	};
	const script = `
		const { getColorMode } = await import("./extensions/shared/color.ts");
		console.log(JSON.stringify([process.env.PI_CODING_AGENT_DIR, getColorMode()]));
	`;
	const result = execFileSync(process.execPath, ["--import", "./test/setup.mjs", "--input-type=module", "-e", script], {
		cwd: root, env, encoding: "utf8", timeout: 20_000,
	});
	const [profile, mode] = JSON.parse(result);
	assert.match(profile, /sakura-test-agent-/);
	assert.equal(mode, "256color");
});

// Extensions resolve their config paths lazily from Pi's agent dir. A test run
// started without PI_CODING_AGENT_DIR must still never read or write ~/.pi/agent.
test("test harness points Pi's agent dir away from the developer's home", () => {
	const home = mkdtempSync(join(tmpdir(), "sakura-home-"));
	try {
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
		delete env.PI_CODING_AGENT_DIR;
		const script = [
			`const m = await import(${JSON.stringify(join(root, "extensions/matrix/index.ts"))});`,
			`const z = await import(${JSON.stringify(join(root, "extensions/zentui/config.ts"))});`,
			`console.log(JSON.stringify({ matrix: m.getConfigPath(), zentui: z.getConfigPath() }));`,
		].join(" ");
		const out = execFileSync(
			process.execPath,
			["--no-warnings", "--import", "./test/register.mjs", "--input-type=module", "-e", script],
			{ cwd: root, env, encoding: "utf8" },
		).trim();
		const paths = JSON.parse(out) as { matrix: string; zentui: string };
		assert.ok(paths.matrix.endsWith("sakura-cyberdeck-matrix.json"), paths.matrix);
		assert.ok(paths.zentui.endsWith("sakura-cyberdeck-zentui.json"), paths.zentui);
		assert.ok(!paths.matrix.startsWith(home), `matrix config path leaked into HOME: ${paths.matrix}`);
		assert.ok(!paths.zentui.startsWith(home), `zentui config path leaked into HOME: ${paths.zentui}`);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
