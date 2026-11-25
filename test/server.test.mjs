import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { createServer } from "../server.mjs";

test("local dashboard serves UI and only dispatches the allowlisted read/plan commands", async () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "hela-lab-ui-run-"));
  fs.writeFileSync(path.join(runDir, "d3d12on11.log"), "[READBACK_SRC] Present #3 CopyResource source=abcd\n");
  const server = createServer({ port: 0 });
  try {
    await once(server, "listening");
    const address = server.address();
    const base = `http://127.0.0.1:${address.port}`;
    const page = await fetch(base);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /HelLab/);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);

    const forbidden = await fetch(`${base}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ command: "run", runDir }),
    });
    assert.equal(forbidden.status, 400);

    const response = await fetch(`${base}/api/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ command: "trace", runDir }),
    });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.ok, true);
    assert.match(result.output, /NO_DATAFLOW/);
  } finally {
    server.close();
    await once(server, "close");
  }
});
