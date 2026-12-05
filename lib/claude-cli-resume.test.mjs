import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { claudeCliResumeCommand } = await jiti.import("./claude-cli-resume.ts");

const id = "98a8edcb-6edd-4db8-81e3-25bcd2dfa44d";

test("builds a resume command in the session's original directory", () => {
  assert.equal(claudeCliResumeCommand(`claude:${id}`, "/root/code/omp-web"), `cd '/root/code/omp-web' && claude --resume ${id}`);
});

test("quotes directories for a POSIX shell", () => {
  assert.equal(claudeCliResumeCommand(`claude:${id}`, "/tmp/it's a $dir"), `cd '/tmp/it'\\''s a $dir' && claude --resume ${id}`);
});

test("offers nothing for other engines, a missing cwd or a malformed ID", () => {
  assert.equal(claudeCliResumeCommand(id, "/root"), null);
  assert.equal(claudeCliResumeCommand(`pi:${id}`, "/root"), null);
  assert.equal(claudeCliResumeCommand(`codex:${id}`, "/root"), null);
  assert.equal(claudeCliResumeCommand(`claude:${id}`, undefined), null);
  assert.equal(claudeCliResumeCommand(`claude:${id}`, ""), null);
  assert.equal(claudeCliResumeCommand("claude:abc; rm -rf /", "/root"), null);
});
