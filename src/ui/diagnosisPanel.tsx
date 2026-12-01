import * as React from 'react';
import { Action, AppState, activeCandidate, diagnosisStale } from '../app/reducer';
import { FailedEditCandidate, candidateStatus } from '../app/diagnosis';
import { CoreExplanation, DiagnosisReport } from '../core/diagnosis';
import { Constraint, SketchDoc, describeConstraint } from '../core/model';

/**
 * 冲突诊断工作区。
 *
 * 被拒绝的编辑以独立候选保存在这里（已提交几何不受污染）。设计者可以：
 *   1. 把一部分原尺寸勾选为不可停用的背景（先检查背景自身可行）；
 *   2. 用「逐个试删」或「递归切分」求极小冲突核，并比较两路的求解工作；
 *   3. 逐项预演停用某条约束 —— 对完整候选集合重算，仍有矛盾会继续列出；
 *   4. 自己选定停用项后确认修复，服务只提出解释，绝不自动删尺寸。
 */

export interface DiagnosisPanelProps {
  state: AppState;
  dispatch: React.Dispatch<Action>;
  onLoadDemo: () => void;
}

const STATUS_LABEL = { open: '待处理', resolved: '已修复', superseded: '基于旧版本' } as const;
const STATUS_CLASS = { open: 'free', resolved: 'determined', superseded: 'warn' } as const;

export function DiagnosisPanel(props: DiagnosisPanelProps) {
  const { state, dispatch } = props;
  const [mergeSel, setMergeSel] = React.useState<string[]>([]);
  const validMergeSel = mergeSel.filter((id) => state.candidates.some((c) => c.id === id));
  const selectedForMerge = state.candidates.filter((c) => validMergeSel.includes(c.id));
  const mergeable =
    selectedForMerge.length >= 2 && selectedForMerge.every((c) => c.baseDoc === selectedForMerge[0].baseDoc);

  const toggleMerge = (id: string) => {
    setMergeSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <section className="side-section" data-testid="diagnosis-panel">
      <h2>
        冲突诊断 <span className="count">{state.candidates.length}</span>
        <button className="small" onClick={props.onLoadDemo} title="载入含两簇矛盾的示例并生成两条失败编辑候选">
          载入两簇冲突示例
        </button>
      </h2>

      {state.candidates.length === 0 && (
        <div className="empty-note">
          没有被拒绝的编辑。改尺寸或加约束与现有硬约束矛盾时，会作为独立候选保存在这里（已提交几何不受影响）。
        </div>
      )}

      <div className="stack">
        {state.candidates.map((c) => (
          <CandidateRow
            key={c.id}
            candidate={c}
            state={state}
            mergeChecked={validMergeSel.includes(c.id)}
            onToggleMerge={() => toggleMerge(c.id)}
            onOpen={() => dispatch({ type: 'openDiagnosis', candidateIds: [c.id] })}
            onDismiss={() => dispatch({ type: 'dismissCandidate', id: c.id })}
          />
        ))}
      </div>

      {validMergeSel.length >= 2 && (
        <div className="row" style={{ marginTop: 6 }}>
          <button
            className="small primary"
            disabled={!mergeable}
            title={mergeable ? '把选中的连续失败编辑合并成一份候选诊断' : '只有基于同一版本的候选才能合并'}
            onClick={() => dispatch({ type: 'openDiagnosis', candidateIds: validMergeSel })}
          >
            合并诊断（{validMergeSel.length}）
          </button>
          {!mergeable && <span className="tiny muted">所选候选基于不同版本，不能合并</span>}
        </div>
      )}

      {state.diagnosis && <Workspace state={state} dispatch={dispatch} />}
    </section>
  );
}

function CandidateRow(props: {
  candidate: FailedEditCandidate;
  state: AppState;
  mergeChecked: boolean;
  onToggleMerge: () => void;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const { candidate: c, state } = props;
  const status = candidateStatus(c, state.doc);
  const active = state.diagnosis?.candidateIds.includes(c.id);
  return (
    <div className={`diag-candidate ${active ? 'active' : ''}`}>
      <label className="row tiny" style={{ gap: 4 }} title="勾选后可与其它候选合并诊断">
        <input type="checkbox" checked={props.mergeChecked} onChange={props.onToggleMerge} aria-label="选择合并" />
      </label>
      <div className="grow">
        <div className="tiny" style={{ fontWeight: 600 }}>{c.label}</div>
        <div className="tiny muted">
          {c.createdAt.slice(11, 19)} · 改动 {c.changedIds.join('、')}
          {status === 'resolved' && c.resolvedNote ? ` · ${c.resolvedNote}` : ''}
        </div>
      </div>
      <span className={`badge ${STATUS_CLASS[status]}`}>{STATUS_LABEL[status]}</span>
      <button className="small" onClick={props.onOpen} disabled={active}>
        诊断
      </button>
      <button className="small ghost danger" onClick={props.onDismiss} title="移除该候选（不影响已提交几何）">
        移除
      </button>
    </div>
  );
}

function Workspace(props: { state: AppState; dispatch: React.Dispatch<Action> }) {
  const { state, dispatch } = props;
  const dg = state.diagnosis!;
  const candidate = activeCandidate(state);
  const stale = diagnosisStale(state);
  if (!candidate) {
    return (
      <div className="diag-workspace">
        <div className="hint-inline">候选已被移除。</div>
        <button className="small" onClick={() => dispatch({ type: 'closeDiagnosis' })}>关闭诊断</button>
      </div>
    );
  }
  const doc = candidate.baseDoc;
  const report = dg.report;

  return (
    <div className="diag-workspace">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="tiny" style={{ fontWeight: 700 }}>诊断候选：{candidate.label}</div>
        <button className="small ghost" onClick={() => dispatch({ type: 'closeDiagnosis' })}>关闭</button>
      </div>

      {stale && (
        <div className="diag-banner stale">
          文档已变化，以下为旧版本的解释，已失效。回到候选对应版本后可重新诊断；修复提交已被禁止。
        </div>
      )}

      <div className="diag-constraints">
        <div className="tiny muted" style={{ marginBottom: 4 }}>
          候选约束集（{candidate.constraints.length} 条）——勾选「背景」表示该尺寸不可停用；勾选「停用」表示预演时移除。
        </div>
        {candidate.constraints.map((c) => (
          <ConstraintRow
            key={c.id}
            constraint={c}
            doc={doc}
            changed={candidate.changedIds.includes(c.id)}
            protected={dg.protectedIds.includes(c.id)}
            disabled={dg.disabled.includes(c.id)}
            inCore={Boolean(report?.core?.members.includes(c.id))}
            inBackgroundCore={Boolean(report?.backgroundCore?.members.includes(c.id))}
            inRemainingCore={Boolean(dg.preview?.remaining?.core?.members.includes(c.id))}
            onToggleProtect={() => dispatch({ type: 'toggleProtect', constraintId: c.id })}
            onToggleDisable={() => dispatch({ type: 'toggleDisable', constraintId: c.id })}
            onHover={(ids) => dispatch({ type: 'highlight', ids })}
          />
        ))}
      </div>

      <div className="row wrap tiny" style={{ gap: 10 }}>
        <span className="muted">缩核算法：</span>
        <label className="row tiny" style={{ gap: 3 }}>
          <input
            type="radio"
            checked={dg.algorithm === 'quickxplain'}
            onChange={() => dispatch({ type: 'setDiagnosisAlgorithm', algorithm: 'quickxplain' })}
          />
          递归切分
        </label>
        <label className="row tiny" style={{ gap: 3 }}>
          <input
            type="radio"
            checked={dg.algorithm === 'deletion'}
            onChange={() => dispatch({ type: 'setDiagnosisAlgorithm', algorithm: 'deletion' })}
          />
          逐个试删
        </label>
        <label className="row tiny" style={{ gap: 3 }}>
          预算
          <input
            type="text"
            aria-label="诊断预算"
            placeholder="不限"
            value={dg.budget ?? ''}
            onChange={(e) => {
              const v = e.target.value.trim();
              if (v === '') dispatch({ type: 'setDiagnosisBudget', budget: null });
              else if (/^\d+$/.test(v)) dispatch({ type: 'setDiagnosisBudget', budget: Number(v) });
            }}
            style={{ width: 52 }}
          />
        </label>
      </div>
      <div className="row">
        <button className="small primary" disabled={stale} onClick={() => dispatch({ type: 'runDiagnosis' })}>
          开始诊断
        </button>
        <button className="small" disabled={stale} onClick={() => dispatch({ type: 'compareDiagnosis' })}>
          对比两种算法
        </button>
      </div>

      {report && <ReportView report={report} doc={doc} constraints={candidate.constraints} dispatch={dispatch} />}

      {dg.comparison && (
        <div className="diag-compare">
          <div className="tiny" style={{ fontWeight: 700, marginBottom: 3 }}>求解工作对比（同一候选、同一背景）</div>
          <table>
            <thead>
              <tr><th>算法</th><th>检查次数</th><th>消元行数</th><th>核</th></tr>
            </thead>
            <tbody>
              <tr>
                <td>递归切分</td>
                <td>{dg.comparison.quickxplain.work.checks}</td>
                <td>{dg.comparison.quickxplain.work.rowsEliminated}</td>
                <td className="mono tiny">{(dg.comparison.quickxplain.core?.members ?? []).join(' + ') || '—'}</td>
              </tr>
              <tr>
                <td>逐个试删</td>
                <td>{dg.comparison.deletion.work.checks}</td>
                <td>{dg.comparison.deletion.work.rowsEliminated}</td>
                <td className="mono tiny">{(dg.comparison.deletion.core?.members ?? []).join(' + ') || '—'}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="diag-repair">
        <div className="tiny" style={{ fontWeight: 700 }}>修复（停用项由你选定，服务只提出解释）</div>
        <div className="tiny muted">
          已选停用：{dg.disabled.length > 0 ? dg.disabled.join('、') : '未选择（在上方约束清单勾选）'}
        </div>
        <div className="row">
          <button className="small" disabled={stale} onClick={() => dispatch({ type: 'runRepairPreview' })}>
            预演停用
          </button>
          <button
            className="small primary"
            disabled={stale || !dg.preview?.feasible}
            title={dg.preview?.feasible ? '完整约束集可行，确认后提交新几何并保留停用说明' : '先预演且完整集合可行后才能提交'}
            onClick={() => dispatch({ type: 'confirmRepair' })}
          >
            确认修复并提交
          </button>
        </div>
        {dg.preview && (
          dg.preview.feasible ? (
            <div className="diag-banner ok">
              预演可行：停用 {dg.preview.disabled.join('、') || '（无）'} 后完整候选集合可行，
              {dg.preview.changedPoints.length} 个点坐标将变化（{dg.preview.changedPoints.join('、') || '无'}）。
              确认后提交新几何并保留停用说明。
            </div>
          ) : (
            <div className="diag-banner bad">
              仍有矛盾：停用 {dg.preview.disabled.join('、') || '（无）'} 后完整候选集合仍不可行
              {dg.preview.remaining?.core ? (
                <>，另一处冲突核 = {dg.preview.remaining.core.members.join(' + ')}。继续勾选停用项后重新预演。</>
              ) : (
                <>。继续勾选停用项后重新预演。</>
              )}
            </div>
          )
        )}
      </div>
    </div>
  );
}

function ConstraintRow(props: {
  constraint: Constraint;
  doc: SketchDoc;
  changed: boolean;
  protected: boolean;
  disabled: boolean;
  inCore: boolean;
  inBackgroundCore: boolean;
  inRemainingCore: boolean;
  onToggleProtect: () => void;
  onToggleDisable: () => void;
  onHover: (ids: string[]) => void;
}) {
  const c = props.constraint;
  const cls = [
    'diag-constraint',
    props.inCore ? 'in-core' : '',
    props.inBackgroundCore ? 'in-bg-core' : '',
    props.inRemainingCore ? 'in-remaining' : '',
    props.disabled ? 'is-disabled' : '',
  ].join(' ');
  return (
    <div
      className={cls}
      onMouseEnter={() => props.onHover([c.id])}
      onMouseLeave={() => props.onHover([])}
    >
      <label className="row tiny" style={{ gap: 3 }} title="设为背景：不可停用，诊断时先验证背景自身可行">
        <input type="checkbox" checked={props.protected} onChange={props.onToggleProtect} aria-label={`背景 ${c.id}`} />
        背景
      </label>
      <label className="row tiny" style={{ gap: 3 }} title="停用：预演修复时从候选集合中移除">
        <input
          type="checkbox"
          checked={props.disabled}
          disabled={props.protected}
          onChange={props.onToggleDisable}
          aria-label={`停用 ${c.id}`}
        />
        停用
      </label>
      <span className="mono tiny" style={{ minWidth: 30, color: '#1d4ed8', fontWeight: 600 }}>{c.id}</span>
      <span className="grow tiny">{describeConstraint(props.doc, c)}</span>
      {props.changed && <span className="badge drag">本次编辑</span>}
      {props.protected && <span className="badge soft">背景</span>}
      {props.inCore && <span className="badge error">核</span>}
      {props.inBackgroundCore && <span className="badge error">背景核</span>}
      {props.inRemainingCore && !props.inCore && <span className="badge warn">新核</span>}
    </div>
  );
}

function ReportView(props: { report: DiagnosisReport; doc: SketchDoc; constraints: Constraint[]; dispatch: React.Dispatch<Action> }) {
  const { report, doc, constraints, dispatch } = props;
  if (report.status === 'background-inconsistent' && report.backgroundCore) {
    return (
      <div className="diag-report bad">
        <div className="diag-report-title">
          背景约束自身矛盾 —— 不能假定背景可行继续缩核，请先调整保护项
        </div>
        <CoreView core={report.backgroundCore} doc={doc} constraints={constraints} dispatch={dispatch} />
        <WorkLine report={report} />
      </div>
    );
  }
  if (report.status === 'consistent') {
    return (
      <div className="diag-report ok">
        <div className="diag-report-title">当前候选在保护设置下可行，没有需要解释的冲突</div>
        <WorkLine report={report} />
      </div>
    );
  }
  if (!report.core) return null;
  const exhausted = report.status === 'budget-exhausted';
  return (
    <div className={`diag-report ${exhausted ? 'warn' : 'bad'}`}>
      <div className="diag-report-title">
        {exhausted
          ? '已证明矛盾的集合（最小化未完成：诊断预算耗尽，禁止标极小）'
          : report.core.minimal
            ? '极小冲突核：核本身不可行，删掉核内任一条后该核可行（不承诺条数最少）'
            : '冲突核（独立重验未通过，请重新诊断）'}
      </div>
      <CoreView core={report.core} doc={doc} constraints={constraints} dispatch={dispatch} />
      <WorkLine report={report} />
    </div>
  );
}

function CoreView(props: {
  core: CoreExplanation;
  doc: SketchDoc;
  constraints: Constraint[];
  dispatch: React.Dispatch<Action>;
}) {
  const { core, doc, constraints, dispatch } = props;
  const witnessOf = (id: string) => core.deletionWitnesses.find((w) => w.id === id);
  return (
    <div className="diag-core">
      {core.members.map((id) => {
        const constraint = constraints.find((c) => c.id === id) ?? null;
        const witness = witnessOf(id);
        return (
          <div
            key={id}
            className="diag-core-member"
            onMouseEnter={() => dispatch({ type: 'highlight', ids: [id] })}
            onMouseLeave={() => dispatch({ type: 'highlight', ids: [] })}
          >
            <span className="mono tiny" style={{ color: '#1d4ed8', fontWeight: 700 }}>{id}</span>
            <span className="grow tiny">
              {constraint ? describeConstraint(doc, constraint) : '（已不存在的约束）'}
            </span>
            {witness && witness.feasibleAfterRemoval === true && (
              <span className="badge determined" title="逐条删除见证：从核中删掉这一条后恢复可行">删后可行 ✓</span>
            )}
            {witness && witness.feasibleAfterRemoval === false && (
              <span className="badge error" title="删除后仍不可行：该集合不是极小核">删后仍矛盾</span>
            )}
            {witness && witness.feasibleAfterRemoval === null && (
              <span className="badge soft" title="预算耗尽，未做逐条删除见证">未验证</span>
            )}
          </div>
        );
      })}
      {core.verified && <div className="tiny muted">已用独立求解路径重验：核不可行{core.minimal ? '，逐条删除均可行' : ''}。</div>}
    </div>
  );
}

function WorkLine(props: { report: DiagnosisReport }) {
  const { work, verificationWork } = props.report;
  return (
    <div className="stat-grid" style={{ marginTop: 4 }}>
      <span className="stat">检查 <b>{work.checks}</b> 次</span>
      <span className="stat">消元 <b>{work.rowsEliminated}</b> 行</span>
      <span className="stat">独立重验 <b>{verificationWork.checks}</b> 次</span>
    </div>
  );
}
