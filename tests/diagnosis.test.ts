import { describe, expect, it } from 'vitest';
import { f } from '../src/core/fraction';
import { Constraint, SketchDoc, emptyDoc } from '../src/core/model';
import { buildDiagnosisConflictScenario } from '../src/core/scenarios';
import { compareAlgorithms, diagnose, previewRepair, sameIdSet } from '../src/core/diagnosis';
import { validateDocument } from '../src/core/solver';
import { candidateStatus, makeCandidate, mergeCandidates } from '../src/app/diagnosis';
import { AppState, diagnosisStale, initialState, reducer } from '../src/app/reducer';

/**
 * 冲突诊断：引擎（极小冲突核、背景、预算、预演）与状态流转（候选版本、
 * 撤销修复、诊断中改图）的单元测试。
 */

function stateWithScenarioCandidates() {
  const scenario = buildDiagnosisConflictScenario();
  let state = initialState(scenario.baseDoc);
  const c1 = makeCandidate(scenario.baseDoc, scenario.edits[0].label, scenario.edits[0].constraints, scenario.edits[0].changedIds);
  const c2 = makeCandidate(scenario.baseDoc, scenario.edits[1].label, scenario.edits[1].constraints, scenario.edits[1].changedIds);
  state = reducer(state, { type: 'recordCandidate', candidate: c1 });
  state = reducer(state, { type: 'recordCandidate', candidate: c2 });
  return { state, scenario, c1, c2 };
}

function openMergedAndDiagnose(state: AppState, c1: { id: string }, c2: { id: string }): AppState {
  state = reducer(state, { type: 'openDiagnosis', candidateIds: [c1.id, c2.id] });
  return reducer(state, { type: 'runDiagnosis' });
}

describe('诊断引擎：两簇矛盾', () => {
  const scenario = buildDiagnosisConflictScenario();

  it('两种算法都给出极小冲突核（两簇之一），且独立重验与逐条删除见证齐全', () => {
    for (const algorithm of ['deletion', 'quickxplain'] as const) {
      const report = diagnose(scenario.baseDoc, scenario.mergedConstraints, [], { algorithm });
      expect(report.status).toBe('core-found');
      const core = report.core!;
      expect(core.minimal).toBe(true);
      expect(core.verified).toBe(true);
      expect(core.coreInfeasible).toBe(true);
      // 核恰为两簇之一（2 条），不承诺条数最少但不可再删。
      const isCluster = sameIdSet(core.members, scenario.cluster1) || sameIdSet(core.members, scenario.cluster2);
      expect(isCluster).toBe(true);
      expect(core.members).toHaveLength(2);
      // 逐条删除见证：删掉核内任一条后该核可行。
      expect(core.deletionWitnesses).toHaveLength(2);
      for (const w of core.deletionWitnesses) {
        expect(w.feasibleAfterRemoval).toBe(true);
      }
    }
  });

  it('预演停用核内一条：对完整候选集合重算，仍报告另一簇矛盾', () => {
    const report = diagnose(scenario.baseDoc, scenario.mergedConstraints, [], { algorithm: 'quickxplain' });
    const core = report.core!.members;
    const otherCluster = sameIdSet(core, scenario.cluster1) ? scenario.cluster2 : scenario.cluster1;
    const preview = previewRepair(scenario.baseDoc, scenario.mergedConstraints, [core[0]], [], { algorithm: 'quickxplain' });
    // 原核已解除，但整图没有恢复：另一簇必须继续列出。
    expect(preview.feasible).toBe(false);
    expect(preview.remaining).not.toBeNull();
    expect(sameIdSet(preview.remaining!.core!.members, otherCluster)).toBe(true);
    // 再停用另一簇的一条，完整候选集合才恢复可行。
    const second = previewRepair(scenario.baseDoc, scenario.mergedConstraints, [core[0], otherCluster[0]], [], {
      algorithm: 'quickxplain',
    });
    expect(second.feasible).toBe(true);
    expect(validateDocument(second.solvedDoc!).ok).toBe(true);
    expect(second.changedPoints.length).toBeGreaterThan(0);
  });

  it('递归切分在大量相容约束下的求解工作少于逐个试删', () => {
    const cmp = compareAlgorithms(scenario.baseDoc, scenario.mergedConstraints, []);
    expect(cmp.quickxplain.work.checks).toBeLessThan(cmp.deletion.work.checks);
    expect(cmp.quickxplain.work.rowsEliminated).toBeLessThanOrEqual(cmp.deletion.work.rowsEliminated);
    // 两路都验证为极小核。
    expect(cmp.quickxplain.core!.minimal).toBe(true);
    expect(cmp.deletion.core!.minimal).toBe(true);
  });

  it('背景保护：受保护的约束不进核；背景自身矛盾时先说明原因', () => {
    // 保护簇一的“同 X”：核必须避开 C8（簇一在候选侧只剩 C11，或整核取簇二）。
    const steered = diagnose(scenario.baseDoc, scenario.mergedConstraints, ['C8'], { algorithm: 'quickxplain' });
    expect(steered.status).toBe('core-found');
    expect(steered.core!.members).not.toContain('C8');
    expect(steered.core!.minimal).toBe(true);
    expect(steered.core!.verified).toBe(true);
    const plausible =
      sameIdSet(steered.core!.members, ['C11']) || sameIdSet(steered.core!.members, scenario.cluster2);
    expect(plausible).toBe(true);

    // 把簇一两条都设为背景：背景自身矛盾，必须说明原因而不是继续缩核。
    const bg = diagnose(scenario.baseDoc, scenario.mergedConstraints, scenario.cluster1, { algorithm: 'quickxplain' });
    expect(bg.status).toBe('background-inconsistent');
    expect(sameIdSet(bg.backgroundCore!.members, scenario.cluster1)).toBe(true);
    expect(bg.backgroundCore!.verified).toBe(true);
    expect(bg.core).toBeNull();
  });

  it('诊断预算耗尽：只列已证明矛盾的集合与未完成最小化，禁止标极小', () => {
    for (const algorithm of ['deletion', 'quickxplain'] as const) {
      const report = diagnose(scenario.baseDoc, scenario.mergedConstraints, [], { algorithm, budget: 2 });
      expect(report.status).toBe('budget-exhausted');
      const core = report.core!;
      expect(core.minimal).toBe(false);
      expect(core.budgetExhausted).toBe(true);
      // 返回的集合确实已证明矛盾（独立重验）。
      expect(core.coreInfeasible).toBe(true);
      expect(core.verified).toBe(true);
      // 最小化未完成：不做逐条删除见证。
      expect(core.deletionWitnesses.every((w) => w.feasibleAfterRemoval === null)).toBe(true);
    }
  });

  it('候选集合可行时直接报告无冲突', () => {
    const report = diagnose(scenario.baseDoc, scenario.baseDoc.constraints, [], { algorithm: 'quickxplain' });
    expect(report.status).toBe('consistent');
    expect(report.core).toBeNull();
  });

  it('核不可再删，但不承诺是所有冲突中条数最少的一组', () => {
    // {CA,CB} 是 2 条的最小核；{C1,C2,C3} 是 3 条的极小核（不可再删）。
    // 逐个试删按顺序先消掉 CA、CB，最终留下 3 条的极小核。
    const doc: SketchDoc = {
      ...emptyDoc('非最少核'),
      points: [
        { id: 'P', name: 'P', x: f('0'), y: f('0') },
        { id: 'Q', name: 'Q', x: f('0'), y: f('0') },
      ],
    };
    const constraints: Constraint[] = [
      { kind: 'fixed', id: 'CA', point: 'P', x: f('0'), y: f('0') },
      { kind: 'fixed', id: 'CB', point: 'P', x: f('1'), y: f('0') },
      { kind: 'sameX', id: 'C1', a: 'P', b: 'Q' },
      { kind: 'fixed', id: 'C2', point: 'Q', x: f('5'), y: f('0') },
      { kind: 'fixed', id: 'C3', point: 'P', x: f('3'), y: f('0') },
    ];
    const report = diagnose(doc, constraints, [], { algorithm: 'deletion' });
    expect(report.status).toBe('core-found');
    expect(sameIdSet(report.core!.members, ['C1', 'C2', 'C3'])).toBe(true);
    expect(report.core!.minimal).toBe(true);
    expect(report.core!.members).toHaveLength(3);
  });

  it('预演剔除受保护的停用请求', () => {
    const preview = previewRepair(
      scenario.baseDoc,
      scenario.mergedConstraints,
      ['C8'],
      ['C8'],
      { algorithm: 'quickxplain' },
    );
    expect(preview.disabled).toEqual([]);
    expect(preview.feasible).toBe(false);
  });
});

describe('诊断状态：候选与版本核对', () => {
  it('失败编辑只登记候选，不污染已提交几何', () => {
    const { state, scenario, c1 } = stateWithScenarioCandidates();
    expect(state.candidates).toHaveLength(2);
    expect(state.doc).toBe(scenario.baseDoc);
    expect(validateDocument(state.doc).ok).toBe(true);
    expect(candidateStatus(state.candidates.find((c) => c.id === c1.id)!, state.doc)).toBe('open');
  });

  it('合并诊断给出极小冲突核；保护项变化后旧核作废', () => {
    const { state: s0, c1, c2 } = stateWithScenarioCandidates();
    let state = openMergedAndDiagnose(s0, c1, c2);
    const report = state.diagnosis!.report!;
    expect(report.status).toBe('core-found');
    expect(report.core!.minimal).toBe(true);
    expect(report.core!.members).toHaveLength(2);

    // 保护项变化 → 报告与预演全部作废，必须重新诊断。
    state = reducer(state, { type: 'toggleProtect', constraintId: 'C8' });
    expect(state.diagnosis!.report).toBeNull();
    expect(state.diagnosis!.preview).toBeNull();
    state = reducer(state, { type: 'runDiagnosis' });
    // C8 受保护，核必须避开它。
    expect(state.diagnosis!.report!.core!.members).not.toContain('C8');
    expect(state.diagnosis!.report!.core!.minimal).toBe(true);
    // 被保护的约束不能同时列为停用项。
    state = reducer(state, { type: 'toggleDisable', constraintId: 'C8' });
    expect(state.diagnosis!.disabled).not.toContain('C8');
  });

  it('确认修复：完整约束集可行后才提交新几何，并保留停用说明', () => {
    const { state: s0, scenario, c1, c2 } = stateWithScenarioCandidates();
    let state = openMergedAndDiagnose(s0, c1, c2);
    const core = state.diagnosis!.report!.core!.members;
    const otherCluster = sameIdSet(core, scenario.cluster1) ? scenario.cluster2 : scenario.cluster1;

    // 逐项预演：先停用核内一条 → 仍有另一簇。
    state = reducer(state, { type: 'toggleDisable', constraintId: core[0] });
    state = reducer(state, { type: 'runRepairPreview' });
    expect(state.diagnosis!.preview!.feasible).toBe(false);
    expect(sameIdSet(state.diagnosis!.preview!.remaining!.core!.members, otherCluster)).toBe(true);
    // 确认按钮此时不允许提交（reducer 直接拒绝）。
    const docBefore = state.doc;
    state = reducer(state, { type: 'confirmRepair' });
    expect(state.doc).toBe(docBefore);

    // 再停用另一簇一条 → 预演可行 → 确认提交。
    state = reducer(state, { type: 'toggleDisable', constraintId: otherCluster[0] });
    state = reducer(state, { type: 'runRepairPreview' });
    expect(state.diagnosis!.preview!.feasible).toBe(true);
    state = reducer(state, { type: 'confirmRepair' });
    expect(state.diagnosis).toBeNull();
    expect(validateDocument(state.doc).ok).toBe(true);
    const remainingIds = state.doc.constraints.map((c) => c.id);
    expect(remainingIds).not.toContain(core[0]);
    expect(remainingIds).not.toContain(otherCluster[0]);
    // 停用说明保留在提交标签与候选记录上。
    expect(state.past[state.past.length - 1].label).toContain('停用');
    expect(state.past[state.past.length - 1].label).toContain(core[0]);
    const resolved = state.candidates.find((c) => c.id === c1.id)!;
    expect(resolved.resolvedNote).toContain('停用');
    expect(candidateStatus(resolved, state.doc)).toBe('resolved');
  });

  it('撤销修复后候选回到待处理，重做又回到已修复', () => {
    const { state: s0, c1, c2 } = stateWithScenarioCandidates();
    let state = openMergedAndDiagnose(s0, c1, c2);
    const core = state.diagnosis!.report!.core!.members;
    const otherCluster = sameIdSet(core, buildDiagnosisConflictScenario().cluster1)
      ? buildDiagnosisConflictScenario().cluster2
      : buildDiagnosisConflictScenario().cluster1;
    state = reducer(state, { type: 'toggleDisable', constraintId: core[0] });
    state = reducer(state, { type: 'toggleDisable', constraintId: otherCluster[0] });
    state = reducer(state, { type: 'runRepairPreview' });
    state = reducer(state, { type: 'confirmRepair' });
    const find = (s: AppState) => s.candidates.find((c) => c.id === c1.id)!;
    expect(candidateStatus(find(state), state.doc)).toBe('resolved');

    state = reducer(state, { type: 'undo' });
    expect(candidateStatus(find(state), state.doc)).toBe('open');
    expect(state.doc.constraints.some((c) => c.id === core[0])).toBe(true);

    state = reducer(state, { type: 'redo' });
    expect(candidateStatus(find(state), state.doc)).toBe('resolved');
    expect(state.doc.constraints.some((c) => c.id === core[0])).toBe(false);
  });

  it('诊断中改图：旧解释失效，修复提交被拒绝', () => {
    const { state: s0, c1, c2 } = stateWithScenarioCandidates();
    let state = openMergedAndDiagnose(s0, c1, c2);
    const core = state.diagnosis!.report!.core!.members;
    const otherCluster = sameIdSet(core, buildDiagnosisConflictScenario().cluster1)
      ? buildDiagnosisConflictScenario().cluster2
      : buildDiagnosisConflictScenario().cluster1;
    state = reducer(state, { type: 'toggleDisable', constraintId: core[0] });
    state = reducer(state, { type: 'toggleDisable', constraintId: otherCluster[0] });
    state = reducer(state, { type: 'runRepairPreview' });
    expect(state.diagnosis!.preview!.feasible).toBe(true);

    // 诊断中改图（任意提交）→ 旧解释失效。
    state = reducer(state, { type: 'commit', doc: { ...state.doc, name: '改名' }, label: '改名' });
    expect(diagnosisStale(state)).toBe(true);
    const docNow = state.doc;
    state = reducer(state, { type: 'confirmRepair' });
    expect(state.doc).toBe(docNow);
    // 重新诊断也被拒绝（候选基准已不是当前文档），报告清空。
    state = reducer(state, { type: 'runDiagnosis' });
    expect(state.diagnosis!.report).toBeNull();
  });

  it('连续失败编辑：候选各自核对版本，不同版本不能合并', () => {
    const scenario = buildDiagnosisConflictScenario();
    let state = initialState(scenario.baseDoc);
    const first = makeCandidate(
      scenario.baseDoc,
      scenario.edits[0].label,
      scenario.edits[0].constraints,
      scenario.edits[0].changedIds,
    );
    state = reducer(state, { type: 'recordCandidate', candidate: first });
    // 一次无关提交后，第二次失败编辑基于新版本。
    const doc2 = { ...scenario.baseDoc, name: 'v2' };
    state = reducer(state, { type: 'commit', doc: doc2, label: '改名' });
    const second = makeCandidate(doc2, scenario.edits[1].label, scenario.edits[1].constraints, scenario.edits[1].changedIds);
    state = reducer(state, { type: 'recordCandidate', candidate: second });

    const findFirst = (s: AppState) => s.candidates.find((c) => c.id === first.id)!;
    const findSecond = (s: AppState) => s.candidates.find((c) => c.id === second.id)!;
    expect(candidateStatus(findFirst(state), state.doc)).toBe('superseded');
    expect(candidateStatus(findSecond(state), state.doc)).toBe('open');
    expect(mergeCandidates([first, second])).toBeNull();

    // 撤销改名后，第一条候选重新对得上当前版本。
    state = reducer(state, { type: 'undo' });
    expect(candidateStatus(findFirst(state), state.doc)).toBe('open');
    expect(candidateStatus(findSecond(state), state.doc)).toBe('superseded');
  });

  it('移除候选会同步收缩诊断会话', () => {
    const { state: s0, c1, c2 } = stateWithScenarioCandidates();
    let state = openMergedAndDiagnose(s0, c1, c2);
    state = reducer(state, { type: 'dismissCandidate', id: c1.id });
    expect(state.diagnosis).not.toBeNull();
    expect(state.diagnosis!.candidateIds).toEqual([c2.id]);
    expect(state.diagnosis!.report).toBeNull();
    state = reducer(state, { type: 'dismissCandidate', id: c2.id });
    expect(state.diagnosis).toBeNull();
    expect(state.candidates).toHaveLength(0);
  });
});
