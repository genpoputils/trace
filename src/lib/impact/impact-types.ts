import {
  EntityKind,
  RelationshipKind,
  ConfidenceLevel,
  SourceLocation,
} from '../types/trace';

export type ImpactTargetMode = 'entity' | 'file';

export type TestCoverageStatus = 'linked_tests_found' | 'none_found' | 'coverage_unknown';

export interface ImpactPathStep {
  fromEntityId: string;
  fromName: string;
  fromKind: EntityKind;
  toEntityId: string;
  toName: string;
  toKind: EntityKind;
  relationshipKind: RelationshipKind;
  confidence: ConfidenceLevel;
  location?: SourceLocation;
  filePath?: string;
  line?: number;
}

export interface ImpactScoreBreakdown {
  directScore: number;
  transitiveScore: number;
  routeScore: number;
  persistenceScore: number;
  exportedBonus: number;
  totalScore: number;
  directCount: number;
  transitiveCount: number;
  routeCount: number;
  persistenceCount: number;
  isExported: boolean;
  caps: {
    maxDirect: number;
    maxTransitive: number;
    maxRoutes: number;
    maxPersistence: number;
  };
}

export interface VerificationPlanItem {
  id: string;
  category:
    | 'target'
    | 'direct_dependents'
    | 'indirect_dependents'
    | 'routes'
    | 'persistence'
    | 'tests'
    | 'uncertain_links'
    | 'quality_warnings';
  title: string;
  description: string;
  evidence: string[];
  severity: 'low' | 'medium' | 'high' | 'critical';
  targetEntityIds?: string[];
}

export interface ImpactAnalysisOptions {
  targetMode?: ImpactTargetMode;
  maxDepth?: number;
  maxResults?: number;
  includeInferred?: boolean;
  includeDownstream?: boolean;
}
