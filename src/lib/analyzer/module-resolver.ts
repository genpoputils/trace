import ts from 'typescript';
import { browserPath as path } from '../utils/browser-path';
import { FileRecord } from '../types/trace';

export type ModuleResolution =
  | { kind: 'file'; filePath: string }
  /** The specifier points inside the repository, but no matching file was analyzed. */
  | { kind: 'missing' }
  | { kind: 'external' };

interface PathMapping {
  /** Directory that `paths` targets are relative to. */
  pathsBase: string;
  paths: [pattern: string, targets: string[]][];
  /** Directory for bare specifiers, only when `baseUrl` is set. */
  baseUrl?: string;
}

const RESOLVE_SUFFIXES = [
  '',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.jsx',
];

const CONFIG_FILE_PATTERN = /^(tsconfig(\..+)?|jsconfig)\.json$/;

/** Prefixes that cannot be npm package names, so they always mean "inside this repository". */
const INTERNAL_PREFIX_PATTERN = /^(@\/|~\/|#)/;

/**
 * Resolves import specifiers to repository files, including `paths` / `baseUrl`
 * aliases declared in tsconfig.json or jsconfig.json.
 */
export class ModuleResolver {
  private configsByDir = new Map<string, string[]>();
  private mappingsByDir = new Map<string, PathMapping[]>();
  private cache = new Map<string, ModuleResolution>();

  constructor(private files: Record<string, FileRecord>) {
    for (const filePath of Object.keys(files)) {
      if (!CONFIG_FILE_PATTERN.test(path.basename(filePath))) continue;
      const dir = path.dirname(filePath);
      const list = this.configsByDir.get(dir);
      if (list) list.push(filePath);
      else this.configsByDir.set(dir, [filePath]);
    }
    // tsconfig.json wins over its siblings (tsconfig.app.json, tsconfig.base.json, ...)
    for (const list of this.configsByDir.values()) {
      list.sort((a, b) => a.length - b.length || a.localeCompare(b));
    }
  }

  public resolve(fromFile: string, specifier: string): ModuleResolution {
    const fromDir = path.dirname(fromFile);
    const key = `${fromDir}\0${specifier}`;
    let result = this.cache.get(key);
    if (!result) {
      result = this.resolveUncached(fromDir, specifier);
      this.cache.set(key, result);
    }
    return result;
  }

  private resolveUncached(fromDir: string, specifier: string): ModuleResolution {
    if (specifier.startsWith('.')) {
      return this.toResolution(this.findFile(path.join(fromDir, specifier)));
    }

    let matchedAlias = false;
    for (const mapping of this.mappingsFor(fromDir)) {
      const match = matchPaths(mapping.paths, specifier);
      if (match) {
        for (const target of match.targets) {
          const found = this.findFile(path.join(mapping.pathsBase, target));
          if (found) return { kind: 'file', filePath: found };
        }
        // A bare "*" pattern matches every package, so it proves nothing on its own
        if (match.pattern !== '*') matchedAlias = true;
      }
      if (mapping.baseUrl !== undefined) {
        const found = this.findFile(path.join(mapping.baseUrl, specifier));
        if (found) return { kind: 'file', filePath: found };
      }
    }

    return matchedAlias || INTERNAL_PREFIX_PATTERN.test(specifier)
      ? { kind: 'missing' }
      : { kind: 'external' };
  }

  private toResolution(filePath: string | null): ModuleResolution {
    return filePath ? { kind: 'file', filePath } : { kind: 'missing' };
  }

  private findFile(basePath: string): string | null {
    const normalized = path.normalize(basePath).replace(/\/$/, '');
    const base = normalized === '.' ? '' : normalized;

    for (const suffix of RESOLVE_SUFFIXES) {
      const candidate = base ? `${base}${suffix}` : suffix.replace(/^\//, '');
      if (candidate && Object.hasOwn(this.files, candidate)) return candidate;
    }

    // ESM TypeScript imports name the emitted file: './db.js' means './db.ts'
    const emitted = /^(.*)\.([cm]?js|jsx)$/.exec(base);
    if (emitted) {
      for (const ext of ['.ts', '.tsx']) {
        if (Object.hasOwn(this.files, emitted[1] + ext)) return emitted[1] + ext;
      }
    }
    return null;
  }

  /** Alias mappings that apply to a directory, nearest config first. */
  private mappingsFor(dir: string): PathMapping[] {
    const cached = this.mappingsByDir.get(dir);
    if (cached) return cached;

    const mappings: PathMapping[] = [];
    for (const configPath of this.configsByDir.get(dir) || []) {
      const mapping = this.readConfig(configPath, new Set());
      if (mapping) mappings.push(mapping);
    }
    const parent = path.dirname(dir);
    if (parent !== dir) mappings.push(...this.mappingsFor(parent));

    this.mappingsByDir.set(dir, mappings);
    return mappings;
  }

  private readConfig(configPath: string, seen: Set<string>): PathMapping | null {
    if (seen.has(configPath)) return null;
    seen.add(configPath);

    // TypeScript's own parser: configs may contain comments and trailing commas
    const { config } = ts.parseConfigFileTextToJson(configPath, this.files[configPath].content);
    if (!config || typeof config !== 'object') return null;

    const configDir = path.dirname(configPath);
    let inherited: PathMapping | null = null;
    const parents: unknown[] = Array.isArray(config.extends) ? config.extends : [config.extends];
    for (const parent of parents) {
      if (typeof parent !== 'string' || !parent.startsWith('.')) continue;
      const base = path.join(configDir, parent);
      const parentPath = [base, `${base}.json`].find((p) => Object.hasOwn(this.files, p));
      if (parentPath) inherited = this.readConfig(parentPath, seen) || inherited;
    }

    const options = config.compilerOptions || {};
    const baseUrl =
      typeof options.baseUrl === 'string' ? path.join(configDir, options.baseUrl) : inherited?.baseUrl;

    if (options.paths && typeof options.paths === 'object') {
      const paths = Object.entries(options.paths as Record<string, unknown>)
        .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
        .map(([pattern, targets]): [string, string[]] => [
          pattern,
          targets.filter((t): t is string => typeof t === 'string'),
        ]);
      return { pathsBase: baseUrl ?? configDir, paths, baseUrl };
    }
    if (inherited) return { ...inherited, baseUrl };
    return baseUrl !== undefined ? { pathsBase: baseUrl, paths: [], baseUrl } : null;
  }
}

/** Same precedence as TypeScript: exact match first, then the longest matching prefix. */
function matchPaths(
  paths: PathMapping['paths'],
  specifier: string
): { pattern: string; targets: string[] } | null {
  let best: { pattern: string; targets: string[]; prefixLength: number } | null = null;

  for (const [pattern, targets] of paths) {
    const star = pattern.indexOf('*');
    if (star === -1) {
      if (pattern === specifier) return { pattern, targets };
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      (!best || prefix.length > best.prefixLength)
    ) {
      const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      best = {
        pattern,
        targets: targets.map((t) => t.replace('*', () => matched)),
        prefixLength: prefix.length,
      };
    }
  }
  return best;
}
