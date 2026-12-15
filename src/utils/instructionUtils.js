const TERMINATOR_OPS = new Set([
  'return',
  'ireturn',
  'lreturn',
  'freturn',
  'dreturn',
  'areturn',
  'athrow',
]);

const LOAD_PREFIXES = ['iload', 'lload', 'fload', 'dload', 'aload'];
const STORE_PREFIXES = ['istore', 'lstore', 'fstore', 'dstore', 'astore'];
const CONST_PREFIXES = ['iconst', 'lconst', 'fconst', 'dconst'];
const CONST_SPECIAL = new Set([
  'aconst_null',
  'bipush',
  'sipush',
  'ldc',
  'ldc_w',
  'ldc2_w',
]);

const NUMERIC_PREFIXES = ['i', 'l', 'f', 'd'];
const BINARY_SUFFIXES = [
  'add',
  'sub',
  'mul',
  'div',
  'rem',
  'and',
  'or',
  'xor',
  'shl',
  'shr',
  'ushr',
];

const BRANCH_OPS = new Set([
  'ifeq',
  'ifne',
  'iflt',
  'ifge',
  'ifgt',
  'ifle',
  'ifnull',
  'ifnonnull',
  'if_icmpeq',
  'if_icmpne',
  'if_icmplt',
  'if_icmpge',
  'if_icmpgt',
  'if_icmple',
  'if_acmpeq',
  'if_acmpne',
]);

const CONTROL_FLOW_OPS = new Set(['goto', 'tableswitch', 'lookupswitch', 'jsr', 'ret']);

const ARRAY_LOAD_OPS = new Map([
  ['iaload', { popSlots: 2, pushSlots: 1 }],
  ['laload', { popSlots: 2, pushSlots: 2 }],
  ['faload', { popSlots: 2, pushSlots: 1 }],
  ['daload', { popSlots: 2, pushSlots: 2 }],
  ['aaload', { popSlots: 2, pushSlots: 1 }],
  ['baload', { popSlots: 2, pushSlots: 1 }],
  ['caload', { popSlots: 2, pushSlots: 1 }],
  ['saload', { popSlots: 2, pushSlots: 1 }],
]);

const ARRAY_STORE_OPS = new Map([
  ['iastore', { popSlots: 3, pushSlots: 0 }],
  ['lastore', { popSlots: 4, pushSlots: 0 }],
  ['fastore', { popSlots: 3, pushSlots: 0 }],
  ['dastore', { popSlots: 4, pushSlots: 0 }],
  ['aastore', { popSlots: 3, pushSlots: 0 }],
  ['bastore', { popSlots: 3, pushSlots: 0 }],
  ['castore', { popSlots: 3, pushSlots: 0 }],
  ['sastore', { popSlots: 3, pushSlots: 0 }],
]);

function parseTypeDescriptor(descriptor, startIndex = 0) {
  if (!descriptor || startIndex >= descriptor.length) {
    return null;
  }

  let cursor = startIndex;
  let isArray = false;

  while (descriptor[cursor] === '[') {
    isArray = true;
    cursor += 1;
  }

  if (cursor >= descriptor.length) {
    return null;
  }

  const kind = descriptor[cursor];
  cursor += 1;

  if (kind === 'L') {
    while (cursor < descriptor.length && descriptor[cursor] !== ';') {
      cursor += 1;
    }
    if (cursor >= descriptor.length) {
      return null;
    }
    cursor += 1;
  }

  let width;
  if (kind === 'V') {
    width = 0;
  } else if (kind === 'J' || kind === 'D') {
    width = 2;
  } else {
    width = 1;
  }

  if (isArray) {
    width = 1;
  }

  return { width, nextIndex: cursor };
}

function parseMethodDescriptor(descriptor) {
  if (!descriptor || descriptor[0] !== '(') {
    return null;
  }

  const argWidths = [];
  let cursor = 1;

  while (cursor < descriptor.length && descriptor[cursor] !== ')') {
    const type = parseTypeDescriptor(descriptor, cursor);
    if (!type) {
      return null;
    }
    argWidths.push(type.width);
    cursor = type.nextIndex;
  }

  if (cursor >= descriptor.length || descriptor[cursor] !== ')') {
    return null;
  }

  const returnType = parseTypeDescriptor(descriptor, cursor + 1);
  if (!returnType) {
    return null;
  }

  return { argWidths, returnWidth: returnType.width };
}

function parseFieldDescriptor(descriptor) {
  const result = parseTypeDescriptor(descriptor, 0);
  if (!result) {
    return null;
  }
  return { width: result.width };
}

function sum(argWidths) {
  return argWidths.reduce((total, width) => total + width, 0);
}

function normalizeInstruction(instruction) {
  if (!instruction) {
    return null;
  }
  if (typeof instruction === 'string') {
    return { op: instruction };
  }
  if (typeof instruction === 'object' && instruction.op) {
    return instruction;
  }
  return null;
}

function getTypeWidth(prefix) {
  return prefix === 'l' || prefix === 'd' ? 2 : 1;
}

function getConstWidth(op) {
  if (op === 'ldc2_w' || op.startsWith('lconst') || op.startsWith('dconst')) {
    return 2;
  }
  return 1;
}

const STATIC_STACK_EFFECTS = Object.create(null);
const METHOD_DESC_CACHE = new Map();
const FIELD_DESC_CACHE = new Map();
const LOCAL_SHORT_OPS = Object.create(null);

{
  for (const op of TERMINATOR_OPS) {
    const popSlots = op === 'return' ? 0 : (op === 'lreturn' || op === 'dreturn') ? 2 : 1;
    STATIC_STACK_EFFECTS[op] = Object.freeze({ popSlots, pushSlots: 0, terminator: true, essential: true });
  }
  STATIC_STACK_EFFECTS.pop = Object.freeze({ popSlots: 1, pushSlots: 0 });
  STATIC_STACK_EFFECTS.pop2 = Object.freeze({ popSlots: 2, pushSlots: 0 });
  STATIC_STACK_EFFECTS.dup = Object.freeze({ popSlots: 1, pushSlots: 2, special: 'dup' });
  STATIC_STACK_EFFECTS.dup_x1 = Object.freeze({ popSlots: 2, pushSlots: 3, special: 'dup_x1' });
  STATIC_STACK_EFFECTS.dup_x2 = Object.freeze({ popSlots: 3, pushSlots: 4, special: 'dup_x2' });
  STATIC_STACK_EFFECTS.dup2 = Object.freeze({ popSlots: 2, pushSlots: 4, special: 'dup2' });
  STATIC_STACK_EFFECTS.dup2_x1 = Object.freeze({ popSlots: 3, pushSlots: 5, special: 'dup2_x1' });
  STATIC_STACK_EFFECTS.dup2_x2 = Object.freeze({ popSlots: 4, pushSlots: 6, special: 'dup2_x2' });
  STATIC_STACK_EFFECTS.swap = Object.freeze({ popSlots: 2, pushSlots: 2, special: 'swap' });
  for (const [op, effect] of ARRAY_LOAD_OPS) STATIC_STACK_EFFECTS[op] = Object.freeze({ ...effect });
  for (const [op, effect] of ARRAY_STORE_OPS) STATIC_STACK_EFFECTS[op] = Object.freeze({ ...effect, essential: true });
  for (const op of CONST_SPECIAL) STATIC_STACK_EFFECTS[op] = Object.freeze({ popSlots: 0, pushSlots: getConstWidth(op) });
  for (const prefix of LOAD_PREFIXES) {
    const width = getTypeWidth(prefix[0]);
    const eff = Object.freeze({ popSlots: 0, pushSlots: width });
    STATIC_STACK_EFFECTS[prefix] = eff;
    for (let i = 0; i <= 3; i++) {
      STATIC_STACK_EFFECTS[`${prefix}_${i}`] = eff;
      LOCAL_SHORT_OPS[`${prefix}_${i}`] = Object.freeze({ base: prefix, index: i });
    }
  }
  for (const prefix of STORE_PREFIXES) {
    const width = getTypeWidth(prefix[0]);
    const eff = Object.freeze({ popSlots: width, pushSlots: 0, essential: true });
    STATIC_STACK_EFFECTS[prefix] = eff;
    for (let i = 0; i <= 3; i++) {
      STATIC_STACK_EFFECTS[`${prefix}_${i}`] = eff;
      LOCAL_SHORT_OPS[`${prefix}_${i}`] = Object.freeze({ base: prefix, index: i });
    }
  }
  for (const prefix of CONST_PREFIXES) {
    const eff = Object.freeze({ popSlots: 0, pushSlots: getConstWidth(prefix) });
    STATIC_STACK_EFFECTS[prefix] = eff;
    const suffixes = prefix === 'iconst' ? ['m1', '0', '1', '2', '3', '4', '5']
      : prefix === 'fconst' ? ['0', '1', '2'] : ['0', '1'];
    for (const s of suffixes) STATIC_STACK_EFFECTS[`${prefix}_${s}`] = eff;
  }
  STATIC_STACK_EFFECTS.iinc = Object.freeze({ popSlots: 0, pushSlots: 0, essential: true });
  for (const op of BRANCH_OPS) {
    const popSlots = op.includes('cmp') || op.includes('acmp') ? 2 : 1;
    STATIC_STACK_EFFECTS[op] = Object.freeze({ popSlots, pushSlots: 0, essential: true });
  }
  for (const op of CONTROL_FLOW_OPS) {
    const popSlots = op === 'tableswitch' || op === 'lookupswitch' ? 1 : 0;
    STATIC_STACK_EFFECTS[op] = Object.freeze({ popSlots, pushSlots: 0, essential: true });
  }
  STATIC_STACK_EFFECTS.goto_w = Object.freeze({ popSlots: 0, pushSlots: 0, essential: true });
  STATIC_STACK_EFFECTS.jsr_w = Object.freeze({ popSlots: 0, pushSlots: 0, essential: true });
  STATIC_STACK_EFFECTS.monitorenter = Object.freeze({ popSlots: 1, pushSlots: 0, essential: true });
  STATIC_STACK_EFFECTS.monitorexit = Object.freeze({ popSlots: 1, pushSlots: 0, essential: true });
  STATIC_STACK_EFFECTS.checkcast = Object.freeze({ popSlots: 1, pushSlots: 1 });
  STATIC_STACK_EFFECTS.instanceof = Object.freeze({ popSlots: 1, pushSlots: 1 });
  STATIC_STACK_EFFECTS.arraylength = Object.freeze({ popSlots: 1, pushSlots: 1 });
  STATIC_STACK_EFFECTS.new = Object.freeze({ popSlots: 0, pushSlots: 1, essential: true });
  STATIC_STACK_EFFECTS.newarray = Object.freeze({ popSlots: 1, pushSlots: 1, essential: true });
  STATIC_STACK_EFFECTS.anewarray = Object.freeze({ popSlots: 1, pushSlots: 1, essential: true });
  for (const op of ['ineg', 'lneg', 'fneg', 'dneg']) {
    const w = getTypeWidth(op[0]);
    STATIC_STACK_EFFECTS[op] = Object.freeze({ popSlots: w, pushSlots: w });
  }
  STATIC_STACK_EFFECTS.lcmp = Object.freeze({ popSlots: 4, pushSlots: 1 });
  STATIC_STACK_EFFECTS.fcmpl = Object.freeze({ popSlots: 2, pushSlots: 1 });
  STATIC_STACK_EFFECTS.fcmpg = Object.freeze({ popSlots: 2, pushSlots: 1 });
  STATIC_STACK_EFFECTS.dcmpl = Object.freeze({ popSlots: 4, pushSlots: 1 });
  STATIC_STACK_EFFECTS.dcmpg = Object.freeze({ popSlots: 4, pushSlots: 1 });
  for (const prefix of NUMERIC_PREFIXES) {
    const width = getTypeWidth(prefix);
    for (const suffix of BINARY_SUFFIXES) {
      const rightWidth = suffix === 'shl' || suffix === 'shr' || suffix === 'ushr' ? 1 : width;
      STATIC_STACK_EFFECTS[`${prefix}${suffix}`] = Object.freeze({ popSlots: width + rightWidth, pushSlots: width });
    }
  }
  for (const from of ['i', 'l', 'f', 'd']) {
    const fw = getTypeWidth(from);
    for (const to of ['i', 'l', 'f', 'd', 'b', 'c', 's']) {
      if (from !== to) STATIC_STACK_EFFECTS[`${from}2${to}`] = Object.freeze({ popSlots: fw, pushSlots: getTypeWidth(to) });
    }
  }
  STATIC_STACK_EFFECTS.nop = Object.freeze({ popSlots: 0, pushSlots: 0 });
}

function getMethodDescriptorLayout(descriptor) {
  let layout = METHOD_DESC_CACHE.get(descriptor);
  if (layout !== undefined) return layout;
  const parsed = parseMethodDescriptor(descriptor);
  layout = parsed ? { popSlots: sum(parsed.argWidths), returnWidth: parsed.returnWidth } : null;
  if (METHOD_DESC_CACHE.size < 16384) METHOD_DESC_CACHE.set(descriptor, layout);
  return layout;
}

function getFieldDescriptorWidth(descriptor) {
  let width = FIELD_DESC_CACHE.get(descriptor);
  if (width !== undefined) return width;
  const parsed = parseFieldDescriptor(descriptor);
  width = parsed ? parsed.width : null;
  if (FIELD_DESC_CACHE.size < 8192) FIELD_DESC_CACHE.set(descriptor, width);
  return width;
}

function getStackEffect(op, instruction = null) {
  if (!op) {
    return null;
  }

  const fast = STATIC_STACK_EFFECTS[op];
  if (fast !== undefined) {
    return fast;
  }

  if (
    op === 'invokestatic' ||
    op === 'invokevirtual' ||
    op === 'invokespecial' ||
    op === 'invokeinterface'
  ) {
    if (!instruction || !Array.isArray(instruction.arg)) return null;
    const nameDesc = instruction.arg[2];
    if (!nameDesc || !Array.isArray(nameDesc) || !nameDesc[1]) return null;
    const layout = getMethodDescriptorLayout(nameDesc[1]);
    if (!layout) return null;
    const receiverSlots = op === 'invokestatic' ? 0 : 1;
    return { popSlots: layout.popSlots + receiverSlots, pushSlots: layout.returnWidth, essential: true };
  }

  if (
    op === 'getstatic' ||
    op === 'putstatic' ||
    op === 'getfield' ||
    op === 'putfield'
  ) {
    if (!instruction || !Array.isArray(instruction.arg)) return null;
    const nameDesc = instruction.arg[2];
    if (!nameDesc || !Array.isArray(nameDesc) || !nameDesc[1]) return null;
    const width = getFieldDescriptorWidth(nameDesc[1]);
    if (width === null) return null;
    if (op === 'getstatic') return { popSlots: 0, pushSlots: width, essential: true };
    if (op === 'putstatic') return { popSlots: width, pushSlots: 0, essential: true };
    if (op === 'getfield') return { popSlots: 1, pushSlots: width, essential: true };
    return { popSlots: 1 + width, pushSlots: 0, essential: true };
  }

  if (op === 'multianewarray') {
    if (!instruction || !Array.isArray(instruction.arg)) return null;
    const dimensions = Number.parseInt(instruction.arg[1], 10);
    if (!Number.isInteger(dimensions) || dimensions < 0) return null;
    return { popSlots: dimensions, pushSlots: 1, essential: true };
  }

  if (op === 'invokedynamic') {
    if (!instruction || !instruction.arg || !instruction.arg.nameAndType) return null;
    const layout = getMethodDescriptorLayout(instruction.arg.nameAndType.descriptor);
    if (!layout) return null;
    return { popSlots: layout.popSlots, pushSlots: layout.returnWidth, essential: true };
  }

  for (const prefix of LOAD_PREFIXES) {
    if (op.startsWith(`${prefix}_`)) {
      return { popSlots: 0, pushSlots: getTypeWidth(prefix[0]) };
    }
  }
  for (const prefix of CONST_PREFIXES) {
    if (op.startsWith(`${prefix}_`)) {
      return { popSlots: 0, pushSlots: getConstWidth(op) };
    }
  }
  for (const prefix of STORE_PREFIXES) {
    if (op.startsWith(`${prefix}_`)) {
      return { popSlots: getTypeWidth(prefix[0]), pushSlots: 0, essential: true };
    }
  }
  return null;
}

function parseLocalOperation(normalized, original) {
  if (!normalized || !normalized.op) {
    return null;
  }
  const { op } = normalized;
  const short = LOCAL_SHORT_OPS[op];
  if (short !== undefined) return short;
  const underscore = op.indexOf('_');
  if (underscore >= 0) {
    const suffix = op.slice(underscore + 1);
    const index = Number.parseInt(suffix, 10);
    if (!Number.isInteger(index)) {
      return null;
    }
    return { base: op.slice(0, underscore), index };
  }
  if (original && typeof original === 'object' && original.arg !== undefined) {
    const index = Number.parseInt(original.arg, 10);
    if (Number.isInteger(index)) {
      return { base: op, index };
    }
  }
  return null;
}

module.exports = {
  getStackEffect,
  normalizeInstruction,
  parseLocalOperation,
};
