import { createUser } from './auth';
import type { Ctx } from './context';
import { saveConnection } from './ingest/connections';
import { addSource, createKb, listKbs, saveKb } from './kb';
import { DEMO_PAT } from './sim/atlassian';
import { DEMO_SF_TOKEN } from './sim/salesforce';
import { writeZip } from './util/zip';

/**
 * Seeds the demo: two invented products.
 *   "Lumen Events" — an event-management app built on Salesforce: a web guide (crawled), a .docx user guide,
 *     an .xlsx field list, a Confluence space, Jira implementation work (epics and stories), one client's
 *     customisation space ("Contoso"), all from the built-in simulator, and a
 *     simulated Salesforce org for the read-only live check in stage 4.
 *   "Ledgerline"   — an invoicing product built on .NET + SQL Server: one Markdown upload; shows the
 *     documentation-only path (no live system to check against).
 */

export const DEMO_ADMIN = { username: 'admin', password: 'ForgeWiki-demo-2026' };

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function makeDocx(paras: [style: string, text: string][]): Buffer {
  const body = paras.map(([style, text]) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r></w:p>`).join('');
  return writeZip(
    new Map<string, string>([
      ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
      ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
      ['word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`],
    ]),
  );
}

export function makeXlsx(sheet: string, rows: string[][]): Buffer {
  const col = (i: number) => String.fromCharCode(65 + i);
  const data = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => `<c r="${col(ci)}${ri + 1}" t="inlineStr"><is><t>${xmlEsc(v)}</t></is></c>`).join('')}</row>`).join('');
  return writeZip(
    new Map<string, string>([
      ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
      ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
      ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(sheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
      ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${data}</sheetData></worksheet>`],
    ]),
  );
}

export const USER_GUIDE: [string, string][] = [
  ['Title', 'Lumen Events User Guide'],
  ['Heading1', 'Planning an event'],
  ['', 'Click New Event on the Events tab and choose a record type.'],
  ['', 'Enter the event name, the start date and the budget, then click Save.'],
  ['', 'Click Submit for Approval when the event needs approval; the status changes to Submitted.'],
  ['Heading1', 'Managing attendees'],
  ['', 'Open the event and select Add Attendees to invite customers.'],
  ['Heading2', 'Check-in'],
  ['', 'Tap Check In next to the attendee name in the mobile app to record attendance.'],
  ['', 'A checked-in attendee gets the Attendance Status Attended.'],
  ['Heading1', 'Prerequisites'],
  ['', 'None.'],
];

export const FIELD_SHEET: string[][] = [
  ['Field label', 'API name', 'Type', 'Notes'],
  ['Event Name', 'Name', 'Text(80)', 'Required on every event.'],
  ['Budget', 'LE_Budget__c', 'Currency', 'Compared with the approval threshold.'],
  ['Status', 'LE_Status__c', 'Picklist', 'Draft, Submitted, Approved, Closed.'],
  ['Start Date', 'LE_Start_Date__c', 'Date/Time', 'Must be in the future when the event is created.'],
];

export function seedDemo(ctx: Ctx, simPort: number): { kbId: string } | undefined {
  if (!ctx.store.exists('users.json')) createUser(ctx, { username: DEMO_ADMIN.username, displayName: 'Demo administrator', password: DEMO_ADMIN.password, role: 'admin', mustChange: false });
  if (listKbs(ctx).length) {
    // Simulator port changes on every start: keep the demo connection pointing at it.
    const conns = ctx.store.readJson<any[]>('connections.json', []);
    for (const c of conns.filter((x) => x.name === 'Demo Atlassian (simulator)')) saveConnection(ctx, { ...c, confluenceUrl: `http://127.0.0.1:${simPort}/wiki`, jiraUrl: `http://127.0.0.1:${simPort}/jira` }, 'admin');
    for (const c of conns.filter((x) => x.name === 'Demo Salesforce org (simulator)')) saveConnection(ctx, { ...c, instanceUrl: `http://127.0.0.1:${simPort}/sf` }, 'admin');
    return undefined;
  }
  const conn = saveConnection(ctx, { name: 'Demo Atlassian (simulator)', confluenceUrl: `http://127.0.0.1:${simPort}/wiki`, jiraUrl: `http://127.0.0.1:${simPort}/jira`, auth: 'bearer', token: DEMO_PAT }, 'admin');
  // Read-only live check against a simulated org (structure only).
  const sf = saveConnection(ctx, { name: 'Demo Salesforce org (simulator)', kind: 'salesforce', instanceUrl: `http://127.0.0.1:${simPort}/sf`, auth: 'bearer', token: DEMO_SF_TOKEN }, 'admin');
  const kb = createKb(ctx, { name: 'Lumen Events', product: 'Lumen Events', scope: 'product', modules: [], platform: 'salesforce', description: 'Invented event-management product built on Salesforce, used to demonstrate Forge Wiki.' }, 'admin');
  kb.grounding = { kind: 'salesforce', connectionId: sf.id };
  saveKb(ctx, kb);
  const base = `http://127.0.0.1:${simPort}/docs`;
  addSource(ctx, kb, { kind: 'url', url: `${base}/index.html`, maxDepth: 1, pathPrefix: '/docs/', module: 'Events', authority: 'official', label: 'Configuration guide (web)' }, 'admin');
  addSource(ctx, kb, { kind: 'url', url: `${base}/approvals.html`, maxDepth: 0, module: 'Compliance', authority: 'official', label: 'Configuration guide — Approvals (web)' }, 'admin');
  addSource(ctx, kb, { kind: 'file', module: 'Events', authority: 'official', label: 'User guide (.docx)' }, 'admin', { name: 'Lumen-Events-User-Guide.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: makeDocx(USER_GUIDE) });
  addSource(ctx, kb, { kind: 'file', module: 'Events', authority: 'official', label: 'Event field list (.xlsx)' }, 'admin', { name: 'Event-fields.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: makeXlsx('Event fields', FIELD_SHEET) });
  addSource(ctx, kb, { kind: 'confluence', connectionId: conn.id, rootIds: '1001', spaces: 'EVT', maxDepth: 2, module: 'Events', authority: 'internal', label: 'Events team space (Confluence)' }, 'admin');
  addSource(ctx, kb, { kind: 'jira', connectionId: conn.id, jql: 'project = EVT AND issuetype in (Epic, Story, Task)', max: 50, epicField: 'customfield_10008', module: 'Events', label: 'Event implementation work (Jira)' }, 'admin');
  // One client's customisation: its own pages, never mixed into the standard product.
  addSource(ctx, kb, { kind: 'confluence', connectionId: conn.id, rootIds: '2001', spaces: 'CTS', maxDepth: 2, module: 'Events', authority: 'internal', client: 'Contoso', label: 'Contoso customisations (Confluence)' }, 'admin');

  const kb2 = createKb(ctx, { name: 'Ledgerline Invoicing', product: 'Ledgerline', scope: 'module', modules: ['Invoicing'], platform: 'dotnet', description: 'Invented invoicing product built on .NET and SQL Server. No live system is connected: the wiki is documentation-only.' }, 'admin');
  const md = `# Ledgerline Invoicing\n\nLedgerline creates invoices from approved orders every night at 01:00.\n\n## Invoice numbering\n\nInvoice numbers use the pattern INV-YYYY-NNNNN and restart every calendar year.\n\nA credit note always references the invoice it corrects.\n\n## Payment terms\n\nThe default payment term is 30 days and can be changed per customer in the Customer Settings screen.\n`;
  addSource(ctx, kb2, { kind: 'file', authority: 'official', label: 'Invoicing overview (.md)' }, 'admin', { name: 'invoicing-overview.md', mime: 'text/markdown', bytes: Buffer.from(md) });
  return { kbId: kb.id };
}
