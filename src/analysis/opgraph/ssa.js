'use strict';

// Shared typed SSA IR over the structurer's CFG. One builder for every
// consumer (wasm tiers, JS tier, decompiler): blocks are the structurer's
// blocks, values are typed SSA defs, locals are SSA (phis at joins), the
// operand stack is symbolic. Exception handlers are supported opaquely:
// a handler block starts from a caught_exception value and fresh opaque
// handler_local defs — no SSA facts flow across the throw edge in v1.
//
// buildSsa(...) never throws on unsupported input; it returns
// { rejected: <reason> } so tier ladders can fall back cheaply.

const { buildCfgFromCode } = require('../../decompiler/structurer');
const {
  kindedStackEffect,
  normalizeInstruction,
  parseLocalOperation,
  mayThrowOp,
} = require('./stackEffects');
const {
  CONFLICT,
  kindWidth,
  kindFromDescriptor,
  paramKindsFromMethodDescriptor,
  mergeKind,
} = require('./ssaTypes');
const { analyzeReferenceFacts } = require('./referenceFacts');

const LETTER_KIND = { i: 'I', l: 'J', f: 'F', d: 'D', a: 'A' };
const LOCAL_SHORT = Object.create(null);
const LOCAL_INDEXED = Object.create(null);
for (const prefix of ['iload', 'lload', 'fload', 'dload', 'aload']) {
  const kind = LETTER_KIND[prefix[0]];
  LOCAL_INDEXED[prefix] = { base: prefix, kind, isLoad: true };
  for (let i = 0; i <= 3; i++) {
    LOCAL_SHORT[`${prefix}_${i}`] = Object.freeze({ base: prefix, index: i, kind, isLoad: true });
  }
}
for (const prefix of ['istore', 'lstore', 'fstore', 'dstore', 'astore']) {
  const kind = LETTER_KIND[prefix[0]];
  LOCAL_INDEXED[prefix] = { base: prefix, kind, isLoad: false };
  for (let i = 0; i <= 3; i++) {
    LOCAL_SHORT[`${prefix}_${i}`] = Object.freeze({ base: prefix, index: i, kind, isLoad: false });
  }
}

// Krakatau renders wide-prefixed instructions as {op:'wide', arg:'iinc 8 128'}
// (inner mnemonic + operands in one string); unwrap to the inner form.
function unwrapWide(instruction) {
  if (!instruction || instruction.op !== 'wide' || typeof instruction.arg !== 'string') {
    return instruction;
  }
  const [innerOp, ...operands] = instruction.arg.trim().split(/\s+/);
  if (innerOp === 'iinc') return { op: 'iinc', arg: [operands[0], operands[1]] };
  return { op: innerOp, arg: operands[0] };
}

// Krakatau emits iinc as {op, varnum, incr}; assembled/synthetic forms may
// use arg pairs instead.
function iincOperands(instruction) {
  if (instruction.varnum !== undefined) {
    return { slot: Number(instruction.varnum), delta: Number(instruction.incr) };
  }
  const arg = Array.isArray(instruction.arg) ? instruction.arg : [instruction.arg, 1];
  return { slot: Number(arg[0]), delta: Number(arg[1]) };
}

// Fast O(1) local load/store classifier.
function localOperation(instruction) {
  const op = instruction && instruction.op;
  if (!op) return null;
  const short = LOCAL_SHORT[op];
  if (short !== undefined) return short;
  const indexed = LOCAL_INDEXED[op];
  if (indexed !== undefined) {
    const arg = instruction.arg;
    const index = typeof arg === 'number' ? arg : Number.parseInt(arg, 10);
    if (Number.isInteger(index) && index >= 0) {
      return { base: indexed.base, index, kind: indexed.kind, isLoad: indexed.isLoad };
    }
    return null;
  }
  return null;
}

class Rejection {
  constructor(reason) { this.reason = reason; }
}

class IrValue {
  constructor(id, op, kind, args = [], imm = null) {
    this.id = id;
    this.op = op;            // bytecode op, or 'param'|'phi'|'undef'|'caught_exception'|'handler_local'|'iinc'
    this.kind = kind;        // I/J/F/D/A/V, CONFLICT, or null (opaque, not yet imposed)
    this.args = args;        // IrValue refs (phi args aligned to block.predIds)
    this.imm = imm;          // op-specific immediate (instruction arg, slot, …)
    this.block = null;
    this.itemIdx = null;
    this.pc = null;
    this.effects = null;     // { mayThrow } for effectful body nodes
    this.origin = null;      // phis: { slot } | { stackDepth }
    this.uses = [];
  }
}

class IrBlock {
  constructor(id) {
    this.id = id;
    this.phis = [];
    this.body = [];          // pinned order: every value/effect node created in this block
    this.entryStack = [];    // IrValues on the operand stack at entry
    this.exitStack = null;   // IrValues at exit (same for every successor edge)
    this.slotDefsOut = null; // Map slot -> IrValue reaching the block end (frame materialization)
    this.term = null;        // structurer term + { insnOp, args: [IrValue] }
    this.predIds = [];       // dedup'd reachable predecessors, ascending id (phi arg order)
    this.isHandlerEntry = false;
    this.handlers = [];      // exception entries protecting instructions in this block
  }
}

function buildSsa(input, options = {}) {
  try {
    return buildSsaOrThrow(input, options);
  } catch (error) {
    if (error instanceof Rejection) return { rejected: error.reason };
    throw error;
  }
}

function reject(reason) { throw new Rejection(reason); }

function buildSsaOrThrow(input, options) {
  const items = Array.isArray(input && input.codeItems) ? input.codeItems : [];
  const exceptionTable = (input && input.exceptionTable) || [];
  const method = input && input.method;

  let handlerEntries = options.handlerEntries;
  if (!handlerEntries) {
    if (exceptionTable.length) {
      const labelToItem = new Map();
      const pcToItem = new Map();
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        if (!item) continue;
        if (item.labelDef) labelToItem.set(trim(item.labelDef), index);
        if (typeof item.pc === 'number') pcToItem.set(item.pc, index);
      }
      handlerEntries = resolveHandlers(exceptionTable, labelToItem, pcToItem);
    } else {
      handlerEntries = [];
    }
  }

  // Normalize and unwrap wide instructions once for all SSA phases.
  const normInsts = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const raw = items[i] && items[i].instruction;
    if (!raw) { normInsts[i] = null; continue; }
    const norm = typeof raw === 'string' ? { op: raw } : (typeof raw === 'object' && raw.op ? raw : null);
    normInsts[i] = norm && norm.op === 'wide' ? unwrapWide(norm) : norm;
  }

  const cfg = options.cfg || buildCfgFromCode(
    items,
    handlerEntries.length ? handlerEntries.map((h) => h.handlerLabel).filter(Boolean) : [],
    handlerEntries.length ? handlerEntries.flatMap((h) => [h.handlerPc, h.startPc, h.endPc]).filter((pc) => pc != null) : [],
  );
  if (!cfg) reject('empty or malformed code');

  const blockOfItem = new Map();
  if (handlerEntries.length) {
    cfg.blocks.forEach((block, id) => {
      for (const itemIdx of block.insns) blockOfItem.set(itemIdx, id);
    });
  }

  const handlerBlocks = new Map(); // blockId -> [handler entries]
  for (const handler of handlerEntries) {
    const blockId = blockOfItem.get(handler.handlerItemIdx);
    if (blockId === undefined) reject('exception handler outside instruction stream');
    if (cfg.blocks[blockId].insns[0] !== handler.handlerItemIdx) {
      reject('exception handler entry is not a block leader');
    }
    if (!handlerBlocks.has(blockId)) handlerBlocks.set(blockId, []);
    handlerBlocks.get(blockId).push(handler);
  }

  const roots = [cfg.entry, ...handlerBlocks.keys()];
  const reachable = findReachable(cfg, roots);
  const preds = computePreds(cfg, reachable);
  for (const blockId of handlerBlocks.keys()) {
    if ((preds[blockId] || []).length > 0) reject('exception handler is also a normal branch target');
  }

  const rpo = reversePostorder(cfg, roots, reachable);

  // Phase A: entry-stack kind shapes. Kinds either agree at joins or the
  // bytecode is invalid — no lattice iteration needed, one pass + checks.
  const entryShapes = computeEntryShapes(cfg, normInsts, rpo, preds, handlerBlocks);

  const { paramValues, paramSlots, localsSize } = layoutParams(method, normInsts);

  const fn = {
    method: method || null,
    cfg,
    entry: cfg.entry,
    blocks: [],
    values: [...paramValues],
    params: paramValues,
    localsSize,
    reachable,
    depthBefore: new Map(), // itemIdx -> operand slots before the instruction (op02 differential)
    stackKindsBefore: new Map(), // itemIdx -> JVM verification kinds, bottom-to-top
    facts: options.facts || null,
    handlerEntries,
  };
  let nextId = paramValues.length;
  const makeValue = (op, kind, args = [], imm = null) => {
    const value = new IrValue(nextId++, op, kind, args, imm);
    fn.values.push(value);
    return value;
  };

  const blocks = cfg.blocks.map((_, id) => new IrBlock(id));
  fn.blocks = blocks;
  for (const [blockId, list] of handlerBlocks) {
    blocks[blockId].isHandlerEntry = true;
    blocks[blockId].handlers = list;
  }
  for (let id = 0; id < cfg.n; id += 1) blocks[id].predIds = (preds[id] || []).slice();

  const isJoin = (blockId) => blocks[blockId].predIds.length >= 2
    || (blockId === cfg.entry && blocks[blockId].predIds.length >= 1);

  // Pre-create entry values for every reachable block.
  const entryLocals = new Array(cfg.n); // blockId -> Array(localsSize)
  for (let ri = 0; ri < rpo.length; ri++) {
    const blockId = rpo[ri];
    const block = blocks[blockId];
    if (block.isHandlerEntry) {
      const caught = makeValue('caught_exception', 'A');
      caught.block = blockId;
      block.entryStack = [caught];
      block.body.push(caught);
      const locals = new Array(localsSize);
      for (let slot = 0; slot < localsSize; slot += 1) {
        const opaque = makeValue('handler_local', null, [], { slot });
        opaque.block = blockId;
        locals[slot] = opaque;
      }
      entryLocals[blockId] = locals;
    } else if (blockId === cfg.entry && block.predIds.length === 0) {
      block.entryStack = [];
      const locals = new Array(localsSize);
      for (let i = 0; i < paramValues.length; i++) locals[paramSlots[i]] = paramValues[i];
      entryLocals[blockId] = locals;
    } else if (isJoin(blockId)) {
      const shape = entryShapes.get(blockId) || [];
      block.entryStack = shape.map((kind, depth) => {
        const phi = makeValue('phi', kind);
        phi.block = blockId;
        phi.origin = { stackDepth: depth };
        block.phis.push(phi);
        return phi;
      });
      const locals = new Array(localsSize);
      for (let slot = 0; slot < localsSize; slot += 1) {
        const phi = makeValue('phi', null, [], { slot });
        phi.block = blockId;
        phi.origin = { slot };
        block.phis.push(phi);
        locals[slot] = phi;
      }
      if (blockId === cfg.entry) {
        // Loop back to the method entry: parameters join with the back edge.
        const seed = new Array(localsSize);
        for (let i = 0; i < paramValues.length; i++) seed[paramSlots[i]] = paramValues[i];
        block.entryParamSeed = seed;
      }
      entryLocals[blockId] = locals;
    }
    // Single-pred blocks inherit at simulation time.
  }

  // Phase B: simulate each block over IrValues.
  const trackDepthBefore = options.trackDepthBefore !== false;
  const trackStackKinds = options.trackStackKinds !== false;
  const captureSlotState = options.captureSlotState !== false;
  const trackSlotDefs = options.trackSlotDefs !== false;
  const localsOutByBlock = new Array(cfg.n);
  for (let ri = 0; ri < rpo.length; ri++) {
    const blockId = rpo[ri];
    const block = blocks[blockId];
    let stack;
    let locals;
    const preset = entryLocals[blockId];
    if (preset !== undefined) {
      stack = block.entryStack.slice();
      locals = preset.slice();
    } else {
      const predId = block.predIds[0];
      const pred = blocks[predId];
      if (pred.exitStack === null) reject('predecessor not simulated before successor');
      stack = pred.exitStack.slice();
      locals = localsOutByBlock[predId].slice();
      block.entryStack = stack.slice();
    }
    if (trackSlotDefs) block.slotDefsIn = arrayToSlotMap(locals);

    simulateBlock({
      fn, cfg, items, normInsts, block, stack, locals, makeValue, imposeKind,
      captureOperandStack: options.captureOperandStack,
      slotDefsAt: options.slotDefsAt,
      trackDepthBefore,
      trackStackKinds,
      captureSlotState,
      trackSlotDefs,
    });
    localsOutByBlock[blockId] = locals;
  }

  fillPhiArgs(blocks, rpo, isJoin, makeValue, localsOutByBlock);
  pruneTrivialPhis(fn);
  recordUses(fn);

  // All SSA consumers share the same lazy proof object. It belongs to the
  // temporary graph, not execution metadata or a process-wide compiler cache.
  let referenceFacts;
  Object.defineProperty(fn, 'referenceFacts', { get() {
    return referenceFacts ||= analyzeReferenceFacts(fn, { className: input.className });
  } });

  return fn;
}

function imposeKind(value, kind, what) {
  // An instruction that loads or stores this value fixes its kind for good.
  // Only merge-derived phi kinds (see fillPhiArgs) stay provisional.
  value.kindObserved = true;
  if (value.kind === null) { value.kind = kind; return; }
  if (value.kind === kind) return;
  if (value.kind === CONFLICT) reject(`${what} reads a kind-conflicted slot`);
  reject(`${what} expects ${kind} but value ${value.id} is ${value.kind}`);
}

function arrayToSlotMap(locals) {
  const map = new Map();
  for (let i = 0; i < locals.length; i++) {
    const v = locals[i];
    if (v !== undefined) map.set(i, v);
  }
  return map;
}

function simulateBlock(context) {
  const { fn, cfg, items, normInsts, block, stack, locals, makeValue, captureOperandStack,
    trackDepthBefore, trackStackKinds, captureSlotState, trackSlotDefs, slotDefsAt } = context;
  const blockId = block.id;
  const cfgInsns = cfg.blocks[blockId].insns;
  const lastInsnIdx = cfgInsns[cfgInsns.length - 1];
  const cfgTermIsReturn = Boolean(cfg.term[blockId] && cfg.term[blockId].kind === 'return');

  const popValues = (slots, what) => {
    if (slots === 0) return [];
    const popped = [];
    let remaining = slots;
    while (remaining > 0) {
      const value = stack.pop();
      if (!value) reject(`stack underflow at ${what}`);
      const width = kindWidth(value.kind) || 1;
      if (width > remaining) reject(`wide value split at ${what}`);
      popped.push(value);
      remaining -= width;
    }
    if (popped.length > 1) popped.reverse(); // argument order, deepest first
    return popped;
  };

  for (let ii = 0; ii < cfgInsns.length; ii++) {
    const itemIdx = cfgInsns[ii];
    const item = items[itemIdx];
    const instruction = normInsts[itemIdx];
    const op = instruction && instruction.op;
    if (!op) continue;
    if (trackDepthBefore) {
      let depth = 0;
      for (let si = 0; si < stack.length; si++) depth += kindWidth(stack[si].kind) || 1;
      fn.depthBefore.set(itemIdx, depth);
    }
    // Exception-handler consumers need every local's reaching def at a
    // throwing instruction inside a protected range (its handler reads them).
    if (slotDefsAt && slotDefsAt(itemIdx, op)) {
      (fn.slotDefsBefore ||= new Map()).set(itemIdx, arrayToSlotMap(locals));
    }
    if (trackStackKinds) {
      fn.stackKindsBefore.set(itemIdx, stack.map((value) => value.kind));
    }

    const local = localOperation(instruction);
    if (local && local.isLoad) {
      const value = locals[local.index];
      if (!value || value.op === 'undef') reject(`load of undefined local ${local.index}`);
      imposeKind(value, local.kind, op);
      stack.push(value);
      continue;
    }
    if (local && !local.isLoad) {
      const [value] = popValues(kindWidth(local.kind), op);
      imposeKind(value, local.kind, op);
      locals[local.index] = value;
      if (kindWidth(local.kind) === 2) locals[local.index + 1] = undefined;
      continue;
    }
    if (op === 'iinc') {
      const { slot, delta } = iincOperands(instruction);
      if (!Number.isInteger(slot)) reject('unparseable iinc');
      const previous = locals[slot];
      if (!previous || previous.op === 'undef') reject('iinc of undefined local');
      imposeKind(previous, 'I', op);
      const value = makeValue('iinc', 'I', [previous], { slot, delta });
      annotate(value, blockId, itemIdx, item);
      block.body.push(value);
      locals[slot] = value;
      continue;
    }

    const effect = kindedStackEffect(op, instruction);
    if (!effect) reject(`unsupported opcode ${op}`);

    if (effect.special) {
      applySpecial(stack, effect.special, op);
      continue;
    }

    const terminal = effect.terminator || (itemIdx === lastInsnIdx && cfgTermIsReturn);
    const args = popValues(effect.popSlots || 0, op);

    if (terminal || isBranch(op)) {
      block.term = { ...cfg.term[blockId], insnOp: op, args };
      annotateTermThrow(block, op);
      if (block.term.mayThrow) {
        block.term.itemIdx = itemIdx;
        if (captureSlotState) block.term.slotState = arrayToSlotMap(locals);
      }
      continue;
    }

    const kinds = effect.pushKinds;
    if (kinds.length === 0) {
      if (effect.essential || effect.mayThrow) {
        const node = makeValue(op, 'V', args, instruction.arg ?? null);
        annotate(node, blockId, itemIdx, item);
        node.effects = { mayThrow: effect.mayThrow };
        // Locals reaching a throwing op: an exception handler observes the
        // frame's locals as of the throw, so backends that catch in compiled
        // code need this exact state to spill (operand stack is discarded).
        if (effect.mayThrow && captureSlotState) {
          node.slotState = arrayToSlotMap(locals);
          // Retrying an operation also needs the operand prefix, which an
          // exception alone discards. Consumers request extra retry sites
          // selectively; ordinary SSA users do not retain these snapshots.
          if (op.startsWith('invoke') || op === 'monitorenter' || op === 'monitorexit' ||
              captureOperandStack?.(op, itemIdx)) {
            node.stackUnder = stack.slice();
          }
        }
        block.body.push(node);
      }
      continue;
    }
    if (kinds.length !== 1) reject(`multi-push opcode ${op}`);
    const value = makeValue(op, kinds[0], args, instruction.arg ?? null);
    annotate(value, blockId, itemIdx, item);
    if (effect.essential || effect.mayThrow) {
      value.effects = { mayThrow: effect.mayThrow };
      if (effect.mayThrow && captureSlotState) {
        value.slotState = arrayToSlotMap(locals);
        if (op.startsWith('invoke') || captureOperandStack?.(op, itemIdx)) value.stackUnder = stack.slice();
      }
      block.body.push(value);
    } else {
      block.body.push(value); // pinned order keeps provenance simple in v1
    }
    stack.push(value);
  }

  if (!block.term) block.term = { ...cfg.term[blockId], insnOp: null, args: [] };
  block.exitStack = stack;
  if (trackSlotDefs) block.slotDefsOut = arrayToSlotMap(locals);
}

function annotate(value, blockId, itemIdx, item) {
  value.block = blockId;
  value.itemIdx = itemIdx;
  value.pc = item && typeof item.pc === 'number' ? item.pc : null;
}

function annotateTermThrow(block, op) {
  if (op === 'athrow') block.term.mayThrow = true;
}

const BRANCH_OPS_SET = new Set([
  'ifeq', 'ifne', 'iflt', 'ifge', 'ifgt', 'ifle', 'ifnull', 'ifnonnull',
  'if_icmpeq', 'if_icmpne', 'if_icmplt', 'if_icmpge', 'if_icmpgt', 'if_icmple',
  'if_acmpeq', 'if_acmpne', 'goto', 'goto_w', 'tableswitch', 'lookupswitch',
]);

function isBranch(op) {
  return BRANCH_OPS_SET.has(op);
}

function cfgTermOp(cfg, block, itemIdx) {
  const insns = cfg.blocks[block.id].insns;
  return itemIdx === insns[insns.length - 1]
    && cfg.term[block.id] && cfg.term[block.id].kind === 'return';
}

function applySpecial(stack, special, op) {
  const len = stack.length;
  // Copies alias the same IrValue — dup is not a computation in SSA.
  if (special === 'dup') {
    if (len < 1) reject(`stack underflow at ${op}`);
    stack.push(stack[len - 1]);
    return;
  }
  const take = (count) => {
    if (stack.length < count) reject(`stack underflow at ${op}`);
    return stack.splice(stack.length - count, count);
  };
  if (special === 'dup_x1') {
    const [v2, v1] = take(2); stack.push(v1, v2, v1);
  } else if (special === 'dup_x2') {
    const [v3, v2, v1] = take(3); stack.push(v1, v3, v2, v1);
  } else if (special === 'dup2') {
    const top = take(1)[0];
    if (kindWidth(top.kind) === 2) { stack.push(top, top); }
    else { const [v2] = take(1); stack.push(v2, top, v2, top); }
  } else if (special === 'dup2_x1') {
    const top = take(1)[0];
    if (kindWidth(top.kind) === 2) { const [v2] = take(1); stack.push(top, v2, top); }
    else { const [v3, v2] = take(2); stack.push(v2, top, v3, v2, top); }
  } else if (special === 'dup2_x2') {
    const top = take(1)[0];
    if (kindWidth(top.kind) === 2) {
      const below = take(1)[0];
      if (kindWidth(below.kind) === 2) { stack.push(top, below, top); }
      else { const [v3] = take(1); stack.push(top, v3, below, top); }
    } else {
      const [v2] = take(1);
      const v3 = take(1)[0];
      if (kindWidth(v3.kind) === 2) { stack.push(v2, top, v3, v2, top); }
      else { const [v4] = take(1); stack.push(v2, top, v4, v3, v2, top); }
    }
  } else if (special === 'swap') {
    const [v2, v1] = take(2); stack.push(v1, v2);
  } else {
    reject(`unsupported stack special ${special}`);
  }
}

function fillPhiArgs(blocks, rpo, isJoin, makeValue, localsOutByBlock) {
  const undefValue = () => makeValue('undef', null);
  for (let ri = 0; ri < rpo.length; ri++) {
    const blockId = rpo[ri];
    const block = blocks[blockId];
    if (!isJoin(blockId) || block.isHandlerEntry) continue;
    const predIds = block.predIds;
    const numPreds = predIds.length;
    const seed = block.entryParamSeed || null;
    const phis = block.phis;
    for (let pi = 0; pi < phis.length; pi++) {
      const phi = phis[pi];
      if (phi.origin.stackDepth !== undefined) {
        const depth = phi.origin.stackDepth;
        const args = new Array(seed ? numPreds + 1 : numPreds);
        let offset = 0;
        if (seed) {
          const s = block.entryStackSeed ? block.entryStackSeed[depth] : null;
          if (!s) reject('entry loop with non-empty stack');
          args[offset++] = s;
        }
        for (let j = 0; j < numPreds; j++) {
          const pred = blocks[predIds[j]];
          const value = pred.exitStack && pred.exitStack[depth];
          if (!value) reject('phi predecessor missing stack value');
          args[offset++] = value;
        }
        phi.args = args;
      } else {
        const slot = phi.origin.slot;
        const args = new Array(seed ? numPreds + 1 : numPreds);
        let offset = 0;
        let merged = null;
        if (seed) {
          const v = seed[slot] || undefValue();
          args[offset++] = v;
          merged = mergeKind(merged, v.kind);
        }
        for (let j = 0; j < numPreds; j++) {
          const v = localsOutByBlock[predIds[j]][slot] || undefValue();
          args[offset++] = v;
          merged = mergeKind(merged, v.kind);
        }
        phi.args = args;
        if (phi.kind === null) {
          phi.kind = merged;
          if (merged !== null) phi.kindMerged = true;
        } else if (merged !== null && merged !== phi.kind) {
          reject(`local phi kind mismatch: loaded as ${phi.kind}, joins to ${merged}`);
        }
      }
    }
    if (seed) block.predIds = ['entry', ...predIds];
  }

  // The pass above visits blocks once in RPO, so a phi whose arguments only
  // become kinded later keeps kind null. A loop-header phi for a slot first
  // assigned INSIDE the loop is exactly that shape: at the header its args are
  // (undef from before the loop, the body's phi, still unkinded), which merges
  // to null and is never revisited.
  //
  // That is not cosmetic. Consumers treat a null-kinded phi as a dead slot:
  // StructuredWasmCompiler's fuel-exit spill skips it, so the value the wasm
  // module computed is never written back to frame.locals and the interpreter
  // resumes on the stale entry value. In the regression that dropped slot
  // 27 (a byte[6]) and slots 30-34, and the guest died with an index past the
  // end of the array those slots held.
  //
  // Iterate to a fixpoint so every phi carrying a defined value gets its kind.
  //
  // A kind taken from a merge is provisional: it was computed while some of
  // the arguments were still unkinded, so an argument that is kinded later
  // can turn the join into a CONFLICT. Verified bytecode can never read such
  // a join (the verifier merges the slot to unusable), so a merge-kinded phi
  // that becomes conflicted is a dead slot join and is re-labelled CONFLICT
  // like every other type-conflicted join. A kind fixed by a load or store
  // (kindObserved) is not provisional: an argument that disagrees with it is
  // a contradiction of the verifier and rejects the method. Without the
  // revisit, a dead join in a method whose slot is reused as int in one loop
  // and float in another kept its first-seen float kind while carrying an
  // int-kinded argument, and the emitter rejected the whole method for a
  // phi copy that would never have executed.
  let kindsChanged = true;
  while (kindsChanged) {
    kindsChanged = false;
    for (const blockId of rpo) {
      for (const phi of blocks[blockId].phis) {
        if (!phi.args || !phi.args.length) continue;
        if (phi.kind !== null && !phi.kindMerged) continue;
        const merged = phi.args.reduce(
          (kind, arg) => mergeKind(kind, arg ? arg.kind : null), null);
        if (merged === null || merged === phi.kind) continue;
        if (phi.kind !== null && phi.kindObserved) {
          reject(`local phi kind mismatch: loaded as ${phi.kind}, joins to ${merged}`);
        }
        phi.kind = merged;
        phi.kindMerged = true;
        kindsChanged = true;
      }
    }
  }
}

function pruneTrivialPhis(fn) {
  let changed = true;
  const replacements = new Map();
  const resolve = (value) => {
    let current = value;
    let next = replacements.get(current);
    if (next === undefined) return current;
    while (next !== undefined) {
      current = next;
      next = replacements.get(current);
    }
    replacements.set(value, current);
    return current;
  };
  // Collect only blocks that have phis so repeated iterations skip empty blocks.
  const phiBlocks = [];
  for (let i = 0; i < fn.blocks.length; i++) {
    if (fn.blocks[i].phis.length) phiBlocks.push(fn.blocks[i]);
  }
  while (changed) {
    changed = false;
    for (let bi = 0; bi < phiBlocks.length; bi++) {
      const phis = phiBlocks[bi].phis;
      for (let pi = 0; pi < phis.length; pi++) {
        const phi = phis[pi];
        if (replacements.has(phi)) continue;
        const args = phi.args;
        let unique = null;
        let multi = false;
        for (let ai = 0; ai < args.length; ai++) {
          const arg = resolve(args[ai]);
          if (arg === phi) continue;
          if (unique === null) unique = arg;
          else if (unique !== arg) { multi = true; break; }
        }
        if (!multi && unique !== null) {
          replacements.set(phi, unique);
          changed = true;
        }
      }
    }
  }
  if (replacements.size === 0) return;
  const map = (value) => (value ? resolve(value) : value);
  for (let i = 0; i < fn.values.length; i++) {
    const value = fn.values[i];
    const args = value.args;
    for (let j = 0; j < args.length; j++) if (args[j]) args[j] = resolve(args[j]);
    if (value.slotState) {
      for (const [slot, v] of value.slotState) value.slotState.set(slot, map(v));
    }
    if (value.stackUnder) {
      const su = value.stackUnder;
      for (let j = 0; j < su.length; j++) if (su[j]) su[j] = resolve(su[j]);
    }
  }
  for (let i = 0; i < fn.blocks.length; i++) {
    const block = fn.blocks[i];
    if (block.phis.length) block.phis = block.phis.filter((phi) => !replacements.has(phi));
    if (block.entryStack.length) {
      for (let j = 0; j < block.entryStack.length; j++) block.entryStack[j] = map(block.entryStack[j]);
    }
    if (block.exitStack && block.exitStack.length) {
      for (let j = 0; j < block.exitStack.length; j++) block.exitStack[j] = map(block.exitStack[j]);
    }
    if (block.slotDefsOut) {
      for (const [slot, value] of block.slotDefsOut) block.slotDefsOut.set(slot, map(value));
    }
    if (block.slotDefsIn) {
      for (const [slot, value] of block.slotDefsIn) block.slotDefsIn.set(slot, map(value));
    }
    if (block.term && block.term.args && block.term.args.length) {
      const ta = block.term.args;
      for (let j = 0; j < ta.length; j++) ta[j] = map(ta[j]);
    }
    if (block.term && block.term.slotState) {
      for (const [slot, v] of block.term.slotState) block.term.slotState.set(slot, map(v));
    }
    if (block.body.length) block.body = block.body.filter((node) => !replacements.has(node));
  }
  // Frame states recorded before covered instructions name the surviving
  // value too, or a handler would read a removed phi.
  if (fn.slotDefsBefore) {
    for (const defs of fn.slotDefsBefore.values()) {
      for (const [slot, value] of defs) defs.set(slot, map(value));
    }
  }
  fn.values = fn.values.filter((value) => !replacements.has(value));
  for (let i = 0; i < fn.params.length; i++) fn.params[i] = map(fn.params[i]);
}

function recordUses(fn) {
  for (const value of fn.values) value.uses = [];
  for (const value of fn.values) {
    for (const arg of value.args) if (arg) arg.uses.push(value);
  }
  for (const block of fn.blocks) {
    if (block.term && block.term.args) {
      for (const arg of block.term.args) if (arg) arg.uses.push(block.term);
    }
  }
}

// ---- phase A: entry-stack kind shapes -------------------------------------

function computeEntryShapes(cfg, normInsts, rpo, preds, handlerBlocks) {
  const shapes = new Map();
  const exitShapes = new Map();
  shapes.set(cfg.entry, []);
  for (const blockId of handlerBlocks.keys()) shapes.set(blockId, ['A']);

  for (const blockId of rpo) {
    let shape = shapes.get(blockId);
    if (shape === undefined) {
      const predId = (preds[blockId] || [])[0];
      if (predId === undefined) reject('reachable block with no entry shape');
      shape = exitShapes.get(predId);
      if (shape === undefined) reject('predecessor shape missing');
      shapes.set(blockId, shape);
    }
    const exit = simulateShape(shape, cfg.blocks[blockId].insns, normInsts);
    exitShapes.set(blockId, exit);
    for (const succ of cfg.succ[blockId]) {
      const existing = shapes.get(succ);
      if (existing === undefined) { shapes.set(succ, exit); continue; }
      if (existing.length !== exit.length) reject('stack depth mismatch at join');
      for (let i = 0; i < exit.length; i += 1) {
        if (existing[i] !== exit[i]) reject('stack kind mismatch at join');
      }
    }
  }
  return shapes;
}

function simulateShape(entryShape, insns, normInsts) {
  const stack = entryShape.slice();
  for (let ii = 0; ii < insns.length; ii++) {
    const instruction = normInsts[insns[ii]];
    const op = instruction && instruction.op;
    if (!op) continue;

    const local = localOperation(instruction);
    if (local && local.isLoad) { stack.push(local.kind); continue; }
    if (local && !local.isLoad) {
      shapePop(stack, kindWidth(local.kind), op);
      continue;
    }
    if (op === 'iinc') continue;

    const effect = kindedStackEffect(op, instruction);
    if (!effect) reject(`unsupported opcode ${op}`);
    if (effect.special) { applySpecialShape(stack, effect.special, op); continue; }
    shapePop(stack, effect.popSlots || 0, op);
    for (let k = 0; k < effect.pushKinds.length; k++) stack.push(effect.pushKinds[k]);
  }
  return stack;
}

function shapePop(stack, slots, op) {
  let remaining = slots;
  while (remaining > 0) {
    const kind = stack.pop();
    if (kind === undefined) reject(`stack underflow at ${op}`);
    const width = kindWidth(kind) || 1;
    if (width > remaining) reject(`wide value split at ${op}`);
    remaining -= width;
  }
}

function applySpecialShape(stack, special, op) {
  // Shapes reuse the value-level shuffles; kinds are plain strings so the
  // aliasing the value path relies on is irrelevant here.
  const fake = stack.map((kind) => ({ kind }));
  applySpecial(fake, special, op);
  stack.length = 0;
  for (const entry of fake) stack.push(entry.kind);
}

// ---- helpers ---------------------------------------------------------------

function layoutParams(method, normInsts) {
  const descriptor = method && method.descriptor;
  const isStatic = Boolean(method && (method.flags || []).includes('static'));
  const kinds = descriptor ? paramKindsFromMethodDescriptor(descriptor) : [];
  if (kinds === null) reject('unparseable method descriptor');
  const allKinds = isStatic || !method ? kinds : ['A', ...kinds];

  const paramValues = [];
  const paramSlots = [];
  let slot = 0;
  let id = 0;
  for (const kind of allKinds) {
    const value = new IrValue(id, 'param', kind, [], { index: id, slot });
    id += 1;
    paramValues.push(value);
    paramSlots.push(slot);
    slot += kindWidth(kind);
  }

  let maxSlot = slot;
  for (let i = 0; i < normInsts.length; i++) {
    const instruction = normInsts[i];
    if (!instruction) continue;
    const local = localOperation(instruction);
    if (local) {
      const end = local.index + (kindWidth(local.kind) || 1);
      if (end > maxSlot) maxSlot = end;
    } else if (instruction.op === 'iinc') {
      const { slot: s } = iincOperands(instruction);
      if (Number.isInteger(s) && s + 1 > maxSlot) maxSlot = s + 1;
    }
  }
  return { paramValues, paramSlots, localsSize: maxSlot };
}

function resolveHandlers(exceptionTable, labelToItem, pcToItem) {
  const out = [];
  for (const entry of exceptionTable || []) {
    const point = (pcKeys, labelKeys) => {
      for (const key of pcKeys) {
        if (typeof entry[key] === 'number') {
          return { itemIdx: pcToItem.get(entry[key]), pc: entry[key], label: null };
        }
      }
      for (const key of labelKeys) {
        const label = trim(entry[key]);
        if (label) return { itemIdx: labelToItem.get(label), pc: null, label };
      }
      return null;
    };
    const handler = point(['handler_pc'], ['handlerLbl', 'handlerLabel', 'handler', 'usingLbl']);
    const start = point(['start_pc'], ['startLbl', 'startLabel', 'start']);
    const end = point(['end_pc'], ['endLbl', 'endLabel', 'end']);
    if (!handler || handler.itemIdx === undefined) reject('unresolvable exception handler');
    out.push({
      entry,
      handlerItemIdx: handler.itemIdx,
      handlerLabel: handler.label,
      handlerPc: handler.pc,
      startPc: start && start.pc,
      endPc: end && end.pc,
      startItemIdx: start && start.itemIdx,
      endItemIdx: end && end.itemIdx,
      catchType: entry.catchType || entry.catch_type || null,
    });
  }
  return out;
}

function findReachable(cfg, roots) {
  const reachable = new Set();
  const work = [...roots];
  while (work.length) {
    const blockId = work.pop();
    if (reachable.has(blockId)) continue;
    reachable.add(blockId);
    for (const succ of cfg.succ[blockId]) work.push(succ);
  }
  return reachable;
}

function computePreds(cfg, reachable) {
  const preds = cfg.succ.map(() => []);
  for (let blockId = 0; blockId < cfg.n; blockId += 1) {
    if (!reachable.has(blockId)) continue;
    for (const succ of cfg.succ[blockId]) {
      if (!preds[succ].includes(blockId)) preds[succ].push(blockId);
    }
  }
  for (const list of preds) list.sort((a, b) => a - b);
  return preds;
}

function reversePostorder(cfg, roots, reachable) {
  const visited = new Set();
  const order = [];
  const visit = (start) => {
    const stack = [[start, 0]];
    if (visited.has(start)) return;
    visited.add(start);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const [blockId] = frame;
      const succs = cfg.succ[blockId];
      if (frame[1] < succs.length) {
        const next = succs[frame[1]];
        frame[1] += 1;
        if (!visited.has(next) && reachable.has(next)) {
          visited.add(next);
          stack.push([next, 0]);
        }
      } else {
        order.push(blockId);
        stack.pop();
      }
    }
  };
  for (const root of roots) visit(root);
  return order.reverse();
}

function trim(label) {
  if (typeof label !== 'string') return null;
  const len = label.length;
  return len > 0 && label.charCodeAt(len - 1) === 58 ? label.slice(0, len - 1) : label;
}

// Handler ranges in item indices, for consumers that must know which
// instructions an exception entry protects before building the SSA.
function resolveHandlerRanges(codeItems, exceptionTable) {
  const labelToItem = new Map(), pcToItem = new Map();
  if (codeItems) {
    for (let index = 0; index < codeItems.length; index++) {
      const item = codeItems[index];
      if (!item) continue;
      if (item.labelDef) labelToItem.set(trim(item.labelDef), index);
      if (typeof item.pc === 'number') pcToItem.set(item.pc, index);
    }
  }
  return resolveHandlers(exceptionTable, labelToItem, pcToItem);
}

module.exports = { buildSsa, IrValue, IrBlock, resolveHandlerRanges };
