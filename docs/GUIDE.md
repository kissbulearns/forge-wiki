# Forge Wiki — User Guide

This guide explains every feature of Forge Wiki in simple words, and how to use it step by step. You do not need
to know any AI or coding to follow it. The same guide opens inside the app from **Guide** in the left menu.

## 1. What is Forge Wiki?

Forge Wiki reads your product documents and makes a proper wiki out of them. The special thing is this: **every
line in the wiki shows the exact sentence it came from.** If something is not written in your documents, the wiki
will not say it. It will tell you clearly "this is not known".

It works in five stages. After each stage there is a **gate**, a set of checks written in code. Only when the gate
passes does the result go live. So the AI writes the drafts, but code decides what is correct.

You can make a wiki for a whole product (many modules) or for only one module.

## 2. Who can do what

There are three roles. Your administrator gives you one.

| Role | What you can do |
|---|---|
| Viewer | Read knowledge bases, pages and the graph; ask the wiki questions |
| Editor | All of the above, plus add sources, run the stages, pause or resume a run, decide review items |
| Admin | All of the above, plus manage users and connections, set the live check, promote versions, create agent tokens |

## 3. First time sign in

1. Open the Forge Wiki address your team gave you (for example http://localhost:8090).
2. Enter your user name and password.
3. The first time, it will ask you to change your password. Use at least 10 characters, with letters and one digit.
4. Later you can change it any time from your name at the top right, then **Change password**.

**Want to just try it?** Run the demo (see section 15, Admin work). It has two made-up products ready to explore.

## 4. Create a knowledge base

A knowledge base is one wiki for one product or one module.

1. On the **Knowledge bases** screen, click **New knowledge base**.
2. Give the name and the product name.
3. In **Covers**, choose **The whole product** or **One module**. For one module, type the module name.
4. In **Built on**, choose what the product runs on: Salesforce, .NET, Java, Web app or Other. This decides which live check is possible later (see section 9).
5. Click **Create**. The knowledge base opens on its **Overview** tab.

## 5. Add your sources

Open the **Sources** tab. You will see four buttons.

| Button | What to give |
|---|---|
| **Add files** | Word (.docx), PDF, Excel (.xlsx / .csv), Markdown, text, HTML and screenshots (.png / .jpg), up to 25 MB each. For screenshots, write in **Notes** what the screen is and where it is in the app. |
| **Add web guide** | A start URL, how many levels of links to follow, and optionally a path it must start with (like `/guide/`). Only that one website is read, nothing else. |
| **Add Confluence** | Choose a connection, give the root page id(s) (the number after `pageId=` in the page link), the allowed spaces and how deep to go into child pages. |
| **Add Jira** | Implementation work: epics, stories and tasks that say what was built or configured. Choose a connection and write a JQL query (for example `project = ABC AND issuetype in (Epic, Story, Task)`). If your Jira uses an epic link field, give its id (like `customfield_10008`). Summary, description and comments are read; people's names are left out. Please do not add incident tickets here; incidents belong to the support tools. |

For every source also fill:

- **Module** — which module this material is about. Pick from the list or type a new one.
- **Applies to** — leave it empty when the material is about the standard (base) product. If it is one client's customisation, for example a Confluence space with that client's configuration, type the client's name. See section 8A.
- **Authority** — how much to trust it: Official documentation, Internal notes, Implementation work, or Personal notes. When two sources disagree, this helps you decide.
- **Label** — an optional short name.

Please note: Forge Wiki only **reads** your sources. It never changes anything in Confluence, Jira or any website.

## 6. Run all stages (a "wave")

When sources are added, click **Run all stages** at the top of the knowledge base. One full run is called a
**wave**. The screen shows it live: each step, the small agents working in parallel, and the gate checks.

You can **Pause** a wave and **Resume** it later. If a wave fails or is blocked, fix the reason shown and click
**Resume**; it continues from where it stopped.

What each stage does, in short:

| Stage | Name | What happens |
|---|---|---|
| 1 | Evidence | Reads every document, removes secrets, cuts out lines that try to give orders to an AI, pulls out **claims** (facts with an exact quote), and writes pages. Any line without a source is removed. |
| 2 | Graph | Links the pages: same objects, parent and child pages, contradictions. Makes one **hub** page per module. |
| 3 | Map | A glossary per module, fills thin pages with more verified facts, a short **playbook** per module, and a full health check of the wiki. |
| 4 | Deep | Maps of objects, fields, value lists and automation; the optional live check; a coverage table; what depends on what; and **negative cases** (what happens when a rule is broken). |
| 5 | Expert | One card per object, an **issue router** for problems, 10 trial questions answered and marked by a separate reviewer, and a prompt pack for AI agents. Gives the expert badge. |

Unchanged documents are not read again in the next wave, so later waves are faster.

The **Waves** tab lists all waves with each stage's gate result. Click any wave to see its details.

## 7. Read the wiki

**Pages tab.** Choose a module at the top. You will see its hub, its playbook and its glossary. Click any page to
open it.

On a page:

- The small numbers next to each line are the **sources**. Hover to see the source; click to see the claim and the exact quote from the document.
- "Sources disagree" means two documents say different things. Someone has to decide in the Review tab.
- Each page keeps old **revisions**. Choose one from the list to see how the page looked before.

## 8. Jira features and planned work

Each **epic** in Jira becomes one **feature page**, named like "Mobile check-in (EVT-120)". All its stories and tasks are on that page: what was built, which objects and fields it touches, the rules and the acceptance criteria. A story or task without an epic gets its own feature page.

If a story is **not done yet**, its facts still appear, but marked "planned in EVT-122 (In Progress), not delivered yet". The wiki never says planned work is how the product behaves today.

## 8A. Base product and client customisations

Many teams have one standard product and then customise it for each client. Forge Wiki keeps these apart:

- Material with **Applies to** empty describes the standard product.
- Material with a client name (say "Contoso") gets **its own pages**, titled like "Approval threshold (Contoso)", with a note at the top: *applies to Contoso only*.
- If Contoso's threshold is 2000 USD and the standard product says 5000 USD, this is **not** shown as "sources disagree". It is simply Contoso's customisation.
- Glossaries, playbooks, the deep and expert views, and the live check describe the **standard product only**.
- The **Pages** tab shows one **customisations list per client** at the bottom: everything that is different for that client, with sources.

## 8B. The knowledge graph

The **Knowledge graph** tab shows all pages, objects and gaps on one square screen.

- Type in **Find a page or object…** to jump to it.
- Use the chips to show or hide pages, objects & terms, and gaps.
- Hover a dot to see what it is; click to open the page.
- On the side you can choose an older wave to see how the graph looked then. New items are highlighted.

## 9. The live check (optional)

The documents say how the product *should* be. The live check compares that with how the system *really* is. It
reads only the structure (objects, fields, value lists), **never your data records**.

An admin sets it on **Overview → Live check**:

| Product built on | What to set |
|---|---|
| Salesforce | A Salesforce connection (made under **Connections**) with a read-only user. Forge Wiki reads objects, fields, record types, value lists, and trigger and flow names. |
| .NET / Java with a database | Upload the database schema: a `.sql` file (SQL Server, PostgreSQL or Oracle) or a `.json` export. Only tables, columns, keys, views and procedure names are read. |
| Anything else | No live check. The wiki will clearly say "documentation only". |

After stage 4, every fact is marked **confirmed**, **missing**, **different** or **not checked**. For example, the
system may have a status value the documents never mention — the wiki will tell you.

## 10. Deep and Expert tabs

**Deep tab** (after stage 4): the structure map per module, what the live check found, the coverage table (every
topic has a page or a named gap), dependencies, and negative cases.

**Expert tab** (after stage 5):

- The **expert badge**:
  - *expert ready, checked against the live system* — the live check confirmed facts;
  - *expert ready, documentation only* — no live check, or it confirmed nothing;
  - *grounding blocked* — a live check is set but could not run. Fix the connection and run again.
- The trial questions with the reviewer's marks. The wiki needs **9 out of 10** to pass.
- The **Issue router** (only for known issues that your documents state, for example a "Known issues" section in a guide or release notes): describe a problem in your own words (for example "check-in does not work on the tablet") and click **Find the route**. It shows the matching known issues, the objects involved and what to check first.
- Object families and debug playbooks per module.

## 11. Ask the wiki

On the **Ask** tab, type a question in normal words. If the knowledge base has client customisations, choose **Answer for**: *the standard product* (default), or a client. For a client, the answer uses the standard product plus that client's customisations, and every line that rests on a customisation starts with "For <client>". Another client's customisation is never mixed in; the answer only tells you that one exists.

The answer:

- comes only from the live wiki pages, with a source for each line;
- says clearly what the wiki does not know;
- warns when sources disagree;
- after stage 4, also says what the live check found about the objects in the answer.

Under **How it was answered** you can see which module and pages it read.

Please mark every answer **Right**, **Partly** or **Wrong**. This builds the **test score**, and answers marked
right or partly are added as golden questions for stage 5 in the next wave. So the more you mark, the better the
testing.

## 12. Review tab

Three lists that need a human eye:

- **Sources that disagree.** Both statements are shown. Click **Keep this one** on the correct side, or **Both are right (different contexts)** with a short note. Your decision applies from the next wave.
- **Quarantined lines.** Lines in your documents that tried to give orders to an AI. They were removed before any AI saw them. Have a look; usually no action is needed.
- **Named gaps.** Everything that could not become knowledge, with the reason (for example a page that could not be reached). Nothing is dropped silently.

## 13. Versions and the knowledge pack

The wiki keeps changing with every wave. When you are happy with it, an admin **promotes** it:

1. Open the **Versions** tab.
2. Under **Promote what is active now**, write an optional note (for example "added the Q4 release notes").
3. Tick **Major version** only for a big product release (2.0 instead of 1.1).
4. Click **Promote**.

Each version (1.0, 1.1, 2.0…) is **fixed and can never be changed**. It is called the **knowledge pack**. Click a
version to see what changed since the previous one: pages, facts, fields, live results, known issues and the score.
**Download pack** gives you a zip copy for offline use.

## 14. Agent access and release notes

Other tools (like Forge Orgsmith) read the current version through an API. Each tool needs its own token. By default the API answers for the standard product; a tool adds `client=<name>` to include one client's customisations.

To create a token (admin):

1. **Versions** tab → **Agent access**.
2. Give the tool's name and choose the kind:
   - **Read the pack** — the tool can search pages, read object cards, find known issues, see differences with the live system, and check the impact of a change. It cannot send anything.
   - **Send release notes** — the tool can only send release notes. It cannot read the wiki.
3. Click **Create token** and **copy it at once**. It is shown only one time.

**Release notes coming in.** After Forge Orgsmith deploys a change, it sends a release note here. It becomes a
source marked **release note** on the Sources tab, and the Overview says how many notes are waiting. They enter the
wiki only after you **run all stages** again and **promote** a new version. If the same note comes twice, nothing
changes; a newer note for the same change replaces the old one.

## 15. Admin work

**Users** (left menu, admin only): add people with **New user**, change anyone's role from the list, and **Disable** or **Enable** an account.

**Connections** (left menu, editor and admin): add Confluence and Jira (on-premises Server or Data Center, with a
Personal Access Token or user name + token), and Salesforce orgs for the live check. Tokens are locked away the
moment you save them and are **never shown again**, not even to admins.

**Try the demo** on your own computer (no AI and no internet needed):

```bash
npm install
```

```bash
npm run build
```

```bash
node dist/forgewiki.cjs demo --reset
```

Then open http://localhost:8090 and sign in as `admin` / `ForgeWiki-demo-2026`. The demo has a fake secret, a line
that tries to instruct an AI, and two sources that disagree, so you can see the Review tab working.

**Run it for real:** see the README for `node dist/forgewiki.cjs init`, the Azure OpenAI settings and `start`.

## 16. Good habits

- Put the **correct module** on every source. Pages, hubs and the Ask routing all depend on it.
- Give **Jira epics and stories** as a source. They tell the wiki what was actually built and configured.
- Fill **Applies to** for every client-specific source, so customisations never pass as standard behaviour.
- Keep known issues in your documents (a "Known issues" section or release notes). The issue router is built from them.
- Add **screenshots with notes**; the notes tell the AI what it is looking at.
- After each wave, look at the **Review** tab first. Decide the disagreements.
- Mark Ask answers regularly. It is the easiest way to improve the wiki.
- Promote a new version only when all five gates are green.

## 17. Common questions

**The wave stopped with FAIL or BLOCKED. What to do?** Open the wave, see which gate check failed and why. Usually it
is a source that could not be read or a live check connection problem. Fix it and click **Resume**.

**Why is some line from my document not in the wiki?** Either its quote could not be found word for word, or it was
an AI instruction (quarantined), or it is listed as a named gap. See the Review tab.

**The Ask answer says "documentation only". Is that wrong?** No. It means there is no live check for this knowledge
base, so the answer is only as good as the documents.

**Where do incidents and their resolutions go?** Not into Forge Wiki. The wiki is about how the product and its configuration work. Incident history belongs to the support and incident tools, which can read this wiki through the agent API.

**A client's page says something different from the standard page. Which is right?** Both. The client page says what is true for that client only. Ask for that client on the Ask tab to get its answer.

**I added a new document. Do other tools see it at once?** No. Run all stages, then promote a new version. Tools read
only promoted versions.
