import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import worker from "../workers/jobs-discord.js";

const env = {
  JOBS_TURNSTILE_SECRET: "mock-secret", JOBS_TURNSTILE_HOSTNAMES: "lakesidelaundromat.com,www.lakesidelaundromat.com",
  JOBS_APPS_SCRIPT_URL: "https://script.google.com/macros/s/fake-jobs-script/exec",
  JOBS_WRITER_SECRET: "fake-writer",
  DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/fake",
};
const applicant = { name: "Test Applicant", email: "applicant@example.com", phone: "555-0100",
  address: "Test address", experience: "I ran the till.", submissionId: "43f8b53b-c7d2-411d-95b2-640f05722af9" };
const route = () => "https://worker.example.invalid/api/jobs";
const request = (token) => new Request(route(), {
  method: "POST", headers: {"Content-Type":"application/json", Origin:"https://lakesidelaundromat.com"},
  body: JSON.stringify({...applicant, turnstileToken: token}),
});
const valid = {success:true, hostname:"lakesidelaundromat.com", action:"jobs-application"};
const cases = [
  ["missing token", undefined, valid, 403, [], env],
  ["oversized token", "x".repeat(2049), valid, 403, [], env],
  ["wrong action", "token", {...valid, action:"something-else"}, 403, ["verify"], env],
  ["wrong hostname", "token", {...valid, hostname:"localhost"}, 403, ["verify"], env],
  ["expired or reused token", "token", {success:false,"error-codes":["timeout-or-duplicate"]}, 403, ["verify"], env],
  ["missing configuration", "token", valid, 503, [], {...env, JOBS_TURNSTILE_SECRET:""}],
  ["provider unavailable", "token", "fail", 503, ["verify"], env],
  ["provider internal error", "token", {success:false,"error-codes":["internal-error"]}, 503, ["verify"], env],
  ["valid token retains normal Drive and Discord flow", "token", valid, 200, ["verify","drive","discord","notified"], env],
];
for (const [name, token, provider, status, expected, config] of cases) {
  test(name, async (t) => {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      switch (new URL(url).hostname) {
        case "challenges.cloudflare.com":
          calls.push("verify");
          assert.equal(new URL(url).pathname, "/turnstile/v0/siteverify");
          assert.equal(init.body.get("response"), token);
          assert.equal(init.body.get("secret"), env.JOBS_TURNSTILE_SECRET);
          assert.ok(!init.body.has("experience"));
          return provider === "fail" ? new Response("error", { status: 503 }) : Response.json(provider);
        case "script.google.com": {
          const b = JSON.parse(init.body);
          assert.equal(b.submissionId, applicant.submissionId);
          assert.ok(!Object.hasOwn(b.application, "turnstileToken"));
          calls.push(b.action === "notified" ? "notified" : "drive");
          return Response.json({ok:true,fileId:"fake-drive-file"});
        }
        case "discord.com":
          assert.ok(!Object.hasOwn(JSON.parse(init.body), "turnstileToken"));
          calls.push("discord");
          return new Response(null, {status:204});
        default:
          assert.fail("Unexpected external request: " + url);
      }
    });
    const response = await worker.fetch(request(token), config);
    assert.equal(response.status, status);
    assert.deepEqual(calls, expected);
  });
}

test("jobs CORS preflight does not depend on Turnstile config", async () => {
  const r = await worker.fetch(new Request(route(), {method:"OPTIONS", headers:{Origin:"https://lakesidelaundromat.com"}}), {});
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://lakesidelaundromat.com");
});

test("unrelated route does not verify applicants", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external call"));
  const r = await worker.fetch(new Request("https://worker.example.invalid/api/not-a-route"), {});
  assert.equal(r.status, 404);
  assert.equal(fetch.mock.callCount(), 0);
});

test("form preserves the applicant and submission ID across a failed attempt, without reusing a token", async () => {
  const code = await readFile(new URL("../script.js", import.meta.url), "utf8");
  let submit, widgetOptions, resets = 0, formResets = 0;
  const posted = [];
  const widget = {dataset: {sitekey:"mock-sitekey"}};
  const status = {};
  const button = {setAttribute(){},removeAttribute(){}};
  const jobs = {
    dataset: {endpoint: route()},
    querySelector: (sel) => sel === "#jobs-turnstile" ? widget : button,
    addEventListener: (event, fn) => { if (event === "submit") submit = fn; },
    reset: () => formResets++,
  };
  const document = {
    querySelector: (sel) => sel === "#jobs-form" ? jobs : sel === "#jobs-form-status" ? status : null,
    querySelectorAll: () => [],
    createElement: () => ({addEventListener(){}}),
    head: {append(script){ assert.match(script.src,/turnstile/); }},
  };
  const window = {matchMedia: () => ({}), turnstile: {
    render: (el, options) => { assert.equal(el, widget); widgetOptions = options; return "widget"; },
    reset: (id) => { assert.equal(id, "widget"); resets++; },
  }};
  const fetch = async (_url, opts) => {
    posted.push(JSON.parse(opts.body));
    return posted.length === 1 ? Response.json({error:"Try again"}, {status:503}) : Response.json({ok:true});
  };
  vm.runInNewContext(code, {document, window, crypto, fetch, FormData: class {
    entries() { return Object.entries({name:"Test Applicant", experience:"Test"}); }
  }});
  window.onLakesideJobsTurnstileLoad();
  assert.equal(widgetOptions.action, "jobs-application");
  const event = {preventDefault(){}};
  await submit(event);
  assert.equal(posted.length, 0);
  widgetOptions.callback("expired");
  widgetOptions["expired-callback"]();
  await submit(event);
  assert.equal(posted.length, 0);
  widgetOptions.callback("first-token");
  await submit(event);
  assert.equal(posted.length, 1);
  assert.equal(formResets, 0);
  assert.equal(resets, 1);
  await submit(event);
  assert.equal(posted.length, 1);
  widgetOptions.callback("fresh-token");
  await submit(event);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].submissionId, posted[1].submissionId);
  assert.equal(posted[1].turnstileToken, "fresh-token");
  assert.equal(formResets, 1);
  assert.equal(resets, 2);
  assert.match(status.textContent,/success/);
});
