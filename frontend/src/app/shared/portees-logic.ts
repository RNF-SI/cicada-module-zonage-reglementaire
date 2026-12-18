import { DispositionPorteeSelection, LogicalConnector } from '../core/models/zonages.models';

export const MAX_PARENS_PER_ITEM = 10;

export type ParenSide = 'open' | 'close';

export interface ParenAnalysis {
  balanced: boolean;
  error: string | null;
  hasAnyParens: boolean;
  unmatchedOpenKeys: Set<string>;
  unmatchedCloseKeys: Set<string>;
  pairPartnerMap: Map<string, string>;
}

export function normalizeParenCount(raw: unknown): number {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_PARENS_PER_ITEM);
}

export function parenKey(side: ParenSide, itemIndex: number, parenIndex: number): string {
  return `${side}:${itemIndex}:${parenIndex}`;
}

export function parenRange(count: number | undefined): number[] {
  const n = normalizeParenCount(count);
  if (n <= 0) return [];
  return Array.from({ length: n }, (_, i) => i);
}

export function analyzeParentheses(
  portees: readonly Pick<DispositionPorteeSelection, 'open_parens' | 'close_parens'>[],
): ParenAnalysis {
  const stack: string[] = [];
  const unmatchedOpenKeys = new Set<string>();
  const unmatchedCloseKeys = new Set<string>();
  const pairPartnerMap = new Map<string, string>();
  let hasAnyParens = false;

  for (let i = 0; i < portees.length; i++) {
    const openCount = normalizeParenCount(portees[i].open_parens);
    const closeCount = normalizeParenCount(portees[i].close_parens);
    if (openCount > 0 || closeCount > 0) {
      hasAnyParens = true;
    }

    for (let k = 0; k < openCount; k++) {
      stack.push(parenKey('open', i, k));
    }
    for (let k = 0; k < closeCount; k++) {
      const cKey = parenKey('close', i, k);
      if (stack.length > 0) {
        const oKey = stack.pop()!;
        pairPartnerMap.set(oKey, cKey);
        pairPartnerMap.set(cKey, oKey);
      } else {
        unmatchedCloseKeys.add(cKey);
      }
    }
  }

  for (const oKey of stack) {
    unmatchedOpenKeys.add(oKey);
  }

  const balanced = unmatchedOpenKeys.size === 0 && unmatchedCloseKeys.size === 0;
  let error: string | null = null;
  if (unmatchedOpenKeys.size > 0 && unmatchedCloseKeys.size > 0) {
    error = 'Parenthèses non équilibrées : une parenthèse fermante précède son ouverture.';
  } else if (unmatchedCloseKeys.size > 0) {
    error = 'Parenthèse fermante « ) » sans parenthèse ouvrante correspondante.';
  } else if (unmatchedOpenKeys.size > 0) {
    error = 'Parenthèse ouvrante « ( » non refermée.';
  }

  return {
    balanced,
    error,
    hasAnyParens,
    unmatchedOpenKeys,
    unmatchedCloseKeys,
    pairPartnerMap,
  };
}

export function reorderPorteeItem(
  portees: readonly DispositionPorteeSelection[],
  fromIdx: number,
  toIdx: number,
): DispositionPorteeSelection[] {
  const n = portees.length;
  if (fromIdx < 0 || fromIdx >= n || toIdx < 0 || toIdx >= n || fromIdx === toIdx) {
    return [...portees];
  }

  // Keep slot-bound structure (connectors & parentheses) stable while moving the portée item
  const slots = portees.map((p) => ({
    connecteur: p.connecteur ?? null,
    open_parens: normalizeParenCount(p.open_parens),
    close_parens: normalizeParenCount(p.close_parens),
  }));

  const items = portees.map((p) => ({
    type_portee: p.type_portee,
    code_portee: p.code_portee,
  }));
  const [moved] = items.splice(fromIdx, 1);
  items.splice(toIdx, 0, moved);

  return items.map((item, idx) => ({
    type_portee: item.type_portee,
    code_portee: item.code_portee,
    connecteur: idx === 0 ? null : slots[idx].connecteur,
    open_parens: slots[idx].open_parens,
    close_parens: slots[idx].close_parens,
  }));
}

export function reorderConnectorSlot(
  portees: readonly DispositionPorteeSelection[],
  fromIdx: number,
  toIdx: number,
  resolveConnector: (p: DispositionPorteeSelection) => LogicalConnector,
): DispositionPorteeSelection[] {
  const n = portees.length;
  if (fromIdx <= 0 || fromIdx >= n || toIdx <= 0 || toIdx >= n || fromIdx === toIdx) {
    return [...portees];
  }
  const connectors = portees.slice(1).map((p) => resolveConnector(p));
  const [moved] = connectors.splice(fromIdx - 1, 1);
  connectors.splice(toIdx - 1, 0, moved);

  return portees.map((p, idx) => ({
    ...p,
    connecteur: idx === 0 ? null : connectors[idx - 1],
  }));
}

export function addParenthesisPair(
  portees: readonly DispositionPorteeSelection[],
): DispositionPorteeSelection[] {
  const n = portees.length;
  if (n < 2) return [...portees];

  // Try to wrap the first ungrouped adjacent pair at depth 0
  let startIdx = -1;
  let endIdx = -1;
  let depth = 0;
  for (let i = 0; i < n - 1; i++) {
    const oCur = normalizeParenCount(portees[i].open_parens);
    const cCur = normalizeParenCount(portees[i].close_parens);
    const oNext = normalizeParenCount(portees[i + 1].open_parens);
    const cNext = normalizeParenCount(portees[i + 1].close_parens);
    if (depth === 0 && oCur === 0 && cCur === 0 && oNext === 0 && cNext === 0) {
      startIdx = i;
      endIdx = i + 1;
      break;
    }
    depth += oCur - cCur;
  }

  if (startIdx < 0) {
    startIdx = 0;
    endIdx = n - 1;
  }

  const startOpen = normalizeParenCount(portees[startIdx].open_parens);
  const endClose = normalizeParenCount(portees[endIdx].close_parens);
  if (startOpen >= MAX_PARENS_PER_ITEM || endClose >= MAX_PARENS_PER_ITEM) {
    return [...portees];
  }

  return portees.map((p, idx) => ({
    ...p,
    open_parens: normalizeParenCount(p.open_parens) + (idx === startIdx ? 1 : 0),
    close_parens: normalizeParenCount(p.close_parens) + (idx === endIdx ? 1 : 0),
  }));
}

export function moveParen(
  portees: readonly DispositionPorteeSelection[],
  side: ParenSide,
  fromIdx: number,
  toIdx: number,
): DispositionPorteeSelection[] {
  const n = portees.length;
  if (fromIdx < 0 || fromIdx >= n || toIdx < 0 || toIdx >= n || fromIdx === toIdx) {
    return [...portees];
  }
  const field = side === 'open' ? 'open_parens' : 'close_parens';
  const fromCount = normalizeParenCount(portees[fromIdx][field]);
  const toCount = normalizeParenCount(portees[toIdx][field]);
  if (fromCount <= 0 || toCount >= MAX_PARENS_PER_ITEM) {
    return [...portees];
  }

  return portees.map((p, idx) => {
    if (idx === fromIdx) {
      return { ...p, [field]: fromCount - 1 };
    }
    if (idx === toIdx) {
      return { ...p, [field]: toCount + 1 };
    }
    return { ...p };
  });
}

export function removeParenAt(
  portees: readonly DispositionPorteeSelection[],
  side: ParenSide,
  itemIndex: number,
  parenIndex: number,
): DispositionPorteeSelection[] {
  const n = portees.length;
  if (itemIndex < 0 || itemIndex >= n) return [...portees];

  const analysis = analyzeParentheses(portees);
  const key = parenKey(side, itemIndex, parenIndex);
  const partnerKey = analysis.pairPartnerMap.get(key) ?? null;

  let partnerSide: ParenSide | null = null;
  let partnerItemIndex = -1;
  if (partnerKey) {
    const [pSide, pItemStr] = partnerKey.split(':');
    partnerSide = pSide === 'open' ? 'open' : 'close';
    partnerItemIndex = Number(pItemStr);
  }

  return portees.map((p, idx) => {
    let openP = normalizeParenCount(p.open_parens);
    let closeP = normalizeParenCount(p.close_parens);
    if (idx === itemIndex) {
      if (side === 'open' && openP > 0) openP -= 1;
      if (side === 'close' && closeP > 0) closeP -= 1;
    }
    if (partnerSide && idx === partnerItemIndex) {
      if (partnerSide === 'open' && openP > 0) openP -= 1;
      if (partnerSide === 'close' && closeP > 0) closeP -= 1;
    }
    return {
      ...p,
      open_parens: openP,
      close_parens: closeP,
    };
  });
}

export function clearAllParentheses(
  portees: readonly DispositionPorteeSelection[],
): DispositionPorteeSelection[] {
  return portees.map((p) => ({
    ...p,
    open_parens: 0,
    close_parens: 0,
  }));
}

export function removePorteeAt(
  portees: readonly DispositionPorteeSelection[],
  removeIdx: number,
): DispositionPorteeSelection[] {
  const n = portees.length;
  if (removeIdx < 0 || removeIdx >= n) return [...portees];

  const removed = portees[removeIdx];
  const remOpen = normalizeParenCount(removed.open_parens);
  const remClose = normalizeParenCount(removed.close_parens);

  const next = portees
    .filter((_, idx) => idx !== removeIdx)
    .map((p) => ({
      ...p,
      open_parens: normalizeParenCount(p.open_parens),
      close_parens: normalizeParenCount(p.close_parens),
    }));

  if (!next.length) return [];

  const touched = new Set<number>();
  if (remOpen > 0) {
    const targetOpenIdx = Math.min(removeIdx, next.length - 1);
    next[targetOpenIdx].open_parens = Math.min(
      MAX_PARENS_PER_ITEM,
      next[targetOpenIdx].open_parens + remOpen,
    );
    touched.add(targetOpenIdx);
  }
  if (remClose > 0) {
    const targetCloseIdx = Math.max(removeIdx - 1, 0);
    next[targetCloseIdx].close_parens = Math.min(
      MAX_PARENS_PER_ITEM,
      next[targetCloseIdx].close_parens + remClose,
    );
    touched.add(targetCloseIdx);
  }

  // Collapse degenerate single-item parentheses created by item removal
  for (const idx of touched) {
    const item = next[idx];
    const collapse = Math.min(item.open_parens, item.close_parens);
    if (collapse > 0) {
      item.open_parens -= collapse;
      item.close_parens -= collapse;
    }
  }

  next[0] = { ...next[0], connecteur: null };
  return next;
}
