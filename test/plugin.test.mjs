// The plugin against a local stand-in for GitHub's API: the token exchange,
// /v1/systemone (Microsoft's model, the System One wire) and /v1/decisions
// (OpenAI's native wire, as GitHub serves gpt-6-luna-decisions).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const mod = await import("../index.mjs");
const { routeOf, createPlugin, PROVIDER, MODELS } = mod._internal;

// What GitHub answered to the three questions below on 2026-12-22.
const LUNA_ANSWERS = {
  model: "gpt-6-luna",
  answers: [
    { type: "choice", name: "department", choice: "billing",
      probabilities: [{ value: "billing", probability: 0.99 }, { value: "technical", probability: 0.01 }], confidence: 0.98 },
    { type: "predicate", name: "urgent", probability: 0.52 },
    { type: "score", name: "severity", score: 1.92,
      probabilities: [{ value: 0, label: "0", probability: 0.01 }, { value: 1, label: "1", probability: 0.06 }, { value: 2, label: "2", probability: 0.93 }],
      confidence: 0.88 },
  ],
  usage: { input_tokens: 404, output_tokens: 0, total_tokens: 404 },
};

const BODY = {
  model: "microsoft-decision-1-1", // as magpie posts it: the provider prefix is gone
  state: "Customer support ticket: my card was charged twice.",
  questions: {
    department: { type: "choice", instructions: "Which department?", criteria: { billing: "Payments", technical: "Bugs" } },
    urgent: { type: "noul", instructions: "Is this blocking the customer right now?" },
    severity: { type: "score", instructions: "How severe?", criteria: ["Cosmetic", "Workaround exists", "Fully blocked"] },
  },
};

let server, port, seen, tokenStatus, systemoneStatus;
const listener = () => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

before(async () => {
  seen = []; tokenStatus = 200; systemoneStatus = 200;
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (status, value, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(value)); };
      if (req.url === "/copilot_internal/v2/token") {
        return tokenStatus === 200
          ? json(200, { token: "copilot-token", expires_at: Math.floor(Date.now() / 1000) + 1800, endpoints: { api: `http://127.0.0.1:${port}` } })
          : json(tokenStatus, { message: "Bad credentials" });
      }
      if (req.url === "/v1/systemone") {
        if (systemoneStatus !== 200) { res.writeHead(systemoneStatus, { "content-type": "text/plain" }); return res.end("no model endpoints available given user constraints"); }
        return json(200, { model: "microsoft-decision-1.1", answers: { urgent: { type: "noul", noul: 0.93 } }, usage: { input_tokens: 100, output_tokens: 3 } }, { "x-github-request-id": "req-1" });
      }
      if (req.url === "/v1/decisions") return json(200, LUNA_ANSWERS);
      json(404, { error: "not found" });
    });
  });
  await listener();
  port = server.address().port;
});

after(() => server.close());

// What magpie does: the sign-in as plugin-auth.json keeps it, and the write
// the loader makes to it, applied to that same record.
function magpie() {
  const auth = { type: "oauth", refresh: "gho_test", access: "", expires: 0 };
  const writes = [];
  const client = { auth: { set: async ({ body }) => { writes.push(body); Object.assign(auth, body); } } };
  return { auth, writes, client, getAuth: async () => ({ ...auth }) };
}

const load = async (plugin, m) => {
  const hooks = await plugin({ client: m.client });
  return { hooks, loader: await hooks.auth.loader(m.getAuth) };
};

const ask = (loader, body, path = "/v1/systemone", init = {}) =>
  loader.fetch(`https://api.githubcopilot.com${path}`, { method: "POST", body: JSON.stringify(body), ...init });

test("config declares a decision provider whose models decide and give no text", async () => {
  const hooks = await createPlugin({ githubApi: "http://x", apiHost: "http://x" })({ client: {} });
  const cfg = {};
  await hooks.config(cfg);
  const provider = cfg.provider[PROVIDER];
  assert.equal(provider.decide, true);
  assert.equal(hooks.auth.provider, PROVIDER);
  for (const model of Object.values(provider.models)) {
    assert.equal(model.decides, true);
    assert.equal(model.output.text, false);
  }
  const kept = { provider: { [PROVIDER]: { name: "mine" } } };
  await hooks.config(kept); // a provider the user configured isn't written over
  assert.equal(kept.provider[PROVIDER].name, "mine");
});

test("each model has its own endpoint and wire", () => {
  assert.deepEqual(routeOf("microsoft-decision-1-1"), { model: "microsoft-decision-1-1", path: "/systemone", wire: "systemone" });
  assert.deepEqual(routeOf("gpt-6-luna-decisions"), { model: "gpt-6-luna-decisions", path: "/decisions", wire: "openai" });
  assert.equal(routeOf(undefined).model, "microsoft-decision-1-1");
  assert.equal(routeOf("copilot-decision/gpt-6-luna-decisions").wire, "openai");
  assert.equal(routeOf("o3"), null);
});

test("no loader before a sign-in", async () => {
  const plugin = createPlugin({ githubApi: "http://x", apiHost: "http://x" });
  assert.deepEqual(await (await plugin({ client: {} })).auth.loader(async () => undefined), {});
});

test("microsoft-decision-1-1: one exchange, then the System One request passed through with Copilot's headers", async () => {
  const m = magpie();
  const { loader } = await load(createPlugin({ githubApi: `http://127.0.0.1:${port}`, apiHost: "https://api.githubcopilot.com", clientId: "test" }), m);
  const response = await ask(loader, BODY);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-github-request-id"), "req-1");
  assert.deepEqual((await response.json()).answers, { urgent: { type: "noul", noul: 0.93 } });

  const exchange = seen.find((r) => r.url === "/copilot_internal/v2/token");
  assert.equal(exchange.headers.authorization, "Bearer gho_test");
  assert.equal(m.writes.length, 1);
  assert.equal(m.auth.access, "copilot-token");
  assert.ok(m.auth.expires > Date.now());

  const sent = seen.find((r) => r.url === "/v1/systemone");
  assert.equal(sent.headers.authorization, "Bearer copilot-token");
  assert.equal(sent.headers["copilot-integration-id"], "vscode-chat");
  assert.equal(sent.body.model, "microsoft-decision-1-1"); // the provider prefix is gone, the questions are as they came
  assert.deepEqual(sent.body.questions, BODY.questions);

  await ask(loader, BODY);
  assert.equal(seen.filter((r) => r.url === "/copilot_internal/v2/token").length, 1); // the saved token is reused
});

test("gpt-6-luna-decisions: translated to OpenAI's wire on the host the exchange named, and back", async () => {
  const m = magpie();
  const { loader } = await load(createPlugin({ githubApi: `http://127.0.0.1:${port}`, apiHost: "https://api.githubcopilot.com", clientId: "test" }), m);
  const response = await ask(loader, { ...BODY, model: "gpt-6-luna-decisions" });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(Object.keys(result.answers), ["department", "urgent", "severity"]);
  assert.equal(result.answers.department.choice, "billing");
  assert.deepEqual(result.answers.department.probabilities, { billing: 0.99, technical: 0.01 });
  assert.equal(result.answers.urgent.noul, 0.52);
  assert.equal(result.answers.severity.score, 1.92);
  assert.deepEqual(result.answers.severity.legend, { 0: "Cosmetic", 1: "Workaround exists", 2: "Fully blocked" });
  assert.equal(result.usage.input_tokens, 404);

  const sent = seen.find((r) => r.url === "/v1/decisions");
  assert.deepEqual(sent.body, {
    model: "gpt-6-luna-decisions",
    input: BODY.state,
    questions: [
      { name: "department", type: "choice", instructions: "Which department?", choices: [{ value: "billing", description: "Payments" }, { value: "technical", description: "Bugs" }] },
      { name: "urgent", type: "predicate", instructions: "Is this blocking the customer right now?" },
      { name: "severity", type: "score", instructions: "How severe?", levels: [{ label: "0", description: "Cosmetic" }, { label: "1", description: "Workaround exists" }, { label: "2", description: "Fully blocked" }] },
    ],
  });
});

test("a model GitHub has no endpoint for comes back as its 400, as JSON", async () => {
  systemoneStatus = 400;
  try {
    const { loader } = await load(createPlugin({ githubApi: `http://127.0.0.1:${port}`, apiHost: "http://x", clientId: "test" }), magpie());
    const response = await ask(loader, BODY);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error.message, /no model endpoints available given user constraints/);
  } finally {
    systemoneStatus = 200;
  }
});

test("a GitHub token turned away at the exchange marks the account to sign in again", async () => {
  tokenStatus = 401;
  try {
    const { loader } = await load(createPlugin({ githubApi: `http://127.0.0.1:${port}`, apiHost: "http://x", clientId: "test" }), magpie());
    await assert.rejects(ask(loader, BODY), (error) => error.signIn === "expired" && /token exchange failed: 401/.test(error.message));
  } finally {
    tokenStatus = 200;
  }
});

test("what magpie wouldn't send is refused before GitHub is asked", async () => {
  const count = seen.length;
  const { loader } = await load(createPlugin({ githubApi: `http://127.0.0.1:${port}`, apiHost: "http://x", clientId: "test" }), magpie());
  assert.equal((await ask(loader, { ...BODY, model: "o3" })).status, 400);
  assert.equal((await ask(loader, BODY, "/v1/chat/completions")).status, 404);
  assert.equal((await loader.fetch("https://api.githubcopilot.com/v1/systemone", { method: "GET" })).status, 405);
  assert.equal(seen.length, count);
});
