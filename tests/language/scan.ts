// The language guard's engine (bobobox-pms-architecture/knowledge/00-source-of-truth/ubiquitous-language.md). Pure
// functions plus one repo walker, so the guard's own behaviour is tested (scan.test.ts). Tests only: Bun APIs are fine.
// ponytail: this file is copied into each repo that has a guard (PMS, Access Platform); make it a shared package if a third needs it.

export interface Rule {
  id: string;
  /** The glossary's word to use instead; shown when the rule fires. */
  prefer: string;
  /** Matched per line against the file's content. */
  pattern?: RegExp;
  /** Matched against the file's path: flags the whole file (line 0). */
  pathPattern?: RegExp;
  /** Only these paths are scanned (default: all scanned files). */
  include?: RegExp;
  exclude?: RegExp;
  /** A match that is fine because it is a defined term that merely contains the word. */
  allowMatch?: RegExp;
  /** A whole line that is fine (e.g. a contract event name at the boundary, or a "formerly" note). */
  exemptLine?: RegExp;
  /** Skip comment lines: for rules about text that is shown to people. */
  skipComments?: boolean;
}
export interface Hit {
  rule: string;
  file: string;
  line: number;
  text: string;
}
/** rule id → file → number of matching lines. */
export type Counts = Record<string, Record<string, number>>;

const COMMENT = /^\s*(\/\/|\*|\/\*|\{\/\*|<!--)/;
const globally = (re: RegExp) => new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);

export function scanText(file: string, text: string, rules: Rule[]): Hit[] {
  const hits: Hit[] = [];
  for (const rule of rules) {
    if ((rule.include && !rule.include.test(file)) || rule.exclude?.test(file)) continue;
    if (rule.pathPattern?.test(file)) hits.push({ rule: rule.id, file, line: 0, text: file });
    if (!rule.pattern) continue;
    const pattern = globally(rule.pattern);
    text.split("\n").forEach((line, i) => {
      if (rule.skipComments && COMMENT.test(line)) return;
      if (rule.exemptLine?.test(line) || line.includes(`language-allow(${rule.id})`)) return;
      const bad = [...line.matchAll(pattern)].some((m) => !rule.allowMatch?.test(m[0]));
      if (bad) hits.push({ rule: rule.id, file, line: i + 1, text: line.trim().slice(0, 160) });
    });
  }
  return hits;
}

export function countHits(hits: Hit[]): Counts {
  const counts: Counts = {};
  for (const h of hits) {
    counts[h.rule] ??= {};
    counts[h.rule]![h.file] = (counts[h.rule]![h.file] ?? 0) + 1;
  }
  return counts;
}

/**
 * The ratchet: a file may have no more matching lines than the baseline records, and a baseline entry that is no longer
 * true is itself a failure ("stale"), so the baseline can only go down and never rots.
 */
export function compareToBaseline(actual: Counts, baseline: Counts): { worse: string[]; stale: string[] } {
  const worse: string[] = [];
  const stale: string[] = [];
  for (const rule of new Set([...Object.keys(actual), ...Object.keys(baseline)])) {
    for (const file of new Set([...Object.keys(actual[rule] ?? {}), ...Object.keys(baseline[rule] ?? {})])) {
      const now = actual[rule]?.[file] ?? 0;
      const allowed = baseline[rule]?.[file] ?? 0;
      if (now > allowed) worse.push(`${rule} ${file}: ${now} (baseline ${allowed})`);
      if (now < allowed) stale.push(`${rule} ${file}: ${now} (baseline ${allowed})`);
    }
  }
  return { worse: worse.sort(), stale: stale.sort() };
}

// ---- the repo walker ---------------------------------------------------------------------------------------------------

const TEXT = /\.(ts|tsx|mjs|md|css|json)$|(^|\/)\.env\.example$/;
const SKIP =
  /(^|\/)(node_modules|\.next|var)\/|(^|\/)(bun\.lock|package-lock\.json|tsconfig\.tsbuildinfo)$|^db\/migrations\/meta\//;

/** Tracked and new (not yet added) text files, so a file is checked before it is committed. Never reads .env. */
function listFiles(root: string): string[] {
  const out = Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
  }).stdout.toString();
  return out.split("\n").filter((f) => f && TEXT.test(f) && !SKIP.test(f));
}

export async function scanRepo(root: string, rules: Rule[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const file of listFiles(root)) {
    const f = Bun.file(`${root}/${file}`);
    if (!(await f.exists())) continue; // listed but deleted in the working tree
    hits.push(...scanText(file, await f.text(), rules));
  }
  return hits;
}
