// Built-in link profiles for stacks the engine does not read natively (SCOPE-137 FR-005).
//
// JS/TS is read natively (imports resolved, Drizzle parsed — Confirmed). Every
// other stack the kit offers is read through a profile: how imports, route
// declarations, data access and env vars look in that language. The profile is
// written into the project's SCOPE-127 stack adapter as a `## Change Impact links`
// section (where a project can extend it); this file is its default. Links from
// a profile are Likely until that adapter passes its proof fixture (FR-014).

// [SCOPE 137 / T007] BEGIN — Built-in language link profiles (FR-005)
// MODIFIED-BY: [SCOPE 137 / T015] — class-level route bases (ASP.NET [Route], Spring @RequestMapping), found by the C# proof fixture
// MODIFIED-BY: [SCOPE 162 / T005] — symbols patterns for the Project Reference (SPEC-162 FR-003)
/**
 * Each profile: extensions; import token patterns (group 1 = module path);
 * route declaration patterns (method group or fixed method, path group);
 * data write/read patterns (group 1 = table or model name); env var patterns.
 * Route paths use `{id}` or `:id`; both are normalized to `:id` for matching.
 * A route marked `base` is a class-level prefix: `relative` joins it to method
 * routes that do not start with `/` (ASP.NET), `always` joins it to every one (Spring).
 *
 * `symbols` (SPEC-162 FR-003) finds declarations for the Project Reference, never links:
 * group 1 is the indent; `name` the name group; `kind` a fixed kind or `kindGroup` a group;
 * `heritage` a group holding the text after the name (extends/implements, or a `:` list);
 * `extends` a group listing base types; `parent` a receiver type group (Go); `ext` limits a
 * pattern to one extension; `heritageKind` marks a line naming the enclosing type's bases (VB).
 * The Change Impact engine never reads `symbols`.
 */
export const LANGUAGE_PROFILES = {
  python: {
    extensions: ['.py'],
    imports: [/^\s*from\s+([\w.]+)\s+import\b/gm, /^\s*import\s+([\w.]+)/gm],
    routes: [
      { re: /@\w+\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g, method: 1, path: 2 },
      { re: /\bpath\(\s*['"]([^'"]*)['"]/g, method: null, path: 1, prefix: '/' },
    ],
    dataWrite: [/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?(\w+)/gi, /session\.add\(\s*(\w+)\(/g, /\b(\w+)\.objects\.(?:create|update|bulk_create|filter\([^)]*\)\.(?:update|delete))/g],
    dataRead: [/\b(?:FROM|JOIN)\s+["`]?(\w+)/gi, /\.query\(\s*(\w+)\s*\)/g, /\b(\w+)\.objects\.(?:get|filter|all|exclude)\b/g, /__tablename__\s*=\s*['"](\w+)['"]/g],
    env: [/os\.environ(?:\.get)?\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g, /os\.environ\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/g, /os\.getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g],
    symbols: [
      { re: /^([ \t]*)class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/gm, kind: 'class', name: 2, extends: 3 },
      { re: /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm, kind: 'function', name: 2 },
      { re: /^()([A-Z][A-Z0-9_]*)\s*(?::[^=\n]+)?=(?!=)/gm, kind: 'const', name: 2 },
    ],
  },
  ruby: {
    extensions: ['.rb'],
    imports: [/^\s*require(?:_relative)?\s+['"]([^'"]+)['"]/gm],
    routes: [{ re: /^\s*(get|post|put|patch|delete)\s+['"]([^'"]+)['"]/gm, method: 1, path: 2 }],
    dataWrite: [/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?(\w+)/gi, /\b([A-Z]\w+)\.(?:create!?|update(?:_all)?!?|destroy(?:_all)?|delete_all|insert_all)\b/g],
    dataRead: [/\b(?:FROM|JOIN)\s+["`]?(\w+)/gi, /\b([A-Z]\w+)\.(?:find(?:_by)?|where|all|first|last|pluck)\b/g],
    env: [/ENV\[\s*['"]([A-Z][A-Z0-9_]{2,})['"]\s*\]/g, /ENV\.fetch\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g],
    symbols: [
      { re: /^([ \t]*)class\s+([A-Z]\w*(?:::[A-Z]\w*)*)(?:[ \t]*<[ \t]*([A-Z][\w:]*))?/gm, kind: 'class', name: 2, extends: 3 },
      { re: /^([ \t]*)module\s+([A-Z]\w*(?:::[A-Z]\w*)*)/gm, kind: 'module', name: 2 },
      { re: /^([ \t]*)def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/gm, kind: 'function', name: 2 },
      { re: /^()([A-Z][A-Z0-9_]*)[ \t]*=(?!=)/gm, kind: 'const', name: 2 },
    ],
  },
  go: {
    extensions: ['.go'],
    imports: [/^\s*(?:import\s+)?(?:\w+\s+)?"([\w./-]+)"\s*$/gm],
    routes: [{ re: /\.(GET|POST|PUT|PATCH|DELETE)\(\s*"([^"]+)"/g, method: 1, path: 2 }, { re: /HandleFunc\(\s*"([^"]+)"/g, method: null, path: 1 }],
    dataWrite: [/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?(\w+)/gi, /\.Table\(\s*"(\w+)"\s*\)\.(?:Create|Update|Delete)/g],
    dataRead: [/\b(?:FROM|JOIN)\s+["`]?(\w+)/gi, /\.Table\(\s*"(\w+)"\s*\)/g],
    env: [/os\.Getenv\(\s*"([A-Z][A-Z0-9_]{2,})"/g, /os\.LookupEnv\(\s*"([A-Z][A-Z0-9_]{2,})"/g],
    symbols: [
      { re: /^()func[ \t]*\([ \t]*(?:[A-Za-z_]\w*[ \t]+)?\*?[ \t]*([A-Za-z_]\w*)(?:\[[^\]]*\])?[ \t]*\)[ \t]*([A-Za-z_]\w*)[ \t]*[[(]/gm, kind: 'method', parent: 2, name: 3 },
      { re: /^()func[ \t]+([A-Za-z_]\w*)[ \t]*[[(]/gm, kind: 'function', name: 2 },
      { re: /^()type[ \t]+([A-Za-z_]\w*)(?:\[[^\]]*\])?[ \t]+struct\b/gm, kind: 'struct', name: 2 },
      { re: /^()type[ \t]+([A-Za-z_]\w*)(?:\[[^\]]*\])?[ \t]+interface\b/gm, kind: 'interface', name: 2 },
      { re: /^()const[ \t]+([A-Za-z_]\w*)\b/gm, kind: 'const', name: 2 },
      { re: /^()var[ \t]+([A-Za-z_]\w*)\b/gm, kind: 'variable', name: 2 },
    ],
  },
  java: {
    extensions: ['.java', '.kt'],
    imports: [/^\s*import\s+(?:static\s+)?([\w.]+)\s*;?\s*$/gm],
    routes: [{ re: /@(Get|Post|Put|Patch|Delete)Mapping\(\s*(?:value\s*=\s*)?"([^"]+)"/g, method: 1, path: 2 }, { re: /@RequestMapping\(\s*(?:value\s*=\s*)?"([^"]+)"/g, method: null, path: 1, base: 'always' }],
    dataWrite: [/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?(\w+)/gi, /@Table\(\s*name\s*=\s*"(\w+)"/g],
    dataRead: [/\b(?:FROM|JOIN)\s+["`]?(\w+)/gi, /JpaRepository<\s*(\w+)\s*,/g],
    env: [/System\.getenv\(\s*"([A-Z][A-Z0-9_]{2,})"/g],
    symbols: [
      { re: /^([ \t]*)(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed|strictfp|open|data|inner|internal|enum|annotation|value)[ \t]+)*(class|interface|enum|record|object)[ \t]+([A-Za-z_]\w*)([^\x7b\n]*)/gm, kindGroup: 2, name: 3, heritage: 4 },
      { re: /^([ \t]*)(?:(?:public|private|protected|internal|override|open|abstract|suspend|inline|operator|infix|tailrec|external)[ \t]+)*fun[ \t]+(?:<[^>\n]+>[ \t]*)?(?:[\w.]+\.)?([A-Za-z_]\w*)[ \t]*\(/gm, kind: 'function', name: 2, ext: '.kt' },
      { re: /^([ \t]+)(?:@\w+(?:\([^)\n]*\))?[ \t]+)*(?:(?:public|private|protected|static|final|abstract|synchronized|native)[ \t]+)+(?:<[^>\n]+>[ \t]+)?[\w<>[\],.?]+[ \t]+([A-Za-z_]\w*)[ \t]*\(/gm, kind: 'function', name: 2, ext: '.java' },
    ],
  },
  php: {
    extensions: ['.php'],
    imports: [/^\s*use\s+([\w\\]+)\s*;/gm, /require(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/g],
    routes: [{ re: /Route::(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g, method: 1, path: 2 }],
    dataWrite: [/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?(\w+)/gi, /DB::table\(\s*['"](\w+)['"]\s*\)->(?:insert|update|delete)/g, /\b([A-Z]\w+)::(?:create|update|destroy)\(/g],
    dataRead: [/\b(?:FROM|JOIN)\s+["`]?(\w+)/gi, /DB::table\(\s*['"](\w+)['"]/g, /\b([A-Z]\w+)::(?:find|where|all|first)\(/g, /protected\s+\$table\s*=\s*['"](\w+)['"]/g],
    env: [/env\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g, /getenv\(\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g],
    symbols: [
      { re: /^([ \t]*)(?:(?:abstract|final|readonly)[ \t]+)*(class|interface|trait|enum)[ \t]+([A-Za-z_]\w*)([^\x7b\n]*)/gm, kindGroup: 2, name: 3, heritage: 4 },
      { re: /^([ \t]*)(?:(?:public|private|protected|static|abstract|final)[ \t]+)*function[ \t]+&?[ \t]*([A-Za-z_]\w*)[ \t]*\(/gm, kind: 'function', name: 2 },
    ],
  },
  csharp: {
    extensions: ['.cs', '.vb'],
    imports: [/^\s*using\s+(?:static\s+)?([\w.]+)\s*;/gm, /^\s*Imports\s+([\w.]+)/gm],
    routes: [{ re: /\[Http(Get|Post|Put|Patch|Delete)\(\s*"([^"]*)"/g, method: 1, path: 2 }, { re: /\[Route\(\s*"([^"]+)"/g, method: null, path: 1, base: 'relative' }, { re: /\.Map(Get|Post|Put|Patch|Delete)\(\s*"([^"]+)"/g, method: 1, path: 2 }],
    dataWrite: [/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["`\[]?(\w+)/gi, /\.(\w+)\.(?:Add|AddRange|Update|Remove|RemoveRange)\(/g],
    dataRead: [/\b(?:FROM|JOIN)\s+["`\[]?(\w+)/gi, /DbSet<\s*(\w+)\s*>/g, /\[Table\(\s*"(\w+)"/g],
    env: [/Environment\.GetEnvironmentVariable\(\s*"([A-Z][A-Z0-9_]{2,})"/g],
    symbols: [
      { re: /^([ \t]*)(?:\[[^\]\n]*\][ \t]*)*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new|file)[ \t]+)*(class|interface|struct|enum|record)[ \t]+([A-Za-z_]\w*)(?:<[^>\n]*>)?([^\x7b\n;]*)/gm, kindGroup: 2, name: 3, heritage: 4, ext: '.cs' },
      { re: /^([ \t]+)(?:(?:public|private|protected|internal|static|override|virtual|abstract|sealed|async|extern|unsafe|new|partial|readonly)[ \t]+)+(?:<[^>\n]+>[ \t]+)?[\w<>[\],.?]+[ \t]+([A-Za-z_]\w*)[ \t]*(?:<[^>\n]*>)?[ \t]*\(/gm, kind: 'function', name: 2, ext: '.cs' },
      { re: /^([ \t]*)(?:(?:Public|Private|Protected|Friend|Shared|Partial|MustInherit|NotInheritable|Shadows)[ \t]+)*(Class|Module|Interface|Structure|Enum)[ \t]+([A-Za-z_]\w*)/gim, kindGroup: 2, name: 3, ext: '.vb' },
      { re: /^([ \t]*)(?:(?:Public|Private|Protected|Friend|Shared|Overrides|Overridable|Overloads|MustOverride|NotOverridable|Shadows|Async|Iterator|Partial)[ \t]+)*(?:Sub|Function)[ \t]+([A-Za-z_]\w*)/gim, kind: 'function', name: 2, ext: '.vb' },
      { re: /^([ \t]*)(Inherits|Implements)[ \t]+([\w.]+(?:[ \t]*,[ \t]*[\w.]+)*)/gim, heritageKind: 2, heritage: 3, ext: '.vb' },
    ],
  },
};

/** The profile for a file, by extension, or null when no profile reads it. */
export function profileFor(file) {
  for (const [lang, p] of Object.entries(LANGUAGE_PROFILES)) {
    if (p.extensions.some((e) => file.toLowerCase().endsWith(e))) return { lang, ...p };
  }
  return null;
}

/** Every extension some profile reads. */
export const PROFILE_EXT = Object.values(LANGUAGE_PROFILES).flatMap((p) => p.extensions);
// [SCOPE 137 / T007] END
