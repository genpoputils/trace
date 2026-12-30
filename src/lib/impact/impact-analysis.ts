import {
  ProjectAnalysis,
  TraceEntity,
  TraceRelationship,
  ImpactReport,
  ImpactItem,
  ImpactPathStep,
  ImpactScoreBreakdown,
  TestCoverageStatus,
  VerificationPlanItem,
  ImpactAnalysisOptions,
  ImpactTargetMode,
} from '../types/trace';
import {
  isUpstreamDependentKind,
  isDownstreamContextKind,
  RELATIONSHIP_SEMANTICS,
} from './relationship-semantics';

interface VisitedRecord {
  distance: number;
  shortestPath: ImpactPathStep[];
  alternativePaths: ImpactPathStep[][];
  isInferred: boolean;
}

export class ImpactAnalysisService {
  // Pre-indexed adjacency structures for O(1) lookups during traversal
  private confirmedInboundIndex: Map<string, TraceRelationship[]> = new Map();
  private inferredInboundIndex: Map<string, TraceRelationship[]> = new Map();
  private outboundIndex: Map<string, TraceRelationship[]> = new Map();
  private unresolvedRelationships: TraceRelationship[] = [];

  constructor(private analysis: ProjectAnalysis) {
    this.buildIndexes();
  }

  /**
   * Build adjacency lookup indexes in O(V + E) time with deterministic ordering
   */
  private buildIndexes(): void {
    // Sort relationships deterministically upfront by stable ID
    const sortedRels = [...this.analysis.relationships].sort((a, b) =>
      a.id.localeCompare(b.id)
    );

    for (const rel of sortedRels) {
      if (rel.confidence === 'dynamic_unresolved') {
        this.unresolvedRelationships.push(rel);
        continue;
      }

      // Check if relationship establishes upstream dependency (source depends on target)
      if (isUpstreamDependentKind(rel.kind)) {
        if (rel.confidence === 'inferred') {
          const list = this.inferredInboundIndex.get(rel.targetId) || [];
          list.push(rel);
          this.inferredInboundIndex.set(rel.targetId, list);
        } else {
          // Statically resolved or locally established
          const list = this.confirmedInboundIndex.get(rel.targetId) || [];
          list.push(rel);
          this.confirmedInboundIndex.set(rel.targetId, list);
        }
      }

      // Check if relationship establishes downstream context (source consumes/calls target)
      if (isDownstreamContextKind(rel.kind)) {
        const list = this.outboundIndex.get(rel.sourceId) || [];
        list.push(rel);
        this.outboundIndex.set(rel.sourceId, list);
      }
    }
  }

  /**
   * Analyze the change impact blast radius for a single symbol entity
   */
  public analyzeImpact(
    targetEntityId: string,
    options: ImpactAnalysisOptions = {}
  ): ImpactReport {
    const target = this.analysis.entities[targetEntityId];
    if (!target) {
      return this.buildUnknownTargetReport(targetEntityId, 'entity');
    }

    // Changing a class changes its methods, so their callers depend on it too
    const roots = [target];
    if (target.kind === 'class') {
      for (const rel of this.analysis.relationships) {
        const member = this.analysis.entities[rel.targetId];
        if (rel.kind === 'defines' && rel.sourceId === target.id && member) roots.push(member);
      }
    }
    return this.executeTraversal(roots, 'entity', target, options);
  }

  /**
   * Analyze the change impact blast radius for an entire source file
   */
  public analyzeFileImpact(
    filePath: string,
    options: ImpactAnalysisOptions = {}
  ): ImpactReport {
    const normalizedTarget = filePath.replace(/\\/g, '/');
    const fileEntities = Object.values(this.analysis.entities)
      .filter((e) => e.filePath.replace(/\\/g, '/') === normalizedTarget)
      .sort((a, b) => a.id.localeCompare(b.id));

    if (fileEntities.length === 0) {
      return {
        targetEntityId: filePath,
        targetName: filePath.split('/').pop() || filePath,
        targetKind: 'file',
        targetMode: 'file',
        targetFilePath: filePath,
        isExported: false,
        blastRadiusScore: 0,
        overallSeverity: 'low',
        scoreBreakdown: this.computeScoreBreakdown(0, 0, 0, 0, false),
        directImpacts: [],
        transitiveImpacts: [],
        affectedRoutes: [],
        affectedTests: [],
        affectedDbQueries: [],
        possibleImpacts: [],
        downstreamDependencies: [],
        testCoverageStatus: 'coverage_unknown',
        testCoverageExplanation:
          'No analyzed code symbols were found for this file. It may be skipped, empty, or contain only non-analyzed syntax.',
        verificationPlan: [],
        completeness: this.analysis.isPartial ? 'partial' : 'limited',
        limitations: [
          `No represented symbols found in '${filePath}'.`,
          ...(this.analysis.limitations || []),
        ],
        truncated: false,
        maxDepthReached: false,
        analyzedRevision: this.analysis.gitMetadata?.commitSha,
        summary: `File '${filePath}' contains no analyzed code symbols in the current repository graph.`,
      };
    }

    const anyExported = fileEntities.some((e) => e.isExported);
    const fileName = filePath.split('/').pop() || filePath;
    const representativeTarget: TraceEntity = {
      id: filePath,
      name: fileName,
      kind: 'file',
      filePath,
      location: fileEntities[0]?.location || {
        filePath,
        startLine: 1,
        endLine: 1,
        startColumn: 1,
        endColumn: 1,
      },
      isExported: anyExported,
    };

    return this.executeTraversal(
      fileEntities,
      'file',
      representativeTarget,
      options,
      normalizedTarget
    );
  }

  /**
   * Core deterministic BFS impact traversal
   */
  private executeTraversal(
    rootEntities: TraceEntity[],
    targetMode: ImpactTargetMode,
    targetInfo: TraceEntity,
    options: ImpactAnalysisOptions,
    excludedFilePath?: string
  ): ImpactReport {
    const maxDepth = options.maxDepth ?? 6;
    const maxResults = options.maxResults ?? 250;

    const rootIds = new Set(rootEntities.map((r) => r.id));
    const visitedConfirmed = new Map<string, VisitedRecord>();
    const visitedInferred = new Map<string, VisitedRecord>();

    let maxDepthReached = false;
    let truncated = false;
    let truncationReason: string | undefined;

    // Queue item: [entityId, currentDistance, shortestPath, isInferredChain]
    interface QueueItem {
      id: string;
      distance: number;
      path: ImpactPathStep[];
    }

    // -------------------------------------------------------------
    // Phase 1: Traverse confirmed upstream dependencies (static/local)
    // -------------------------------------------------------------
    const queue: QueueItem[] = [];

    // Initialize queue from all root entities
    for (const root of rootEntities) {
      queue.push({ id: root.id, distance: 0, path: [] });
    }

    while (queue.length > 0) {
      const current = queue.shift()!;

      if (current.distance >= maxDepth) {
        // Only a limit if something was actually left unexplored
        maxDepthReached ||= (this.confirmedInboundIndex.get(current.id) || []).some(
          (rel) =>
            this.analysis.entities[rel.sourceId] &&
            !rootIds.has(rel.sourceId) &&
            !visitedConfirmed.has(rel.sourceId)
        );
        continue;
      }

      if (visitedConfirmed.size >= maxResults) {
        truncated = true;
        truncationReason = `Result cap (${maxResults}) reached during traversal.`;
        break;
      }

      const inbound = this.confirmedInboundIndex.get(current.id) || [];
      // Deterministic iteration over inbound relationships
      for (const rel of inbound) {
        const caller = this.analysis.entities[rel.sourceId];
        if (!caller) continue;

        // In file-level mode, exclude entities within the same target file from external impact
        if (
          excludedFilePath &&
          caller.filePath.replace(/\\/g, '/') === excludedFilePath
        ) {
          continue;
        }

        // Avoid self-dependency or loops to root
        if (rootIds.has(caller.id)) continue;

        const nextDistance = current.distance + 1;
        const currentTargetEntity =
          this.analysis.entities[current.id] || targetInfo;

        const step: ImpactPathStep = {
          fromEntityId: caller.id,
          fromName: caller.name,
          fromKind: caller.kind,
          toEntityId: current.id,
          toName: currentTargetEntity.name,
          toKind: currentTargetEntity.kind,
          relationshipKind: rel.kind,
          confidence: rel.confidence,
          location: rel.location,
          filePath: caller.filePath,
          line: caller.location?.startLine,
        };

        const newPath = [...current.path, step];

        if (!visitedConfirmed.has(caller.id)) {
          visitedConfirmed.set(caller.id, {
            distance: nextDistance,
            shortestPath: newPath,
            alternativePaths: [],
            isInferred: false,
          });

          queue.push({
            id: caller.id,
            distance: nextDistance,
            path: newPath,
          });
        } else {
          const record = visitedConfirmed.get(caller.id)!;
          // Preserve alternative path up to cap of 3
          if (record.alternativePaths.length < 3) {
            record.alternativePaths.push(newPath);
          }
        }
      }
    }

    // -------------------------------------------------------------
    // Phase 2: Traverse possible/inferred dependencies
    // -------------------------------------------------------------
    if (options.includeInferred !== false) {
      const inferredQueue: QueueItem[] = [];
      // Start from roots and also from confirmed visited nodes
      const seedNodes = [
        ...rootEntities.map((r) => ({ id: r.id, distance: 0, path: [] })),
        ...Array.from(visitedConfirmed.entries()).map(([id, rec]) => ({
          id,
          distance: rec.distance,
          path: rec.shortestPath,
        })),
      ];

      for (const seed of seedNodes) {
        const inferredRels = this.inferredInboundIndex.get(seed.id) || [];
        for (const rel of inferredRels) {
          const caller = this.analysis.entities[rel.sourceId];
          if (!caller) continue;
          if (
            excludedFilePath &&
            caller.filePath.replace(/\\/g, '/') === excludedFilePath
          ) {
            continue;
          }
          if (rootIds.has(caller.id) || visitedConfirmed.has(caller.id)) {
            continue;
          }

          const targetEntity = this.analysis.entities[seed.id] || targetInfo;
          const step: ImpactPathStep = {
            fromEntityId: caller.id,
            fromName: caller.name,
            fromKind: caller.kind,
            toEntityId: seed.id,
            toName: targetEntity.name,
            toKind: targetEntity.kind,
            relationshipKind: rel.kind,
            confidence: rel.confidence,
            location: rel.location,
            filePath: caller.filePath,
            line: caller.location?.startLine,
          };

          const newPath = [...seed.path, step];

          if (!visitedInferred.has(caller.id)) {
            visitedInferred.set(caller.id, {
              distance: seed.distance + 1,
              shortestPath: newPath,
              alternativePaths: [],
              isInferred: true,
            });
            inferredQueue.push({
              id: caller.id,
              distance: seed.distance + 1,
              path: newPath,
            });
          }
        }
      }

      // Propagate inferred queue BFS up to maxDepth
      while (inferredQueue.length > 0) {
        const current = inferredQueue.shift()!;
        if (current.distance >= maxDepth) continue;
        if (visitedInferred.size >= maxResults) break;

        const allInbound = [
          ...(this.confirmedInboundIndex.get(current.id) || []),
          ...(this.inferredInboundIndex.get(current.id) || []),
        ];

        for (const rel of allInbound) {
          const caller = this.analysis.entities[rel.sourceId];
          if (!caller) continue;
          if (
            excludedFilePath &&
            caller.filePath.replace(/\\/g, '/') === excludedFilePath
          ) {
            continue;
          }
          if (rootIds.has(caller.id) || visitedConfirmed.has(caller.id)) {
            continue;
          }

          const nextDistance = current.distance + 1;
          const targetEntity =
            this.analysis.entities[current.id] || targetInfo;
          const step: ImpactPathStep = {
            fromEntityId: caller.id,
            fromName: caller.name,
            fromKind: caller.kind,
            toEntityId: current.id,
            toName: targetEntity.name,
            toKind: targetEntity.kind,
            relationshipKind: rel.kind,
            confidence: rel.confidence,
            location: rel.location,
            filePath: caller.filePath,
            line: caller.location?.startLine,
          };

          const newPath = [...current.path, step];

          if (!visitedInferred.has(caller.id)) {
            visitedInferred.set(caller.id, {
              distance: nextDistance,
              shortestPath: newPath,
              alternativePaths: [],
              isInferred: true,
            });
            inferredQueue.push({
              id: caller.id,
              distance: nextDistance,
              path: newPath,
            });
          }
        }
      }
    }

    // -------------------------------------------------------------
    // Phase 3: Classify results into distinct categories
    // -------------------------------------------------------------
    const directImpacts: ImpactItem[] = [];
    const transitiveImpacts: ImpactItem[] = [];
    const affectedRoutes: ImpactItem[] = [];
    const affectedTests: ImpactItem[] = [];
    const possibleImpacts: ImpactItem[] = [];
    const downstreamDependencies: ImpactItem[] = [];
    const affectedDbQueries: ImpactItem[] = [];

    // Track unique route entity IDs globally to ensure no route is double counted
    const seenRouteIds = new Set<string>();
    const seenTestFiles = new Set<string>();

    // Process confirmed visited entities (sorted deterministically by distance then name)
    const sortedConfirmed = Array.from(visitedConfirmed.entries()).sort(
      ([idA, recA], [idB, recB]) => {
        if (recA.distance !== recB.distance) return recA.distance - recB.distance;
        const nameA = this.analysis.entities[idA]?.name || idA;
        const nameB = this.analysis.entities[idB]?.name || idB;
        return nameA.localeCompare(nameB);
      }
    );

    for (const [entityId, record] of sortedConfirmed) {
      const entity = this.analysis.entities[entityId];
      if (!entity) continue;

      const isRoute = this.isRouteEntity(entity);
      const isTest = this.isTestFile(entity.filePath) || entity.metadata?.isTest === true;
      const textEvidence = this.formatPathEvidence(record.shortestPath);
      const lastStep = record.shortestPath[record.shortestPath.length - 1];

      const item: ImpactItem = {
        entityId: entity.id,
        name: entity.name,
        kind: entity.kind,
        filePath: entity.filePath,
        distance: record.distance,
        pathEvidence: textEvidence,
        detailedPath: record.shortestPath,
        alternativePaths: record.alternativePaths.length > 0 ? record.alternativePaths : undefined,
        confidence: lastStep?.confidence || 'statically_resolved',
        relationshipKind: lastStep?.relationshipKind || 'calls',
        location: entity.location,
        explanation: this.buildItemExplanation(entity, record.distance, lastStep),
        severity: isRoute ? 'high' : record.distance === 1 ? 'medium' : 'low',
        impactType: isRoute
          ? 'affected_route'
          : isTest
          ? 'affected_test'
          : record.distance === 1
          ? 'direct_caller'
          : 'transitive_caller',
      };

      if (record.distance === 1) {
        directImpacts.push(item);
      } else {
        transitiveImpacts.push(item);
      }

      if (isRoute && !seenRouteIds.has(entity.id)) {
        seenRouteIds.add(entity.id);
        affectedRoutes.push(item);
      }

      // A suite is a file: several helpers inside it are still one suite to run
      if (isTest && !seenTestFiles.has(entity.filePath)) {
        seenTestFiles.add(entity.filePath);
        affectedTests.push(item);
      }
    }

    // Process inferred / possible impacts
    const sortedInferred = Array.from(visitedInferred.entries()).sort(
      ([idA, recA], [idB, recB]) => {
        if (recA.distance !== recB.distance) return recA.distance - recB.distance;
        const nameA = this.analysis.entities[idA]?.name || idA;
        const nameB = this.analysis.entities[idB]?.name || idB;
        return nameA.localeCompare(nameB);
      }
    );

    for (const [entityId, record] of sortedInferred) {
      const entity = this.analysis.entities[entityId];
      if (!entity) continue;

      const textEvidence = this.formatPathEvidence(record.shortestPath);
      const lastStep = record.shortestPath[record.shortestPath.length - 1];

      const item: ImpactItem = {
        entityId: entity.id,
        name: entity.name,
        kind: entity.kind,
        filePath: entity.filePath,
        distance: record.distance,
        pathEvidence: textEvidence,
        detailedPath: record.shortestPath,
        alternativePaths: record.alternativePaths.length > 0 ? record.alternativePaths : undefined,
        confidence: 'inferred',
        relationshipKind: lastStep?.relationshipKind || 'references',
        location: entity.location,
        explanation: `Inferred or heuristic dependency at distance ${record.distance} (unconfirmed static resolution).`,
        severity: 'low',
        impactType: 'possible_inferred',
      };

      possibleImpacts.push(item);
    }

    // -------------------------------------------------------------
    // Phase 4: Identify Downstream Context (callees, DB queries)
    // -------------------------------------------------------------
    const seenDownstreamIds = new Set<string>();
    for (const root of rootEntities) {
      const outbound = this.outboundIndex.get(root.id) || [];
      for (const rel of outbound) {
        const callee = this.analysis.entities[rel.targetId];
        if (!callee || rootIds.has(callee.id) || seenDownstreamIds.has(callee.id)) {
          continue;
        }
        seenDownstreamIds.add(callee.id);

        const isDb =
          callee.kind === 'db_query' ||
          callee.metadata?.dbModel !== undefined ||
          callee.metadata?.dbOperation !== undefined ||
          rel.kind === 'reads_from' ||
          rel.kind === 'writes_to';

        const item: ImpactItem = {
          entityId: callee.id,
          name: callee.name,
          kind: callee.kind,
          filePath: callee.filePath,
          distance: 1,
          pathEvidence: [
            `${root.name} ${rel.kind} ${callee.name} (${callee.filePath})`,
          ],
          severity: isDb ? 'medium' : 'low',
          impactType: isDb ? 'affected_db' : 'downstream_dependency',
          confidence: rel.confidence,
          relationshipKind: rel.kind,
          location: callee.location,
          explanation: isDb
            ? `Target executes downstream persistence operation '${callee.name}'`
            : `Target calls or references downstream entity '${callee.name}'`,
        };

        if (isDb) {
          affectedDbQueries.push(item);
        } else {
          downstreamDependencies.push(item);
        }
      }
    }

    // -------------------------------------------------------------
    // Phase 5: Deterministic Blast Radius Score (0 - 100)
    // -------------------------------------------------------------
    const isExported = targetInfo.isExported;
    const scoreBreakdown = this.computeScoreBreakdown(
      directImpacts.length,
      transitiveImpacts.length,
      affectedRoutes.length,
      affectedDbQueries.length,
      isExported
    );

    const blastRadiusScore = scoreBreakdown.totalScore;

    // Triage Priority mapping:
    // Critical: score >= 75 OR at least 3 affected routes
    // High: at least 1 affected route OR score >= 45
    // Medium: score >= 20
    // Low: otherwise
    let overallSeverity: ImpactReport['overallSeverity'] = 'low';
    if (blastRadiusScore >= 75 || affectedRoutes.length >= 3) {
      overallSeverity = 'critical';
    } else if (affectedRoutes.length >= 1 || blastRadiusScore >= 45) {
      overallSeverity = 'high';
    } else if (blastRadiusScore >= 20) {
      overallSeverity = 'medium';
    }

    // -------------------------------------------------------------
    // Phase 6: Test Coverage Assessment
    // -------------------------------------------------------------
    const { status: testCoverageStatus, explanation: testCoverageExplanation } =
      this.evaluateTestCoverage(affectedTests);

    const unresolvedCallers = this.findUnresolvedCallers(rootEntities);

    // -------------------------------------------------------------
    // Phase 7: Verification Plan Generation
    // -------------------------------------------------------------
    const verificationPlan = this.generateVerificationPlan({
      target: targetInfo,
      targetMode,
      directImpacts,
      transitiveImpacts,
      affectedRoutes,
      affectedDbQueries,
      affectedTests,
      testCoverageStatus,
      testCoverageExplanation,
      possibleImpacts,
      unresolvedCallers,
    });

    // -------------------------------------------------------------
    // Phase 8: Completeness & Limitations
    // -------------------------------------------------------------
    const limitations: string[] = [];
    let completeness: 'complete' | 'partial' | 'limited' = 'complete';

    if (this.analysis.isPartial) {
      completeness = 'partial';
      limitations.push(
        this.analysis.partialReason ||
          'Analysis was partial; some repository files were skipped or truncated.'
      );
    }

    if (this.analysis.skippedFiles && this.analysis.skippedFiles.length > 0) {
      if (completeness === 'complete') completeness = 'limited';
      limitations.push(
        `${this.analysis.skippedFiles.length} file(s) were excluded or skipped during ingestion.`
      );
    }

    if (unresolvedCallers.length > 0) {
      if (completeness === 'complete') completeness = 'limited';
      limitations.push(
        `${unresolvedCallers.length} unresolved call(s) use the same name as this target and may be additional callers.`
      );
    }

    if (['interface', 'type_alias', 'variable'].includes(targetInfo.kind)) {
      if (completeness === 'complete') completeness = 'limited';
      limitations.push(
        'Trace follows calls, not every use of a type or constant. Some dependents of this symbol may be missing.'
      );
    }

    if (this.unresolvedRelationships.length > 0) {
      limitations.push(
        `${this.unresolvedRelationships.length} call(s) across the repository could not be resolved, including calls to built-in methods.`
      );
    }

    if (maxDepthReached) {
      if (completeness === 'complete') completeness = 'limited';
      limitations.push(
        `Traversal reached maximum depth limit (${maxDepth} hops). Callers beyond this distance are not shown.`
      );
    }

    if (truncated && truncationReason) {
      if (completeness === 'complete') completeness = 'limited';
      limitations.push(truncationReason);
    }

    if (this.analysis.limitations) {
      for (const lim of this.analysis.limitations) {
        if (!limitations.includes(lim)) limitations.push(lim);
      }
    }

    const targetTypeLabel = targetMode === 'file' ? 'File' : 'Symbol';
    const summary = `${targetTypeLabel} '${targetInfo.name}' has ${directImpacts.length} confirmed direct dependent(s), ${transitiveImpacts.length} indirect dependent(s), ${affectedRoutes.length} affected API route(s), and ${affectedTests.length} linked test(s). Breadth index: ${blastRadiusScore}/100 (${overallSeverity.toUpperCase()} triage priority).`;

    return {
      targetEntityId: targetInfo.id,
      targetName: targetInfo.name,
      targetKind: targetInfo.kind,
      targetMode,
      targetFilePath: targetInfo.filePath,
      targetLine: targetInfo.location?.startLine,
      isExported,
      blastRadiusScore,
      overallSeverity,
      scoreBreakdown,
      directImpacts,
      transitiveImpacts,
      affectedRoutes,
      affectedTests,
      affectedDbQueries,
      possibleImpacts,
      downstreamDependencies,
      testCoverageStatus,
      testCoverageExplanation,
      verificationPlan,
      completeness,
      limitations,
      truncated,
      truncationReason,
      maxDepthReached,
      analyzedRevision: this.analysis.gitMetadata?.commitSha,
      summary,
    };
  }

  /**
   * Deterministic 0-100 Heuristic Blast Radius Index
   * - 4 points per distinct direct dependent (capped at 10 dependents = max 40)
   * - 1 point per distinct transitive dependent (capped at 20 dependents = max 20)
   * - 10 points per distinct affected route (capped at 4 routes = max 40)
   * - 4 points per distinct affected persistence consumer (capped at 3 consumers = max 12)
   * - 8 points when the target is an exported symbol
   * - Clamped to 0 - 100
   */
  public computeScoreBreakdown(
    directCount: number,
    transitiveCount: number,
    routeCount: number,
    persistenceCount: number,
    isExported: boolean
  ): ImpactScoreBreakdown {
    const maxDirect = 10;
    const maxTransitive = 20;
    const maxRoutes = 4;
    const maxPersistence = 3;

    const directScore = Math.min(directCount, maxDirect) * 4;
    const transitiveScore = Math.min(transitiveCount, maxTransitive) * 1;
    const routeScore = Math.min(routeCount, maxRoutes) * 10;
    const persistenceScore = Math.min(persistenceCount, maxPersistence) * 4;
    const exportedBonus = isExported ? 8 : 0;

    const rawTotal =
      directScore +
      transitiveScore +
      routeScore +
      persistenceScore +
      exportedBonus;
    const totalScore = Math.min(100, Math.max(0, rawTotal));

    return {
      directScore,
      transitiveScore,
      routeScore,
      persistenceScore,
      exportedBonus,
      totalScore,
      directCount,
      transitiveCount,
      routeCount,
      persistenceCount,
      isExported,
      caps: {
        maxDirect,
        maxTransitive,
        maxRoutes,
        maxPersistence,
      },
    };
  }

  /**
   * Evaluate test coverage status without guessing
   */
  private evaluateTestCoverage(affectedTests: ImpactItem[]): {
    status: TestCoverageStatus;
    explanation: string;
  } {
    if (affectedTests.length > 0) {
      return {
        status: 'linked_tests_found',
        explanation: `${affectedTests.length} test suite(s) directly or transitively reference this target.`,
      };
    }

    // Check if test files are present in analyzed files
    const analyzedTestFiles = Object.keys(this.analysis.files).filter((p) =>
      this.isTestFile(p)
    );

    const hasSkippedTests = this.analysis.skippedFiles?.some(
      (s) => this.isTestFile(s.path)
    );

    if (hasSkippedTests || (analyzedTestFiles.length === 0 && (this.analysis.isPartial || (this.analysis.skippedFiles && this.analysis.skippedFiles.length > 0)))) {
      return {
        status: 'coverage_unknown',
        explanation:
          'Test coverage unknown: Test files were skipped or excluded during ingestion. See Analysis Quality details.',
      };
    }

    if (analyzedTestFiles.length > 0) {
      return {
        status: 'none_found',
        explanation:
          'No linked tests found in analyzed test suites. The analyzed test suites do not trace to this target.',
      };
    }

    return {
      status: 'coverage_unknown',
      explanation:
        'No test suites are represented in the current project analysis.',
    };
  }

  /**
   * Generate evidence-backed verification plan
   */
  private generateVerificationPlan(params: {
    target: TraceEntity;
    targetMode: ImpactTargetMode;
    directImpacts: ImpactItem[];
    transitiveImpacts: ImpactItem[];
    affectedRoutes: ImpactItem[];
    affectedDbQueries: ImpactItem[];
    affectedTests: ImpactItem[];
    testCoverageStatus: TestCoverageStatus;
    testCoverageExplanation: string;
    possibleImpacts: ImpactItem[];
    unresolvedCallers: TraceRelationship[];
  }): VerificationPlanItem[] {
    const plan: VerificationPlanItem[] = [];

    // 1. Target review
    plan.push({
      id: 'verify-target',
      category: 'target',
      title: `Review ${params.targetMode === 'file' ? 'File' : 'Target'} Implementation: ${params.target.name}`,
      description: `Inspect ${params.target.filePath}${params.target.location ? `:${params.target.location.startLine}` : ''}. ${params.target.isExported ? 'This is an exported symbol; public contract breaks may affect external consumers.' : 'This is an internal symbol.'}`,
      evidence: [
        `File: ${params.target.filePath}`,
        `Kind: ${params.target.kind}`,
        `Exported: ${params.target.isExported ? 'Yes' : 'No'}`,
      ],
      severity: params.target.isExported ? 'medium' : 'low',
      targetEntityIds: [params.target.id],
    });

    // 2. Direct dependents
    if (params.directImpacts.length > 0) {
      plan.push({
        id: 'verify-direct',
        category: 'direct_dependents',
        title: `Verify ${params.directImpacts.length} Direct Dependent(s)`,
        description:
          'Review callers and consumers at distance 1. Ensure arguments, return types, and exceptions remain compatible.',
        evidence: params.directImpacts.slice(0, 4).map((d) => `${d.name} (${d.filePath})`),
        severity: 'high',
        targetEntityIds: params.directImpacts.map((d) => d.entityId),
      });
    }

    // 3. Affected routes
    if (params.affectedRoutes.length > 0) {
      plan.push({
        id: 'verify-routes',
        category: 'routes',
        title: `Verify ${params.affectedRoutes.length} Affected API Route(s)`,
        description:
          'Ensure HTTP status codes, request validation, and response contracts remain intact across all entry points.',
        evidence: params.affectedRoutes.map((r) => `${r.name} (${r.filePath})`),
        severity: 'critical',
        targetEntityIds: params.affectedRoutes.map((r) => r.entityId),
      });
    }

    // 4. Persistence operations
    if (params.affectedDbQueries.length > 0) {
      plan.push({
        id: 'verify-persistence',
        category: 'persistence',
        title: `Review ${params.affectedDbQueries.length} Downstream Data/Persistence Operation(s)`,
        description:
          'Verify query filters, transactional integrity, and database mutations invoked by the target.',
        evidence: params.affectedDbQueries.map((db) => `${db.name} (${db.filePath})`),
        severity: 'medium',
        targetEntityIds: params.affectedDbQueries.map((db) => db.entityId),
      });
    }

    // 5. Indirect dependencies
    if (params.transitiveImpacts.length > 0) {
      plan.push({
        id: 'verify-indirect',
        category: 'indirect_dependents',
        title: `Audit ${params.transitiveImpacts.length} Transitive Dependency Chain(s)`,
        description:
          'Check higher-level consumers and workflows that indirectly depend on this symbol.',
        evidence: params.transitiveImpacts.slice(0, 3).map((t) => `${t.name} (distance: ${t.distance})`),
        severity: 'medium',
        targetEntityIds: params.transitiveImpacts.map((t) => t.entityId),
      });
    }

    // 6. Test verification
    if (params.testCoverageStatus === 'linked_tests_found') {
      plan.push({
        id: 'verify-tests',
        category: 'tests',
        title: `Run ${params.affectedTests.length} Linked Test Suite(s)`,
        description:
          'Execute the specific test suites that directly or transitively cover this code path.',
        evidence: params.affectedTests.map((t) => `${t.name} (${t.filePath})`),
        severity: 'high',
        targetEntityIds: params.affectedTests.map((t) => t.entityId),
      });
    } else if (params.testCoverageStatus === 'coverage_unknown') {
      plan.push({
        id: 'verify-tests-unknown',
        category: 'tests',
        title: 'Manually Identify Test Cases (Automated Coverage Unknown)',
        description:
          'Trace cannot tell which tests cover this code. Find and run the relevant tests yourself.',
        evidence: [params.testCoverageExplanation],
        severity: 'medium',
      });
    } else {
      plan.push({
        id: 'verify-tests-none',
        category: 'tests',
        title: 'Add Regression Test Before Modifying (No Linked Tests Found)',
        description:
          'The analyzed test suite contains no tests tracing to this code. Writing an automated unit test is strongly recommended.',
        evidence: ['Zero existing test callers discovered in analyzed test files.'],
        severity: 'medium',
      });
    }

    // 7. Uncertain links
    const uncertainCount = params.possibleImpacts.length + params.unresolvedCallers.length;
    if (uncertainCount > 0) {
      plan.push({
        id: 'verify-uncertain',
        category: 'uncertain_links',
        title: `Inspect ${uncertainCount} Possible Caller(s)`,
        description:
          'These match by name only. Check whether they really use this code.',
        evidence: [
          ...params.possibleImpacts.slice(0, 3).map((p) => `${p.name} (${p.filePath}, inferred)`),
          ...params.unresolvedCallers.slice(0, 5).map((rel) => {
            const source = this.analysis.entities[rel.sourceId];
            const at = rel.location ? `:${rel.location.startLine}` : '';
            return `${source?.name || rel.sourceId} (${source?.filePath || 'unknown file'}${at}, unresolved call)`;
          }),
        ],
        severity: 'low',
      });
    }

    return plan;
  }

  /** Unresolved calls whose final name matches a callable root, e.g. `x.save()` for `Store.save`. */
  private findUnresolvedCallers(roots: TraceEntity[]): TraceRelationship[] {
    const callable = new Set(['function', 'method', 'component', 'hook', 'class']);
    const lastSegment = (name: string) => name.slice(Math.max(name.lastIndexOf('.'), name.lastIndexOf(':')) + 1);
    const names = new Set(roots.filter((r) => callable.has(r.kind)).map((r) => lastSegment(r.name)));
    const rootIds = new Set(roots.map((r) => r.id));
    return this.unresolvedRelationships.filter(
      (rel) => !rootIds.has(rel.sourceId) && names.has(lastSegment(rel.targetId))
    );
  }

  private isRouteEntity(entity: TraceEntity): boolean {
    return (
      entity.kind === 'route' ||
      entity.metadata?.routePath !== undefined ||
      entity.metadata?.httpMethod !== undefined
    );
  }

  public isTestFile(filePath: string): boolean {
    const f = filePath.toLowerCase().replace(/\\/g, '/');
    return (
      f.includes('.test.') ||
      f.includes('.spec.') ||
      f.includes('.e2e-spec.') ||
      f.includes('__tests__') ||
      f.includes('/tests/') ||
      f.startsWith('tests/') ||
      f.includes('/test/') ||
      f.startsWith('test/')
    );
  }

  private formatPathEvidence(pathSteps: ImpactPathStep[]): string[] {
    if (pathSteps.length === 0) return [];
    return pathSteps.map((step) => {
      const relLabel = step.relationshipKind || 'calls';
      const confLabel =
        step.confidence === 'inferred' ? ' (inferred)' : '';
      return `${step.fromName} [${step.fromKind}] ${relLabel}${confLabel} -> ${step.toName} [${step.toKind}]`;
    });
  }

  private buildItemExplanation(
    entity: TraceEntity,
    distance: number,
    lastStep?: ImpactPathStep
  ): string {
    if (distance === 1 && lastStep) {
      const sem = RELATIONSHIP_SEMANTICS[lastStep.relationshipKind];
      const desc = sem ? sem.description.toLowerCase() : 'call';
      return `Direct dependent via ${desc} (${lastStep.relationshipKind}).`;
    }
    return `Indirect dependent at distance ${distance} hop(s).`;
  }

  private buildUnknownTargetReport(
    targetEntityId: string,
    targetMode: ImpactTargetMode
  ): ImpactReport {
    return {
      targetEntityId,
      targetName: 'Unknown Symbol',
      targetKind: 'function',
      targetMode,
      targetFilePath: '',
      isExported: false,
      blastRadiusScore: 0,
      overallSeverity: 'low',
      scoreBreakdown: this.computeScoreBreakdown(0, 0, 0, 0, false),
      directImpacts: [],
      transitiveImpacts: [],
      affectedRoutes: [],
      affectedTests: [],
      affectedDbQueries: [],
      possibleImpacts: [],
      downstreamDependencies: [],
      testCoverageStatus: 'coverage_unknown',
      testCoverageExplanation: `Target entity '${targetEntityId}' could not be found in active project analysis.`,
      verificationPlan: [],
      completeness: 'limited',
      limitations: [`Target entity '${targetEntityId}' could not be found.`],
      truncated: false,
      maxDepthReached: false,
      analyzedRevision: this.analysis.gitMetadata?.commitSha,
      summary: `Target entity '${targetEntityId}' could not be found in the current repository analysis.`,
    };
  }
}
