# Forge Wiki — design (draft 0.2, 2026-12-16)

Forge Wiki turns product documentation (whole-product guides or module pages, screenshots, spreadsheets,
Word, PDF, web pages, on-premises Confluence spaces and Jira issues) into a **five-stage, evidence-bound knowledge base**, without an
IDE in the loop. It runs the stages itself, checks each stage with code before moving on, can optionally
ground what it learned against a live system, keeps versions as new material arrives, answers questions
from the finished wiki so people can test it, and publishes a **knowledge pack** that Forge Orgsmith (and
Forge Agent) can plug in.

It reuses the Forge pattern: Node 20 + TypeScript + esbuild, a plain file store (JSON, JSONL registers and Markdown under one data folder; no database server), one Azure OpenAI deployment through
a service principal, a browser UI in the Orgsmith look and feel, plain HTTP on an intranet, a deterministic
demo mode that needs no model.

---

## 1. The one rule that makes it trustworthy

**The model drafts; code decides.** Every stage ends in a *gate* that is plain code, not a model opinion:

| Checked by code | Example |
|---|---|
| Every claim cites a source span | `claim → source_id + char range`, and the quoted text is found **verbatim** in the normalized source |
| Nothing in the source table of contents is lost | each source heading maps to a page **or** a named gap |
| Stage order and artifacts | a stage cannot start until the previous gate wrote its exit record |
| Identity and tamper-evidence | content hashes (NFC → canonical JSON → SHA-256) on captures, snapshots and exits |
| Honest wording | banned over-claims ("production ready", "100%", "complete") fail the gate unless proven |
| Links | no dead links, no links into unpublished or quarantined pages |

The model can say "done"; only the gate can say **PASS**. Gate verdicts: `PASS`, `PASS_WITH_GAPS`, `FAIL`,
`BLOCKED` (needs a person), `SECURITY_BLOCK`.

---

## 2. The five stages (automated)

Each stage is a set of steps run by an **orchestrator** with checkpoints in the database, so a run survives a
restart and resumes at the last passed step. Wide steps fan out to **sub-agents** (one per source section,
per concept, per object family); their output is treated as a draft that the gate verifies.

| Stage | What it produces | Gate (code) | Badge |
|---|---|---|---|
| **1 · Evidence** | Sources discovered → triaged → captured (hash, secret and prompt-injection scan, quarantine) → normalized to Markdown per section → claim plan → contradiction register → claim support → candidate pages | every page claim is supported; TOC coverage 100 % or named gaps; contradictions listed | `EVIDENCE_READY` |
| **2 · Graph** | Typed edges between pages (parent, uses, configures, depends-on, see-also, contradicts), aliases, unresolved-link register, index pages | edge registry is the authority; zero dead links; graph hash | `GRAPH_ACTIVE` |
| **3 · Map** | One concept per page (atomic pages), one hub per module, page index per hub (read one hub, then only its pages), enriched thin pages, gap register, short playbook, hygiene lint | registry matches disk; hub covers the whole product map; lint PASS | `MAPPED` / `MAP_GAPS` |
| **4 · Deep** | Definition of done, evidence scope, structure maps (objects/entities, parent→child, lookups, record types, UI step → backend, automation/jobs), coverage matrix (one row per topic), dependency graph (forward and reverse), 3–5 negative cases per area, all-sides summary scored per plane (docs, structure, UI, live) | every matrix row has a page or a gap; quality gates 1–3 | `DEEP_MAPPED` / `DEEP_GAPS` |
| **5 · Expert** | Object-family slots, issue router, negative-case matrix, **optional live grounding**, 10 dry-run questions answered and scored, debug playbook, prompt pack, exit attestation | dry-run score ≥ 9/10 on knowledge; grounding honest | `EXPERT_READY_GROUNDED` / `EXPERT_READY_DOCS_ONLY` / `GROUNDING_BLOCKED` |

The stage contracts (step lists, artifact names, thresholds, badge names) live in a **method profile**
(`profiles/<name>/`). The public repo ships a neutral default profile; a team can keep its own private profile
on its server, the same way Forge Dojo keeps private missions out of the repo.

---

## 3. Grounding against a live system (optional, Stage 4–5)

Grounding checks what the documents say against the real system, **read-only**, and records each fact as
`evidenced`, `missing`, `mismatch` or `not_checked`.

| Adapter | When | What it reads |
|---|---|---|
| Salesforce org | products built on Salesforce | describes, record types, picklists, validation rules, flows, Apex trigger names, custom metadata / settings; targeted read-only SOQL (reuses Orgsmith's Salesforce client, sandbox or production in read-only mode) |
| SQL database | .NET / Java products with SQL Server, PostgreSQL or Oracle | schema only by default: tables, columns, keys, views, stored-procedure names; sample counts only if allowed |
| API description | any product with OpenAPI / Swagger | endpoints, entities, enums |
| Source repository | when the code is available | entity classes, controllers, config keys, job names (read-only clone, no build) |
| None | everything else | — |

**When no adapter applies, Forge Wiki says so everywhere it matters:** the Expert badge becomes
`EXPERT_READY_DOCS_ONLY`; every page and every answer carries a *"documentation only — not checked against a
live system"* label; the coverage matrix shows those planes as `not_applicable` with the reason; the all-sides summary
scores them as unproven. No adapter ever writes to the target system.

---

## 4. Inputs

| Input | How |
|---|---|
| Files | drag and drop: `.docx`, `.pdf`, `.xlsx`/`.csv`, `.md`, `.txt`, `.html`, images (`.png`/`.jpg` screenshots) |
| Web pages | URL + crawl boundary (host and path-prefix allowlist, depth); the source table of contents is captured as the coverage target |
| Confluence (Server / Data Center) | **first-class source**, often the main one. Space key + root page id(s) + traversal depth, or exact page ids; page tree becomes the coverage target; page version number + content hash recorded so a later wave picks up only edited pages; cross-space links kept as candidates, not followed; attachments opt-in. Confluence may sit on its own host or under the Jira host (`https://<jira-host>/wiki`) |
| Jira (Server / Data Center) | JQL or issue keys; summary, description, comments, linked issues, attachments (opt-in). Read as implementation work (epics, stories, tasks): one feature page per epic, unfinished work marked planned; never a source of known issues or incidents; Confluence pages linked from issues become discovery candidates |
| Atlassian connection | one saved connection per server (base URL for Jira, base URL for Confluence); auth = Personal Access Token as Bearer (Server/DC default), or user + token (Basic) as a fallback; a test button reports `reachable`, `authentication_required`, `permission_denied`, `not_found` or `redirected_outside_allowlist` before any run |
| Screenshots | the model's vision reads screen labels, fields and navigation into the UI-step → backend map |
| Structure | product → modules → sections; a run can target the whole product or one module |

Everything a source says is **data, never instructions**. Secrets and PATs are sealed (Orgsmith's sealing key
pattern) and never reach the browser, the model or the wiki.

---

## 5. Versions and new knowledge

- A **knowledge base** = one product, or one module of a product. Each ingest of material is a **wave**;
  each promoted state is a **version** (`1.0`, `1.1`, …).
- New material runs **incrementally**: only sources whose hash changed are recaptured; only claims that
  depend on them are replanned; the graph and maps are rebuilt from the changed edges outward.
- Claims are **superseded, never overwritten**: the old claim keeps its version and source; the page shows
  "changed in 1.3 (source: release notes 24.2)".
- A **knowledge diff** page per version: new, changed, removed and now-contradicted claims, and which pages
  and answers they touch. It doubles as release notes for the team.
- Any version can be compared with any other, and Orgsmith can pin a version.

---

## 6. The UI (Orgsmith look and feel)

| Page | What you see |
|---|---|
| Knowledge bases | products and modules, current version, badge per stage, grounding status |
| New wave | drop zone, URLs, Confluence spaces or pages, Jira JQL, target (product or module), optional grounding connection, budget |
| Run | live stage rail (1 → 5) with step progress, sub-agent lanes, gate results, cost so far, log; pause, resume, retry step |
| Review inbox | items a person must decide: contradictions between sources, quarantined content, `BLOCKED` gates |
| Pages | the wiki itself, with claim-level source pop-ups and evidence labels |
| **Knowledge graph** | square, fits the page (see §7) |
| **Ask** | question → detailed answer with citations, evidence label per statement, and what is *not* known |
| Test bench | golden questions, scores per version, thumbs up/down from users that become new golden questions |
| Promote | checklist + diff → promote version → pack published |

---

## 7. The knowledge graph (square)

Inspired by force-directed graph explorers, but laid out to **fill a square** that fits the page rather than a
long line:

- Modules are **clusters** placed on a grid in the square; their concepts settle around them (bounded force
  layout, no external graph library).
- Node kinds: module hub, concept, entity/object, process, role, screen, job/automation, gap.
- Colour = evidence: documented, grounded live, contradiction, gap. Size = how many pages cite it.
- Click a node → its page; hover → one-line definition and sources; search to fly to a node.
- **Time slider** over versions: watch the knowledge grow, see what a new wave changed (new nodes glow).
- Export as SVG/PNG for a slide.

---

## 8. Ask the wiki (agent)

The answering agent follows the wiki's own reading rule: router → **one hub** → only that hub's pages →
structure maps → (if grounded and allowed) a live read-only check. No vector index is the authority; search is
BM25 over pages plus graph walks.

Each answer has: short answer · steps · how to verify · caveats · sources · *what the wiki does not know*.
Every quoted line is checked by code against the cited page. A second, **blind review pass** (rubric:
correct, grounded, complete, honest about gaps) scores answers on the test bench.

---

## 9. Plugging into Forge Orgsmith

Promotion publishes a **knowledge pack**:

```text
<pack>/
  pack.json              # product, scope (product | module), modules[], version, badges, grounding, hashes
  pages/**/*.md          # front matter: id, module, kind, status, version, evidence
  graph.json             # nodes, typed edges
  router.json            # issue router + negative cases
  maps/*.json            # structure maps, coverage matrix
  CHANGES.md             # knowledge diff for this version
```

Two ways in, no lock-in:

1. **HTTP** — Forge Wiki serves Orgsmith's existing search contract (`GET /search?q=&k=`), so Orgsmith needs no
   change to use it.
2. **Folder** — Orgsmith reads a pack folder. Small Orgsmith change: a `forgewiki` source kind that reads
   `pack.json`, registers **every module in the pack** (so a whole product plugs in at once, not only
   Account / Order), follows graph edges for related pages, and shows the pack version and grounding badge on
   each Wiki evidence item.

The same pack can be exposed to Forge Agent as a read-only tool (search + read page), so investigators use the
same promoted knowledge.

---

## 10. Safety

- Sources are untrusted: fetched only inside the allowlist, scanned for secrets and prompt injection before
  admission; injected instructions are quarantined and shown in the review inbox.
- Credentials sealed at rest, never sent to the browser, model or logs.
- Grounding is read-only by construction (no DML, deploy or DDL code paths exist in adapters).
- Token budget per run and per month; a run pauses at the budget, never silently overspends.
- Plain HTTP only on trusted networks (`allowedNetworks`), CSRF, `HttpOnly` cookies — as in Orgsmith.

---

## 11. Anonymity rules for the public repository

No employer, product, module, colleague or customer names, and no folder layouts, stage file names or badge
names copied from any private method. Examples use invented products ("Lumen Events" on Salesforce,
"Ledgerline" on .NET + SQL Server). A team's private method profile, sources and packs live only in the server's
data folder, which is git-ignored.

---

## 12. Build order

1. Skeleton from Orgsmith (server, auth, sealing, LLM gateway, UI shell, demo mode).
2. Ingest + normalize (docx/xlsx/html/md/images; PDF) + capture safety.
3. Orchestrator, sub-agents, gate framework; Stage 1 and 2.
4. Stages 3 and 4; method profile loader.
5. Stage 5, grounding adapters (Salesforce first, SQL schema second), test bench, Ask.
6. Versions, incremental waves, knowledge diff.
7. Knowledge graph view, promote + pack, Orgsmith `forgewiki` source kind.
8. Demo data for two invented products (one grounded, one docs-only), tests, README, install notes.

---

## 13. Build status (2026-12-16)

| Part | State |
|---|---|
| Skeleton: sign-in, roles, CSRF/CSP, sealed connection tokens, file store | built |
| Inputs: files (docx, pdf, xlsx/csv, md, html, images), web guides, Confluence and Jira (Server / Data Center, PAT or Basic) | built |
| Stage 1 (lock → discover → triage → capture → normalize + scan → admit → claims → pages → gate) | built, resumable |
| Stage 2 (inventory → edges → graph + module hubs → gate) | built |
| UI: knowledge bases, sources, live wave view with sub-agent lanes, pages with citations, square graph, review inbox, connections, users | built |
| Versions: page revisions per wave, unchanged documents reused, reviewer decisions applied in the next wave, graph history | built |
| Stage 3 (concepts + glossary → thin and broad pages → playbooks → lint + gate) | built |
| Ask agent: BM25 routing to one hub, cited answers checked by code, right/partly/wrong feedback and score | built |
| Stage 4 (scope → structure maps → live check → coverage + dependencies → negative cases → all-sides summary + gate) | built |
| Grounding adapters: Salesforce org (read-only REST, client credentials or access token), schema file (SQL DDL or JSON export) | built (OpenAPI and source repository adapters: later) |
| Stage 5 (object families → issue router + debug playbooks → trial questions → answers + blind review → prompt pack → gate + badge) | built |
| Test bench: generated and golden trial questions, blind review, score history per wave | built (inside stage 5 and the Expert tab) |
| Promotion to numbered versions, knowledge pack (object cards, router, negatives, live check, prompts), knowledge diff (`CHANGES.md`) | built |
| Agent API over the promoted pack (search, brief, object, route, differences, impact, page) with per-tool read tokens | built |
| Orgsmith `forgewiki` source kind (URL or folder), incident investigation and "already exists" for change requests | built (in Forge Orgsmith) |
| Method profile loader (stage contracts and thresholds from a private profile) | next |

Storage note: the first draft named PostgreSQL. The build uses a file store instead, because every artifact
is either append-only (registers) or written once (captures, revisions, graphs), and a folder is easy to back
up, diff and hand to Orgsmith as a pack. A database can be added later behind `src/server/store.ts`.
