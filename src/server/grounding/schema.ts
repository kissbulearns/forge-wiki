import type { SysObject, SysSnapshot } from './types';

/**
 * Schema file adapter, for products with no reachable live system from this server (.NET / Java with SQL
 * Server, PostgreSQL or Oracle, or an org export). Accepts:
 *   - SQL DDL: CREATE TABLE / CREATE VIEW statements (columns, inline and table-level foreign keys);
 *   - JSON: { "objects": [{ "name", "label?", "fields": [{ "name", "type", "referenceTo?", "picklist?" }], "recordTypes?" }], "automation?": [...] }
 *     or an array of Salesforce describe results ({ name, fields: [{ name, type, referenceTo, picklistValues }] }).
 * Structure only: INSERT statements and data are ignored.
 */

const ident = (s: string) => s.trim().replace(/^[\["`]|[\]"`]$/g, '').split('.').pop()!.replace(/^[\["`]|[\]"`]$/g, '');

export function parseDdl(sql: string): { objects: SysObject[]; automation: SysSnapshot['automation'] } {
  const text = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const objects: SysObject[] = [];
  const automation: SysSnapshot['automation'] = [];
  const tableRe = /create\s+table\s+(?:if\s+not\s+exists\s+)?([\w."\[\]`]+)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = tableRe.exec(text))) {
    // Find the matching closing parenthesis.
    let depth = 1;
    let i = tableRe.lastIndex;
    for (; i < text.length && depth; i++) depth += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0;
    const body = text.slice(tableRe.lastIndex, i - 1);
    const parts: string[] = [];
    let cur = '';
    let d = 0;
    for (const ch of body) {
      if (ch === '(') d++;
      if (ch === ')') d--;
      if (ch === ',' && !d) {
        parts.push(cur);
        cur = '';
      } else cur += ch;
    }
    parts.push(cur);
    const obj: SysObject = { name: ident(m[1]), fields: [] };
    for (const raw of parts.map((p) => p.trim()).filter(Boolean)) {
      const fk = /^(?:constraint\s+\S+\s+)?foreign\s+key\s*\(([^)]+)\)\s*references\s+([\w."\[\]`]+)/i.exec(raw);
      if (fk) {
        const f = obj.fields.find((x) => x.name.toLowerCase() === ident(fk[1]).toLowerCase());
        if (f) f.referenceTo = [ident(fk[2])];
        continue;
      }
      if (/^(constraint|primary\s+key|unique|check|index|key)\b/i.test(raw)) continue;
      const col = /^([\w"\[\]`]+)\s+([\w]+(?:\s*\([^)]*\))?)/.exec(raw);
      if (!col) continue;
      const ref = /references\s+([\w."\[\]`]+)/i.exec(raw);
      obj.fields.push({ name: ident(col[1]), type: col[2].replace(/\s+/g, '').toLowerCase(), referenceTo: ref ? [ident(ref[1])] : undefined });
    }
    objects.push(obj);
    tableRe.lastIndex = i;
  }
  for (const v of text.matchAll(/create\s+(?:or\s+replace\s+)?view\s+([\w."\[\]`]+)/gi)) objects.push({ name: ident(v[1]), fields: [], label: 'view' });
  for (const p of text.matchAll(/create\s+(?:or\s+(?:replace|alter)\s+)?(procedure|proc|function|trigger)\s+([\w."\[\]`]+)/gi)) automation.push({ name: ident(p[2]), kind: p[1].toLowerCase() === 'proc' ? 'procedure' : p[1].toLowerCase() });
  return { objects, automation };
}

export function parseSchemaFile(fileName: string, bytes: Buffer): SysSnapshot {
  const text = bytes.toString('utf8');
  const base = { adapter: 'schema' as const, takenAt: new Date().toISOString(), unreadable: [] as string[] };
  if (/\.json$/i.test(fileName) || /^\s*[\[{]/.test(text)) {
    const j = JSON.parse(text);
    const list: any[] = Array.isArray(j) ? j : Array.isArray(j.objects) ? j.objects : [];
    if (!list.length) throw new Error('The JSON file has no "objects" list.');
    const objects: SysObject[] = list.map((o) => ({
      name: String(o.name),
      label: o.label ? String(o.label) : undefined,
      fields: (o.fields ?? []).map((f: any) => ({ name: String(f.name), label: f.label, type: String(f.type ?? ''), referenceTo: f.referenceTo?.length ? f.referenceTo.map(String) : undefined, picklist: f.picklist ?? (f.picklistValues?.length ? f.picklistValues.map((v: any) => String(v.value ?? v)) : undefined) })),
      recordTypes: o.recordTypes ?? (o.recordTypeInfos ? o.recordTypeInfos.filter((x: any) => !x.master).map((x: any) => String(x.name)) : undefined),
    }));
    return { ...base, system: `Schema file ${fileName}`, objects, automation: Array.isArray(j.automation) ? j.automation.map((a: any) => ({ name: String(a.name), kind: String(a.kind ?? 'automation'), object: a.object })) : [] };
  }
  const { objects, automation } = parseDdl(text);
  if (!objects.length) throw new Error('No CREATE TABLE or CREATE VIEW statements found in the file.');
  return { ...base, system: `SQL schema file ${fileName}`, objects, automation };
}
