// `bun run language:baseline`: record the language guard's baseline, or lower it after a rename.
// It writes a baseline only when the repo is no worse than the one on file; the first run (an empty baseline) records
// today's state. It never raises a count: a new violation is fixed, not recorded.
import { RULES } from "./rules";
import { compareToBaseline, type Counts, countHits, scanRepo } from "./scan";

const ROOT = `${import.meta.dir}/../..`;
const file = `${import.meta.dir}/baseline.json`;

const current: Counts = await Bun.file(file).json().catch(() => ({}));
const actual = countHits(await scanRepo(ROOT, RULES));
const first = Object.keys(current).length === 0;
const { worse } = compareToBaseline(actual, current);
if (!first && worse.length > 0) {
  console.error(`Not recorded: these got worse. Fix them; the baseline never goes up.\n${worse.join("\n")}`);
  process.exit(1);
}
const sorted = Object.fromEntries(Object.keys(actual).sort().map((rule) => [rule, Object.fromEntries(Object.entries(actual[rule]!).sort(([a], [b]) => a.localeCompare(b)))]));
await Bun.write(file, `${JSON.stringify(sorted, null, 2)}\n`);
for (const rule of RULES) {
  const files = Object.values(actual[rule.id] ?? {});
  console.info(`${rule.id.padEnd(20)} ${String(files.reduce((a, b) => a + b, 0)).padStart(5)} lines in ${files.length} files`);
}
