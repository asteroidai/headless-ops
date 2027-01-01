import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { claudeRunner, RunError } from "../bridge/src/runner.ts";

const dir = mkdtempSync(join(tmpdir(), "runner-"));
const oldPath = process.env.PATH;

/** A fake `claude` that runs `body` as a shell script. */
function fake(body: string): void {
  writeFileSync(join(dir, "claude"), `#!/bin/sh\ncat >/dev/null\n${body}\n`);
  chmodSync(join(dir, "claude"), 0o755);
}

const runner = (timeoutMs = 5000) => claudeRunner({ runAs: "", agentDir: dir, timeoutMs });
const failure = (timeoutMs?: number): Promise<Error> =>
  runner(timeoutMs)
    .run("hi", null, "t")
    .then(
      () => Promise.reject(new Error("did not fail")),
      (e: Error) => e,
    );

const failed = `{"type":"result","is_error":true,"session_id":"s9","result":"There's an issue with the selected model"}`;

beforeAll(() => {
  process.env.PATH = `${dir}:${oldPath}`;
});
afterAll(() => {
  process.env.PATH = oldPath;
  rmSync(dir, { recursive: true, force: true });
});

describe("the claude runner", () => {
  it("returns the text and session of a good run", async () => {
    fake(`echo '{"result":"done","session_id":"s1"}'`);
    expect(await runner().run("hi", null, "t")).toEqual({ text: "done", session: "s1" });
  });

  it("reads the result and session of a run that exits 1 with is_error", async () => {
    fake(`echo 'warning' >&2\ncat <<'EOF'\n${failed}\nEOF\nexit 1`);
    const err = await failure();
    expect(err).toBeInstanceOf(RunError);
    expect((err as RunError).session).toBe("s9");
    expect(err.message).toContain("There's an issue with the selected model");
    expect(err.message).not.toContain("{");
    expect(err.message).not.toContain("warning");
  });

  it("reads the same from a run that exits 0 with is_error", async () => {
    fake(`cat <<'EOF'\n${failed}\nEOF`);
    const err = await failure();
    expect(err).toBeInstanceOf(RunError);
    expect((err as RunError).session).toBe("s9");
    expect(err.message).toContain("There's an issue with the selected model");
    expect(err.message).not.toContain("{");
  });

  it("keeps the exit code and stderr when the output is not JSON", async () => {
    fake(`echo 'boom' >&2\necho 'not json'\nexit 2`);
    const err = await failure();
    expect(err.message).toContain("exited 2");
    expect(err.message).toContain("boom");
    expect((err as RunError).session).toBeUndefined();
  });

  it("shows stdout when stderr is empty", async () => {
    fake(`echo 'plain failure'\nexit 3`);
    expect((await failure()).message).toContain("exited 3: plain failure");
  });

  it("keeps the exit code when the JSON has no session_id", async () => {
    fake(`echo '{"result":"x"}'\nexit 1`);
    const err = await failure();
    expect(err.message).toContain("exited 1");
    expect((err as RunError).session).toBeUndefined();
  });

  it("reports an is_error run that has no session, with no session", async () => {
    fake(`echo '{"is_error":true,"result":"limit reached"}'\nexit 1`);
    const err = await failure();
    expect(err.message).toContain("limit reached");
    expect((err as RunError).session).toBeUndefined();
  });

  it("says a run was stopped after the timeout", async () => {
    fake(`exec sleep 30`);
    const err = await failure(200);
    expect(err.message).toContain("was stopped after the timeout");
    expect(err).not.toBeInstanceOf(RunError);
  }, 20_000);
});
