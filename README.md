# Forge Wiki

Forge Wiki turns product documentation into an **evidence-bound wiki**: every statement on every page cites
the exact source sentence it came from, and every stage ends in a gate written in code, not a model's opinion.

Give it a whole product or a single module:

- **Files:** Word (.docx), PDF, Excel (.xlsx / .csv), Markdown, text, HTML and screenshots;
- **Web guides:** a start URL, how deep to follow links, an optional path prefix;
- **Confluence and Jira:** on-premises Server / Data Center, with a Personal Access Token or user name + token.
  Jira is read as **implementation work** (epics, stories, tasks): one feature page per epic, and work that is not
  done yet is marked planned. Incidents do not belong in Forge Wiki.

Each source is either about the **base product** or about **one client's customisation** ("Applies to"). Client
material gets its own labelled pages and a customisation list per client; it never becomes "how the product works",
is never treated as a contradiction of the base product, and stays out of the glossaries, maps, live check and
expert views. Ask and the agent API answer for the standard product unless a client is chosen.

It runs the stages itself, shows progress live (each step, its sub-agent lanes, the gate checks), builds a
**square knowledge graph** that fits on one screen, and keeps versions as new material arrives.

> Status: all five stages (Evidence, Graph, Map, Deep with the optional read-only live check, Expert), the
> Ask agent, versions with "what changed", and the knowledge pack with a read-only agent API are built.
> Forge Orgsmith reads the pack (source kind `forgewiki`) for incident and change-request investigations.

New here? Read the **[User Guide](docs/GUIDE.md)**: every feature in simple words, and how to use it. The same guide
opens inside the app from **Guide** in the left menu.

## Try it in demo mode (no model, no network)

```bash
npm install
```

```bash
npm run build
```

```bash
node dist/forgewiki.cjs demo --reset
```

Open http://localhost:8090 and sign in as `admin` / `ForgeWiki-demo-2026`. The demo starts a built-in
simulator for a web guide, Confluence, Jira and a small Salesforce org, seeds two invented knowledge bases, and
runs all five stages on the first one with a deterministic stand-in for the model. The demo includes a planted fake secret, a line that
tries to instruct an AI and two sources that disagree, so you can see redaction, quarantine and the review
inbox at work. The simulated org differs from the documents in two places (a status value the guides never
mention, a field the guides describe that the org does not have); stage 4 finds both.

## Run it for real

```bash
node dist/forgewiki.cjs init
```

This writes `wiki.config.json` and `.env.example`, creates the sealing keys and the first administrator.
Put the Azure OpenAI settings in `.env`:

| Variable | Meaning |
|---|---|
| `AZURE_OPENAI_ENDPOINT` | `https://<resource>.openai.azure.com` |
| `AZURE_OPENAI_CHAT_DEPLOYMENT_NAME` | the chat deployment (vision-capable for screenshots) |
| `OPENAI_API_VERSION` | optional, default `2024-10-21` |
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | service principal, or `AZURE_OPENAI_API_KEY` |

```bash
node dist/forgewiki.cjs start
```

Every knob in `wiki.config.json` is documented in `src/server/config.ts`. Administrators add Confluence and
Jira connections, and Salesforce orgs for the live check, under **Connections**; tokens and secrets are sealed
the moment they arrive and never shown again.

## How a wave works

| Stage 1 — Evidence | Stage 2 — Graph |
|---|---|
| Lock the inputs (manifest hash) | Inventory the published pages |
| Discover and triage documents | Typed edges: structure, shared objects, contradictions, model-suggested links |
| Capture (unchanged documents are reused) | Graph and one hub per module |
| Normalize, redact secrets, quarantine AI instructions | Gate and activate |
| Extract claims; a quote must be found word for word | |
| Draft pages; uncited lines are removed by code | |
| Gate: coverage, citations, quotes, no secrets, no over-claims | |

**Stage 3 — Map** adds one glossary per module (every object and term with a home page and a cited
definition), enriches thin pages with verified claims that mention the same objects, writes a short playbook
per module (common tasks, rules, known issues, open questions), and lints the whole wiki: registry matches
the files on disk, footnotes and citations intact, every page on its hub.

**Stage 4 — Deep** looks underneath the pages, still citing only verified claims:

| Step | What it does |
|---|---|
| Scope and definition of done | Which views apply (documents, structure, screens, live system), and why a view does not |
| Structure maps | Objects and fields, links between objects, record types, value lists, automation and jobs, UI step → objects, one map per module |
| Live check (optional) | Reads the real system's structure, never its records, and marks every fact *confirmed*, *missing*, *different* or *not checked* |
| Coverage matrix and dependencies | One row per topic with a page or a named gap; what each part uses and what is affected if it changes |
| Negative cases | 3–5 per module: what happens when someone breaks a documented rule or limit or hits a known issue |
| All-sides summary and gate | An honest score per view; code checks citations, coverage, dependencies and that the live check claims only what it saw |

**Stage 5 — Expert** proves the wiki can answer and gets it ready for a support team and an AI agent:

| Step | What it does |
|---|---|
| Object families | Everything known about each object in one place, with slots (definition, fields, links, values, screens, rules, known issues, negative cases, live state); empty slots show where the wiki is thin |
| Issue router and debug playbooks | Every known issue the documentation states (a "Known issues" section, release notes) becomes a route: symptom → page, objects involved, their live state, rules to check first. Describe a problem on the Expert tab to find its route |
| Trial questions | 10 questions a colleague would ask, each tied to the claims a right answer must rest on; answers people marked right or partly in Ask are added as golden questions |
| Answers and blind review | The Ask agent answers each one; a separate reviewer that sees only the question, the expected facts and the answer scores it right, partly or wrong |
| Prompt pack | One context file per module for an AI agent: how to answer, pages to read first, the live state, and cited rules, settings, steps and known issues |
| Gate and badge | Needs 9 of 10. Badge: **expert ready, checked against the live system** (the check confirmed facts), **expert ready, documentation only** (no check, or it confirmed nothing), or **grounding blocked** (a check is set but could not run) |

Nothing is dropped silently: whatever could not become knowledge is listed as a named gap.

### The live check

Set it per knowledge base under **Overview → Live check**:

| Product | Live check |
|---|---|
| Built on Salesforce | A Salesforce connection: a connected app with the client-credentials flow and a read-only run-as user (View Setup and Configuration), or an access token. Forge Wiki reads describes, record types, value lists and trigger and flow names. Its only non-GET request is the token exchange. |
| .NET / Java with a database | Upload the schema: a `.sql` DDL script (SQL Server, PostgreSQL or Oracle) or a `.json` object export. Tables, columns, foreign keys, views and procedure names are read; data rows are ignored. |
| Anything else, or nothing set | No live check. The live view is scored as unproven (or not applicable), a gap names what to set, and every answer says it is documentation only. |

## Versions and the knowledge pack

An administrator **promotes** what is active (Versions tab). Each version (1.0, 1.1, … or 2.0 for a major
release) is an unchangeable folder, the **knowledge pack**: cited pages, claims, graph, one **object card**
per object (documented fields and values next to what the live check found, automation, rules, known issues,
negative cases, impact), the issue router, negative cases, the live check, prompt packs, and `CHANGES.md`
(what changed since the previous version: pages, facts, fields, live results, known issues, score).

Agents read the current version through a read-only API with a per-tool token (Versions › Agent access):

| `GET /api/pack/v1/<kb>/…` | Answers |
|---|---|
| `search?q=&k=` | page sections (Orgsmith's wiki search contract) |
| `brief?text=` | for a ticket: matching known issues, object cards, pages, documents-vs-system differences |
| `object/<name>` | the object card |
| `route?text=` | known issues for a symptom, with cause, workaround and checks |
| `differences` | where the live system differed from the documents; what it has undocumented |
| `impact?names=Obj.Field,…` | rules, automation, must-not-happen cases and known issues a change touches |
| `page/<id>`, `manifest` | one page with its claims; the version's manifest |
| `claims?ids=a,b` | the current statement of each claim id, and the ids no longer in this version |
| `customisations?client=` | one client's customisations, page by page, and the objects they touch |

`search`, `object`, `impact` and `brief` answer for the standard product; add `&client=<name>` to include that
client's customisations, each marked with the client. Object cards always list which clients customise them.

Forge Orgsmith uses these during long investigations: for an incident it matches known issues and compares
what the wiki says should happen with what the org has; for a change request it finds what already exists
before proposing anything. The same pack can be downloaded as a zip for a folder source or an offline copy.

### Release notes in

Tools can send release notes to a knowledge base: `POST /api/pack/v1/<kb>/notes` with
`{ ref, title, markdown, module?, tool?, system? }` and a **release-notes token** (`fwn_…`, Versions › Agent
access, kind "Send release notes"). Such a token can only post notes; a read token cannot post them. Each note
becomes a Markdown source with authority "internal", marked "release note", filed under `module` only if the knowledge base already has that module; a newer note with the same `ref`
replaces the older one, and the same content twice changes nothing. The overview says how many notes arrived
since the last wave; the next wave reads them. Forge Orgsmith sends one after each sandbox deployment, so the
wiki learns about a new field or flow from the change itself.

## Ask the wiki

The **Ask** tab answers questions from the live pages only. It routes to one module hub, reads that hub's best
pages (plus strong matches and linked pages), and drafts from their verified claims. Code removes every
line without a valid source, adds a caveat when sources disagree, and says what the wiki does not know.
After stage 4 it also reports what the live check said about the objects and fields in the answer (for
example: "the system also has a status value the documents do not mention: Cancelled").
Mark each answer right, partly or wrong to build a test score.

## Develop

```bash
npm run typecheck
```

```bash
npm test
```

Read [AGENTS.md](AGENTS.md) before changing the code.

## License

Apache-2.0
