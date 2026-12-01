import { Frac } from '../core/fraction';
import { Constraint, ConstraintDraft, SketchDoc, describeConstraint, nextConstraintId, nowIso } from '../core/model';

/**
 * 失败编辑候选。
 *
 * 一次被求解器拒绝的编辑（改尺寸 / 加约束）不会触碰已提交几何，而是把
 * “基准文档 + 完整候选约束集”存成一条独立候选，供冲突诊断工作区逐项
 * 分析。候选是不可变快照：基准文档按引用保存（文档在本应用中不可变），
 * 之后任何提交 / 撤销 / 重做都能通过引用比较精确判断候选是否仍然对得上
 * 当前版本。
 */

export interface FailedEditCandidate {
  id: string;
  /** 人类可读的失败编辑描述（如「修改尺寸 C6 = 7」）。 */
  label: string;
  createdAt: string;
  /** 失败编辑基于的已提交文档（快照引用，用于版本核对）。 */
  baseDoc: SketchDoc;
  /** 候选完整约束集 = 基准约束 + 本次编辑改动。 */
  constraints: Constraint[];
  /** 本次编辑新增 / 修改的约束 id。 */
  changedIds: string[];
  /** 修复提交后的文档（用于撤销 / 重做时识别候选状态）。 */
  resolvedDoc?: SketchDoc;
  /** 停用说明，随修复提交保留。 */
  resolvedNote?: string;
}

let candidateSeq = 0;

function nextCandidateId(): string {
  candidateSeq += 1;
  return `cand-${Date.now().toString(36)}-${candidateSeq}`;
}

/** 通用候选构造：基准文档 + 完整候选约束集 + 本次改动 id 列表。 */
export function makeCandidate(
  doc: SketchDoc,
  label: string,
  constraints: Constraint[],
  changedIds: string[],
): FailedEditCandidate {
  return {
    id: nextCandidateId(),
    label,
    createdAt: nowIso(),
    baseDoc: doc,
    constraints,
    changedIds,
  };
}

/** 改尺寸被拒绝 → 候选约束集把该尺寸替换为新值。 */
export function makeDimensionEditCandidate(doc: SketchDoc, constraintId: string, newDelta: Frac): FailedEditCandidate {
  const target = doc.constraints.find((c) => c.id === constraintId);
  const constraints = doc.constraints.map((c) =>
    c.id === constraintId && (c.kind === 'horiz' || c.kind === 'vert') ? { ...c, delta: newDelta } : c,
  );
  return makeCandidate(
    doc,
    `修改尺寸 ${constraintId} = ${newDelta.toDisplay()}${target ? `（${describeConstraint(doc, target)}）` : ''}`,
    constraints,
    [constraintId],
  );
}

/** 添加约束被拒绝 → 候选约束集在末尾追加这条新约束。 */
export function makeAddConstraintCandidate(doc: SketchDoc, draft: ConstraintDraft): FailedEditCandidate {
  const withId = { ...draft, id: nextConstraintId(doc) } as Constraint;
  return makeCandidate(
    doc,
    `添加约束 ${withId.id}（${describeConstraint(doc, withId)}）`,
    [...doc.constraints, withId],
    [withId.id],
  );
}

export type CandidateStatus = 'open' | 'resolved' | 'superseded';

/**
 * 候选与当前文档的版本核对（纯派生，不落状态）：
 *   - open：候选基准就是当前文档，可诊断、可修复；
 *   - resolved：当前文档正是该候选的修复结果（撤销修复会回到 open）；
 *   - superseded：文档已经走到其它版本（诊断中改图 / 新的提交），
 *     旧解释失效，只能查看或移除。
 */
export function candidateStatus(candidate: FailedEditCandidate, doc: SketchDoc): CandidateStatus {
  if (candidate.resolvedDoc && candidate.resolvedDoc === doc) return 'resolved';
  if (candidate.baseDoc === doc) return 'open';
  return 'superseded';
}

/**
 * 合并连续失败编辑：多次失败各自只带一簇矛盾，合并诊断才能看到完整的
 * 冲突图景。所有候选必须基于同一份基准文档（同一版本），否则拒绝合并。
 */
export function mergeCandidates(candidates: FailedEditCandidate[]): FailedEditCandidate | null {
  if (candidates.length === 0) return null;
  const base = candidates[0].baseDoc;
  if (!candidates.every((c) => c.baseDoc === base)) return null;
  let constraints = base.constraints.slice();
  const changedIds: string[] = [];
  for (const candidate of candidates) {
    for (const id of candidate.changedIds) {
      const edited = candidate.constraints.find((c) => c.id === id);
      if (!edited) continue;
      if (constraints.some((c) => c.id === id)) {
        constraints = constraints.map((c) => (c.id === id ? edited : c));
      } else {
        constraints = [...constraints, edited];
      }
      if (!changedIds.includes(id)) changedIds.push(id);
    }
  }
  return {
    id: `merged:${candidates.map((c) => c.id).join('+')}`,
    label: `合并 ${candidates.length} 次失败编辑（${candidates.map((c) => c.changedIds.join('、')).join('；')}）`,
    createdAt: nowIso(),
    baseDoc: base,
    constraints,
    changedIds,
  };
}
