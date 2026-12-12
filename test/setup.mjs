import { CLEAR_TERMINAL_ENV } from "./terminal-env.ts";

for (const key of Object.keys(CLEAR_TERMINAL_ENV)) delete process.env[key];
// Each test file gets its own sandbox, even when invoked from inside Pi.
delete process.env.PI_CODING_AGENT_DIR;
await import("./register.mjs");
