import { buildVarIndex, compileConstraint } from './constraints';
import { Equation, isConsistent } from './linalg';
import { Constraint, SketchDoc } from './model';
import { solveDocument, validateDocument } from './solver';

/**
 * 冲突诊断引擎。
 *
 * 一次被拒绝的编辑会以“候选约束集”的形式送到这里（已提交几何不被污染）。
 * 诊断回答三个问题：
 *   1. 用户设为不可停用的背景约束自身是否可行（背景已矛盾时必须先说清原因，
 *      不能假定它可行继续缩核）；
 *   2. 候选集合里哪一小撮约束共同冲突 —— 极小冲突核：核本身不可行，删掉核内
 *      任一条后该核可行；它是“不可再删”的核，不承诺是所有冲突中条数最少的一组；
 *   3. 预演停用某些约束后，对完整候选集合（而非只对核）重算是否恢复可行，
 *      若另有矛盾继续列出。
 *
 * 两种缩核算法：
 *   - deletion（逐个试删）：按顺序逐条试删候选，仍不可行就永久移除。调用顺序
 *     清楚，但相容约束多时每条都要重复一次完整消元。
 *   - quickxplain（递归切分）：每次把候选切成两半递归，可整片跳过相容集合；
 *     必须正确维护递归背景（已确定保留的部分并入背景）与已知可行条件
 *     （Δ 为空时背景的可行性已在父层确认，不重复检查）。
 * 两路得到的核都用一条独立的求解路径重新验证：核不可行 + 逐条删除见证。
 *
 * 诊断预算以“可行性检查次数”计量。预算耗尽时只报告已证明矛盾的集合与
 * “最小化未完成”，禁止标极小。
 */

export type CoreAlgorithm = 'deletion' | 'quickxplain';

/** 求解工作量：检查次数 + 累计送入消元的方程行数。 */
export interface WorkCounter {
  checks: number;
  rowsEliminated: number;
}

export interface Probe {
  /** 对给定约束 id 子集（与背景合并后）做精确一致性判定。 */
  isFeasible(constraintIds: string[]): boolean;
  readonly work: WorkCounter;
}

/**
 * 预编译每条约束的方程，之后每次子集判定只收集对应方程做一次精确 RREF。
 * 所有判定都在 BigInt 分数上完成，与主求解器同一套算术。
 */
export function makeProbe(doc: SketchDoc, constraints: Constraint[]): Probe {
  const { varIndex } = buildVarIndex(doc);
  const ncols = varIndex.size;
  const equationsById = new Map<string, Equation[]>();
  for (const c of constraints) {
    equationsById.set(c.id, compileConstraint(c, varIndex));
  }
  const work: WorkCounter = { checks: 0, rowsEliminated: 0 };
  return {
    work,
    isFeasible(constraintIds: string[]): boolean {
      work.checks += 1;
      const equations: Equation[] = [];
      for (const id of constraintIds) {
        const list = equationsById.get(id);
        if (list) equations.push(...list);
      }
      work.rowsEliminated += equations.length;
      return isConsistent(equations, ncols);
    },
  };
}

export interface ShrinkResult {
  /** 仍留在集合里的候选约束 id（背景不在其中）。 */
  members: string[];
  /** true 表示预算耗尽、最小化未完成，members 只是已证明矛盾的集合。 */
  budgetExhausted: boolean;
}

/**
 * 逐个试删：不变量是“背景 ∪ current 不可行”。逐条尝试把候选从 current 拿掉，
 * 若剩余仍不可行则永久移除；走完一遍后留下来的集合不可再删（删除极小的核）。
 * 预算耗尽时立即停止，current 仍是已证明矛盾的集合，但最小化未完成。
 */
export function minimizeByDeletion(
  probe: Probe,
  candidateIds: string[],
  backgroundIds: string[],
  budget: number,
): ShrinkResult {
  let current = [...candidateIds];
  for (const id of candidateIds) {
    if (!current.includes(id)) continue;
    if (probe.work.checks >= budget) return { members: current, budgetExhausted: true };
    const trial = current.filter((x) => x !== id);
    if (!probe.isFeasible([...backgroundIds, ...trial])) {
      current = trial;
    }
  }
  return { members: current, budgetExhausted: false };
}

class BudgetExceeded extends Error {
  constructor() {
    super('诊断预算耗尽');
    this.name = 'BudgetExceeded';
  }
}

/**
 * 递归切分（QuickXplain）。qx(bgExtra, delta, c) 的语义：在背景
 * “backgroundIds ∪ bgExtra” 下，从 c 中找出构成冲突所必需的部分。
 *   - delta 是上一层刚并入背景的那批约束；只有 delta 非空时才需要重新检查
 *     背景可行性（delta 为空时背景可行是父层已确认的条件，不重复消元）；
 *   - 若背景自身已不可行，说明冲突完全在背景里，c 不需要负责，返回空；
 *   - 否则把 c 切成两半，先在一半中递归（另一半并入背景），再在另一半中
 *     递归（已找到的部分并入背景）。
 * bestKnown 跟踪迄今已证明不可行的最小候选集合：预算在任意一次检查前耗尽时，
 * 沿递归栈抛出，外层用它返回一个仍然“已证明矛盾”的集合（标最小化未完成）。
 */
export function minimizeBySplitting(
  probe: Probe,
  candidateIds: string[],
  backgroundIds: string[],
  budget: number,
): ShrinkResult {
  let bestKnown = [...candidateIds];
  const check = (extra: string[]): boolean => {
    if (probe.work.checks >= budget) throw new BudgetExceeded();
    const feasible = probe.isFeasible([...backgroundIds, ...extra]);
    if (!feasible && extra.length < bestKnown.length) bestKnown = [...extra];
    return feasible;
  };
  const qx = (bgExtra: string[], delta: string[], c: string[]): string[] => {
    if (delta.length > 0 && !check(bgExtra)) return [];
    if (c.length === 0) return [];
    if (c.length === 1) return c;
    const half = Math.ceil(c.length / 2);
    const c1 = c.slice(0, half);
    const c2 = c.slice(half);
    const d1 = qx([...bgExtra, ...c2], c2, c1);
    const d2 = qx([...bgExtra, ...d1], d1, c2);
    return [...d1, ...d2];
  };
  try {
    // 顶层传空 delta：背景可行性由 diagnose 在调用前检查，这里不重复。
    return { members: qx([], [], candidateIds), budgetExhausted: false };
  } catch (err) {
    if (err instanceof BudgetExceeded) return { members: bestKnown, budgetExhausted: true };
    throw err;
  }
}

export interface DeletionWitness {
  id: string;
  /** 从“背景 ∪ 核”中删掉这一条后是否恢复可行；null = 未验证（预算耗尽）。 */
  feasibleAfterRemoval: boolean | null;
}

export interface CoreVerification {
  /** 独立重验：背景 ∪ 核 确实不可行。 */
  coreInfeasible: boolean;
  witnesses: DeletionWitness[];
  work: WorkCounter;
}

/**
 * 独立重验：用一条全新的求解路径（重新编译方程、重新计数）验证
 *   1. 背景 ∪ 核 不可行；
 *   2. 逐条删除见证 —— 删掉核内任一条后恢复可行。
 * 预算耗尽跳过的核只做第 1 项（证明“集合确实矛盾”），删除见证标 null。
 */
export function verifyCore(
  doc: SketchDoc,
  constraints: Constraint[],
  backgroundIds: string[],
  coreIds: string[],
  options: { withWitnesses: boolean },
): CoreVerification {
  const probe = makeProbe(doc, constraints);
  const coreInfeasible = !probe.isFeasible([...backgroundIds, ...coreIds]);
  const witnesses: DeletionWitness[] = coreIds.map((id) => {
    if (!options.withWitnesses) return { id, feasibleAfterRemoval: null };
    const rest = coreIds.filter((x) => x !== id);
    return { id, feasibleAfterRemoval: probe.isFeasible([...backgroundIds, ...rest]) };
  });
  return { coreInfeasible, witnesses, work: { ...probe.work } };
}

export interface CoreExplanation {
  members: string[];
  /** 不可再删的极小核；预算耗尽时恒为 false（禁止标极小）。 */
  minimal: boolean;
  budgetExhausted: boolean;
  /** 独立重验通过（核不可行；完成最小化时含逐条删除见证全部可行）。 */
  verified: boolean;
  coreInfeasible: boolean;
  deletionWitnesses: DeletionWitness[];
}

export type DiagnosisStatus = 'consistent' | 'background-inconsistent' | 'core-found' | 'budget-exhausted';

export interface DiagnosisReport {
  status: DiagnosisStatus;
  algorithm: CoreAlgorithm;
  protectedIds: string[];
  /** 背景自身矛盾时，背景内部的极小冲突核（此时不继续对候选缩核）。 */
  backgroundCore: CoreExplanation | null;
  core: CoreExplanation | null;
  /** 缩核阶段的求解工作（背景检查 + 全集检查 + 最小化）。 */
  work: WorkCounter;
  /** 独立重验阶段的求解工作。 */
  verificationWork: WorkCounter;
}

export interface DiagnoseOptions {
  algorithm: CoreAlgorithm;
  /** 可行性检查次数上限；缺省不限。 */
  budget?: number;
}

/**
 * 对候选约束集做完整诊断。
 * @param doc            提供点与变量的基准文档（已提交几何）
 * @param constraints    候选完整约束集（已提交约束 + 失败编辑的改动）
 * @param protectedIds   用户设为不可停用的背景约束
 */
export function diagnose(
  doc: SketchDoc,
  constraints: Constraint[],
  protectedIds: string[],
  options: DiagnoseOptions,
): DiagnosisReport {
  const budget = options.budget ?? Number.POSITIVE_INFINITY;
  const probe = makeProbe(doc, constraints);
  const allIds = constraints.map((c) => c.id);
  const protectedSet = allIds.filter((id) => protectedIds.includes(id));
  const candidateIds = allIds.filter((id) => !protectedSet.includes(id));
  const noVerification: WorkCounter = { checks: 0, rowsEliminated: 0 };

  // 1. 背景自身必须先可行；背景已矛盾时说明原因，不能假定可行继续缩核。
  if (!probe.isFeasible(protectedSet)) {
    const shrunk = minimizeByDeletion(probe, protectedSet, [], Number.POSITIVE_INFINITY);
    const verification = verifyCore(doc, constraints, [], shrunk.members, { withWitnesses: true });
    const verified =
      verification.coreInfeasible && verification.witnesses.every((w) => w.feasibleAfterRemoval === true);
    return {
      status: 'background-inconsistent',
      algorithm: options.algorithm,
      protectedIds: protectedSet,
      backgroundCore: {
        members: shrunk.members,
        minimal: verified,
        budgetExhausted: false,
        verified,
        coreInfeasible: verification.coreInfeasible,
        deletionWitnesses: verification.witnesses,
      },
      core: null,
      work: { ...probe.work },
      verificationWork: verification.work,
    };
  }

  // 2. 背景 ∪ 候选整体可行：没有需要解释的冲突（例如文档已被其它途径修复）。
  if (probe.isFeasible(allIds)) {
    return {
      status: 'consistent',
      algorithm: options.algorithm,
      protectedIds: protectedSet,
      backgroundCore: null,
      core: null,
      work: { ...probe.work },
      verificationWork: noVerification,
    };
  }

  // 3. 对候选（背景之外）缩核。
  const shrink = options.algorithm === 'deletion' ? minimizeByDeletion : minimizeBySplitting;
  const shrunk = shrink(probe, candidateIds, protectedSet, budget);

  // 4. 独立重验：核不可行；完成最小化时再逐条做删除见证。
  const verification = verifyCore(doc, constraints, protectedSet, shrunk.members, {
    withWitnesses: !shrunk.budgetExhausted,
  });
  const witnessesPassed = verification.witnesses.every((w) => w.feasibleAfterRemoval === true);
  const verified = verification.coreInfeasible && (shrunk.budgetExhausted || witnessesPassed);
  return {
    status: shrunk.budgetExhausted ? 'budget-exhausted' : 'core-found',
    algorithm: options.algorithm,
    protectedIds: protectedSet,
    backgroundCore: null,
    core: {
      members: shrunk.members,
      minimal: !shrunk.budgetExhausted && verified,
      budgetExhausted: shrunk.budgetExhausted,
      verified,
      coreInfeasible: verification.coreInfeasible,
      deletionWitnesses: verification.witnesses,
    },
    work: { ...probe.work },
    verificationWork: verification.work,
  };
}

export interface RepairPreview {
  /** 实际生效的停用集合（被保护或不存在的 id 会被剔除）。 */
  disabled: string[];
  feasible: boolean;
  /** 可行时：完整候选集合减去停用项后重解出的几何（未提交）。 */
  solvedDoc: SketchDoc | null;
  /** 可行时坐标会发生变化的点。 */
  changedPoints: string[];
  /** 仍不可行时：对剩余完整集合重新诊断的报告（继续列出矛盾）。 */
  remaining: DiagnosisReport | null;
}

/**
 * 预演停用：对完整候选集合（不是只对核）减去停用项后重算。
 * 仍不可行时立即对剩余集合再诊断，列出下一处矛盾 —— 不能因为原核解除
 * 就声称整图已恢复。
 */
export function previewRepair(
  doc: SketchDoc,
  constraints: Constraint[],
  disabledIds: string[],
  protectedIds: string[],
  options: DiagnoseOptions,
): RepairPreview {
  const present = new Set(constraints.map((c) => c.id));
  const disabled = [...new Set(disabledIds)].filter((id) => present.has(id) && !protectedIds.includes(id));
  const remaining = constraints.filter((c) => !disabled.includes(c.id));
  const candidateDoc: SketchDoc = { ...doc, constraints: remaining };
  const check = validateDocument(candidateDoc);
  if (check.ok) {
    const solved = solveDocument(candidateDoc);
    const changedPoints: string[] = [];
    for (const p of solved.doc.points) {
      const before = doc.points.find((q) => q.id === p.id);
      if (before && (!before.x.eq(p.x) || !before.y.eq(p.y))) changedPoints.push(p.id);
    }
    return { disabled, feasible: true, solvedDoc: solved.doc, changedPoints, remaining: null };
  }
  const stillProtected = protectedIds.filter((id) => remaining.some((c) => c.id === id));
  const report = diagnose(doc, remaining, stillProtected, options);
  return { disabled, feasible: false, solvedDoc: null, changedPoints: [], remaining: report };
}

export interface AlgorithmComparison {
  deletion: DiagnosisReport;
  quickxplain: DiagnosisReport;
}

/** 同一份候选用两种算法各诊断一次，用于比较求解工作。 */
export function compareAlgorithms(
  doc: SketchDoc,
  constraints: Constraint[],
  protectedIds: string[],
  budget?: number,
): AlgorithmComparison {
  return {
    deletion: diagnose(doc, constraints, protectedIds, { algorithm: 'deletion', budget }),
    quickxplain: diagnose(doc, constraints, protectedIds, { algorithm: 'quickxplain', budget }),
  };
}

/** 两个 id 集合是否相同（顺序无关）。 */
export function sameIdSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}
