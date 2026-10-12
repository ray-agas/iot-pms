// Layer rules for the Access Platform (consistency plan C3). It is not a full domain model on purpose
// (docs/ai-context.md), but its layers still hold:
//   - the domain imports nothing;
//   - pages and components never touch the database or the vendor's HTTP client (the webhook intake route may store);
//   - the contract layer and the scripts never use the staff pages' views (application/dashboard).
// Pure: a map of repo-relative path → source text in, violations out. Imports come from TypeScript's own scanner,
// so `import type` counts too.
import { dirname, join, normalize } from "node:path/posix";

import ts from "typescript";

export interface Violation {
  file: string;
  import: string;
  rule: string;
}

const strip = (p: string) => p.replace(/\.(ts|tsx|js)$/, "").replace(/\/index$/, "");
const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

function target(file: string, spec: string): { path?: string; pkg?: string } {
  if (spec.startsWith("@/")) return { path: strip(`src/${spec.slice(2)}`) };
  if (spec.startsWith(".")) return { path: strip(normalize(join(dirname(file), spec))) };
  return { pkg: spec };
}

function broken(file: string, spec: string): string | undefined {
  const t = target(file, spec);
  if (under(file, "src/server/domain")) {
    if (t.pkg || !under(t.path!, "src/server/domain")) return "the domain imports nothing";
    return undefined;
  }
  if (!t.path) return undefined;
  const page = under(file, "src/app") || under(file, "src/components");
  if (page && under(t.path, "src/server/storage") && !under(file, "src/app/api/webhooks"))
    return "pages and components never touch the database";
  if (page && (t.path === "src/server/igloohome/client" || t.path === "src/server/igloohome/token"))
    return "pages and components never call the vendor directly";
  if (
    (under(file, "src/server/access-platform") || under(file, "scripts")) &&
    t.path === "src/server/application/dashboard"
  )
    return "the contract layer and the scripts never use the staff pages' views";
  return undefined;
}

export function violations(files: Record<string, string>): Violation[] {
  const found: Violation[] = [];
  for (const [file, source] of Object.entries(files)) {
    for (const ref of ts.preProcessFile(source, true, true).importedFiles) {
      const rule = broken(file, ref.fileName);
      if (rule) found.push({ file, import: ref.fileName, rule });
    }
  }
  return found;
}
