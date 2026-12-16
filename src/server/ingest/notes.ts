import * as crypto from 'node:crypto';
import type { Ctx } from '../context';
import { addSource, kbPath, listSources, type Kb, type Source } from '../kb';
import { HttpError } from '../util/misc';

/**
 * Release notes sent by other tools (Forge Orgsmith posts one after each sandbox deployment).
 *
 * A note becomes an ordinary Markdown file source with authority "internal" and an origin, so the next wave
 * reads it like any document: its facts get cited, the pages learn about the new field or flow, and the live
 * check stops calling it "in the system but undocumented". Nothing runs automatically: the next wave (or
 * scheduled run) picks it up. A note with the same ref as an earlier one replaces it (the earlier is retired).
 */
export interface NoteInput {
  ref: string;
  title: string;
  markdown: string;
  module?: string;
  tool?: string;
  system?: string;
}

const MAX = 200 * 1024;

export function addReleaseNote(ctx: Ctx, kb: Kb, input: NoteInput, by: string): { source: Source; replaced: string | null; unchanged: boolean } {
  const ref = String(input?.ref ?? '').trim();
  const title = String(input?.title ?? '').trim();
  const md = String(input?.markdown ?? '');
  if (!/^[\w.:/#-]{1,120}$/.test(ref)) throw new HttpError(400, 'ref must be 1-120 letters, digits or . : / # - _ (the sender\'s id for this note).');
  if (!title || title.length > 200) throw new HttpError(400, 'A title of 1-200 characters is needed.');
  if (!md.trim() || Buffer.byteLength(md) > MAX) throw new HttpError(400, `The note must be Markdown of at most ${MAX / 1024} KB.`);
  const tool = String(input.tool ?? 'tool').replace(/[^\w .-]/g, '').slice(0, 40) || 'tool';
  const body = /^#\s/m.test(md) ? md : `# ${title}\n\n${md}`;
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const list = listSources(ctx, kb.id);
  const prev = list.find((s) => !s.retired && s.origin?.ref === ref && s.origin.tool === tool);
  if (prev && prev.kind === 'file' && prev.sha256 === sha) return { source: prev, replaced: null, unchanged: true };
  const name = `${ref.replace(/[^\w.-]+/g, '-').slice(0, 80)}.md`;
  // Only a module this knowledge base already has: a note must not invent modules.
  const module = kb.modules.find((m) => m.toLowerCase() === String(input.module ?? '').trim().toLowerCase());
  const src = addSource(ctx, kb, { kind: 'file', label: `Release note: ${title}`.slice(0, 120), module, authority: 'internal', notes: `Sent by ${tool}${input.system ? ` (${String(input.system).slice(0, 120)})` : ''}.` }, by, { name, bytes: Buffer.from(body, 'utf8'), mime: 'text/markdown' });
  // addSource wrote the list; stamp the origin and retire the note it replaces.
  const after = listSources(ctx, kb.id);
  const me = after.find((s) => s.id === src.id)!;
  me.origin = { tool, ref, system: input.system ? String(input.system).slice(0, 120) : undefined, at: new Date().toISOString() };
  if (prev) after.find((s) => s.id === prev.id)!.retired = true;
  ctx.store.writeJson(kbPath(kb.id, 'sources.json'), after);
  return { source: me, replaced: prev?.id ?? null, unchanged: false };
}

/** Notes that arrived after the last wave started: they are not in the wiki yet. */
export function pendingNotes(ctx: Ctx, kbId: string, lastRunAt: string | null): Source[] {
  return listSources(ctx, kbId).filter((s) => s.origin && !s.retired && (!lastRunAt || s.addedAt > lastRunAt));
}
