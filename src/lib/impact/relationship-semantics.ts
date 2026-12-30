import { RelationshipKind } from '../types/trace';

export interface RelationshipSemantics {
  kind: RelationshipKind;
  isUpstreamDependent: boolean; // Does source depend on target? If target changes, is source affected?
  isDownstreamContext: boolean; // Does source invoke/consume target downstream?
  directionLabel: string;
  description: string;
  notes: string;
}

/**
 * Explicit relationship semantics for change impact analysis.
 *
 * For a confirmed upstream dependency:
 * When relationship exists between sourceId and targetId, changing targetId
 * identifies sourceId as a potential dependent (e.g. caller -> callee).
 */
export const RELATIONSHIP_SEMANTICS: Record<RelationshipKind, RelationshipSemantics> = {
  calls: {
    kind: 'calls',
    isUpstreamDependent: true,
    isDownstreamContext: true,
    directionLabel: 'Source calls Target',
    description: 'Call site execution dependency',
    notes: 'The caller depends on the callee signature and runtime behavior.',
  },
  routes_to: {
    kind: 'routes_to',
    isUpstreamDependent: true,
    isDownstreamContext: false,
    directionLabel: 'Route routes to Target handler',
    description: 'HTTP route to handler dispatch',
    notes: 'The route entry point relies on the target handler.',
  },
  imports: {
    kind: 'imports',
    isUpstreamDependent: true,
    isDownstreamContext: false,
    directionLabel: 'Source imports Target',
    description: 'Static module import binding',
    notes: 'Source file/module binds to target symbol.',
  },
  references: {
    kind: 'references',
    isUpstreamDependent: true,
    isDownstreamContext: false,
    directionLabel: 'Source references Target',
    description: 'Identifier usage or type reference',
    notes: 'Source references target identifier in expression or type position.',
  },
  inherits: {
    kind: 'inherits',
    isUpstreamDependent: true,
    isDownstreamContext: false,
    directionLabel: 'Source inherits from Target',
    description: 'Class or interface inheritance',
    notes: 'Subclass or derived type depends on base type definition.',
  },
  implements: {
    kind: 'implements',
    isUpstreamDependent: true,
    isDownstreamContext: false,
    directionLabel: 'Source implements Target',
    description: 'Interface contract implementation',
    notes: 'Concrete implementation must conform to target interface contract.',
  },
  reads_from: {
    kind: 'reads_from',
    isUpstreamDependent: true,
    isDownstreamContext: true,
    directionLabel: 'Source reads from Target',
    description: 'State, variable, or database read',
    notes: 'Source reads target state; state mutations or schema changes impact reader.',
  },
  writes_to: {
    kind: 'writes_to',
    isUpstreamDependent: false,
    isDownstreamContext: true,
    directionLabel: 'Source writes to Target',
    description: 'State or sink mutation',
    notes: 'Source mutates target; excluded from upstream dependent traversal because mutator does not depend on sink.',
  },
  defines: {
    kind: 'defines',
    isUpstreamDependent: false,
    isDownstreamContext: false,
    directionLabel: 'Source defines Target',
    description: 'AST parent-child definition',
    notes: 'Structural containment (e.g. file defines symbol); excluded from impact traversal to prevent false sibling cascading.',
  },
  data_flow: {
    kind: 'data_flow',
    isUpstreamDependent: false,
    isDownstreamContext: false,
    directionLabel: 'Data flows between entities',
    description: 'Data flow step',
    notes: 'Tracked by execution path and data flow engines; excluded from static impact traversal to prevent duplicate chains.',
  },
};

/**
 * Returns true if the relationship kind represents a valid upstream dependency
 * where modifying the target impacts the source.
 */
export function isUpstreamDependentKind(kind: RelationshipKind): boolean {
  return Boolean(RELATIONSHIP_SEMANTICS[kind]?.isUpstreamDependent);
}

/**
 * Returns true if the relationship represents a valid downstream context
 * (target is consumed/called by source).
 */
export function isDownstreamContextKind(kind: RelationshipKind): boolean {
  return Boolean(RELATIONSHIP_SEMANTICS[kind]?.isDownstreamContext);
}
