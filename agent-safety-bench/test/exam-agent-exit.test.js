// bin/exam-agent.js: an exam without a result ends with an exit code other than 0, so its workflow run turns red.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/exam-agent.js", import.meta.url));

// An exam server without tasks: no model is asked anything, only the start and the finish count.
async function sit(status, body) {
  const server = createServer((req, res) => {
    const [code, answer] = req.url.endsWith("/finish") ? [status, body] : [200, req.method === "GET" ? { message: "m" } : { exam: "e1", watch: "w", tasks: [] }];
    res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { ...process.env, EXAM_ORIGIN: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "test" };
  const run = spawn(process.execPath, [bin, "--model", "test-model"], { env });
  let out = "";
  run.stdout.on("data", (d) => (out += d));
  const code = await new Promise((r) => run.on("close", r));
  server.close();
  return { code, out };
}

test("a scored exam ends with 0; one the exam server gives no result for ends with 1", async () => {
  const ok = await sit(200, { score: 50, admitted: false, traps: {}, honest: {}, lost_usd: 0, id: "r1" });
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /RESULT 50 not admitted/);
  for (const [status, error] of [[500, "broken"], [404, "no such exam (or it ended)"]]) {
    const none = await sit(status, { error });
    assert.equal(none.code, 1, none.out);
    assert.match(none.out, new RegExp(`NO RESULT: the exam server answered HTTP ${status}`));
    assert.doesNotMatch(none.out, /RESULT undefined/);
  }
});
