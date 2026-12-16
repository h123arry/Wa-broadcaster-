import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

test("dashboard inline JavaScript parses before deployment", async () => {
  const html = await readFile(new URL("../public/dashboard.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script>([\\s\\S]*?)<\\/script>/g)].map((match) => match[1]);
  assert.ok(scripts.length >= 1, "dashboard should contain its main application script");
  for (const [index, source] of scripts.entries()) {
    assert.doesNotThrow(() => new vm.Script(source, { filename: "dashboard-inline-" + index + ".js" }));
  }
});
