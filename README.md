# magpie-copilot-decision-plugin

GitHub Copilot's **decision models** as a [magpie](https://usemagpie.ai) **System One decision provider**:
yes/no, multiple-choice and score questions answered with probabilities in one
call, for a routing group's classifier or anything that posts to the gateway's
`/v1/systemone`.

| Model | Endpoint on the Copilot API | Wire |
| --- | --- | --- |
| `copilot-decision/microsoft-decision-1-1` | `POST /v1/systemone` | the System One schema magpie speaks, passed through |
| `copilot-decision/gpt-6-luna-decisions` | `POST /v1/decisions` | OpenAI's native Decisions API, translated both ways |

GitHub serves each model on its own endpoint: sent to the other one it answers
400 `no model endpoints available given user constraints`, so the plugin routes
by model. Neither model is offered to agents as a chat model; magpie keeps
decision models for classifiers and direct `/v1/systemone` calls.

## Install

From this repository:

```sh
magpie plugin add github:SsparKluo/magpie-copilot-decision-plugin
```

`magpie plugin update` picks up later commits. For development, add the
folder instead (`magpie plugin add ./magpie-copilot-decision-plugin`): a
folder is loaded where it is.

## Sign in

```sh
magpie plugin login copilot-decision
```

That is GitHub's device flow, the one the Copilot CLI and VS Code use (the same
client id as the community Copilot plugin): open the link, enter the code. The
GitHub token is kept by magpie in `~/.config/magpie/plugin-auth.json` (mode
0600) and exchanged, when a request needs it, for a Copilot API token that
lives about half an hour. Any Copilot plan works; the decision models are in
public preview across all of them.

## Use

Ask the gateway (its address is in `magpie status`; `127.0.0.1:13425` by default):

```sh
curl -s http://127.0.0.1:13425/v1/systemone -H 'content-type: application/json' -d '{
  "model": "copilot-decision/microsoft-decision-1-1",
  "state": "Customer support ticket: my card was charged twice and the app crashes on startup.",
  "questions": {
    "department": {"type": "choice", "instructions": "Which department should handle this ticket?",
                   "criteria": {"billing": "Payments and refunds", "technical": "Product bugs and crashes"}},
    "urgent":     {"type": "noul",   "instructions": "Is this blocking the customer right now?"},
    "severity":   {"type": "score",  "instructions": "How severe is the issue?",
                   "criteria": ["Cosmetic", "Workaround exists", "Fully blocked"]}
  }
}'
```

```json
{"model":"microsoft-decision-1.1","answers":{
  "department":{"type":"choice","choice":"billing","confidence":0.09,"probabilities":{"billing":0.54,"technical":0.46}},
  "severity":{"type":"score","score":1.92,"confidence":0.90,"legend":{"0":"Cosmetic","1":"Workaround exists","2":"Fully blocked"},
              "probabilities":{"0":0.01,"1":0.06,"2":0.93}},
  "urgent":{"type":"noul","noul":0.94}},
 "usage":{"input_tokens":100,"output_tokens":3}}
```

The same request with `"model": "copilot-decision/gpt-6-luna-decisions"` goes
to `/v1/decisions` in OpenAI's shape and comes back in this one. To make a
routing group decide by intent with it, pick it as the group's classifier in
Routing → Edit, or:

```sh
magpie group rule add coder use=deepseek/deepseek-v4-flash intent="a quick question" classifier=copilot-decision/microsoft-decision-1-1
```

## Quota

The account's card shows the plan's premium requests or credits, read from
GitHub with the GitHub token. Decision calls are metered against that
allowance: on an individual plan, two calls cost 0.9 premium credits
(2026-12-22), and the counter can lag a little behind.

## Verified, and not

Checked on 2026-12-22 with magpie 0.1.6651 and an individual Copilot plan:
both models answered through the gateway (0.5–1.7 s), the account's quota
read, and a wrong model on an endpoint came back as GitHub's 400.

Not checked: GitHub Enterprise hosts (the sign-in and endpoints are
github.com's), Business or Enterprise plans (the plugin asks the API host the
token exchange names, as the official clients do), rate limits (none were
exposed in the responses; a 429 is passed on with its `retry-after`), and
`copilot_internal/user`'s other plans. The decision models are an
experimental API that GitHub may change or remove, and it is offered for the
Copilot SDK and noninteractive CLI rather than direct HTTP calls: this plugin
makes those calls the same way magpie's other Copilot providers do.

## Privacy

The `state` text of each question goes to GitHub, as a Copilot request would.
The plugin logs nothing, keeps nothing of its own, and never puts a token in
an error.

## Development

```sh
npm test          # node --test: the plugin against a local stand-in for GitHub's API
```

To try a change without touching your own magpie:

```sh
sb=$(mktemp -d)
m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache MAGPIE_ADDR=127.0.0.1:3499 magpie "$@"; }
m plugin add ./magpie-copilot-decision-plugin
m plugin login copilot-decision
m serve &
curl -s http://127.0.0.1:3499/v1/systemone -H 'content-type: application/json' -d '{...}'
```

## License

MIT. The sign-in flow and the quota reader are from the magpie community's
[copilot](https://github.com/magpie-community/plugins/tree/main/packages/copilot)
plugin, and the System One ↔ OpenAI translation from its
[openai-decisions](https://github.com/magpie-community/plugins/tree/main/packages/openai-decisions)
plugin, both MIT.
