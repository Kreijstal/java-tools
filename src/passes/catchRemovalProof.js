'use strict';

const {buildCfgFromCode} = require('../decompiler/structurer');
const {canThrowSynchronously} = require('../decompiler/exceptionStructurer');
const {isAssignableExceptionType} = require('../decompiler/exceptionHierarchy');
const {normalizeInstruction} = require('../utils/instructionUtils');

const ERROR = 'java/lang/Error';
const EXCEPTION = 'java/lang/Exception';
const RUNTIME_EXCEPTION = 'java/lang/RuntimeException';
const THROWABLE = 'java/lang/Throwable';
const RUNTIME_THROWERS = new Set([
  'arraylength',
  'idiv', 'irem', 'ldiv', 'lrem', 'monitorenter', 'monitorexit',
  'ireturn', 'lreturn', 'freturn', 'dreturn', 'areturn', 'return',
]);

function exceptionBound(op) {
  // Error remains possible even at a primitive instruction. Return opcodes
  // may also detect an unbalanced monitor. Calls, athrow, symbolic resolution
  // (which can run a class loader), and unrecognized instructions are open.
  if (RUNTIME_THROWERS.has(op) || /^[ialfdbcs]a(?:load|store)$/.test(op)) return RUNTIME_EXCEPTION;
  return canThrowSynchronously(op) ? null : ERROR;
}

function disjointExceptionRoots(instructions, catchType, model) {
  // Reaching Exception through a known hierarchy rules out Error. An
  // unresolved catch type cannot establish either disjointness claim.
  if (!catchType || !isAssignableExceptionType(catchType, EXCEPTION, model)) return null;
  const bounds = instructions.map(({op}) => exceptionBound(op));
  if (bounds.includes(null)) return null;
  if (!bounds.includes(RUNTIME_EXCEPTION)) return [ERROR];
  if (catchType === EXCEPTION || isAssignableExceptionType(catchType, RUNTIME_EXCEPTION, model)) return null;
  return [ERROR, RUNTIME_EXCEPTION];
}

function proveRows(rows, instructions, model) {
  const proofs = [];
  for (const [index, row] of rows.entries()) {
    const coveringRows = [];
    let earlierIndex = -1;
    for (let order = 0; order < index; order += 1) {
      const earlier = rows[order];
      if (earlier.startPc >= row.endPc || earlier.endPc <= row.startPc) continue;
      if (earlier.catchType === null || earlier.catchType === THROWABLE
        || (row.catchType !== null && isAssignableExceptionType(row.catchType, earlier.catchType, model))) {
        if (earlier.startPc <= row.startPc && earlier.endPc >= row.endPc) {
          earlierIndex = order;
          break;
        }
        coveringRows.push(order);
      }
    }
    if (earlierIndex >= 0) {
      proofs.push({index, ...row, reason: 'shadowed', earlierIndex});
      continue;
    }

    const protectedInstructions = instructions.filter(({pc}) => pc >= row.startPc && pc < row.endPc);
    if (!protectedInstructions.length) continue;
    const protectedInstructionCount = protectedInstructions.length;
    const possibleExceptionRoots = disjointExceptionRoots(protectedInstructions, row.catchType, model);
    if (possibleExceptionRoots) {
      proofs.push({index, ...row, reason: 'exception-types-disjoint', possibleExceptionRoots, protectedInstructionCount});
      continue;
    }

    // At each PC the first matching row wins. Ranges may cover the protected
    // instructions together, or leave only instructions whose throws are disjoint.
    if (!coveringRows.length) continue;
    const earlierIndices = new Set();
    const uncovered = protectedInstructions.filter(({pc}) => {
      const earlier = coveringRows.find(candidate => pc >= rows[candidate].startPc && pc < rows[candidate].endPc);
      if (earlier === undefined) return true;
      earlierIndices.add(earlier);
      return false;
    });
    const uncoveredExceptionRoots = uncovered.length ? disjointExceptionRoots(uncovered, row.catchType, model) : [];
    if (!earlierIndices.size || !uncoveredExceptionRoots) continue;
    proofs.push({index, ...row, reason: 'shadowed-or-disjoint', earlierIndices: [...earlierIndices].sort((a, b) => a - b),
      uncoveredExceptionRoots, protectedInstructionCount, uncoveredInstructionCount: uncovered.length});
  }
  return proofs;
}

function handlerReachability(code, rows, proofs) {
  if (code.codeItems.some(({instruction}) =>
    ['jsr', 'jsr_w', 'ret'].includes(normalizeInstruction(instruction)?.op))) return null;
  const cfg = buildCfgFromCode(code.codeItems, [], rows.flatMap(row => [row.startPc, row.endPc, row.handlerPc]));
  const byPc = new Map(cfg.blocks.map(block => [code.codeItems[block.insns[0]].pc, block.id]));
  // A missing CFG target invalidates the reachability proof.
  if (cfg.term.some(term => (term.kind === 'goto' || term.kind === 'fall') && term.target == null
    || term.kind === 'cond' && (term.taken == null || term.fall == null)
    || term.kind === 'switch' && (term.default == null || term.cases.some(entry => entry.target == null)))) return null;
  const directlyRemoved = new Set(proofs.map(proof => proof.index));
  const inactive = new Set(rows.keys());
  for (const index of directlyRemoved) inactive.delete(index);
  if (rows.some(row => !byPc.has(row.handlerPc))) return null;
  function visit(roots, successors, excluded = new Set()) {
    const pending = [...roots];
    const visited = new Set();
    while (pending.length) {
      const id = pending.pop();
      if (visited.has(id) || excluded.has(id)) continue;
      visited.add(id);
      pending.push(...successors(id));
    }
    return visited;
  }
  // Every remaining row covering a reachable block can dispatch, regardless
  // of its catch type or what the block actually throws. Rows protecting
  // only dead handlers (including self-protecting handlers) never activate.
  const reachable = visit([cfg.entry], id => {
    const pc = code.codeItems[cfg.blocks[id].insns[0]].pc;
    const successors = [...cfg.succ[id]];
    for (const index of inactive) {
      const {startPc, endPc, handlerPc} = rows[index];
      if (pc < startPc || pc >= endPc) continue;
      successors.push(byPc.get(handlerPc));
      inactive.delete(index);
    }
    return successors;
  });
  const unreachableRows = [...inactive].map(index => ({index, ...rows[index], reason: 'unreachable-protected-range'}));
  const unreachableHandlerPcs = [...new Set([...proofs, ...unreachableRows].map(proof => proof.handlerPc))]
    .filter(pc => !reachable.has(byPc.get(pc)));
  const deadBlocks = visit(unreachableHandlerPcs.map(pc => byPc.get(pc)), id => cfg.succ[id], reachable);
  return {unreachableRows, unreachableHandlerPcs, deadInstructions: [...deadBlocks].flatMap(id => cfg.blocks[id].insns)};
}

function analyzeCode(code, model) {
  if (!code?.exceptionTable?.length) return null;
  const instructions = code.codeItems.filter(item => item.instruction)
    .map(item => ({pc: item.pc, op: normalizeInstruction(item.instruction)?.op}));
  if (instructions.some(({pc, op}, i) =>
    !Number.isInteger(pc) || !op || (i > 0 && pc <= instructions[i - 1].pc))) return null;
  const pcs = new Set(instructions.map(item => item.pc));
  const rows = code.exceptionTable.map(entry => ({
    startPc: entry.start_pc, endPc: entry.end_pc, handlerPc: entry.handler_pc,
    catchType: entry.catch_type === 0 || entry.catch_type === 'any' ? null : entry.catch_type,
  }));
  if (rows.some(row => !pcs.has(row.startPc) || !pcs.has(row.handlerPc)
    || !Number.isInteger(row.endPc) || row.endPc <= row.startPc
    || (row.catchType !== null && typeof row.catchType !== 'string'))) return null;
  const removableRows = proveRows(rows, instructions, model);
  if (!removableRows.length) return null;
  const reachability = handlerReachability(code, rows, removableRows);
  removableRows.push(...(reachability?.unreachableRows ?? []));
  removableRows.sort((left, right) => left.index - right.index);
  return {removableRows, reachability};
}

function removeProvenDeadCatches(code, model) {
  const proof = analyzeCode(code, model);
  if (!proof?.reachability) return code;
  const removedRows = new Set(proof.removableRows.map(row => row.index));
  // Later structuring can retarget branches in place. Keep its working copy
  // independent so a failed reconstruction can retry the original method.
  const codeItems = structuredClone(code.codeItems);
  for (const index of proof.reachability.deadInstructions) codeItems[index].instruction = 'nop';
  const exceptionTable = code.exceptionTable.filter((_, index) => !removedRows.has(index));
  return {...code, codeItems, exceptionTable};
}

function collectCatchRemovalProofs(program) {
  // The report concerns handler dispatch in verified bytecode with a fixed
  // loaded class hierarchy on JVMs with Error-only asynchronous delivery.
  const model = {superOf: new Map()};
  for (const cls of program.classes) {
    if (model.superOf.has(cls.className)) throw new Error('Duplicate class in proof input: ' + cls.className);
    model.superOf.set(cls.className, cls.superClassName);
  }
  const proofs = [];
  for (const cls of program.classes) {
    for (const item of cls.items) {
      if (item.type !== 'method') continue;
      const {name, descriptor, attributes} = item.method;
      const code = attributes.find(attr => attr.type === 'code')?.code;
      const proof = analyzeCode(code, model);
      if (!proof) continue;
      proofs.push({owner: cls.className, name, descriptor, removableRows: proof.removableRows,
        unreachableHandlerPcs: proof.reachability?.unreachableHandlerPcs ?? []});
    }
  }
  return proofs;
}

module.exports = {collectCatchRemovalProofs, removeProvenDeadCatches};
