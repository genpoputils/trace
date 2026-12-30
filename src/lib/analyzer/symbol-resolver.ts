import { FileRecord, TraceEntity, TraceRelationship } from '../types/trace';
import { ModuleResolver } from './module-resolver';
import { FileAnalysisOutput, FileExport, SymbolRef, SymbolRoot } from './typescript-adapter';

type Target =
  | { kind: 'entity'; entity: TraceEntity }
  | { kind: 'namespace'; filePath: string }
  | { kind: 'external'; sourceModule: string };

const CALLABLE_KINDS = new Set<TraceEntity['kind']>(['function', 'method', 'component', 'hook', 'class']);

/**
 * Links the symbol references collected per file to concrete entities across the project.
 * A reference that cannot be proven stays unresolved; it is never attached to a guess.
 */
export class SymbolResolver {
  public unresolvedCount = 0;

  private modules: ModuleResolver;
  private exportsByFile = new Map<string, Map<string, FileExport>>();
  /** Class entity ID -> method name -> method entity ID */
  private methodsByClass = new Map<string, Map<string, string>>();

  constructor(
    files: Record<string, FileRecord>,
    private outputs: Record<string, FileAnalysisOutput>,
    private entities: Record<string, TraceEntity>,
    private entitiesByName: Map<string, TraceEntity[]>,
    private registerEntity: (entity: TraceEntity) => void
  ) {
    this.modules = new ModuleResolver(files);
    for (const output of Object.values(outputs)) {
      for (const [methodId, { classId, name }] of output.classMembers) {
        let methods = this.methodsByClass.get(classId);
        if (!methods) this.methodsByClass.set(classId, (methods = new Map()));
        // Overload signatures precede the implementation, so the last one wins
        methods.set(name, methodId);
      }
    }
  }

  /** Returns the linked relationship, or null when it carries no usable information. */
  public link(rel: TraceRelationship): TraceRelationship | null {
    const sourceFile = this.entities[rel.sourceId]?.filePath;
    const ref = sourceFile ? this.outputs[sourceFile]?.symbolRefs.get(rel) : undefined;

    if (ref) return this.linkRef(rel, ref, sourceFile);
    if (rel.targetId.startsWith('__inferred__:')) return this.linkByName(rel);
    return rel;
  }

  private linkRef(rel: TraceRelationship, ref: SymbolRef, sourceFile: string): TraceRelationship | null {
    const root = this.resolveRoot(sourceFile, ref.root, new Set());
    const { target, exact } = this.resolveMember(root, ref.member, new Set());

    if (target?.kind === 'entity') {
      if (ref.mode === 'reference' && !(exact && CALLABLE_KINDS.has(target.entity.kind))) return null;
      if (ref.mode === 'self' && !exact) return null;
      return {
        ...rel,
        targetId: target.entity.id,
        confidence: 'statically_resolved',
        notes: exact
          ? `Statically linked to ${target.entity.name} in ${target.entity.filePath}`
          : `Uses '${ref.label}' through ${target.entity.name} in ${target.entity.filePath}`,
      };
    }

    // Callbacks and inherited members we cannot see are not missing calls
    if (ref.mode === 'reference' || ref.mode === 'self') return null;

    if (target?.kind === 'external') {
      // External JSX (icon sets, UI kits) would flood the graph with boundary nodes
      if (ref.mode === 'jsx') return null;
      return {
        ...rel,
        targetId: this.externalEntity(target.sourceModule, ref.label),
        confidence: 'inferred',
        notes: `Call to external package ${target.sourceModule}`,
      };
    }

    this.unresolvedCount++;
    return {
      ...rel,
      confidence: 'dynamic_unresolved',
      notes:
        ref.root.kind === 'import' && !root
          ? `Could not statically link export '${ref.label}' in module '${ref.root.sourceModule}'`
          : `Unresolved call: ${ref.label}`,
    };
  }

  /** Last resort for undeclared names: accept a project-wide name match only when it is unique. */
  private linkByName(rel: TraceRelationship): TraceRelationship {
    const name = rel.targetId.slice('__inferred__:'.length);
    const matches = (this.entitiesByName.get(name) || []).filter(
      (e) => e.kind === 'function' || e.kind === 'method'
    );
    if (matches.length === 1) {
      return {
        ...rel,
        targetId: matches[0].id,
        confidence: 'inferred',
        notes: `Inferred call matching symbol ${name}`,
      };
    }
    this.unresolvedCount++;
    return {
      ...rel,
      confidence: 'dynamic_unresolved',
      notes:
        matches.length > 1
          ? `Unresolved call: ${name} (${matches.length} symbols share this name)`
          : `Unresolved call: ${name}`,
    };
  }

  private resolveRoot(fromFile: string, root: SymbolRoot, seen: Set<string>): Target | null {
    if (root.kind === 'entity') {
      const entity = this.entities[root.entityId];
      return entity ? { kind: 'entity', entity } : null;
    }
    const resolved = this.modules.resolve(fromFile, root.sourceModule);
    if (resolved.kind === 'external') return { kind: 'external', sourceModule: root.sourceModule };
    if (resolved.kind === 'missing') return null;
    if (root.importedName === '*') return { kind: 'namespace', filePath: resolved.filePath };
    return this.resolveExport(resolved.filePath, root.importedName, seen);
  }

  /** Follows named, default, aliased and `export *` re-exports to the declaring file. */
  private resolveExport(filePath: string, name: string, seen: Set<string>): Target | null {
    const key = `${filePath}\0${name}`;
    if (seen.has(key)) return null;
    seen.add(key);

    const output = this.outputs[filePath];
    if (!output) return null;

    const found = this.exportsOf(filePath, output).get(name);
    if (found) {
      if (found.sourceModule) {
        return this.resolveRoot(
          filePath,
          { kind: 'import', sourceModule: found.sourceModule, importedName: found.localName },
          seen
        );
      }
      const root = found.instanceOf || output.moduleScope.get(found.localName);
      return root ? this.resolveRoot(filePath, root, seen) : null;
    }

    if (name !== 'default') {
      for (const exp of output.exports) {
        if (exp.exportedName !== '*' || !exp.sourceModule) continue;
        const target = this.resolveRoot(
          filePath,
          { kind: 'import', sourceModule: exp.sourceModule, importedName: name },
          seen
        );
        // An external `export *` might or might not provide the name, so it proves nothing
        if (target && target.kind !== 'external') return target;
      }
    }

    // CommonJS modules have no ES exports to consult
    if (output.exports.length === 0) {
      const root = output.moduleScope.get(name);
      if (root) return this.resolveRoot(filePath, root, seen);
    }
    return null;
  }

  private exportsOf(filePath: string, output: FileAnalysisOutput): Map<string, FileExport> {
    let index = this.exportsByFile.get(filePath);
    if (!index) {
      index = new Map();
      for (const exp of output.exports) {
        if (exp.exportedName !== '*') index.set(exp.isDefault ? 'default' : exp.exportedName, exp);
      }
      this.exportsByFile.set(filePath, index);
    }
    return index;
  }

  /**
   * Resolves `target.member`. `exact` is false when only the owner is known, e.g. a method
   * of an object literal: the dependency on the owner is certain, the member is not modelled.
   */
  private resolveMember(
    target: Target | null,
    member: string | undefined,
    seen: Set<string>
  ): { target: Target | null; exact: boolean } {
    if (!target || !member || target.kind === 'external') return { target, exact: true };
    if (target.kind === 'namespace') {
      return { target: this.resolveExport(target.filePath, member, new Set()), exact: true };
    }

    const { entity } = target;
    const output = this.outputs[entity.filePath];

    if (entity.kind === 'interface' || entity.kind === 'type_alias') {
      // The implementation behind an interface is only known at runtime
      return { target: null, exact: false };
    }

    if (seen.has(entity.id)) return { target, exact: false };
    seen.add(entity.id);

    if (entity.kind === 'class') {
      const methodId = this.methodsByClass.get(entity.id)?.get(member);
      if (methodId) return { target: { kind: 'entity', entity: this.entities[methodId] }, exact: true };
    }

    const next =
      entity.kind === 'class' ? output?.baseClasses.get(entity.id) : output?.instanceTypes.get(entity.id);
    if (next) {
      const owner = this.resolveRoot(entity.filePath, next, new Set());
      if (owner?.kind === 'entity') {
        const viaOwner = this.resolveMember(owner, member, seen);
        if (viaOwner.exact && viaOwner.target?.kind === 'entity') return viaOwner;
      }
    }
    return { target, exact: false };
  }

  private externalEntity(sourceModule: string, label: string): string {
    const id = `external#${sourceModule}#${label}`;
    if (!this.entities[id]) {
      this.registerEntity({
        id,
        name: `${sourceModule}.${label}`,
        kind: 'external_api',
        filePath: `node_modules/${sourceModule}`,
        location: { filePath: sourceModule, startLine: 1, endLine: 1, startColumn: 1, endColumn: 1 },
        isExported: true,
        metadata: { package: sourceModule },
      });
    }
    return id;
  }
}
