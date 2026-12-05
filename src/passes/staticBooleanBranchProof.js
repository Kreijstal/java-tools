'use strict';

const {isDeepStrictEqual} = require('node:util');
const {convertAstToCfg} = require('../cfg/ast-to-cfg');
const {parseIntConstant} = require('./constantFolder-cfg');
const {normalizeInstruction} = require('../utils/instructionUtils');
const {proveStaticBooleanReturn} = require('../utils/staticInvokeEvaluator');

const methodKey = ({owner, name, descriptor}) => `${owner}.${name}${descriptor}`;

function collectStaticBooleanBranchProofs(program, onlyCaller = null) {
  const methods = new Map();
  const owners = new Set();
  for (const cls of program.classes) {
    if (owners.has(cls.className)) throw new Error('Duplicate class in proof input: ' + cls.className);
    owners.add(cls.className);
    for (const item of cls.items) {
      if (item.type !== 'method') continue;
      const {name, descriptor} = item.method;
      const identity = {owner: cls.className, name, descriptor};
      methods.set(methodKey(identity), {identity, method: item.method});
    }
  }

  const proofs = [];
  const callers = onlyCaller ? [methods.get(methodKey(onlyCaller))].filter(Boolean) : methods.values();
  for (const {identity: caller, method} of callers) {
    const code = method.attributes.find(attr => attr.type === 'code')?.code;
    if (!code) continue;
    const instructions = code.codeItems.filter(item => item.instruction);
    const candidates = new Map();
    for (let index = 0; index + 2 < instructions.length; index++) {
      const call = instructions[index];
      const invoke = normalizeInstruction(call.instruction);
      if (invoke?.op !== 'invokestatic' || !Array.isArray(invoke.arg?.[2])) continue;
      const [, owner, [name, descriptor]] = invoke.arg;
      if (!/^\([ZBCSI]*\)Z$/.test(descriptor)) continue;
      const callee = methods.get(methodKey({owner, name, descriptor}));
      if (!callee?.method.flags?.includes('static')) continue;
      const branch = instructions[index + 1], fallthrough = instructions[index + 2];
      const test = normalizeInstruction(branch.instruction);
      if ((test?.op !== 'ifeq' && test?.op !== 'ifne') || typeof test.arg !== 'string') continue;
      const argCount = descriptor.length - 3;
      if (index < argCount) continue;
      const producers = instructions.slice(index - argCount, index);
      const args = producers.map(({instruction}) => {
        const literal = normalizeInstruction(instruction);
        return parseIntConstant(literal?.op, literal);
      });
      if (args.some(value => value === null)
        || ![...producers, call, branch, fallthrough].every(item => Number.isInteger(item.pc))) continue;
      candidates.set(call, {callee, branch, test, fallthrough, producers, args});
    }
    if (!candidates.size || instructions.some(({instruction}) =>
      ['jsr', 'jsr_w', 'ret', 'goto_w'].includes(normalizeInstruction(instruction)?.op))) continue;
    const cfg = convertAstToCfg(method);
    const blocksByItem = new Map();
    for (const block of cfg.blocks.values()) {
      for (const item of block.instructions) blocksByItem.set(item, block.id);
    }
    const labels = new Map(code.codeItems.filter(item => item.labelDef)
      .map(item => [item.labelDef.replace(/:$/, ''), item.pc]));
    for (const [call, {callee, branch, test, fallthrough, producers, args}] of candidates) {
      // Check the whole producer/call/test sequence for alternate entries,
      // including branches and exception handlers.
      const block = blocksByItem.get(call);
      if (block === undefined || [branch, ...producers].some(item => blocksByItem.get(item) !== block)) continue;
      const result = proveStaticBooleanReturn(callee.method, args);
      const takenPc = labels.get(test.arg.replace(/:$/, ''));
      if (!result || !Number.isInteger(takenPc)) continue;
      const jumps = test.op === 'ifeq' ? result.value === 0 : result.value !== 0;
      proofs.push({
        caller, invokePc: call.pc, branchPc: branch.pc,
        callee: callee.identity, argPcs: producers.map(item => item.pc), args,
        returnValue: result.value, trace: result.trace,
        opcode: test.op, takenPc, fallthroughPc: fallthrough.pc, targetPc: jumps ? takenPc : fallthrough.pc,
      });
    }
  }
  return proofs;
}

function verifyStaticBooleanBranchProof(program, proof) {
  return !!proof?.caller && collectStaticBooleanBranchProofs(program, proof.caller)
    .some(candidate => isDeepStrictEqual(candidate, proof));
}

module.exports = {collectStaticBooleanBranchProofs, verifyStaticBooleanBranchProof};
