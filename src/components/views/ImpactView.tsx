'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  ProjectAnalysis,
  ImpactItem,
  ImpactReport,
  ImpactScoreBreakdown,
  ImpactTargetMode,
} from '@/lib/types/trace';
import { browserAnalysisService } from '@/lib/services/browser-analysis-service';
import { generateMarkdownImpactReport } from '@/lib/impact/copy-report';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  FileCheck,
  GitBranch,
  HelpCircle,
  ListChecks,
  RefreshCw,
  Route,
  Users,
} from 'lucide-react';
import styles from './ImpactView.module.css';

interface ImpactViewProps {
  analysis: ProjectAnalysis;
  selectedEntityId: string | null;
  onSelectEntity: (entityId: string) => void;
}

const SELECTABLE_KINDS = new Set(['function', 'method', 'class', 'component', 'hook']);
const MAX_SYMBOL_OPTIONS = 150;
const ROWS_BEFORE_EXPAND = 10;

type LoadState = { key: string; report?: ImpactReport; error?: string };

export const ImpactView: React.FC<ImpactViewProps> = ({ analysis, selectedEntityId, onSelectEntity }) => {
  // A choice made in this view lasts until something else is selected in the workspace
  const [choice, setChoice] = useState<{ mode?: ImpactTargetMode; targetId?: string }>({});
  const [prevSelectedId, setPrevSelectedId] = useState(selectedEntityId);
  if (prevSelectedId !== selectedEntityId) {
    setPrevSelectedId(selectedEntityId);
    setChoice((prev) => ({ mode: prev.mode }));
  }

  const symbols = useMemo(
    () =>
      Object.values(analysis.entities)
        .filter((e) => SELECTABLE_KINDS.has(e.kind))
        .slice(0, MAX_SYMBOL_OPTIONS),
    [analysis]
  );
  const files = useMemo(
    () =>
      [
        ...new Set(
          Object.values(analysis.entities)
            .filter((e) => e.kind !== 'file' && e.kind !== 'external_api')
            .map((e) => e.filePath)
        ),
      ].sort(),
    [analysis]
  );

  const selected = selectedEntityId ? analysis.entities[selectedEntityId] : undefined;
  const mode: ImpactTargetMode = choice.mode ?? (selected?.kind === 'file' ? 'file' : 'entity');

  let targetId: string;
  if (mode === 'file') {
    const selectedFile = selected && selected.kind !== 'external_api' ? selected.filePath : undefined;
    targetId = [choice.targetId, selectedFile].find((id) => id && analysis.files[id]) ?? files[0] ?? '';
  } else {
    const chosen = choice.targetId ? analysis.entities[choice.targetId] : undefined;
    targetId = (chosen ?? (selected?.kind === 'file' ? undefined : selected))?.id ?? symbols[0]?.id ?? '';
  }

  const options = useMemo(() => {
    if (mode === 'file') {
      const paths = targetId && !files.includes(targetId) ? [targetId, ...files] : files;
      return paths.map((path) => ({ value: path, label: path }));
    }
    const current = analysis.entities[targetId];
    const list = current && !symbols.includes(current) ? [current, ...symbols] : symbols;
    return list.map((e) => ({ value: e.id, label: `${e.name} (${e.filePath})` }));
  }, [mode, targetId, files, symbols, analysis.entities]);

  const requestKey = targetId ? `${analysis.projectId}:${analysis.analyzedAt}:${mode}:${targetId}` : '';
  const [loaded, setLoaded] = useState<LoadState>({ key: '' });

  useEffect(() => {
    if (!requestKey) return;
    let stale = false;
    browserAnalysisService
      .analyzeImpact(analysis.projectId, targetId, { targetMode: mode })
      .then((report) => {
        if (!stale) setLoaded({ key: requestKey, report });
      })
      .catch((err) => {
        console.error('Failed to load impact report:', err);
        if (!stale) setLoaded({ key: requestKey, error: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      stale = true;
    };
  }, [requestKey, analysis.projectId, targetId, mode]);

  const isLoading = requestKey !== '' && loaded.key !== requestKey;
  // Never show one symbol's numbers while another one is loading
  const report = isLoading ? undefined : loaded.report;

  return (
    <div className={styles.view}>
      <div className={styles.toolbar}>
        <div className={styles.modes} role="group" aria-label="What to analyze">
          {(['entity', 'file'] as const).map((m) => (
            <button
              key={m}
              className={`tool-btn ${mode === m ? 'active' : ''}`}
              aria-pressed={mode === m}
              onClick={() => setChoice({ mode: m })}
            >
              {m === 'entity' ? 'Symbol' : 'File'}
            </button>
          ))}
        </div>
        <select
          className={styles.select}
          aria-label={mode === 'file' ? 'File to analyze' : 'Symbol to analyze'}
          value={targetId}
          onChange={(e) => setChoice({ mode, targetId: e.target.value })}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <div className={styles.toolbarEnd}>
          {report && <CopyReportButton key={requestKey} analysis={analysis} report={report} />}
        </div>
      </div>

      <div className={styles.body} aria-busy={isLoading}>
        {isLoading ? (
          <div className={styles.message} role="status">
            <RefreshCw size={16} className="animate-spin" /> Finding what depends on this...
          </div>
        ) : loaded.error && requestKey ? (
          <div className={styles.message} role="alert">
            Couldn&apos;t calculate the impact: {loaded.error}
          </div>
        ) : report ? (
          <ReportBody
            key={requestKey}
            report={report}
            generalLimitations={analysis.limitations}
            onSelectEntity={onSelectEntity}
          />
        ) : (
          <div className={styles.message}>This project has no code to analyze.</div>
        )}
      </div>
    </div>
  );
};

const CopyReportButton: React.FC<{ analysis: ProjectAnalysis; report: ImpactReport }> = ({ analysis, report }) => {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (status === 'idle') return;
    const timer = setTimeout(() => setStatus('idle'), 2500);
    return () => clearTimeout(timer);
  }, [status]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(generateMarkdownImpactReport(analysis, report));
      setStatus('copied');
    } catch (err) {
      console.error('Failed to copy impact report:', err);
      setStatus('failed');
    }
  };

  return (
    <button className="tool-btn" onClick={copy} title="Copy this report as Markdown">
      {status === 'copied' ? <Check size={13} /> : <Copy size={13} />}
      <span aria-live="polite">
        {status === 'copied' ? 'Copied' : status === 'failed' ? "Couldn't copy" : 'Copy report'}
      </span>
    </button>
  );
};

interface ReportBodyProps {
  report: ImpactReport;
  /** Caveats that hold for the whole project; they say nothing about this target. */
  generalLimitations: string[];
  onSelectEntity: (id: string) => void;
}

const ReportBody: React.FC<ReportBodyProps> = ({
  report,
  generalLimitations,
  onSelectEntity,
}) => {
  const limitations = report.limitations.filter((l) => !generalLimitations.includes(l));

  return (
    <div className={styles.column}>
      <section className={styles.card}>
        <div className={styles.summary}>
          <div className={styles.summaryText}>
            <h2 className={styles.target}>{report.targetName}</h2>
            <div className={styles.path}>
              {report.targetFilePath}
              {report.targetMode === 'entity' && report.targetLine ? `:${report.targetLine}` : ''}
            </div>
            <div className={styles.counts}>
              <span><strong>{report.directImpacts.length}</strong> direct</span>
              <span><strong>{report.transitiveImpacts.length}</strong> indirect</span>
              <span><strong>{report.affectedRoutes.length}</strong> routes</span>
              <span><strong>{report.affectedTests.length}</strong> test files</span>
              <span><strong>{report.possibleImpacts.length}</strong> possible</span>
            </div>
          </div>
          <div className={`${styles.score} ${styles[report.overallSeverity]}`}>
            <div className={styles.scoreValue}>
              {report.blastRadiusScore}
              <span className={styles.scoreMax}>/100</span>
            </div>
            <div className={styles.scoreLabel}>{capitalize(report.overallSeverity)} impact</div>
          </div>
        </div>
        <ScoreBreakdown breakdown={report.scoreBreakdown} />
      </section>

      {report.completeness !== 'complete' && (
        <div className={styles.notice}>
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <strong>There may be more dependents than shown.</strong>
            <ul>
              {limitations.map((limitation) => (
                <li key={limitation}>{limitation}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <section className={styles.card}>
        <h3 className={styles.heading}>
          <ListChecks size={16} aria-hidden="true" /> What to check before changing this
        </h3>
        <ol className={styles.list}>
          {report.verificationPlan.map((step) => (
            <li key={step.id} className={`${styles.row} ${styles.step}`}>
              <div className={styles.stepTitle}>{step.title}</div>
              {step.description}
              {step.evidence.length > 0 && (
                <ul className={styles.evidence}>
                  {step.evidence.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      </section>

      <ImpactSection
        icon={<Users size={16} aria-hidden="true" />}
        title="Direct dependents"
        items={report.directImpacts}
        empty="Nothing in the analyzed code was found to use this directly."
        onSelectEntity={onSelectEntity}
      />
      {report.transitiveImpacts.length > 0 && (
        <ImpactSection
          icon={<GitBranch size={16} aria-hidden="true" />}
          title="Indirect dependents"
          items={report.transitiveImpacts}
          onSelectEntity={onSelectEntity}
        />
      )}
      <ImpactSection
        icon={<Route size={16} aria-hidden="true" />}
        title="Affected API routes"
        items={report.affectedRoutes}
        empty="No API routes were found to reach this code."
        onSelectEntity={onSelectEntity}
      />
      <ImpactSection
        icon={<FileCheck size={16} aria-hidden="true" />}
        title="Linked test files"
        hint={report.testCoverageExplanation}
        items={report.affectedTests}
        onSelectEntity={onSelectEntity}
      />
      {report.possibleImpacts.length > 0 && (
        <ImpactSection
          icon={<HelpCircle size={16} aria-hidden="true" />}
          title="Possible dependents"
          hint="Matched by name only, so they don't count towards the score."
          items={report.possibleImpacts}
          onSelectEntity={onSelectEntity}
        />
      )}
      {report.affectedDbQueries.length + report.downstreamDependencies.length > 0 && (
        <ImpactSection
          icon={<Database size={16} aria-hidden="true" />}
          title="What this code uses"
          hint="These won't break when you change this code, but its behavior relies on them."
          items={[...report.affectedDbQueries, ...report.downstreamDependencies]}
          onSelectEntity={onSelectEntity}
        />
      )}
    </div>
  );
};

const ScoreBreakdown: React.FC<{ breakdown: ImpactScoreBreakdown }> = ({ breakdown: b }) => {
  const rows = [
    { label: 'Direct dependents', count: b.directCount, cap: b.caps.maxDirect, each: 4, points: b.directScore },
    { label: 'Indirect dependents', count: b.transitiveCount, cap: b.caps.maxTransitive, each: 1, points: b.transitiveScore },
    { label: 'API routes', count: b.routeCount, cap: b.caps.maxRoutes, each: 10, points: b.routeScore },
    { label: 'Database operations', count: b.persistenceCount, cap: b.caps.maxPersistence, each: 4, points: b.persistenceScore },
  ];
  return (
    <details className={styles.details}>
      <summary>How the score is calculated</summary>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">Factor</th>
            <th scope="col">Found</th>
            <th scope="col">Points each</th>
            <th scope="col">Points</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <td>{row.label}</td>
              <td>{row.count > row.cap ? `${row.count} (first ${row.cap} count)` : row.count}</td>
              <td>{row.each}</td>
              <td>{row.points}</td>
            </tr>
          ))}
          <tr>
            <td>Exported, so other code can use it</td>
            <td>{b.isExported ? 'Yes' : 'No'}</td>
            <td>8</td>
            <td>{b.exportedBonus}</td>
          </tr>
          <tr>
            <td colSpan={3}><strong>Total, up to 100</strong></td>
            <td><strong>{b.totalScore}</strong></td>
          </tr>
        </tbody>
      </table>
      <p className={styles.hint}>
        This measures how widely the code is used. It doesn&apos;t predict whether a change will break anything. Reaching
        any API route makes the impact at least high.
      </p>
    </details>
  );
};

interface ImpactSectionProps {
  icon: React.ReactNode;
  title: string;
  hint?: string;
  empty?: string;
  items: ImpactItem[];
  onSelectEntity: (id: string) => void;
}

const ImpactSection: React.FC<ImpactSectionProps> = ({ icon, title, hint, empty, items, onSelectEntity }) => {
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? items : items.slice(0, ROWS_BEFORE_EXPAND);

  return (
    <section className={styles.card}>
      <h3 className={styles.heading}>
        {icon} {title} ({items.length})
      </h3>
      {hint && <p className={styles.hint}>{hint}</p>}
      {items.length === 0 && empty && <p className={styles.hint}>{empty}</p>}
      {items.length > 0 && (
        <ul className={styles.list}>
          {visible.map((item) => (
            <ImpactRow key={item.entityId} item={item} onSelectEntity={onSelectEntity} />
          ))}
        </ul>
      )}
      {items.length > visible.length && (
        <button className={styles.link} style={{ marginTop: 10 }} onClick={() => setShowAll(true)}>
          Show all {items.length}
        </button>
      )}
    </section>
  );
};

const ImpactRow: React.FC<{ item: ImpactItem; onSelectEntity: (id: string) => void }> = ({ item, onSelectEntity }) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <span className={`kind-badge ${item.kind}`}>{item.kind.replace('_', ' ')}</span>
        <button className={styles.rowName} onClick={() => onSelectEntity(item.entityId)}>
          {item.name}
        </button>
        <span className={styles.path}>{item.filePath}</span>
        <div className={styles.rowEnd}>
          {item.distance > 1 && <span>{item.distance} steps away</span>}
          {item.pathEvidence.length > 0 && (
            <button className={styles.link} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />} Evidence
            </button>
          )}
        </div>
      </div>
      {expanded && (
        <ul className={styles.evidence}>
          {item.pathEvidence.map((line, i) => {
            const at = item.detailedPath?.[i]?.location;
            return (
              <li key={i}>
                {line}
                {at && ` at ${at.filePath}:${at.startLine}`}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
};

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
