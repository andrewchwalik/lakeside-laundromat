import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("./jobs-discord.js", import.meta.url), "utf8");
const { default: worker } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const application = { name: "Integration Test Applicant", email: "test@example.com", phone: "419-555-0100", address: "Test address", experience: "Test application, not a real applicant." };
const id = "b969b001-802a-4b1c-8bb8-772ac6f8c888";
const env = { JOBS_APPS_SCRIPT_URL: "https://script.google.com/macros/s/test/exec", JOBS_WRITER_SECRET: "test-secret", DISCORD_WEBHOOK_URL: "https://discord.com/test" };
function request(data = application) {
  return new Request("https://jobs.test/api/jobs", { method: "POST", headers: { Origin: "https://lakesidelaundromat.com", "Content-Type": "application/json" }, body: JSON.stringify({ ...data, submissionId: id }) });
}
test("saves Drive before Discord, suppresses mentions and marks notification", async () => {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body); calls.push({ url: String(url), body });
    return String(url).includes("script.google.com") ? Response.json({ ok: true, fileId: "test-file", notified: false }) : new Response(null, { status: 204 });
  };
  try {
    assert.equal((await worker.fetch(request({ ...application, experience: "x".repeat(3000) }), env)).status, 200);
    assert.equal(calls[0].body.action, "save");
    assert.equal(calls[1].url, env.DISCORD_WEBHOOK_URL);
    assert.deepEqual(calls[1].body.allowed_mentions, { parse: [] });
    assert(calls[1].body.embeds[0].fields.every(f => f.value.length <= 1024));
    assert.equal(calls[2].body.action, "notified");
  } finally { globalThis.fetch = original; }
});
test("Drive failure never sends Discord or reports success", async () => {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ ok: false }); };
  try { assert.equal((await worker.fetch(request(), env)).status, 502); assert.equal(calls, 1); }
  finally { globalThis.fetch = original; }
});
test("already-notified retries skip Discord", async () => {
  const original = globalThis.fetch; let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ ok: true, fileId: "test-file", notified: true }); };
  try { assert.equal((await worker.fetch(request(), env)).status, 200); assert.equal(calls, 1); }
  finally { globalThis.fetch = original; }
});
test("Discord failure explains the saved application and permits retry", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async url => String(url).includes("script.google.com") ? Response.json({ ok: true, fileId: "test-file" }) : new Response(null, { status: 503 });
  try { const r = await worker.fetch(request(), env); assert.equal(r.status, 502); assert.match((await r.json()).error, /application is saved/); }
  finally { globalThis.fetch = original; }
});
test("rejects invalid fields, IDs, bodies and unconfigured storage", async () => {
  assert.equal((await worker.fetch(request({ ...application, email: "bad" }), env)).status, 400);
  assert.equal((await worker.fetch(request({ ...application, name: "x".repeat(121) }), env)).status, 400);
  assert.equal((await worker.fetch(request(), {})).status, 503);
  assert.equal((await worker.fetch(new Request("https://jobs.test/api/jobs", { method: "POST", body: "null" }), env)).status, 400);
  assert.equal((await worker.fetch(request({ ...application, experience: "x".repeat(70000) }), env)).status, 413);
});
test("Apps Script keeps files private, deduplicates saves, and records receipt", async () => {
  const files = new Map(); let writes = 0;
  const context = vm.createContext({
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: value => ({ setMimeType: () => JSON.parse(value) }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => "test-secret" }) },
    Utilities: { DigestAlgorithm: { SHA_256: "sha" }, computeDigest: (_, value) => [...Buffer.from(value)], formatDate: () => "2026-12-04" },
    MimeType: { PLAIN_TEXT: "text/plain" }, console,
    LockService: { getScriptLock: () => ({ waitLock() {}, hasLock: () => true, releaseLock() {} }) },
    DriveApp: { getFolderById: folderId => {
      assert.equal(folderId, "1iQdts_aZv6aFvWdvPGYac5AyL-OXSMGO");
      return { getFilesByName: name => ({ hasNext: () => files.has(name), next: () => files.get(name) }),
        createFile: (name, content, type) => {
          writes++; assert.match(content, /Test application/); assert.equal(type, "text/plain");
          let description = "";
          const f = { getId: () => "test-file", getUrl: () => "https://drive.google.com/file/d/test-file/view", getDescription: () => description, setDescription: value => { description = value; } };
          files.set(name, f); return f;
        } };
    } },
  });
  vm.runInContext(await readFile(new URL("../apps-script/job-applications.gs", import.meta.url), "utf8"), context);
  const send = action => context.doPost({ postData: { contents: JSON.stringify({ secret: "test-secret", submissionId: id, application, action }) } });
  assert.equal(send("save").ok, true); assert.equal(send("save").ok, true); assert.equal(writes, 1);
  assert.equal(send("notified").notified, true); assert.equal(send("save").notified, true);
  assert.equal(context.doPost({ postData: { contents: JSON.stringify({ secret: "incorrect" }) } }).ok, false);
});

test("browser retries reuse the ID and retain fields until acknowledged", async () => {
  const script = await readFile(new URL("../script.js", import.meta.url), "utf8");
  const jobsBlock = script.slice(script.indexOf("if (jobsForm && jobsFormStatus)"), script.indexOf("if (photoMarquee)"));
  let submit, resets = 0;
  const calls = [], status = {};
  const form = { dataset: { endpoint: "https://jobs.test/api/jobs" },
    addEventListener: (_, handler) => { submit = handler; },
    querySelector: () => ({ setAttribute() {}, removeAttribute() {} }), reset: () => { resets++; } };
  const context = vm.createContext({ jobsForm: form, jobsFormStatus: status, crypto,
    FormData: class { entries() { return Object.entries(application); } },
    fetch: async (_, options) => {
      calls.push(JSON.parse(options.body));
      return calls.length === 1 ? Response.json({ error: "Please retry." }, { status: 502 }) : Response.json({ ok: true });
    } });
  vm.runInContext(jobsBlock, context);
  await submit({ preventDefault() {} });
  assert.equal(resets, 0); assert.equal(status.textContent, "Please retry.");
  await submit({ preventDefault() {} });
  assert.equal(calls[0].submissionId, calls[1].submissionId); assert.equal(resets, 1);
  await submit({ preventDefault() {} });
  assert.notEqual(calls[1].submissionId, calls[2].submissionId);
});
