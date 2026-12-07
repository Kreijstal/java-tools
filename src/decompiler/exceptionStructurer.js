'use strict';

/**
 * exceptionStructurer — a Tier-1 try/catch structuring layer on top of the
 * normal-control-flow `structurer`.
 *
 * The base structurer consumes a CFG that models only normal edges and requires
 * every path to end in a terminator; it knows nothing about the exception table.
 * This layer bridges the gap. Following CFR's approach it:
 *
 *   Phase A — normalises the raw exception table into *try groups*: one
 *     protected `(start_pc, end_pc)` body with N catch clauses (dropping
 *     self-handlers, shrinking body/handler overlap, grouping identical ranges).
 *
 *   Phase B — carves each group out of the normal-edges CFG by *region
 *     collapse*: it structures the try body and every handler as self-contained
 *     sub-CFGs (each region's normal exits to the join are retargeted to a
 *     synthetic empty exit block), wraps them in a new `{t:'try',...}` node, and
 *     collapses the whole group into a single super-block in the method CFG whose
 *     one successor is the join. The outer control flow then structures normally,
 *     with the try/catch appearing as one opaque node.
 *
 * Deliberately conservative: anything it cannot carve cleanly (unsafe entries,
 * ranges that don't land on block boundaries, an irreducible
 * sub-region, an ambiguous join) is reported as `{ ok:false, reason }` so the
 * caller can fall back rather than emit wrong Java. Graceful bail is a feature.
 *
 * Multi-exit regions use selector sinks. Bounded splitting handles some
 * irreducible components; unsupported exception shapes retain the fallback.
 */

const {
  structure,
  printTree,
  uniquifyLabels,
  uniquifyCatchParameters,
  buildCfgFromCode,
  reversePostorder,
  computeDominators,
  dominates,
  IrreducibleError,
  succOfTerm,
  succAllOfTerm,
} = require('./structurer');
const {verifyStructuredFlow} = require('./structuredFlowVerifier');
const {verifyCopiedFlow} = require('./copiedFlowVerifier');

// A sentinel returned by the internal helpers to unwind a graceful bail without
// throwing through the recursion.
class Bail {
  constructor(reason) { this.reason = reason; }
}

// Label name for the block that wraps each structured try/handler sub-region so
// its exit sinks can `break` out explicitly. Several wrappers may nest (inner
// try inside an outer one); break resolves to the nearest frame and
// uniquifyLabels renames them apart afterwards.
const REGION_EXIT_LABEL = 'RegionExit';

// ---------------------------------------------------------------------------
// Phase A — normalise the exception table into try groups.
// ---------------------------------------------------------------------------

/**
 * Turn the raw exception table into try groups. Each group is
 * `{ start_pc, end_pc, catches:[{ catch_type }] }` with catches kept in table
 * order (source catch order / JVM priority). Returns `{ groups }` or throws a
 * Bail for a shape we don't handle.
 */
function normalizeTable(exceptionTable, syncHandlers, isCatchAssignable = null, codeItems = null) {
  const isSyncHandler = (handlerPc) => !!(syncHandlers && syncHandlers.has(handlerPc));
  const rows = [];
  // An earlier covering catch can make a later row unreachable even when
  // their bytecode ranges differ. Retaining that row creates a false nested
  // try whose apparent range size reverses JVM handler priority. Remove only
  // handlers covered for every catch alternative at every throwing PC (or
  // every protected PC when instruction metadata is unavailable). Monitor
  // lowering owns its handler rows and deliberately keeps the existing path.
  const activeRows = syncHandlers?.size ? exceptionTable
    : removeFullyShadowedHandlers(exceptionTable, isCatchAssignable, codeItems);
  for (const e of activeRows) {
    // 1. Drop a handler that lives inside its own protected range (CFR's
    //    ValidException): carving it into its own try would loop forever.
    if (e.start_pc === e.handler_pc) continue;
    let end = e.end_pc;
    // 2. Shrink the body so it can't overlap its own handler.
    if (e.start_pc < e.handler_pc && e.handler_pc <= end) end = e.handler_pc;
    if (!(end > e.start_pc)) continue; // empty after shrink — drop
    rows.push({ start_pc: e.start_pc, end_pc: end, handler_pc: e.handler_pc, catch_type: e.catch_type });
  }
  // A synchronized region's monitor-release handler (recognized upstream and
  // recorded in syncHandlers) is never a sibling catch of a real try: the
  // `synchronized` block is always its own nested region. When the same body
  // range is protected by both a sync handler and a real catch (a
  // `try { synchronized (x) { … } } catch (E)`), grouping by (start_pc, end_pc)
  // below would fuse them into one multi-catch try — emitting an invalid
  // `catch (Throwable) … catch (E)` pair instead of a nested block. Split the
  // sync-handler rows out into their own per-handler group up front so the two
  // structure as sibling groups and nest by protected-range size.
  const syncGroups = [];
  if (syncHandlers && syncHandlers.size) {
    const byHandler = new Map();
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!isSyncHandler(rows[i].handler_pc)) continue;
      const r = rows.splice(i, 1)[0];
      if (!byHandler.has(r.handler_pc)) byHandler.set(r.handler_pc, []);
      byHandler.get(r.handler_pc).push(r);
    }
    for (const [handlerPc, hrows] of byHandler) {
      const start_pc = Math.min(...hrows.map((r) => r.start_pc));
      const end_pc = Math.max(...hrows.map((r) => r.end_pc));
      syncGroups.push({
        start_pc, end_pc,
        ranges: hrows.map((r) => ({ start_pc: r.start_pc, end_pc: r.end_pc })),
        catches: [{ catch_type: hrows[0].catch_type, handler_pc: handlerPc }],
      });
    }
  }
  // 3. Reconstruct each handler's complete protected-range set before grouping
  // sibling catches. Comparing one table row at a time is insufficient: javac
  // commonly splits adjacent ranges around a handler, and an enclosing catch
  // then shares the first rows but extends across that inner handler. Merging
  // groups merely because they share either a row or a handler flattens the two
  // nested tries. A catch continuation into the enclosing protected tail is
  // subsequently mistaken for a loop back to the try entry.
  const casesByHandlerAndType = new Map();
  const cases = [];
  for (const r of rows) {
    const key = `${r.handler_pc}:${String(r.catch_type)}`;
    let item = casesByHandlerAndType.get(key);
    if (!item) {
      item = { handler_pc: r.handler_pc, catch_type: r.catch_type, ranges: [] };
      casesByHandlerAndType.set(key, item);
      cases.push(item);
    }
    if (!item.ranges.some((range) => range.start_pc === r.start_pc && range.end_pc === r.end_pc)) {
      item.ranges.push({ start_pc: r.start_pc, end_pc: r.end_pc });
    }
  }
  for (const item of cases) item.ranges.sort((a, b) => a.start_pc - b.start_pc || a.end_pc - b.end_pc);

  // Handlers are siblings only when their complete protected-range sets are
  // identical. The first-seen order remains JVM exception-table priority.
  const groupsByRanges = new Map();
  const groups = [];
  for (const item of cases) {
    const key = item.ranges.map((range) => `${range.start_pc}:${range.end_pc}`).join(',');
    let group = groupsByRanges.get(key);
    if (!group) {
      group = {
        start_pc: Math.min(...item.ranges.map((range) => range.start_pc)),
        end_pc: Math.max(...item.ranges.map((range) => range.end_pc)),
        ranges: item.ranges.map((range) => ({ ...range })),
        catches: [],
      };
      groupsByRanges.set(key, group);
      groups.push(group);
    }
    group.catches.push({ catch_type: item.catch_type, handler_pc: item.handler_pc });
  }
  const mergeSameHandlerCatches = (group) => {
    const catches = [];
    for (const item of group.catches || []) {
      let merged = catches[catches.length - 1];
      // Only adjacent rows may become one multi-catch. Reusing a handler after
      // an intervening row is a priority table (A->H1, B->H2, C->H1); merging
      // the two H1 rows would move C ahead of B and change JVM semantics.
      if (!merged || merged.handler_pc !== item.handler_pc) {
        merged = { handler_pc: item.handler_pc, catchTypes: [] };
        catches.push(merged);
      }
      const types = Array.isArray(item.catch_type) ? item.catch_type : [item.catch_type];
      for (const type of types) if (!merged.catchTypes.includes(type)) merged.catchTypes.push(type);
    }
    group.catches = catches.map((item) => {
      const catchTypes = item.catchTypes.filter((type, index, all) => !all.some((candidate, candidateIndex) => {
        if (candidateIndex === index) return false;
        if (candidate == null || candidate === 0 || candidate === 'any') return true;
        if (type == null || type === 0 || type === 'any') return false;
        return isCatchAssignable ? isCatchAssignable(type, candidate) : catchTypesSubsumes(
          renderCatchTypes(candidate), renderCatchTypes(type));
      }));
      return {
      handler_pc: item.handler_pc,
      catch_type: catchTypes.length === 1 ? catchTypes[0] : catchTypes,
      };
    });
    return group;
  };
  return { groups: [...groups, ...syncGroups].map(mergeSameHandlerCatches) };
}

/** True when `pc` lies in any half-open protected range `[start_pc, end_pc)`. */
function inAnyRange(pc, ranges) {
  for (const r of ranges) if (pc >= r.start_pc && pc < r.end_pc) return true;
  return false;
}

function inLogicalTryRange(pc, group) {
  if (!group || !group.ranges || group.ranges.length < 2) return inAnyRange(pc, (group && group.ranges) || []);
  const start = Math.min(...group.ranges.map((range) => range.start_pc));
  const end = Math.max(...group.ranges.map((range) => range.end_pc));
  return pc >= start && pc < end;
}

/** Render a catch_type (class-internal name, or 0/"any"/null catch-all) as a
 * Java type. Catch-all becomes java.lang.Throwable. */
function renderCatchType(catch_type) {
  return renderCatchTypes(catch_type).join(' | ');
}

function renderCatchTypes(catch_type) {
  if (Array.isArray(catch_type)) return catch_type.flatMap(renderCatchTypes);
  if (catch_type == null || catch_type === 0 || catch_type === 'any') return ['java.lang.Throwable'];
  return [String(catch_type).replace(/\//g, '.')];
}

// JRE ancestry for the throwable types these class files actually catch. Used
// to detect a later sibling catch that javac rejects because an earlier one
// already covers it. Unknown (application) types have no known ancestors:
// treating them as unrelated only risks leaving the javac error in place,
// never a wrong wrap.
const CATCH_TYPE_ANCESTORS = new Map([
  ['java.lang.Exception', ['java.lang.Throwable']],
  ['java.lang.Error', ['java.lang.Throwable']],
  ['java.lang.RuntimeException', ['java.lang.Exception', 'java.lang.Throwable']],
  ['java.io.IOException', ['java.lang.Exception', 'java.lang.Throwable']],
  ['java.io.InterruptedIOException', ['java.io.IOException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.InterruptedException', ['java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.SecurityException', ['java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.IllegalArgumentException', ['java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.IllegalStateException', ['java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.NullPointerException', ['java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.ClassCastException', ['java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.ArithmeticException', ['java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.IndexOutOfBoundsException', ['java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
  ['java.lang.ArrayIndexOutOfBoundsException', ['java.lang.IndexOutOfBoundsException', 'java.lang.RuntimeException', 'java.lang.Exception', 'java.lang.Throwable']],
]);

/** True when a `catch (earlier)` clause makes a following `catch (later)`
 * unreachable for javac: same type, catch-all Throwable, or a known JRE
 * ancestor/descendant pair. */
function catchTypesSubsumes(earlierTypes, laterTypes, isCatchAssignable = null) {
  return earlierTypes.some((earlierType) => laterTypes.some((laterType) => {
    if (earlierType === laterType) return true;
    if (earlierType === 'java.lang.Throwable') return true;
    if (isCatchAssignable && isCatchAssignable(
      laterType.replace(/\./g, '/'), earlierType.replace(/\./g, '/'))) return true;
    return (CATCH_TYPE_ANCESTORS.get(laterType) || []).includes(earlierType);
  }));
}

function removeFullyShadowedHandlers(rows, isCatchAssignable, codeItems) {
  const key = row => JSON.stringify([row.handler_pc, renderCatchTypes(row.catch_type)]);
  const retained = new Set();
  const instructions = codeItems?.filter(item => item.instruction);
  // A gap containing only nonthrowing glue does not make a catch reachable.
  // Without authoritative bytecode PCs, require full interval coverage instead.
  const throwingPcs = instructions && instructions.every((item, index) =>
    Number.isSafeInteger(item.pc) && (!index || item.pc > instructions[index - 1].pc))
    ? instructions.filter(item => canThrow(insnOp(item))).map(item => item.pc) : null;
  rows.forEach((row, index) => {
    if (!Number.isSafeInteger(row.start_pc) || !Number.isSafeInteger(row.end_pc)
        || row.start_pc >= row.end_pc) {retained.add(key(row));return;}
    const covered = renderCatchTypes(row.catch_type).every(type => {
      const ranges = rows.slice(0, index).filter(earlier =>
        Number.isSafeInteger(earlier.start_pc) && Number.isSafeInteger(earlier.end_pc)
        && earlier.start_pc < earlier.end_pc
        && earlier.start_pc < row.end_pc && earlier.end_pc > row.start_pc
        && catchTypesSubsumes(renderCatchTypes(earlier.catch_type), [type], isCatchAssignable))
        .map(earlier => [earlier.start_pc, earlier.end_pc]).sort((a, b) => a[0] - b[0]);
      if (!ranges.length) return false;
      let end = row.start_pc;
      const gaps = [];
      for (const [start, nextEnd] of ranges) {
        if (start > end) gaps.push({start_pc: end, end_pc: start});
        end = Math.max(end, nextEnd);
        if (end >= row.end_pc) break;
      }
      if (end < row.end_pc) gaps.push({start_pc: end, end_pc: row.end_pc});
      return throwingPcs ? !throwingPcs.some(pc => inAnyRange(pc, gaps)) : !gaps.length;
    });
    if (!covered) retained.add(key(row));
  });
  // A live catch keeps its complete range set, including shadowed fragments.
  // Those fragments anchor its nesting relative to an earlier inner catch;
  // deleting just one can reverse the groups' range-size ordering.
  return rows.filter(row => retained.has(key(row)));
}

// ---------------------------------------------------------------------------
// Working CFG. During region collapse the method CFG shrinks group by group, so
// we keep a mutable view whose local ids are 0..n-1 and remember, per local
// block, the original block id (for rendering) and its start pc (for membership
// by protected range). A collapsed region becomes one synthetic super-block.
// ---------------------------------------------------------------------------

function succFromTerms(term) { return term.map(succOfTerm); }
function succAllFromTerms(term) { return term.map(succAllOfTerm); }

/** The plain CFG view the base structurer/analyses consume. */
function cfgView(work) {
  return {
    n: work.ids.length,
    entry: work.entry,
    succ: succFromTerms(work.term),
    succAll: succAllFromTerms(work.term),
    term: work.term,
  };
}

// ---------------------------------------------------------------------------
// Phase B helpers.
// ---------------------------------------------------------------------------

/**
 * Dominators computed from a synthetic root that branches to `roots` (the method
 * entry plus each handler entry). Handlers are unreachable from the method entry
 * on normal edges, so this is how a handler comes to *dominate* exactly its own
 * region while the shared join — reachable from the entry too — does not.
 */
/** Blocks reachable over normal edges from any of `roots` (BFS, no dominators). */
function livenessFrom(work, roots) {
  const succ = succFromTerms(work.term);
  const seen = new Array(work.ids.length).fill(false);
  const stack = [];
  for (const r of roots) if (r != null && r >= 0 && !seen[r]) { seen[r] = true; stack.push(r); }
  while (stack.length) {
    const b = stack.pop();
    for (const t of succ[b]) if (t != null && !seen[t]) { seen[t] = true; stack.push(t); }
  }
  return seen;
}

function dominatorsFromRoots(work, roots) {
  const n = work.ids.length;
  const succ = succFromTerms(work.term).map((s) => s.slice());
  succ.push([...new Set(roots)]); // synthetic root at index n
  const root = n;
  const { rpo, rpoIndex, reachable } = reversePostorder(succ, root);
  const { idom } = computeDominators(succ, root, rpo, rpoIndex);
  return { idom, reachable };
}

/**
 * Build a self-contained sub-CFG over `memberSet` (a Set of local ids), entered
 * at `entryLocal`, whose normal exits to `mergeLocal` become a synthetic empty
 * exit block S (normal completion of the region). Structure it and remap its
 * straight/if/switch block ids back to original ids. Returns the structured
 * sub-tree, or a Bail if the region has a second external exit or is
 * irreducible.
 */
function structureRegion(work, memberSet, entryLocal, externalToRenderId, ctx) {
  const members = [...memberSet].sort((a, b) => a - b);
  const subOf = new Map(); // local id -> sub id
  members.forEach((loc, i) => subOf.set(loc, i));

  // One synthetic exit sink per external target of the whole region. A region
  // with several external exits (e.g. a synchronized block in a loop that both
  // `continue`s and falls through) gets one sink per exit; each sink renders the
  // selector assignment `sel = <index>;`, and the collapsed super-block dispatches
  // on `sel` in the outer CFG. A single-exit region keeps its old shape: one sink
  // that renders empty (the region's normal completion).
  const externals = [...externalToRenderId.keys()];
  const sinkOf = new Map(); // external local -> sub sink id
  externals.forEach((ext, i) => sinkOf.set(ext, members.length + i));

  const remapTarget = (t) => {
    if (t == null) return null;
    if (subOf.has(t)) return subOf.get(t);
    if (sinkOf.has(t)) return sinkOf.get(t);
    return undefined; // external the region-external analysis did not enumerate
  };

  const subTerm = [];
  for (const loc of members) {
    const t = work.term[loc];
    let unenumeratedTarget;
    const mapped = remapTermTargets(t, (target) => {
      const result = remapTarget(target);
      if (result === undefined) unenumeratedTarget = target;
      return result;
    });
    if (mapped === undefined) {
      const sourcePc = work.startPc[loc];
      const targetPc = unenumeratedTarget == null ? unenumeratedTarget : work.startPc[unenumeratedTarget];
      const knownExternalPcs = externals.map((external) => work.startPc[external]).join(', ');
      return new Bail(`region has an unenumerated external exit: ${sourcePc} -> ${targetPc} (targetInSubregion=${memberSet.has(unenumeratedTarget)}, knownExternalPcs=[${knownExternalPcs}])`);
    }
    subTerm.push(mapped);
  }
  for (let i = 0; i < externals.length; i++) subTerm.push({ kind: 'return' }); // sinks render via toOrig

  let structuredTerms = subTerm;
  let origins = [...Array(subTerm.length).keys()];
  const makeCfg = () => ({
    n: structuredTerms.length,
    entry: subOf.get(entryLocal),
    succ: succFromTerms(structuredTerms),
    succAll: succAllFromTerms(structuredTerms),
    term: structuredTerms,
  });

  let res;
  try {
    res = structure(makeCfg());
  } catch (err) {
    if (err instanceof IrreducibleError) {
      const split = splitIrreducibleTerms(structuredTerms, subOf.get(entryLocal));
      if (!split)
        return new Bail(`region sub-CFG exceeds controlled-splitting limits: ${err.message}`);
      structuredTerms = split.terms;
      origins = split.origins;
      try {
        res = structure(makeCfg());
      } catch (retryError) {
        if (retryError instanceof IrreducibleError) return new Bail(`region sub-CFG remains irreducible after controlled splitting: ${retryError.message}`);
        throw retryError;
      }
    }
    else throw err;
  }

  // Map sub ids back to original/synthetic ids so every straight/cond in the
  // combined tree names a real (or synthetic super-/sink) block.
  const originalId = (originalSubId) => {
    if (originalSubId < members.length) return work.ids[members[originalSubId]];
    return externalToRenderId.get(externals[originalSubId - members.length]);
  };
  const toOrig = subId => originalId(origins[subId]);
  const tree = remapTreeBlocks(res.tree, toOrig);
  // Retain the unsplit source edges, not the transformed graph we are checking.
  // Every emitted copy must agree with the same original terminator.
  const flow = {entry: originalId(subOf.get(entryLocal)),
    blocks: subTerm.map((term, index) => ({block: originalId(index),
      term: remapTermTargets(term, originalId)}))};
  if (!verifyStructuredFlow(tree, flow))
    return new Bail('exception component changed its source control-flow edges');
  return {tree, flow};
}

// Controlled node splitting for an induced exception sub-CFG. A single-entry
// outer SCC can hide multi-entry nested cycles. Remove each sole, dominating
// header while searching its children; clone only the first multi-entry region
// found, retaining all original block identities and external destinations.
function splitIrreducibleTerms(inputTerms, entry, options = {}) {
  const maxTerms = Number.isSafeInteger(options.maxTerms) && options.maxTerms > 0
    ? options.maxTerms : Math.min(8192, Math.max(inputTerms.length * 4, inputTerms.length + 64));
  const maxRounds = Number.isSafeInteger(options.maxRounds) && options.maxRounds > 0
    ? options.maxRounds : 64;
  if (!inputTerms.length || !Number.isSafeInteger(entry) || entry < 0 || entry >= inputTerms.length)
    return null;
  let terms = inputTerms.map((term) => remapTermTargets(term, target => target));
  const origins = terms.map((_, index) => index);
  for (let round = 0; round <= maxRounds; round++) {
    const succ = succFromTerms(terms);
    const { rpo, rpoIndex } = reversePostorder(succ, entry);
    const { idom, preds } = computeDominators(succ, entry, rpo, rpoIndex);
    const live = new Set(rpo);

    // Tarjan on an induced graph. Explicit traversal frames also handle deeply
    // nested loops without consuming the JavaScript call stack.
    const componentsOf = (nodes) => {
      const allowed = new Set(nodes);
      const index = new Map(), low = new Map(), active = new Set();
      const stack = [], components = [];
      let nextIndex = 0;
      for (const root of nodes) {
        if (index.has(root)) continue;
        const frames = [[root, 0]];
        while (frames.length) {
          const frame = frames[frames.length - 1], v = frame[0];
          if (!index.has(v)) {
            index.set(v, nextIndex); low.set(v, nextIndex++);
            stack.push(v); active.add(v);
          }
          let descend = false;
          while (frame[1] < succ[v].length) {
            const w = succ[v][frame[1]++];
            if (!allowed.has(w)) continue;
            if (!index.has(w)) { frames.push([w, 0]); descend = true; break; }
            if (active.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
          }
          if (descend) continue;
          if (low.get(v) === index.get(v)) {
            const component = [];
            for (;;) {
              const w = stack.pop(); active.delete(w); component.push(w);
              if (w === v) break;
            }
            components.push(component.sort((a, b) => a - b));
          }
          frames.pop();
          if (frames.length) {
            const parent = frames[frames.length - 1][0];
            low.set(parent, Math.min(low.get(parent), low.get(v)));
          }
        }
      }
      return components.sort((a, b) => a[0] - b[0]);
    };

    let candidate = null;
    const pending = [rpo.slice().sort((a, b) => a - b)];
    while (pending.length && !candidate) {
      const children = [];
      for (const component of componentsOf(pending.pop())) {
        if (component.length === 1 && !succ[component[0]].includes(component[0])) continue;
        const inside = new Set(component), entries = [];
        for (const node of component) {
          const externalPreds = preds[node].filter(pred => live.has(pred) && !inside.has(pred)).length
            + (node === entry ? 1 : 0);
          if (externalPreds) entries.push({ node, externalPreds });
        }
        if (entries.length > 1) { candidate = { component, inside, entries }; break; }
        if (entries.length === 1) {
          const header = entries[0].node;
          if (!component.every(node => dominates(idom, header, node))) return null;
          children.push(component.filter(node => node !== header));
        }
      }
      // Stable node order gives reproducible primary entries and clone IDs.
      pending.push(...children.reverse());
    }
    if (!candidate) {
      const result = {terms, origins};
      return round && verifyCopiedFlow(inputTerms, entry, result) ? result : null;
    }
    if (round === maxRounds || terms.length + candidate.component.length > maxTerms) return null;
    const primary = candidate.entries.find((item) => item.node === entry)
      || candidate.entries.slice().sort((a, b) => b.externalPreds - a.externalPreds || a.node - b.node)[0];
    const secondary = candidate.entries.find((item) => item !== primary);
    const n = terms.length;
    const cloneOf = new Map();
    for (const node of candidate.component) {
      cloneOf.set(node, terms.length);
      terms.push(null);
      origins.push(origins[node]);
    }
    for (const node of candidate.component) {
      terms[cloneOf.get(node)] = remapTermTargets(terms[node], (target) =>
        candidate.inside.has(target) ? cloneOf.get(target) : target);
    }
    for (let pred = 0; pred < n; pred++) {
      if (candidate.inside.has(pred)) continue;
      terms[pred] = remapTermTargets(terms[pred], (target) =>
        target === secondary.node ? cloneOf.get(target) : target);
    }
  }
  return null;
}

/** Apply a target remapper to a terminator, returning a fresh terminator with
 * remapped targets, or `undefined` if any target maps to `undefined`. */
function remapTermTargets(t, map) {
  switch (t.kind) {
    case 'return':
      return { kind: 'return' };
    case 'goto': case 'fall': {
      const tgt = map(t.target);
      if (tgt === undefined) return undefined;
      return { kind: t.kind, target: tgt };
    }
    case 'cond': {
      const taken = map(t.taken), fall = map(t.fall);
      if (taken === undefined || fall === undefined) return undefined;
      return { kind: 'cond', taken, fall };
    }
    case 'switch': {
      const cases = [];
      for (const c of t.cases) { const tg = map(c.target); if (tg === undefined) return undefined; cases.push({ key: c.key, target: tg }); }
      let dflt = t.default;
      if (dflt != null) { dflt = map(dflt); if (dflt === undefined) return undefined; }
      return { kind: 'switch', cases, default: dflt };
    }
    default:
      return undefined;
  }
}

/** Clone a statement tree, rewriting every straight/if/switch block id via `f`.
 * Labels (which name blocks/loops) are left untouched: they stay internally
 * consistent within their own sub-tree scope. */
function remapTreeBlocks(node, f) {
  if (!node) return node;
  switch (node.t) {
    case 'seq': return { ...node, body: node.body.map((c) => remapTreeBlocks(c, f)) };
    case 'straight': return { t: 'straight', block: f(node.block) };
    case 'block': return { ...node, body: remapTreeBlocks(node.body, f) };
    case 'loop': return { t: 'loop', label: node.label, body: remapTreeBlocks(node.body, f) };
    case 'if': return { t: 'if', block: f(node.block), then: remapTreeBlocks(node.then, f), els: node.els ? remapTreeBlocks(node.els, f) : null };
    case 'switch': return {
      t: 'switch', block: f(node.block),
      cases: node.cases.map((c) => ({ key: c.key, body: remapTreeBlocks(c.body, f) })),
      dflt: node.dflt ? remapTreeBlocks(node.dflt, f) : null,
    };
    case 'break': case 'continue': return { ...node };
    case 'try': return {
      ...node, body: remapTreeBlocks(node.body, f),
      catches: node.catches.map((c) => ({
        types: c.types, varName: c.varName, carrierName: c.carrierName, body: remapTreeBlocks(c.body, f),
      })),
    };
    case 'synchronized': return {
      ...node,
      body: remapTreeBlocks(node.body, f),
    };
    default: return node;
  }
}

/**
 * Collapse a carved region into one synthetic super-block whose render is the
 * pre-built try node and whose single successor is the join. Region-internal
 * blocks are removed; the method CFG is re-indexed 0..k-1.
 */
function collapseRegion(work, regionSet, superOrigId, superStartPc, exits, ctx) {
  const kept = [];
  for (let i = 0; i < work.ids.length; i++) if (!regionSet.has(i)) kept.push(i);
  const supLocal = kept.length; // super-block goes last

  // old local id -> new local id. Anything in the region maps to the super-block
  // (only its single entry may be targeted from outside; guarded by the caller).
  const newOf = (loc) => (regionSet.has(loc) ? supLocal : kept.indexOf(loc));

  const ids = kept.map((i) => work.ids[i]);
  const startPc = kept.map((i) => work.startPc[i]);
  ids.push(superOrigId);
  startPc.push(superStartPc);

  const term = kept.map((i) => remapTermTargets(work.term[i], (t) => (t == null ? null : newOf(t))));

  // The super-block renders the collapsed try/synchronized node (via
  // substituteSupers) and then transfers to the region's exit(s):
  //   - 0 exits: the region always returns/throws — the super-block returns.
  //   - 1 exit: a plain goto to the join.
  //   - k exits: a chain of k-1 synthetic `if (sel == j) goto E_j` dispatch
  //     blocks; the region body set `sel` before leaving. These render via the
  //     synthetic-cond map so the outer structurer sees a normal if/else chain.
  if (exits.length === 0) {
    term.push({ kind: 'return' });
  } else if (exits.length === 1) {
    term.push({ kind: 'goto', target: newOf(exits[0].external) });
  } else {
    const dispatchBase = supLocal + 1;
    term.push({ kind: 'goto', target: dispatchBase });
    for (let j = 0; j < exits.length - 1; j++) {
      const fall = j === exits.length - 2
        ? newOf(exits[exits.length - 1].external)
        : dispatchBase + j + 1;
      term.push({ kind: 'cond', taken: newOf(exits[j].external), fall });
      const dispatchId = ctx.allocId();
      ids.push(dispatchId);
      startPc.push(superStartPc); // co-located with the region for enclosing-range membership
      ctx.synthetic.set(dispatchId, { cond: `${exits.selectorName} == ${exits[j].index}` });
    }
  }

  const entry = regionSet.has(work.entry) ? supLocal : kept.indexOf(work.entry);
  return { ids, entry, term, startPc };
}

// ---------------------------------------------------------------------------
// Rendering. Straight bodies render the block's instructions minus the
// control-transfer terminator (which the structurer already turned into
// if/switch/break/continue). Return/throw terminators are kept — they are real
// statements and, being terminators, are never `goto`.
// ---------------------------------------------------------------------------

const CONTROL_TRANSFER = new Set([
  'goto', 'goto_w', 'jsr', 'jsr_w', 'ret', 'tableswitch', 'lookupswitch',
  'ifeq', 'ifne', 'iflt', 'ifge', 'ifgt', 'ifle',
  'if_icmpeq', 'if_icmpne', 'if_icmplt', 'if_icmpge', 'if_icmpgt', 'if_icmple',
  'if_acmpeq', 'if_acmpne', 'ifnull', 'ifnonnull',
]);

function insnOp(item) {
  const i = item && item.instruction;
  return !i ? '' : (typeof i === 'string' ? i : i.op || '');
}

// Instructions that provably cannot raise a catchable exception: constants,
// local loads/stores, stack shuffles, non-trapping arithmetic/conversions,
// comparisons, branches, switches, method returns, iinc, nop. Everything else —
// field/array access, invokes, allocation, checkcast, monitor ops, athrow,
// div/rem, jsr/ret, ldc (class-constant resolution) — is treated as throwing.
// Used to decide whether a try body that overshoots its end_pc is harmless.
const NONTHROWING = new Set([
  'nop', 'aconst_null',
  'iconst_m1', 'iconst_0', 'iconst_1', 'iconst_2', 'iconst_3', 'iconst_4', 'iconst_5',
  'lconst_0', 'lconst_1', 'fconst_0', 'fconst_1', 'fconst_2', 'dconst_0', 'dconst_1',
  'bipush', 'sipush',
  'iload', 'lload', 'fload', 'dload', 'aload',
  'iload_0', 'iload_1', 'iload_2', 'iload_3', 'lload_0', 'lload_1', 'lload_2', 'lload_3',
  'fload_0', 'fload_1', 'fload_2', 'fload_3', 'dload_0', 'dload_1', 'dload_2', 'dload_3',
  'aload_0', 'aload_1', 'aload_2', 'aload_3',
  'istore', 'lstore', 'fstore', 'dstore', 'astore',
  'istore_0', 'istore_1', 'istore_2', 'istore_3', 'lstore_0', 'lstore_1', 'lstore_2', 'lstore_3',
  'fstore_0', 'fstore_1', 'fstore_2', 'fstore_3', 'dstore_0', 'dstore_1', 'dstore_2', 'dstore_3',
  'astore_0', 'astore_1', 'astore_2', 'astore_3',
  'pop', 'pop2', 'dup', 'dup_x1', 'dup_x2', 'dup2', 'dup2_x1', 'dup2_x2', 'swap',
  'iadd', 'ladd', 'fadd', 'dadd', 'isub', 'lsub', 'fsub', 'dsub',
  'imul', 'lmul', 'fmul', 'dmul', 'fdiv', 'ddiv', 'frem', 'drem',
  'ineg', 'lneg', 'fneg', 'dneg',
  'ishl', 'lshl', 'ishr', 'lshr', 'iushr', 'lushr',
  'iand', 'land', 'ior', 'lor', 'ixor', 'lxor', 'iinc',
  'i2l', 'i2f', 'i2d', 'l2i', 'l2f', 'l2d', 'f2i', 'f2l', 'f2d', 'd2i', 'd2l', 'd2f', 'i2b', 'i2c', 'i2s',
  'lcmp', 'fcmpl', 'fcmpg', 'dcmpl', 'dcmpg',
  'ifeq', 'ifne', 'iflt', 'ifge', 'ifgt', 'ifle',
  'if_icmpeq', 'if_icmpne', 'if_icmplt', 'if_icmpge', 'if_icmpgt', 'if_icmple',
  'if_acmpeq', 'if_acmpne', 'ifnull', 'ifnonnull',
  'goto', 'goto_w', 'tableswitch', 'lookupswitch',
  'ireturn', 'lreturn', 'freturn', 'dreturn', 'areturn', 'return',
]);

function canThrow(op) { return !NONTHROWING.has(op); }

// Some bytecode puts a loop latch just beyond a protected range, although it
// branches back into that range. Java can express the loop inside the try if
// the latch cannot throw and has no other normal entry. Include only an exact
// boundary block, never a throwing continuation or an exception-handler entry.
// The ordinary throwing-PC priority check and original-edge contracts below
// still verify the enlarged region against the original exception table/CFG.
function includePureLoopLatches(groups, cfg, codeItems, syncHandlers) {
  if (syncHandlers?.size) return groups;
  const pc = block => codeItems[cfg.blocks[block].insns[0]].pc;
  if (cfg.blocks.some((block, index) => !Number.isSafeInteger(pc(block.id))
      || index && pc(block.id) <= pc(cfg.blocks[index - 1].id))) return groups;
  const byPc = new Map(cfg.blocks.map(block => [pc(block.id), block.id]));
  const handlers = new Set(groups.flatMap(group => group.catches.map(c => c.handler_pc)));
  const predecessors = cfg.blocks.map(() => []);
  for (const block of cfg.blocks) for (const target of succOfTerm(cfg.term[block.id]))
    if (target != null) predecessors[target].push(block.id);
  return groups.map(group => {
    const ranges = group.ranges.map(range => ({...range}));
    for (const range of ranges) {
      while (true) {
        const block = byPc.get(range.end_pc);
        if (block == null || block === cfg.entry || block + 1 >= cfg.n || handlers.has(pc(block))) break;
        if (cfg.blocks[block].insns.some(i => canThrow(insnOp(codeItems[i])))) break;
        const previous = predecessors[block];
        if (!previous.length || previous.some(p => !inAnyRange(pc(p), ranges))) break;
        const backedge = succOfTerm(cfg.term[block]).some(target => target != null
          && pc(target) < pc(block) && inAnyRange(pc(target), ranges));
        if (!backedge) break;
        range.end_pc = pc(block + 1);
      }
    }
    return {...group, ranges, end_pc: Math.max(...ranges.map(range => range.end_pc))};
  });
}

// A shared terminal catch may protect disconnected normal-flow components.
// Keep throwing gaps outside their own tries; give each component its actual
// unique normal entry, even when that entry is not its lowest bytecode PC.
// Handler bodies may be emitted twice, but each exceptional path runs one copy.
function partitionFragmentedGroups(groups, cfg, codeItems, syncHandlers) {
  // Lock-exit regions have their own logical range and ownership rules. Do not
  // partition any part of those methods with the ordinary-catch recovery.
  if (syncHandlers?.size) return groups;
  const pc = block => codeItems[cfg.blocks[block].insns[0]].pc;
  // Coverage intervals require authoritative, strictly ordered bytecode PCs.
  // Other IR front ends retain the existing conservative reconstruction.
  if (cfg.blocks.some((block, index) => !Number.isSafeInteger(pc(block.id))
      || index && pc(block.id) <= pc(cfg.blocks[index - 1].id))) return groups;
  const byPc = new Map(cfg.blocks.map(block => [pc(block.id), block.id]));
  const handlerPcs = new Set(groups.flatMap(group => group.catches.map(c => c.handler_pc)));
  const roots = [cfg.entry, ...[...handlerPcs].map(value => byPc.get(value)).filter(value => value != null)];
  const live = livenessFrom({ids: cfg.blocks.map(block => block.id), term: cfg.term}, roots);
  const protectedPc = value => groups.some(group => inAnyRange(value, group.ranges));
  const result = [];
  for (const group of groups) {
    const overlapsAnother = groups.some(other => other !== group && group.ranges.some(a =>
      other.ranges.some(b => a.start_pc < b.end_pc && b.start_pc < a.end_pc)));
    // Changing a nested group's span can change its ordering relative to an
    // overlapping catch. Leave that case to the existing exact-priority path.
    if (group.ranges.length < 2 || overlapsAnother) {
      result.push(group);continue;
    }
    const handlers = new Set();
    let terminal = true;
    for (const c of group.catches) {
      const entry = byPc.get(c.handler_pc);
      if (entry == null) {terminal = false;break;}
      const pending = [entry], seen = new Set();
      while (pending.length && terminal) {
        const block = pending.pop();
        if (seen.has(block)) continue;
        seen.add(block);handlers.add(block);
        if (pc(block) !== c.handler_pc && handlerPcs.has(pc(block))) {terminal = false;break;}
        if (cfg.blocks[block].insns.some(i => protectedPc(codeItems[i].pc))) {terminal = false;break;}
        pending.push(...succOfTerm(cfg.term[block]));
      }
      if ([...seen].some(block => !succOfTerm(cfg.term[block]).length
          && cfg.term[block].kind !== 'return')) terminal = false;
      // Only acyclic terminal handlers can be retained for another component.
      const degrees = new Map([...seen].map(block => [block, 0]));
      for (const block of seen) for (const target of succOfTerm(cfg.term[block]))
        if (seen.has(target)) degrees.set(target, degrees.get(target) + 1);
      const ready = [...seen].filter(block => degrees.get(block) === 0);let removed = 0;
      while (ready.length) {
        const block = ready.pop();removed++;
        for (const target of succOfTerm(cfg.term[block])) if (degrees.has(target)) {
          degrees.set(target, degrees.get(target) - 1);if (!degrees.get(target)) ready.push(target);
        }
      }
      if (removed !== seen.size) terminal = false;
    }
    if (!terminal || [...handlers].some(block => cfg.blocks.some(predecessor =>
      !handlers.has(predecessor.id) && live[predecessor.id]
      && succOfTerm(cfg.term[predecessor.id]).includes(block)))) {result.push(group);continue;}
    const members = new Set();
    for (const block of cfg.blocks) {
      if (!live[block.id] || handlers.has(block.id) || handlerPcs.has(pc(block.id))) continue;
      const inside = inAnyRange(pc(block.id), group.ranges);
      const pureGap = pc(block.id) >= group.start_pc && pc(block.id) < group.end_pc
        && block.insns.every(i => !canThrow(insnOp(codeItems[i])));
      if (inside || pureGap) members.add(block.id);
    }
    const neighbors = new Map([...members].map(block => [block, []]));
    for (const block of members) for (const target of succOfTerm(cfg.term[block])) if (members.has(target)) {
      neighbors.get(block).push(target);neighbors.get(target).push(block);
    }
    const components = [], visited = new Set();
    for (const start of members) {
      if (visited.has(start)) continue;
      const component = new Set(), pending = [start];
      while (pending.length) {const block = pending.pop();if (visited.has(block)) continue;
        visited.add(block);component.add(block);pending.push(...neighbors.get(block));}
      if ([...component].some(block => inAnyRange(pc(block), group.ranges))) components.push(component);
    }
    const handlerInstructions = [...handlers].reduce((sum, block) => sum + cfg.blocks[block].insns.length, 0);
    if (components.length < 2 || components.length > 16
        || handlers.size * (components.length - 1) > Math.min(256, cfg.n * 3)
        || handlerInstructions * (components.length - 1) > Math.min(256, codeItems.length)) {result.push(group);continue;}
    const fragments = [];
    for (const component of components) {
      const entries = new Set();
      if (component.has(cfg.entry)) entries.add(cfg.entry);
      for (const block of cfg.blocks) if (live[block.id] && !component.has(block.id))
        for (const target of succOfTerm(cfg.term[block.id])) if (component.has(target)) entries.add(target);
      if (entries.size !== 1) {terminal = false;break;}
      const ranges = [];
      for (const block of component) {
        const end = block + 1 < cfg.n ? pc(block + 1) : group.end_pc;
        for (const range of group.ranges) {
          const start_pc = Math.max(pc(block), range.start_pc), end_pc = Math.min(end, range.end_pc);
          if (start_pc < end_pc) ranges.push({start_pc, end_pc});
        }
      }
      if (!ranges.length) {terminal = false;break;}
      fragments.push({...group, start_pc: Math.min(...ranges.map(r => r.start_pc)),
        end_pc: Math.max(...ranges.map(r => r.end_pc)), ranges,
        entry_pc: pc([...entries][0]), bodyPcs: new Set([...component].map(pc)),
        sharedTerminalHandler: true});
    }
    result.push(...(terminal ? fragments : [group]));
  }
  return result;
}

/** Blocks reachable from the method entry over normal (non-exception) edges. */
function reachableFrom(cfg) {
  const seen = new Array(cfg.n).fill(false);
  const stack = [cfg.entry];
  seen[cfg.entry] = true;
  while (stack.length) {
    const b = stack.pop();
    for (const t of cfg.succ[b]) if (t != null && !seen[t]) { seen[t] = true; stack.push(t); }
  }
  return seen;
}

/** Build the pluggable render for a method's blocks, keyed by original id. */
function makeRender(codeItems, origBlocks) {
  const render = {
    straight: (origId) => {
      const syn = render.synthetic && render.synthetic.get(origId);
      if (syn && syn.straight) return syn.straight;
      const b = origBlocks[origId];
      if (!b) return []; // synthetic empty exit / super-block placeholder
      const lines = [];
      for (let k = 0; k < b.insns.length; k++) {
        const op = insnOp(codeItems[b.insns[k]]);
        const isLast = k === b.insns.length - 1;
        if (isLast && CONTROL_TRANSFER.has(op)) continue; // consumed by structuring
        lines.push(`${op};`);
      }
      return lines;
    },
    cond: (id) => {
      const syn = render.synthetic && render.synthetic.get(id);
      if (syn && syn.cond) return syn.cond;
      return `c${id}`;
    },
    switchValue: (id) => `sel${id}`,
    syncLock: (local) => `lv${local}`,
    synthetic: null,
  };
  return render;
}

// ---------------------------------------------------------------------------
// Substitution: replace each super-block straight with its pre-built try node
// (recursively, so nested try/catch resolves). After this the tree is
// self-contained and prints with the plain per-block render.
// ---------------------------------------------------------------------------

function substituteSupers(node, overrides) {
  if (!node) return node;
  if (node.t === 'straight' && overrides.has(node.block)) {
    return substituteSupers(overrides.get(node.block), overrides);
  }
  switch (node.t) {
    case 'seq': return { ...node, body: node.body.map((c) => substituteSupers(c, overrides)) };
    case 'block': return { ...node, body: substituteSupers(node.body, overrides) };
    case 'loop': return { t: 'loop', label: node.label, body: substituteSupers(node.body, overrides) };
    case 'if': return { t: 'if', block: node.block, then: substituteSupers(node.then, overrides), els: node.els ? substituteSupers(node.els, overrides) : null };
    case 'switch': return {
      t: 'switch', block: node.block,
      cases: node.cases.map((c) => ({ key: c.key, body: substituteSupers(c.body, overrides) })),
      dflt: node.dflt ? substituteSupers(node.dflt, overrides) : null,
    };
    case 'try': return {
      ...node, body: substituteSupers(node.body, overrides),
      catches: node.catches.map((c) => ({
        types: c.types, varName: c.varName, carrierName: c.carrierName, body: substituteSupers(c.body, overrides),
      })),
    };
    case 'synchronized': return {
      ...node,
      body: substituteSupers(node.body, overrides),
    };
    default: return node;
  }
}

// ---------------------------------------------------------------------------
// Top level.
// ---------------------------------------------------------------------------

/**
 * Structure one method (Krakatau-style codeItems + its exception table) into a
 * goto-free statement tree with try/catch. Returns `{ ok:true, tree, render }`
 * (render is the block printer for `printTree`), or `{ ok:false, reason }` when
 * the method is outside v1's scope and the caller should fall back.
 */
function structureMethod(codeItems, exceptionTable, opts = {}) {
  const res = structureMethodImpl(codeItems, exceptionTable, opts);
  // Trees composed from several independent structure() calls (a try body nested
  // in the method) can reuse the same L<blockId> label at different nesting
  // depths, which is a Java compile error. Rename to globally-unique labels
  // while preserving nearest-match break/continue resolution.
  if (res && res.ok && res.tree) {
    try {
      uniquifyLabels(res.tree);
      uniquifyCatchParameters(res.tree);
      if (res.regionExitContracts) {
        if (!verifyRegionExitContracts(res.tree, res.regionExitContracts))
          return { ok: false, reason: 'exception-region exit contract failed after tree composition' };
        if (!verifyRegionFlowContracts(res.tree, res.regionExitContracts))
          return { ok: false, reason: 'exception-region source control-flow contract failed after tree composition' };
        if (!verifyStructuredFlow(res.tree, res.regionMethodFlow))
          return { ok: false, reason: 'collapsed exception-region routing changed its source control-flow edges' };
        res.regionExitsVerified = true;
      }
    } catch (err) {
      // A tree carrying a break whose target block is not an ancestor is not
      // expressible as Java. Decline it so the caller falls back, per this
      // function's contract, instead of aborting the whole decompilation.
      return { ok: false, reason: `internal: ${err.message}` };
    }
  }
  return res;
}

function structureMethodImpl(codeItems, exceptionTable, opts = {}) {
  // Force block leaders at every exception-region boundary pc so a try/handler
  // body always begins on a block boundary. Without this, a try `start_pc` that
  // is not a branch target sits mid-block and processGroup bails with "try start
  // does not land on a block boundary", degrading the whole method to the
  // comment-dropping state-machine fallback.
  const boundaryPcs = [];
  for (const e of (exceptionTable || [])) {
    if (e.start_pc != null) boundaryPcs.push(e.start_pc);
    if (e.end_pc != null) boundaryPcs.push(e.end_pc);
    if (e.handler_pc != null) boundaryPcs.push(e.handler_pc);
  }
  const methodCfg = buildCfgFromCode(codeItems, [], boundaryPcs);
  if (!methodCfg) return { ok: true, tree: { t: 'seq', body: [] }, render: makeRender(codeItems, []) };
  const origBlocks = methodCfg.blocks;
  const render = makeRender(codeItems, origBlocks);

  // No exception table: retain original action/condition identities when a
  // bounded split is needed. Labels still identify distinct emitted copies.
  // The edge proof uses the unsplit graph, never the graph we just rewrote.
  if (!exceptionTable || exceptionTable.length === 0) {
    try {
      const { tree } = structure(methodCfg);
      return { ok: true, tree, render };
    } catch (err) {
      if (err instanceof IrreducibleError) {
        const split = splitIrreducibleTerms(methodCfg.term, methodCfg.entry);
        if (!split) return { ok: false, reason: `plain CFG exceeds controlled-splitting limits: ${err.message}` };
        try {
          const result = structure({n: split.terms.length, entry: methodCfg.entry,
            term: split.terms, succ: succFromTerms(split.terms),
            succAll: succAllFromTerms(split.terms)});
          const tree = remapTreeBlocks(result.tree, id => split.origins[id]);
          const flow = {entry: methodCfg.entry,
            blocks: methodCfg.term.map((term, block) => ({block, term}))};
          if (!verifyStructuredFlow(tree, flow))
            return {ok: false, reason: 'plain CFG splitting changed its source control-flow edges'};
          return {ok: true, tree, render, normalFlowVerified: true,
            splitBlocks: split.terms.length - methodCfg.n};
        } catch (retryError) {
          if (retryError instanceof IrreducibleError)
            return {ok: false, reason: `plain CFG remains irreducible after controlled splitting: ${retryError.message}`};
          throw retryError;
        }
      }
      return { ok: false, reason: `internal: ${err.message}` };
    }
  }

  try {
    return structureWithExceptions(codeItems, exceptionTable, methodCfg, render, opts);
  } catch (err) {
    if (err instanceof IrreducibleError) return { ok: false, reason: `irreducible: ${err.message}` };
    return { ok: false, reason: `internal: ${err.message}` };
  }
}

function structureWithExceptions(codeItems, exceptionTable, methodCfg, render, opts = {}) {
  const normalized = normalizeTable(
    exceptionTable, opts.syncHandlers || null, opts.isCatchAssignable || null, codeItems);
  const fragments = partitionFragmentedGroups(normalized.groups, methodCfg, codeItems, opts.syncHandlers);
  const groups = includePureLoopLatches(fragments, methodCfg, codeItems, opts.syncHandlers);
  // Innermost first, with later equal-size ranges processed first so a handler
  // cannot absorb an unstructured copy of finally cleanup as its continuation.
  const ordered = groups.slice().sort((a, b) =>
    (a.end_pc - a.start_pc) - (b.end_pc - b.start_pc) || b.start_pc - a.start_pc);

  // Range nesting is not proof of JVM catch priority. A broad outer row can
  // precede a narrower inner row, or split ranges can use different priorities.
  // Check the actual table at every live throwing instruction before carving
  // regions. Adjacent alternatives with the same handler may be combined, but
  // moving an alternative across another handler must retain exact routing.
  const signature = rows => {
    const catches = [];
    const earlierTypes = [];
    for (const row of rows) {
      // Compare observable first-match routing, not unreachable suffix rows.
      // Unknown ancestry remains ordered: it is never assumed disjoint or
      // shadowed. This also checks the normalized table against the original
      // table after the whole-range shadow proof above.
      const types = renderCatchTypes(row.catch_type).filter(type =>
        !catchTypesSubsumes(earlierTypes, [type], opts.isCatchAssignable));
      if (!types.length) continue;
      let last = catches[catches.length - 1];
      if (!last || last.handler !== row.handler_pc) {
        last = {handler: row.handler_pc, types: []};
        catches.push(last);
      }
      for (const type of types)
        if (!last.types.includes(type)) last.types.push(type);
      earlierTypes.push(...types);
    }
    for (const item of catches) item.types = item.types.filter(type =>
      !item.types.some(other => other !== type &&
        catchTypesSubsumes([other], [type], opts.isCatchAssignable))).sort();
    return JSON.stringify(catches);
  };
  const roots = [methodCfg.entry];
  for (const row of exceptionTable) {
    const handler = methodCfg.blocks.find(block => codeItems[block.insns[0]].pc === row.handler_pc);
    if (handler) roots.push(handler.id);
  }
  const live = livenessFrom({ids: methodCfg.blocks.map(block => block.id), term: methodCfg.term}, roots);
  for (const block of methodCfg.blocks) {
    if (!live[block.id]) continue;
    for (const index of block.insns) {
      const item = codeItems[index];
      if (!canThrow(insnOp(item))) continue;
      const original = exceptionTable.filter(row => item.pc >= row.start_pc && item.pc < row.end_pc);
      const reconstructed = ordered.filter(group => inAnyRange(item.pc, group.ranges))
        .flatMap(group => group.catches);
      if (signature(original) !== signature(reconstructed))
        return {ok: false, reason: `exception-table priority or coverage changes at throwing pc ${item.pc}`};
    }
  }
  if (groups.length === 0) {
    const { tree } = structure(methodCfg);
    return { ok: true, tree, render };
  }

  const origBlocks = methodCfg.blocks;
  const pcOf = (b) => codeItems[b.insns[0]].pc;

  // A protected range whose end_pc falls mid-block pulls the whole straddling
  // block into the try body (membership is by block leader, not by end_pc). The
  // trailing instructions at pc >= end_pc — javac's success-continuation tail —
  // are then rendered inside try{} even though the JVM does not protect them. If
  // that tail is pure no-throw glue (return/goto/iinc/const/load/store/arith) the
  // try is merely drawn a touch large with no observable difference. But if the
  // tail contains an instruction that can throw a catchable exception, leaving it
  // inside try{} is WRONG Java: the throw would be caught (or routed to the wrong
  // nested handler) instead of propagating. Bail on exactly that case — but only
  // for blocks reachable on normal edges, since obfuscators leave unreachable
  // athrow blocks whose leader sits inside a protected range and which the base
  // structurer correctly omits from the output anyway.
  const reachable = reachableFrom(methodCfg);
  for (const g of groups) {
    for (const b of origBlocks) {
      if (!reachable[b.id]) continue;
      const lead = pcOf(b);
      if (!inAnyRange(lead, g.ranges)) continue; // not a try-body block
      for (const ii of b.insns) {
        const pc = codeItems[ii].pc;
        if (inAnyRange(pc, g.ranges)) continue; // still inside a protected range
        if (canThrow(insnOp(codeItems[ii]))) {
          return { ok: false, reason: 'protected range ends mid-block over a throwing instruction (deferred: exception-boundary block split)' };
        }
      }
    }
  }

  // Initial working CFG: local ids == original ids.
  let work = {
    ids: origBlocks.map((b) => b.id),
    entry: methodCfg.entry,
    term: methodCfg.term.map((t) => ({ ...t })),
    startPc: origBlocks.map((b) => pcOf(b)),
  };

  const overrides = new Map(); // synthetic id -> try node (or empty node)
  let nextSynthetic = origBlocks.length;
  const allocId = () => nextSynthetic++;
  const emptyId = allocId();
  overrides.set(emptyId, { t: 'seq', body: [] }); // region normal-completion exit

  // Synthetic-block render text (straight lines / cond expression) for the
  // selector sinks and dispatch blocks a multi-exit region introduces. The base
  // structurer has no bytecode for these ids; the caller's render composes this
  // map over its own so the selector assignments and `sel == j` tests print.
  const synthetic = new Map();
  render.synthetic = synthetic; // exposed for the exceptionStructurer's own printTree
  const selectorDecls = [];
  const regionExitContracts = [];
  // A collapsed region is represented by its entry PC in later groups. Keep
  // every original throwing PC as well: a handler continuation may cross a
  // gap in an enclosing protected range (for example, duplicated finally
  // cleanup). Moving that whole component under the enclosing catch changes
  // exception routing even when every normal edge and exit sink is intact.
  const regionThrowPcs = new Map(origBlocks.map(block => [block.id,
    block.insns.filter(ii => canThrow(insnOp(codeItems[ii]))).map(ii => codeItems[ii].pc)]));
  let nextSelector = 0;
  const allocSelector = () => {
    const name = `decompiledRegionSelector${nextSelector++}`;
    selectorDecls.push(name);
    return name;
  };

  // Every handler entry pc across the whole table. A block can be reachable only
  // through a *different* group's catch handler that has not collapsed yet (e.g.
  // code after a try/catch whose try body always returns — reachable solely via
  // the catch's fall-through). Per-group reachability would wrongly call such a
  // block dead and empty its try body; method-wide handler liveness fixes that.
  const allHandlerPcs = new Set();
  for (const g of groups) for (const c of g.catches) allHandlerPcs.add(c.handler_pc);

  // True when a working-CFG block provably cannot raise a catchable exception.
  // Synthetic super-blocks (collapsed inner try/catch) are conservatively
  // treated as throwing.
  const isNoThrowBlock = (w, local) => {
    const b = origBlocks[w.ids[local]];
    if (!b) return false;
    for (const ii of b.insns) if (canThrow(insnOp(codeItems[ii]))) return false;
    return true;
  };

  for (let groupIndex = 0; groupIndex < ordered.length; groupIndex++) {
    const g = ordered[groupIndex];
    const bail = processGroup(work, g, {
      overrides, allocId, emptyId, isNoThrowBlock, allHandlerPcs,
      synthetic, allocSelector, regionExitContracts,
      syncHandlers: opts.syncHandlers || null,
      isCatchAssignable: opts.isCatchAssignable || null,
      regionThrowPcs, pendingGroups: ordered.slice(groupIndex + 1),
    }, (w) => { work = w; });
    if (bail instanceof Bail) return { ok: false, reason: bail.reason };
  }

  let res;
  try {
    res = structure(cfgView(work));
  } catch (err) {
    if (err instanceof IrreducibleError) return { ok: false, reason: `irreducible: ${err.message}` };
    throw err;
  }
  // Names carried in `work.ids` are original/synthetic ids already.
  let tree = remapTreeBlocks(res.tree, (localId) => work.ids[localId]);
  tree = substituteSupers(tree, overrides);
  const regionMethodFlow = {entry: work.ids[work.entry],
    blocks: work.ids.map((block, index) => ({block,
      term: remapTermTargets(work.term[index], target => work.ids[target])}))};
  return { ok: true, tree, render, synthetic, selectorDecls, regionExitContracts, regionMethodFlow };
}

/** Carve and collapse one try group in `work`. On success calls `commit(work')`
 * with the collapsed CFG and returns undefined; on an out-of-scope shape returns
 * a Bail. */
function processGroup(work, group, ctx, commit) {
  const n = work.ids.length;
  // These catches have identical complete protected-range sets. Nesting a
  // shadowed sibling to satisfy javac would also protect the earlier handler,
  // which the JVM table does not do. A genuine enclosing catch is a separate
  // group with coverage over that handler; retain the exact-table fallback
  // when sibling priority cannot be expressed directly as Java catches.
  if (group.catches.some((item, index) => group.catches.slice(0, index).some(earlier =>
    catchTypesSubsumes(renderCatchTypes(earlier.catch_type),
      renderCatchTypes(item.catch_type), ctx.isCatchAssignable))))
    return new Bail('shadowed sibling catch requires exact exception-table routing');
  const localOfStartPc = (pc) => {
    for (let i = 0; i < n; i++) if (work.startPc[i] === pc) return i;
    return -1;
  };

  // Boundaries must land on block leaders: the try entry and each handler entry.
  let tryEntry = localOfStartPc(group.entry_pc ?? group.start_pc);
  if (tryEntry < 0) {
    return new Bail(`try start ${group.start_pc} does not land on a block boundary (leaders: ${work.startPc.join(', ')})`);
  }
  const handlerLocals = [];
  for (const c of group.catches) {
    const h = localOfStartPc(c.handler_pc);
    if (h < 0) return new Bail('handler start does not land on a block boundary');
    handlerLocals.push(h);
  }

  // Liveness over normal edges from the method entry AND every handler entry in
  // the whole table (handlers not yet collapsed still carry live code, e.g. the
  // block after a try/catch reachable only via the catch's fall-through).
  // Obfuscators leave dead blocks that fall into live regions; counting their
  // edges fabricates spurious region entries/exits, so we ignore dead blocks.
  const liveRoots = [work.entry];
  for (const pc of (ctx.allHandlerPcs || [])) {
    const h = localOfStartPc(pc);
    if (h >= 0) liveRoots.push(h);
  }
  const reachable = livenessFrom(work, liveRoots);

  // Handler-region dominators need every live exception entry as a root, not
  // only this group's entries. A continuation shared by a nested try and catch
  // is also reachable through the enclosing handler entry; rooting only the
  // nested catch falsely makes that catch dominate the continuation and folds
  // ordinary post-catch code into its body.
  const dominatorRoots = [work.entry];
  for (const pc of (ctx.allHandlerPcs || [])) {
    const h = localOfStartPc(pc);
    if (h >= 0) dominatorRoots.push(h);
  }
  const { idom } = dominatorsFromRoots(work, dominatorRoots);
  const reachableFromCurrentHandlers = livenessFrom(work, handlerLocals);

  // TRY = reachable blocks whose start offset falls inside any of the group's
  // protected ranges (one after same-target row merging is the common case;
  // several when the compiler split one logical try body across table rows).
  // Overlapping table rows can place a catch handler numerically inside another
  // protected range in the same logical group. Such a block is still handler
  // code: handler-entry *dominance*, not mere reachability, distinguishes it —
  // a protected block that is only reachable-from (not dominated-by) a handler
  // is a shared continuation of the try body, and excluding it would emit that
  // protected code outside the try, dropping its exception coverage.
  const tryset = new Set();
  const isSynchronizedGroup = (group.catches || []).some((item) =>
    ctx.syncHandlers && ctx.syncHandlers.has(item.handler_pc));
  for (let i = 0; i < n; i++) {
    const dominatedByHandler = i !== tryEntry
      && handlerLocals.some((h) => dominates(idom, h, i));
    // Preserve the exception table's exact half-open ranges. A shared handler
    // can own several disjoint ranges (notably try-with-resources cleanup); the
    // gap between them may call close() and must not be caught by that same
    // cleanup handler or the resource is closed a second time.
    const insideProtectedBody = group.bodyPcs ? group.bodyPcs.has(work.startPc[i]) : isSynchronizedGroup
      ? inLogicalTryRange(work.startPc[i], group)
      : inAnyRange(work.startPc[i], group.ranges || []);
    if (reachable[i] && !dominatedByHandler && insideProtectedBody) tryset.add(i);
  }
  if (!tryset.has(tryEntry)) return new Bail('try entry is outside its own range');

  // A protected range may start with stack-only glue that cannot throw, and an
  // obfuscated branch may enter midway through that glue with equivalent stack
  // operands already prepared. Java cannot spell a try entry in the middle of
  // an expression, but moving the source-level try start forward across blocks
  // that provably cannot throw preserves exception behavior exactly.
  let hasMidTryEntry = false;
  for (let block = 0; block < n && !hasMidTryEntry; block++) {
    // A catch handler can fall into a later protected range that belongs to the
    // same normalized logical group.  That is handler continuation, not an
    // obfuscated second entry into the try body, and must not move the try start.
    if (!reachable[block] || tryset.has(block) || reachableFromCurrentHandlers[block]) continue;
    for (const target of succOfTerm(work.term[block])) {
      if (target != null && tryset.has(target) && target !== tryEntry) {
        hasMidTryEntry = true;
        break;
      }
    }
  }
  const throwingTryBlocks = hasMidTryEntry
    ? [...tryset].filter((block) => !ctx.isNoThrowBlock(work, block)) : [];
  if (throwingTryBlocks.length) {
    const firstThrowingPc = Math.min(...throwingTryBlocks.map((block) => work.startPc[block]));
    const firstThrowing = localOfStartPc(firstThrowingPc);
    if (firstThrowing >= 0 && firstThrowing !== tryEntry) {
      for (const block of [...tryset]) {
        if (work.startPc[block] < firstThrowingPc && ctx.isNoThrowBlock(work, block)) tryset.delete(block);
      }
      tryEntry = firstThrowing;
    }
  }

  // Extend the try body over trailing no-throw glue. javac ends the protected
  // range just before the `goto merge` that carries the try body's normal
  // completion, so that jump block sits outside the region and would count as a
  // spurious second external exit. A block that cannot throw, is entered only
  // from the try body, and merely transfers control (goto/fall terminator)
  // behaves identically inside or outside the protected range — pull it in.
  // The same holds for a nonthrowing terminal return. Keeping each such return
  // outside manufactures selector sinks and a post-try return ladder. Retain
  // all original blocks and their flow contracts while placing the return at
  // its original path. Synchronized regions keep their separate lock-exit
  // boundary; do not extend those over a return here.
  {
    const preds = Array.from({ length: n }, () => []);
    for (let b = 0; b < n; b++) {
      if (!reachable[b]) continue;
      for (const t of succOfTerm(work.term[b])) if (t != null) preds[t].push(b);
    }
    const handlerSet = new Set(handlerLocals);
    let changed = true;
    while (changed) {
      changed = false;
      for (let b = 0; b < n; b++) {
        if (tryset.has(b) || handlerSet.has(b) || !reachable[b]) continue;
        if (!preds[b].length || !preds[b].every((p) => tryset.has(p))) continue;
        // This pass only absorbs the compiler's lexical continuation directly
        // after a protected range.  Never grow through a retreating edge: a
        // synchronized tail commonly ends in `goto loopHeader`, and absorbing
        // that lower-PC header rotates the next iteration's lock setup into the
        // current synchronized body (the first iteration then locks null).
        if (preds[b].some((p) => work.startPc[b] <= work.startPc[p])) continue;
        const k = work.term[b].kind;
        const terminalReturn = k === 'return' && !isSynchronizedGroup
          && !ctx.allHandlerPcs.has(work.startPc[b]);
        if (k !== 'goto' && k !== 'fall' && !terminalReturn) continue;
        if (!ctx.isNoThrowBlock(work, b)) continue;
        tryset.add(b);
        changed = true;
      }
    }
  }

  // Handler regions: blocks a handler entry dominates (synthetic root over the
  // method entry + all handler entries), minus the try body.
  const handlerSets = [];
  const inSomeHandler = new Set();
  const preservesEnclosingCoverage = local => ctx.pendingGroups.every(enclosing => {
    const protectsEntry = inAnyRange(group.start_pc, enclosing.ranges);
    return (ctx.regionThrowPcs.get(work.ids[local]) || []).every(pc =>
      inAnyRange(pc, enclosing.ranges) === protectsEntry);
  });
  for (const h of handlerLocals) {
    const hs = new Set();
    for (let b = 0; b < n; b++) {
      if (!reachable[b] || tryset.has(b)) continue;
      if (dominates(idom, h, b)) {
        if (inSomeHandler.has(b)) return new Bail('overlapping handler regions');
        hs.add(b);
      }
    }
    if (!hs.has(h)) {
      return new Bail('handler entry unreachable / not self-dominating');
    }
    // Dominance alone can absorb the unprotected copy of a finally body.
    // End the handler component before a throwing block with different outer
    // coverage; its normal edge becomes an explicit region exit instead.
    // Retain only blocks still reachable without crossing that boundary.
    const bounded = new Set(), pending = [h];
    while (pending.length) {
      const b = pending.pop();
      if (bounded.has(b) || !hs.has(b) || !preservesEnclosingCoverage(b)) continue;
      bounded.add(b);
      pending.push(...succOfTerm(work.term[b]));
    }
    if (!bounded.has(h)) return new Bail('exception handler entry has incompatible enclosing coverage');
    for (const b of bounded) inSomeHandler.add(b);
    handlerSets.push(bounded);
  }

  // Whole region and the exits of each independently structured component.
  // A catch can continue back to the try entry: that target is internal to the
  // union, but external to the catch sub-CFG currently being carved. Include
  // cross-component edges so structureRegion can terminate at a sink. Only
  // reentry at the actual try entry may map to the collapsed super-block;
  // other internal continuations are refused below.
  const region = new Set([...tryset, ...inSomeHandler]);
  const throwingPcs = [...region].flatMap(local => ctx.regionThrowPcs.get(work.ids[local]) || []);
  for (const enclosing of ctx.pendingGroups) {
    const protectsEntry = inAnyRange(group.start_pc, enclosing.ranges);
    if (throwingPcs.some(pc => inAnyRange(pc, enclosing.ranges) !== protectsEntry))
      return new Bail('collapsed exception region crosses an enclosing protected-range boundary');
  }
  const externals = new Set();
  for (const component of [tryset, ...handlerSets]) {
    for (const b of component) {
      for (const t of succOfTerm(work.term[b])) {
        if (t != null && !component.has(t)) externals.add(t);
      }
    }
  }
  const externalsList = [...externals];
  // Collapsing an internal continuation maps it to the super-block's entry.
  // That is valid only for a retry at the actual try entry, never a jump into
  // a handler or the middle of its continuation. Refuse such reentry until a
  // representation with distinct component entry points is available.
  if (externalsList.some((target) => region.has(target) && target !== tryEntry))
    return new Bail('exception region continuation reenters a different component');

  // Only the try entry may be targeted from outside the region.
  for (let b = 0; b < n; b++) {
    if (region.has(b) || !reachable[b]) continue;
    for (const t of succOfTerm(work.term[b])) if (t != null && region.has(t) && t !== tryEntry) {
      return new Bail(`region entered other than at its try/handler entry: ${work.startPc[b]} -> ${work.startPc[t]} (entry ${group.start_pc})`);
    }
  }

  // Map each external exit to the render id its sink block uses. One exit (or
  // none) keeps the old single-join shape (empty sink). Several exits allocate a
  // selector variable; each sink assigns `selector = <index>` and the collapsed
  // super-block dispatches on it.
  const superId = ctx.allocId();
  ctx.regionThrowPcs.set(superId, throwingPcs);
  const exitTargets = new Map();
  const externalToRenderId = new Map();
  let exits;
  if (externalsList.length <= 1) {
    for (const ext of externalsList) {
      const rid = ctx.allocId();
      // Keep even an empty sink's straight node until contracts are verified.
      // Its render has no bytecode, but its identity binds the following exit.
      externalToRenderId.set(ext, rid);
      exitTargets.set(rid, work.ids[ext]);
    }
    exits = externalsList.map((ext) => ({ external: ext, index: 0 }));
  } else {
    const selectorName = ctx.allocSelector();
    externalsList.forEach((ext, i) => {
      const rid = ctx.allocId();
      ctx.synthetic.set(rid, { straight: [`${selectorName} = ${i};`] });
      externalToRenderId.set(ext, rid);
      exitTargets.set(rid, work.ids[ext]);
    });
    exits = externalsList.map((ext, i) => ({ external: ext, index: i }));
    exits.selectorName = selectorName;
  }

  // Structure the try body and each handler as sub-regions that exit to the
  // enumerated sinks. A sink is modeled as a `return` terminator inside the
  // sub-CFG, but it renders as plain text (nothing, or a selector assignment) —
  // so if block layout places another terminal block (a real throw/return merge
  // node) after the sink's inline position, falling through the sink would run
  // that block. Wrap each sub-region in a labeled block and make every sink an
  // explicit `break` to it: reaching a sink always means "leave the region now".
  const sinkRids = new Set(externalToRenderId.values());
  const components = [];
  const wrapRegionExits = ({tree, flow}) => {
    let used = false;
    const walk = (node) => {
      if (!node) return node;
      switch (node.t) {
        case 'straight':
          if (!sinkRids.has(node.block)) return node;
          used = true;
          return { t: 'seq', body: [node, { t: 'break', label: REGION_EXIT_LABEL,
            regionExitOwner: superId, regionExitSink: node.block,
            regionExitTarget: exitTargets.get(node.block) }] };
        case 'seq': return { t: 'seq', body: node.body.map(walk) };
        case 'block': return { ...node, body: walk(node.body) };
        case 'loop': return { ...node, body: walk(node.body) };
        case 'if': return { ...node, then: walk(node.then), els: node.els ? walk(node.els) : null };
        case 'switch': return {
          ...node,
          cases: node.cases.map((c) => ({ ...c, body: walk(c.body) })),
          dflt: node.dflt ? walk(node.dflt) : null,
        };
        default: return node;
      }
    };
    const body = walk(tree);
    const component = components.length;
    components.push(flow);
    // Terminal-only components also need an identity: deleting a real return
    // must not turn their normal completion into the region's continuation.
    if (!used) return {t: 'seq', regionFlowOwner: superId,
      regionFlowComponent: component, body: [body]};
    return { t: 'block', label: REGION_EXIT_LABEL, regionExitOwner: superId,
      regionFlowOwner: superId, regionFlowComponent: component, body };
  };

  let tryTree = structureRegion(work, tryset, tryEntry, externalToRenderId, ctx);
  if (tryTree instanceof Bail) return tryTree;
  tryTree = wrapRegionExits(tryTree);

  // A group whose sole catch-all handler is the lowered monitorexit+rethrow
  // idiom (see cfr.js lowerSynchronizedRegions) is a `synchronized` block, not a
  // try/catch: the body becomes `synchronized (lock) { ... }` and the handler —
  // pure lock-release plumbing the Java construct reintroduces implicitly — is
  // carved away with the region and never rendered.
  const sync = group.catches.length === 1 && ctx.syncHandlers
    ? ctx.syncHandlers.get(group.catches[0].handler_pc)
    : null;
  let tryNode;
  if (sync) {
    tryNode = { t: 'synchronized', lockLocal: sync.lockLocal, lockPc: sync.lockPc, body: tryTree };
  } else {
    const catches = [];
    for (let ci = 0; ci < group.catches.length; ci++) {
      let hTree = structureRegion(work, handlerSets[ci], handlerLocals[ci], externalToRenderId, ctx);
      if (hTree instanceof Bail) return hTree;
      hTree = wrapRegionExits(hTree);
      catches.push({
        types: renderCatchTypes(group.catches[ci].catch_type),
        varName: 'decompiledCaughtParameter',
        carrierName: 'decompiledCaughtException',
        body: hTree,
      });
    }
    tryNode = { t: 'try', body: tryTree, catches };
  }
  tryNode.regionFlowBlock = superId;
  ctx.overrides.set(superId, tryNode);
  ctx.regionExitContracts.push({ owner: superId,
    exits: [...exitTargets].map(([sink, target]) => ({sink, target})), components,
    bindings: regionComponentBindings(tryNode, superId) });
  // A later disconnected body still needs the same terminal handler. Its
  // original blocks remain unreachable on normal method flow and are copied
  // only into the catches, whose source-flow contracts remain independent.
  const consumed = new Set(region);
  if (group.sharedTerminalHandler) for (let i = 0; i < group.catches.length; i++) {
    if (ctx.pendingGroups.some(next => next.catches.some(c => c.handler_pc === group.catches[i].handler_pc)))
      for (const block of handlerSets[i]) consumed.delete(block);
  }
  commit(collapseRegion(work, consumed, superId, group.start_pc, exits, ctx));
  return undefined;
}

// A component's normal edges do not identify its exception context. Swapping
// intact try/handler components, changing catch priority, or moving a handler
// under another try can preserve every normal edge and still change behavior.
// Record the protected-body/catch binding after intentional catch nesting, but
// before composition. Component bodies are opaque here; their CFGs are checked
// separately. Labels and catch parameter names deliberately do not participate.
function regionComponentBindings(node, owner) {
  if (!node) return null;
  if (node.regionFlowOwner != null || node.regionFlowComponent != null) {
    if (node.regionFlowOwner !== owner || !Number.isSafeInteger(node.regionFlowComponent) ||
        node.regionFlowComponent < 0 || !['seq', 'block'].includes(node.t)) return null;
    return {component: node.regionFlowComponent};
  }
  if (node.t === 'try' && Array.isArray(node.catches)) {
    const body = regionComponentBindings(node.body, owner);
    if (node.catches.some(item => !Array.isArray(item.types) || !item.types.length ||
        item.types.some(type => typeof type !== 'string'))) return null;
    const catches = node.catches.map(item => ({types: [...item.types],
      body: regionComponentBindings(item.body, owner)}));
    if (!body || catches.some(item => !item.body)) return null;
    return {kind: 'try', body, catches};
  }
  if (node.t === 'synchronized') {
    const body = regionComponentBindings(node.body, owner);
    return body ? {kind: 'synchronized', lockLocal: node.lockLocal, lockPc: node.lockPc, body} : null;
  }
  return null;
}

// Check every emitted copy of every try/handler component. Inner collapsed
// regions are opaque source blocks here and have independent component checks.
function verifyRegionFlowContracts(tree, contracts) {
  const expected = new Map();
  for (const contract of contracts || []) {
    if (!contract || expected.has(contract.owner) || !Array.isArray(contract.components) ||
        !contract.components.length || !contract.bindings) return false;
    expected.set(contract.owner, contract);
  }
  const seen = new Map([...expected].map(([owner]) => [owner, new Set()]));
  let valid = true;
  const walk = (node, enclosingOwner = null) => {
    if (!node || !valid) return;
    if (node.regionFlowBlock != null) {
      const contract = expected.get(node.regionFlowBlock);
      const bindings = regionComponentBindings(node, node.regionFlowBlock);
      if (!contract || !bindings || JSON.stringify(bindings) !== JSON.stringify(contract.bindings)) {
        valid = false;
        return;
      }
      enclosingOwner = node.regionFlowBlock;
    }
    if (node.regionFlowOwner != null || node.regionFlowComponent != null) {
      const components = expected.get(node.regionFlowOwner)?.components;
      const component = node.regionFlowComponent;
      if (enclosingOwner !== node.regionFlowOwner || !components ||
          !Number.isSafeInteger(component) || component < 0 ||
          component >= components.length || !verifyStructuredFlow(node, components[component])) {
        valid = false;
        return;
      }
      seen.get(node.regionFlowOwner).add(component);
    }
    if (node.t === 'seq') (node.body || []).forEach(child => walk(child, enclosingOwner));
    else if (node.t === 'if') { walk(node.then, enclosingOwner); walk(node.els, enclosingOwner); }
    else if (node.t === 'switch') {
      for (const item of node.cases || []) walk(item.body, enclosingOwner);
      walk(node.dflt, enclosingOwner);
    } else if (['block', 'loop', 'try', 'synchronized'].includes(node.t)) {
      walk(node.body, enclosingOwner);
      for (const item of node.catches || []) walk(item.body, enclosingOwner);
    }
  };
  walk(tree);
  return valid && [...expected].every(([owner, contract]) =>
    seen.get(owner).size === contract.components.length);
}

// Check the composed tree after label uniquification, before printer cleanup.
// Each exit keeps both its exact original target and its own region frame;
// lexical proximity to an unrelated loop is not evidence of an exit target.
function verifyRegionExitContracts(tree, contracts) {
  const expected = new Map();
  const sinkOwners = new Map();
  const isId = value => Number.isSafeInteger(value) && value >= 0;
  for (const {owner, exits} of contracts) {
    if (!isId(owner) || expected.has(owner) || !Array.isArray(exits)) return false;
    const destinations = new Map();
    for (const {sink, target} of exits) {
      if (!isId(sink) || !isId(target) || sinkOwners.has(sink)) return false;
      destinations.set(sink, target);
      sinkOwners.set(sink, owner);
    }
    expected.set(owner, destinations);
  }
  const seen = new Map(contracts.map(({ owner }) => [owner, new Set()]));
  let valid = true;
  const walk = (node, frames, previous = null, next = null) => {
    if (!node) return;
    const hasIdentity = node.regionExitOwner != null || node.regionExitTarget != null ||
      node.regionExitSink != null;
    if (hasIdentity) {
      if (node.t !== 'block' && node.t !== 'break') valid = false;
      if (node.t === 'block' && (!expected.has(node.regionExitOwner) ||
          node.regionExitTarget != null || node.regionExitSink != null))
        valid = false;
    }
    // A sink must still perform its transfer, even if its render is empty.
    // Conversely, metadata on a break alone cannot prove which sink ran.
    if (node.t === 'straight' && sinkOwners.has(node.block) &&
        (next?.t !== 'break' || next.regionExitSink !== node.block ||
         next.regionExitOwner !== sinkOwners.get(node.block))) valid = false;
    if (node.t === 'break' || node.t === 'continue') {
      const frame = [...frames].reverse().find(item => item.label === node.label);
      if (hasIdentity || frame?.regionExitOwner != null) {
        if (node.t !== 'break' || !frame || frame.t !== 'block' ||
            frame.regionExitOwner !== node.regionExitOwner ||
            previous?.t !== 'straight' || previous.block !== node.regionExitSink ||
            !expected.get(node.regionExitOwner)?.has(node.regionExitSink) ||
            expected.get(node.regionExitOwner).get(node.regionExitSink) !== node.regionExitTarget)
          valid = false;
        else seen.get(node.regionExitOwner).add(node.regionExitSink);
      }
    }
    if (node.t === 'block' || node.t === 'loop') walk(node.body, [...frames, node]);
    else if (node.t === 'seq') {
      const body = node.body || [];
      body.forEach((child, index) => walk(child, frames, body[index - 1], body[index + 1]));
    }
    else if (node.t === 'if') { walk(node.then, frames); walk(node.els, frames); }
    else if (node.t === 'switch') {
      for (const item of node.cases || []) walk(item.body, frames);
      walk(node.dflt, frames);
    } else if (node.t === 'try' || node.t === 'synchronized') {
      walk(node.body, frames);
      for (const item of node.catches || []) walk(item.body, frames);
    }
  };
  walk(tree, []);
  return valid && contracts.every(({ owner }) =>
    [...expected.get(owner).keys()].every(sink => seen.get(owner).has(sink)));
}

module.exports = {
  structureMethod,
  splitIrreducibleTerms,
  verifyRegionExitContracts,
  verifyRegionFlowContracts,
  canThrowSynchronously: canThrow,
  // exposed for tests
  normalizeTable,
  renderCatchType,
};
