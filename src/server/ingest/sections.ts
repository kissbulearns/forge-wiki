/**
 * Splits normalized Markdown into sections at its headings. The heading tree is the source's table of
 * contents: the coverage gate later requires every substantive section to end up on a page or as a named gap.
 */

export interface Section {
  /** Stable within a normalization: index-based path such as "1.3.2". */
  key: string;
  level: number;
  title: string;
  /** Titles from the top down to this section. */
  trail: string[];
  slug: string;
  /** The section's own text (without its sub-sections). */
  body: string;
  chars: number;
}

export const slugify = (s: string): string =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'section';

export function splitSections(markdown: string): Section[] {
  const lines = markdown.split('\n');
  const out: Section[] = [];
  const counters: number[] = [];
  const trail: string[] = [];
  let cur: Section | undefined;
  let body: string[] = [];
  let inFence = false;
  const flush = () => {
    if (cur) {
      cur.body = body.join('\n').replace(/\n{3,}/g, '\n\n').trim();
      cur.chars = cur.body.length;
      out.push(cur);
    }
    body = [];
  };
  for (const line of lines) {
    if (line.startsWith('```')) inFence = !inFence;
    const m = !inFence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      flush();
      const level = m[1].length;
      counters.length = level;
      for (let i = 0; i < level; i++) counters[i] ??= 0;
      counters[level - 1]++;
      trail.length = level - 1;
      trail[level - 1] = m[2].trim();
      cur = { key: counters.map((n) => n || 1).join('.'), level, title: m[2].trim(), trail: trail.filter(Boolean), slug: slugify(m[2]), body: '', chars: 0 };
    } else body.push(line);
  }
  flush();
  if (!out.length && markdown.trim()) out.push({ key: '1', level: 1, title: 'Document', trail: ['Document'], slug: 'document', body: markdown.trim(), chars: markdown.trim().length });
  return out;
}

/** Collapse whitespace and typographic quotes so a quote can be found in its source reliably. */
export const squash = (s: string): string =>
  s
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\*\*|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
