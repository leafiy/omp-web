import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getAgentExecutable } from "./agent-executable";
import { nativeAgentEnvironment } from "./native-agent-environment";

/** Catalog-only CLI command: do not create a persistent ACP session just to fill the selector. */
export async function openCodeModels(cwd: string) {
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(getAgentExecutable("opencode"), ["models"], {
      cwd, env: { ...nativeAgentEnvironment(), NO_COLOR: "1" }, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
    }));
  } catch { throw new Error("Could not read the local OpenCode model catalog (opencode models)"); }
  const ids = stdout.split("\n").map(line => line.trim()).filter(line => /^[\w.-]+\/[^\s\x00-\x1f]+$/.test(line));
  return [...new Set(ids)].map(id => ({ provider: "opencode", id, name: id }));
}
