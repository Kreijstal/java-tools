'use strict';

const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {assembleJasminSource, parseClassFile} = require('../src/utils/jasminAssembly');
const {decompileAstRoot} = require('../src/decompiler/cfr');
const {collectCatchRemovalProofs} = require('../src/passes/catchRemovalProof');

const source = `.version 49 0
.class public super CatchProofFixture
.super java/lang/Object
.method public static read : ([I)I
  .code stack 2 locals 1
  Lstart: aload_0
    iconst_0
    iaload
  Lend: ireturn
  Ldead: pop
    iconst_3
    ireturn
  Llive: pop
    iconst_4
    ireturn
    .catch java/io/IOException from Lstart to Lend using Ldead
    .catch java/lang/RuntimeException from Lstart to Lend using Llive
    .catch java/lang/Error from Lstart to Lend using Llive
  .end code
.end method
.method public static shadowed : (Ljava/lang/Exception;)I
  .code stack 1 locals 1
  Lstart: aload_0
    athrow
  Llive: pop
    iconst_4
    ireturn
  Ldead: pop
    iconst_3
    ireturn
    .catch java/lang/Exception from Lstart to Llive using Llive
    .catch java/io/IOException from Lstart to Llive using Ldead
  .end code
.end method
.method public static shared : ([I)I
  .code stack 2 locals 1
  Lstart: aload_0
    iconst_0
    iaload
  Lend: ireturn
  Lboth: pop
    iconst_4
    ireturn
    .catch java/io/IOException from Lstart to Lend using Lboth
    .catch any from Lstart to Lend using Lboth
  .end code
.end method
.method public static normalEntry : ()I
  .code stack 1 locals 0
  Lstart: aconst_null
    goto Lboth
  Lboth: pop
    iconst_4
    ireturn
    .catch java/io/IOException from Lstart to Lboth using Lboth
  .end code
.end method
.method public static undeclared : (Ljava/io/IOException;)I
  .code stack 1 locals 1
  Lstart: aload_0
    invokestatic Method CatchProofFixture hidden (Ljava/io/IOException;)V
  Lend: iconst_1
    ireturn
  Llive: pop
    iconst_4
    ireturn
    .catch java/io/IOException from Lstart to Lend using Llive
  .end code
.end method
.method public static resolvesClass : (Ljava/lang/Object;)Ljava/lang/Object;
  .code stack 1 locals 1
  Lstart: aload_0
    checkcast java/lang/String
  Lend: areturn
  Llive: pop
    aconst_null
    areturn
    .catch java/io/IOException from Lstart to Lend using Llive
  .end code
.end method
.method public static splitCoverage : (Ljava/io/IOException;Ljava/io/IOException;)I
  .code stack 1 locals 2
  Lstart: aload_0
    invokestatic Method CatchProofFixture throwIfPresent (Ljava/io/IOException;)V
  Lsecond: aload_1
    invokestatic Method CatchProofFixture throwIfPresent (Ljava/io/IOException;)V
  Lend: iconst_1
    ireturn
  Llive: pop
    iconst_4
    ireturn
  Ldead: pop
    iconst_3
    ireturn
    .catch java/lang/Exception from Lstart to Lsecond using Llive
    .catch java/lang/Exception from Lsecond to Lend using Llive
    .catch java/io/IOException from Lstart to Lend using Ldead
  .end code
.end method
.method public static coveredThrow : (Ljava/io/IOException;[I)I
  .code stack 1 locals 3
  Lstart: aload_1
    arraylength
    istore_2
    aload_0
  Linvoke: invokestatic Method CatchProofFixture throwIfPresent (Ljava/io/IOException;)V
  Lend: iconst_1
    ireturn
  Llive: pop
    iconst_4
    ireturn
  Ldead: pop
    iconst_3
    ireturn
    .catch java/lang/Exception from Linvoke to Lend using Llive
    .catch java/io/IOException from Lstart to Lend using Ldead
  .end code
.end method
.method public static coverageGap : (Ljava/io/IOException;Ljava/io/IOException;)I
  .code stack 1 locals 2
  Lstart: aload_0
    invokestatic Method CatchProofFixture throwIfPresent (Ljava/io/IOException;)V
  Lsecond: aload_1
    invokestatic Method CatchProofFixture throwIfPresent (Ljava/io/IOException;)V
  Lend: iconst_1
    ireturn
  Llive: pop
    iconst_4
    ireturn
  Lgap: pop
    iconst_3
    ireturn
    .catch java/lang/Exception from Lstart to Lsecond using Llive
    .catch java/io/IOException from Lstart to Lend using Lgap
  .end code
.end method
.method public static nestedDead : ()I
  .code stack 1 locals 0
  Lstart: iconst_1
  Lend: ireturn
  Louter: athrow
  Linner: athrow
    .catch java/lang/RuntimeException from Lstart to Lend using Louter
    .catch java/lang/RuntimeException from Louter to Linner using Linner
  .end code
.end method
.method public static nestedLive : (Ljava/io/IOException;)I
  .code stack 1 locals 1
  Lstart: aload_0
    athrow
  Louter: athrow
  Linner: pop
    iconst_4
    ireturn
  Ldead: pop
    iconst_3
    ireturn
    .catch java/lang/Exception from Lstart to Louter using Louter
    .catch java/io/IOException from Lstart to Louter using Ldead
    .catch java/io/IOException from Louter to Linner using Linner
  .end code
.end method
.method static throwIfPresent : (Ljava/io/IOException;)V
  .exceptions java/io/IOException
  .code stack 1 locals 1
    aload_0
    ifnull Lend
    aload_0
    athrow
  Lend: return
  .end code
.end method
.method static hidden : (Ljava/io/IOException;)V
  .code stack 1 locals 1
    aload_0
    athrow
  .end code
.end method
.end class
`;

function compareNativeExecution(root, proofs, astRoot) {
  const removed = new Map(proofs.map(proof => [proof.name, new Set(proof.removableRows.map(row => row.index))]));
  let method, row;
  const candidate = source.split('\n').filter(line => {
    const header = /^\.method .* (\w+) :/.exec(line);
    if (header) { method = header[1]; row = 0; }
    if (!line.trimStart().startsWith('.catch ')) return true;
    const index = row++;
    return !removed.get(method)?.has(index);
  }).join('\n');
  const candidatePath = path.join(root, 'candidate');
  const driverPath = path.join(root, 'driver');
  const decompiledPath = path.join(root, 'decompiled');
  fs.mkdirSync(candidatePath);
  fs.mkdirSync(driverPath);
  fs.mkdirSync(decompiledPath);
  assembleJasminSource(candidate, path.join(candidatePath, 'CatchProofFixture.class'));
  const decompiled = path.join(decompiledPath, 'CatchProofFixture.java');
  const [cls] = astRoot.classes;
  // Compile the methods that exercised the removal. The remaining fixture
  // methods intentionally use JVM-only checked-exception patterns.
  const changedMethods = new Set(removed.keys());
  const items = cls.items.filter(item => item.type !== 'method'
    || (changedMethods.has(item.method.name) && item.method.name !== 'nestedLive')
    || item.method.name === 'throwIfPresent');
  fs.writeFileSync(decompiled, decompileAstRoot({classes: [{...cls, items}]}));
  execFileSync('javac', ['--release', '8', '-d', decompiledPath, decompiled]);
  const driver = path.join(driverPath, 'Driver.java');
  fs.writeFileSync(driver, `public class Driver {
    public static void main(String[] args) {
      System.out.println(CatchProofFixture.read(new int[] {7}));
      System.out.println(CatchProofFixture.read(null));
      System.out.println(CatchProofFixture.shadowed(new java.io.IOException()));
      System.out.println(CatchProofFixture.shared(null));
      System.out.println(CatchProofFixture.normalEntry());
      System.out.println(CatchProofFixture.nestedDead());
      java.io.IOException failure = new java.io.IOException();
      System.out.println(CatchProofFixture.splitCoverage(failure, null));
      System.out.println(CatchProofFixture.splitCoverage(null, failure));
      System.out.println(CatchProofFixture.splitCoverage(null, null));
      System.out.println(CatchProofFixture.coveredThrow(failure, new int[0]));
      try {
        CatchProofFixture.coveredThrow(failure, null);
      } catch (NullPointerException expected) {
        System.out.println("null array");
      }
      if (args.length == 0) return;
      System.out.println(CatchProofFixture.undeclared(new java.io.IOException()));
      System.out.println(CatchProofFixture.coverageGap(null, failure));
      System.out.println(CatchProofFixture.nestedLive(failure));
      System.out.println(CatchProofFixture.resolvesClass("kept"));
      try {
        CatchProofFixture.resolvesClass(new Object());
      } catch (ClassCastException expected) {
        System.out.println("cast failed");
      }
    }
  }`);
  execFileSync('javac', ['--release', '8', '-cp', root, '-d', driverPath, driver]);
  const run = (variant, ...args) => execFileSync('java', ['-Xverify:all', '-cp', variant + path.delimiter + driverPath,
    'Driver', ...args], {encoding: 'utf8'});
  for (const variant of [root, candidatePath]) {
    assert.equal(run(variant, 'full'), '7\n4\n4\n4\n4\n1\n4\n4\n1\n4\nnull array\n4\n3\n4\nkept\ncast failed\n');
  }
  assert.equal(run(decompiledPath), run(root));
}

test('proves disjoint and shadowed rows while preserving other handler entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-removal-proof-'));
  try {
    const file = path.join(root, 'CatchProofFixture.class');
    assembleJasminSource(source, file);
    const {astRoot} = parseClassFile(file);
    const before = JSON.stringify(astRoot);
    const proofs = collectCatchRemovalProofs(astRoot);
    assert.deepEqual(proofs.map(proof => proof.name),
      ['read', 'shadowed', 'shared', 'normalEntry', 'splitCoverage', 'coveredThrow', 'nestedDead', 'nestedLive']);
    const [read, shadowed, shared, normalEntry, splitCoverage, coveredThrow, nestedDead, nestedLive] = proofs;
    assert.deepEqual(read.removableRows.map(row => row.index), [0]);
    assert.equal(read.removableRows[0].reason, 'exception-types-disjoint');
    assert.deepEqual(read.unreachableHandlerPcs, [read.removableRows[0].handlerPc]);
    assert.deepEqual(shadowed.removableRows.map(row => [row.index, row.reason, row.earlierIndex]),
      [[1, 'shadowed', 0]]);
    assert.deepEqual(shadowed.unreachableHandlerPcs, [shadowed.removableRows[0].handlerPc]);
    assert.deepEqual(shared.unreachableHandlerPcs, []);
    assert.deepEqual(normalEntry.unreachableHandlerPcs, []);
    assert.deepEqual(splitCoverage.removableRows.map(row =>
      [row.index, row.reason, row.earlierIndices, row.uncoveredInstructionCount]),
      [[2, 'shadowed-or-disjoint', [0, 1], 0]]);
    assert.deepEqual(coveredThrow.removableRows.map(row =>
      [row.index, row.earlierIndices, row.uncoveredExceptionRoots, row.uncoveredInstructionCount]),
      [[1, [0], ['java/lang/Error', 'java/lang/RuntimeException'], 4]]);
    assert.deepEqual(nestedDead.removableRows.map(row => [row.index, row.reason]),
      [[0, 'exception-types-disjoint'], [1, 'unreachable-protected-range']]);
    assert.deepEqual(nestedDead.unreachableHandlerPcs, nestedDead.removableRows.map(row => row.handlerPc));
    assert.deepEqual(nestedLive.removableRows.map(row => row.index), [1]);
    assert.equal(JSON.stringify(astRoot), before);

    const cli = path.resolve(__dirname, '../scripts/prove-catch-removal.js');
    const proofFile = path.join(root, 'proofs.json');
    const report = execFileSync(process.execPath, [cli, root], {encoding: 'utf8'});
    assert.deepEqual(JSON.parse(report).proofs, proofs);
    fs.writeFileSync(proofFile, report);
    assert.match(execFileSync(process.execPath, [cli, root, '--verify', proofFile], {encoding: 'utf8'}),
      /Verified 8 proofs/);
    const altered = JSON.parse(report);
    altered.proofs[4].removableRows[0].earlierIndices = [0];
    fs.writeFileSync(proofFile, JSON.stringify(altered));
    const verify = spawnSync(process.execPath, [cli, root, '--verify', proofFile], {encoding: 'utf8'});
    assert.equal(verify.status, 1);
    assert.match(verify.stderr, /does not match replay/);
    const java = decompileAstRoot(astRoot);
    const methods = new Map([...java.matchAll(/static \S+ (\w+)\([^\n]*\) \{\n([\s\S]*?)\n    }/g)]
      .map(([, name, body]) => [name, body]));
    assert.doesNotMatch(methods.get('read'), /IOException|return 3;/);
    assert.match(methods.get('read'), /catch \([^)]*RuntimeException/);
    assert.doesNotMatch(methods.get('shadowed'), /IOException|return 3;/);
    assert.match(methods.get('shadowed'), /catch \(Exception|instanceof Exception/);
    assert.match(methods.get('shared'), /catch \((?:java\.lang\.)?Throwable/);
    assert.match(methods.get('normalEntry'), /return 4;/);
    assert.match(methods.get('undeclared'), /catch \((?:java\.io\.)?IOException/);
    assert.match(methods.get('resolvesClass'), /catch \((?:java\.io\.)?IOException/);
    assert.doesNotMatch(methods.get('splitCoverage'), /IOException decompiledCaught|return 3;/);
    assert.doesNotMatch(methods.get('coveredThrow'), /IOException decompiledCaught|return 3;/);
    assert.match(methods.get('coverageGap'), /return 3;/);
    assert.match(methods.get('nestedDead'), /return 1;/);
    assert.doesNotMatch(methods.get('nestedDead'), /catch|throw/);
    compareNativeExecution(root, proofs, astRoot);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
