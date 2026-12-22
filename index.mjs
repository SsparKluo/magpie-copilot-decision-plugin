// GitHub Copilot's decision models as a magpie System One decision provider.
//
// magpie posts each question as POST {baseURL}/systemone with the body
// {"model", "questions", "state"} (the OpenRouter Decisions schema); a model
// marked `decides` is offered as a routing group's classifier and kept from
// agents. GitHub's Copilot API serves each decision model on its own endpoint
// and wire:
//
//   microsoft-decision-1-1   POST /v1/systemone   the same System One schema, passed through
//   gpt-6-luna-decisions     POST /v1/decisions   OpenAI's native Decisions API, translated (wire.mjs)
//
// A model sent to the other endpoint answers 400 "no model endpoints
// available given user constraints" (checked 2026-12-22).
//
// Sign-in and request signing follow the community copilot plugin
// (@magpie-community/opencode-copilot-auth, MIT): a GitHub device-flow token
// is exchanged for a short-lived Copilot API token, and each request goes to
// the API host that exchange names, with the Copilot Chat headers.

import { toOpenAIRequest, fromOpenAIResponse } from "./wire.mjs";
import { readUsage } from "./usage.mjs";

const PROVIDER = "copilot-decision";
const PROVIDER_NAME = "GitHub Copilot Decisions";
const DEFAULTS = {
  githubApi: "https://api.github.com",
  apiHost: "https://api.githubcopilot.com",
  clientId: "Iv1.b507a08c87ecfe98", // the client the Copilot CLI and VS Code sign in with
};
const HEADERS = {
  "User-Agent": "GitHubCopilotChat/0.68.0",
  "Editor-Version": "vscode/1.140.0",
  "Editor-Plugin-Version": "copilot-chat/0.68.0",
  "Copilot-Integration-Id": "vscode-chat",
};

// Neither model gives text: output.text false keeps magpie from offering them to agents.
const MODELS = {
  "microsoft-decision-1-1": { name: "Microsoft Decision 1.1 (Copilot)", decides: true, output: { text: false } },
  "gpt-6-luna-decisions": { name: "GPT-6 Luna Decisions (Copilot)", decides: true, output: { text: false } },
};
const DEFAULT_MODEL = "microsoft-decision-1-1";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (message, extra) => Object.assign(new Error(`${PROVIDER_NAME}: ${message}`), extra);

/** The endpoint and wire a model speaks; null for one this provider doesn't have. */
function routeOf(model) {
  // magpie names the model without the provider prefix; the prefixed form is taken too.
  const id = typeof model === "string" && model.trim() ? model.trim().replace(/^copilot-decision\//, "") : DEFAULT_MODEL;
  if (/^microsoft-decision/.test(id)) return { model: id, path: "/systemone", wire: "systemone" };
  if (/^gpt-6-luna/.test(id)) return { model: id, path: "/decisions", wire: "openai" };
  return null;
}

function refusal(status, message, headers) {
  const type = status === 400 ? "invalid_request_error"
    : status === 404 ? "not_found_error"
    : status === 429 ? "rate_limit_error"
    : "api_error";
  return Response.json({ error: { type, message: `${PROVIDER_NAME}: ${message}` } }, { status, headers });
}

function keptHeaders(headers) {
  const kept = new Headers({ "content-type": headers.get("content-type") || "application/json" });
  for (const [key, value] of headers) {
    if (key === "retry-after" || key === "x-request-id" || key === "x-github-request-id" || key.startsWith("x-ratelimit-")) kept.set(key, value);
  }
  return kept;
}

async function upstreamError(upstream, headers, target) {
  const text = (await upstream.text()).trim().slice(0, 300);
  if (upstream.status === 401) throw fail(`GitHub Copilot turned the token away on ${target.path}`, { signIn: "expired" });
  const where = `GitHub Copilot answered ${upstream.status} on ${target.path} for ${target.model}`;
  return refusal(upstream.status, text ? `${where}: ${text}` : where, headers);
}

/**
 * The plugin, with its endpoints and fetch injectable for tests; the default
 * export is this with GitHub's real addresses.
 */
export function createPlugin({ githubApi, apiHost, clientId, fetchImpl = globalThis.fetch } = DEFAULTS) {
  // one token exchange at a time per account, and the API host each exchange named
  const exchanging = new Map();
  const hosts = new Map();

  async function exchange(client, auth, signal) {
    const response = await fetchImpl(`${githubApi}/copilot_internal/v2/token`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${auth.refresh}`, ...HEADERS },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      // A 401 is the GitHub token itself turned away: magpie marks the account
      // to sign in again. Anything else (no seat, a rate limit, an outage) is
      // left as it is.
      throw fail(`Copilot token exchange failed: ${response.status}`, response.status === 401 ? { signIn: "expired" } : {});
    }
    const data = await response.json();
    if (typeof data.token !== "string" || !data.token) throw fail("Copilot token exchange returned no token");
    if (typeof data.endpoints?.api === "string" && data.endpoints.api) {
      hosts.set(auth.refresh, data.endpoints.api.replace(/\/+$/, ""));
    }
    // The host scopes this write to the selected account, so its next request
    // finds the token and doesn't exchange again.
    await client?.auth?.set?.({
      path: { id: PROVIDER },
      body: { type: "oauth", refresh: auth.refresh, access: data.token, expires: data.expires_at * 1000 - 5 * 60 * 1000 },
    });
    return data.token;
  }

  async function copilotToken(client, auth, signal) {
    if (auth.access && auth.expires && auth.expires > Date.now()) return auth.access;
    let pending = exchanging.get(auth.refresh);
    if (!pending) {
      pending = exchange(client, auth, signal).finally(() => exchanging.delete(auth.refresh));
      exchanging.set(auth.refresh, pending);
    }
    return pending;
  }

  return async function plugin({ client } = {}) {
    return {
      config: async (cfg) => {
        cfg.provider ??= {};
        cfg.provider[PROVIDER] ??= {
          name: PROVIDER_NAME,
          npm: "@ai-sdk/openai-compatible",
          api: `${apiHost}/v1`,
          decide: true,
          models: MODELS,
        };
      },

      auth: {
        provider: PROVIDER,
        usage: (getAuth) => readUsage(getAuth, { githubApi, fetchImpl, headers: HEADERS }),
        methods: [
          {
            type: "oauth",
            label: "Login with GitHub Copilot",
            async authorize() {
              const json = { Accept: "application/json", "Content-Type": "application/json", "User-Agent": HEADERS["User-Agent"] };
              const deviceResponse = await fetchImpl(`${githubApi}/login/device/code`, {
                method: "POST",
                headers: json,
                body: JSON.stringify({ client_id: clientId, scope: "read:user" }),
              });
              if (!deviceResponse.ok) throw new Error(`Failed to initiate device authorization (${deviceResponse.status})`);
              const device = await deviceResponse.json();
              let interval = Number(device.interval) || 5;

              return {
                url: device.verification_uri,
                instructions: `Enter code: ${device.user_code}`,
                method: "auto",
                callback: async () => {
                  for (;;) {
                    const response = await fetchImpl(`${githubApi}/login/oauth/access_token`, {
                      method: "POST",
                      headers: json,
                      body: JSON.stringify({
                        client_id: clientId,
                        device_code: device.device_code,
                        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                      }),
                    });
                    if (!response.ok) return { type: "failed" };
                    const data = await response.json();
                    if (data.access_token) return { type: "success", refresh: data.access_token, access: "", expires: 0 };
                    if (data.error === "authorization_pending") {
                      await sleep(interval * 1000);
                      continue;
                    }
                    // GitHub asks for a slower poll with slow_down: wait longer, then go on
                    if (data.error === "slow_down") {
                      interval += 5;
                      await sleep(interval * 1000);
                      continue;
                    }
                    return { type: "failed" };
                  }
                },
              };
            },
          },
        ],

        async loader(getAuth) {
          const first = await getAuth();
          if (first?.type !== "oauth" || !first.refresh) return {};
          return {
            baseURL: `${apiHost}/v1`,
            apiKey: "",
            async fetch(input, init) {
              const request = new Request(input, init);
              const pathname = new URL(request.url).pathname;
              if (request.method !== "POST") return refusal(405, "Only POST /v1/systemone is supported");
              if (!pathname.endsWith("/systemone")) {
                return refusal(404, `Unknown path ${pathname}; decisions are posted to /v1/systemone`);
              }
              let body;
              try {
                body = await request.json();
              } catch (error) {
                if (request.signal.aborted) throw error;
                return refusal(400, "Invalid JSON request");
              }
              const target = routeOf(body?.model);
              if (!target) {
                return refusal(400, `Unknown decision model ${JSON.stringify(body?.model ?? null)}; this provider serves ${Object.keys(MODELS).join(", ")}`);
              }
              const auth = await getAuth();
              if (auth?.type !== "oauth" || !auth.refresh) throw fail("not signed in", { signIn: "expired" });
              const access = await copilotToken(client, auth, request.signal);
              const payload = target.wire === "openai" ? toOpenAIRequest(body, target.model) : { ...body, model: target.model };
              const headers = new Headers({
                "content-type": "application/json",
                accept: "application/json",
                authorization: `Bearer ${access}`,
                ...HEADERS,
              });
              const url = `${hosts.get(auth.refresh) ?? apiHost}/v1${target.path}`;
              let upstream;
              try {
                upstream = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload), signal: request.signal, redirect: "error" });
              } catch (error) {
                if (request.signal.aborted) throw error;
                return refusal(502, `Could not reach GitHub Copilot on ${target.path}`);
              }
              const kept = keptHeaders(upstream.headers);
              if (!upstream.ok) return upstreamError(upstream, kept, target);
              let data;
              try {
                data = await upstream.json();
              } catch (error) {
                if (request.signal.aborted) throw error;
                return refusal(502, `GitHub Copilot answered ${target.path} with something that is not JSON`, kept);
              }
              if (target.wire === "openai") {
                try {
                  data = fromOpenAIResponse(data, payload);
                } catch (error) {
                  return refusal(502, `GitHub Copilot returned an invalid or incomplete decision answer: ${error.message}`, kept);
                }
              }
              return Response.json(data, { status: upstream.status, headers: kept });
            },
          };
        },
      },
    };
  };
}

export default createPlugin();

// For tests: an object, so the host doesn't call it as a plugin.
export const _internal = { PROVIDER, PROVIDER_NAME, MODELS, DEFAULT_MODEL, HEADERS, routeOf, createPlugin };
