'use strict';

const assert = require('node:assert/strict');
const {execFileSync, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {assembleJasminSource, parseClassFile} = require('../src/utils/jasminAssembly');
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
.method static hidden : (Ljava/io/IOException;)V
  .code stack 1 locals 1
    aload_0
    athrow
  .end code
.end method
.end class
`;

function compareNativeExecution(root, proofs) {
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
  fs.mkdirSync(candidatePath);
  fs.mkdirSync(driverPath);
  assembleJasminSource(candidate, path.join(candidatePath, 'CatchProofFixture.class'));
  const driver = path.join(driverPath, 'Driver.java');
  fs.writeFileSync(driver, `public class Driver {
    public static void main(String[] args) {
      System.out.println(CatchProofFixture.read(new int[] {7}));
      System.out.println(CatchProofFixture.read(null));
      System.out.println(CatchProofFixture.shadowed(new java.io.IOException()));
      System.out.println(CatchProofFixture.shared(null));
      System.out.println(CatchProofFixture.normalEntry());
      System.out.println(CatchProofFixture.undeclared(new java.io.IOException()));
    }
  }`);
  execFileSync('javac', ['--release', '8', '-cp', root, '-d', driverPath, driver]);
  for (const variant of [root, candidatePath]) {
    assert.equal(execFileSync('java', ['-Xverify:all', '-cp', variant + path.delimiter + driverPath, 'Driver'],
      {encoding: 'utf8'}), '7\n4\n4\n4\n4\n4\n');
  }
}

test('proves disjoint and shadowed rows while preserving other handler entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-removal-proof-'));
  try {
    const file = path.join(root, 'CatchProofFixture.class');
    assembleJasminSource(source, file);
    const {astRoot} = parseClassFile(file);
    const before = JSON.stringify(astRoot);
    const proofs = collectCatchRemovalProofs(astRoot);
    assert.deepEqual(proofs.map(proof => proof.name), ['read', 'shadowed', 'shared', 'normalEntry']);
    const [read, shadowed, shared, normalEntry] = proofs;
    assert.deepEqual(read.removableRows.map(row => row.index), [0]);
    assert.equal(read.removableRows[0].reason, 'exception-types-disjoint');
    assert.deepEqual(read.unreachableHandlerPcs, [read.removableRows[0].handlerPc]);
    assert.deepEqual(shadowed.removableRows.map(row => [row.index, row.reason, row.earlierIndex]),
      [[1, 'shadowed', 0]]);
    assert.deepEqual(shadowed.unreachableHandlerPcs, [shadowed.removableRows[0].handlerPc]);
    assert.deepEqual(shared.unreachableHandlerPcs, []);
    assert.deepEqual(normalEntry.unreachableHandlerPcs, []);
    assert.equal(JSON.stringify(astRoot), before);

    const cli = path.resolve(__dirname, '../scripts/prove-catch-removal.js');
    const proofFile = path.join(root, 'proofs.json');
    const report = execFileSync(process.execPath, [cli, root], {encoding: 'utf8'});
    assert.deepEqual(JSON.parse(report).proofs, proofs);
    fs.writeFileSync(proofFile, report);
    assert.match(execFileSync(process.execPath, [cli, root, '--verify', proofFile], {encoding: 'utf8'}),
      /Verified 4 proofs/);
    const altered = JSON.parse(report);
    altered.proofs[1].removableRows[0].earlierIndex = 1;
    fs.writeFileSync(proofFile, JSON.stringify(altered));
    const verify = spawnSync(process.execPath, [cli, root, '--verify', proofFile], {encoding: 'utf8'});
    assert.equal(verify.status, 1);
    assert.match(verify.stderr, /does not match replay/);
    compareNativeExecution(root, proofs);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
