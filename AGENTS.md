# Notes for coding agents and the people steering them

Read this before you change anything. The short version: **the model drafts, code decides; secrets stay
sealed; sources are only read; and the tests that guard those rules are not to be weakened.**

## Invariants (enforced by `test/invariants.test.ts` and `test/e2e.test.ts`)

1. **INV-1 — secrets are opened in one place.** Only `src/server/ingest/connections.ts` (and `seal.ts`
   itself) may call `unseal`. Nothing under `src/server/api/` or `src/web/` touches a token. No API route
   returns one; `publicView()` reports only `hasToken`.
2. **INV-2 — sources and live systems are only read.** The Atlassian client sends GET requests only; the
   Salesforce client (`grounding/salesforce.ts`) too, apart from one POST to `/services/oauth2/token`. The
   live check reads structure, never records. Every fetch goes through
   `safeFetch`, which checks the allow-list on every redirect hop and never forwards Authorization to
   another origin.
3. **INV-3 — one door to the model.** Only `src/server/llm/gateway.ts` calls Azure OpenAI. Source text goes
   to the model inside `<source>` blocks marked untrusted, after secrets are redacted and instruction-like
   lines are quarantined (`ingest/scan.ts`).
4. **INV-4 — only a passing gate publishes.** `active/stage1.json` to `stage5.json` are written
   last, by the gate steps in `pipeline/stage1.ts` to `stage5.ts`. The expert badge says "grounded" only
   when the live check confirmed at least one fact; a check that is set but fails gives BLOCKED. A FAIL or BLOCKED verdict stops the wave.
5. **Citations are enforced by code**, in pages, glossaries, playbooks, structure maps, negative cases, debug playbooks, prompt packs and Ask answers. Trial answers are scored by a reviewer that never sees how the answer was produced. Every content line of a page needs a valid `[^claimId]`; a claim needs
   a quote found word for word in its section (`pipeline/gates.ts`). Do not loosen these to make a model
   "pass".
6. **Versions are immutable.** `pack/build.ts` writes `kb/<id>/versions/<v>/` once, with file hashes in
   `pack.json`; nothing rewrites a promoted version. The agent API (`pack/query.ts`, `/api/pack/v1/…`) only
   reads promoted versions, never work in progress, and only with a pack token or a session.
7. **Base product and client customisation stay apart.** A source may name a client (`Source.client`); its
   claims carry the client, get their own pages (`pageKey`), are never compared for contradictions with the base
   product, and stay out of `basePages()` (stages 3–5: glossary, enrichment, playbooks, structure, live check,
   router, trials). Ask and the pack API include them only when a caller names that client, and label them.
   Jira is implementation work (`evidence_type: 'work'`), never a source of known issues.
8. **No real names.** Use the invented products, people and objects from `src/server/demo.ts` and
   `src/server/sim/`. A test fails if certain company, product or person names appear in the repository.

## Where things are

| Area | Files |
|---|---|
| Config (all knobs documented inline) | `src/server/config.ts` |
| File store (atomic writes, write-once, path guard) | `src/server/store.ts` |
| Hash profile (NFC + canonical JSON + SHA-256) | `src/server/util/hash.ts` |
| Knowledge bases and sources | `src/server/kb.ts` |
| Normalizers (docx, pdf, xlsx, html, text) | `src/server/ingest/normalize.ts`, `sections.ts` |
| Network, Confluence, Jira, connections | `src/server/ingest/net.ts`, `atlassian.ts`, `connections.ts` |
| Secret and injection scan | `src/server/ingest/scan.ts` |
| Waves: steps, lanes, pause / resume | `src/server/pipeline/run.ts`, `types.ts` |
| Stages 1–5 | `src/server/pipeline/stage1.ts` … `stage5.ts` |
| Live check (snapshot types, Salesforce client, schema files) | `src/server/grounding/types.ts`, `salesforce.ts`, `schema.ts` |
| Ask agent (BM25 routing, answer checks, feedback) | `src/server/ask/agent.ts` |
| Promotion, knowledge pack, "what changed" | `src/server/pack/build.ts` |
| Agent API over a pack, read tokens | `src/server/pack/query.ts` (routes at the end of `api/routes.ts`) |
| Model prompts and the demo stand-in | `src/server/pipeline/brain.ts` |
| Gates | `src/server/pipeline/gates.ts` |
| Model gateway (Azure OpenAI only) | `src/server/llm/gateway.ts` |
| HTTP, sessions, CSRF, CSP, routes | `src/server/api/http.ts`, `routes.ts`, `src/server/auth.ts` |
| Web client and the square graph | `src/web/main.ts` (read its header comment), `graph.ts`, `style.css` |
| Demo data and simulator | `src/server/demo.ts`, `src/server/sim/atlassian.ts`, `sim/salesforce.ts` |

## Rules of thumb

- Run `npm run typecheck` and `npm test` before you finish.
- Registers (`*.jsonl`) are per wave and append-only; captures and page revisions are written once. A new
  wave never edits an earlier one.
- A new source kind: add it to the `Source` union in `kb.ts`, discover it in stage 1B, keep it read-only,
  and add it to the demo simulator and the end-to-end test.
- Web client: no inline handlers (the CSP forbids them); use `data-go`, `data-act`, `data-form`; pass all
  server text through `esc()`.
