'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {parseClassFile, assembleJasminSource} = require('../src/utils/jasminAssembly');
const {collectStaticBooleanBranchProofs, verifyStaticBooleanBranchProof} = require('../src/passes/staticBooleanBranchProof');

test('proves only a supported callee path and replays its normal return witness', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boolean-return-proof-'));
  try {
    const java = path.join(root, 'Fixture.java');
    fs.writeFileSync(java, `final class Fixture {
      static int effects;
      static boolean gate(int input) {
        if (input != 37) effects++;
        return true;
      }
      static boolean no() { return false; }
      static boolean handleFailure(int input) {
        try { return input == 37; } catch (Throwable failure) { return false; }
      }
      static int known() { if (gate(37)) return 4; return 5; }
      static int knownFalse() { if (no()) return 4; return 5; }
      static int dynamic(int n) { if (gate(n)) return 4; return 5; }
      static int writes() { if (gate(39)) return 4; return 5; }
      static int handler() { if (handleFailure(37)) return 4; return 5; }
    }`);
    execFileSync('javac', ['--release', '8', '-d', root, java]);
    const {astRoot} = parseClassFile(path.join(root, 'Fixture.class'));
    const before = JSON.stringify(astRoot);
    const proofs = collectStaticBooleanBranchProofs(astRoot);
    assert.deepEqual(proofs.map(proof => proof.caller.name), ['known', 'knownFalse']);
    const [known, knownFalse] = proofs;
    assert.deepEqual(known.args, [37]);
    assert.deepEqual(known.trace, [0, 1, 3, 14, 15]);
    assert.equal(known.returnValue, 1);
    assert.equal(known.targetPc, known.fallthroughPc);
    assert.equal(knownFalse.returnValue, 0);
    assert.equal(knownFalse.targetPc, knownFalse.takenPc);
    for (const proof of proofs) assert(verifyStaticBooleanBranchProof(astRoot, proof));
    assert(!verifyStaticBooleanBranchProof(astRoot, {...known, targetPc: known.takenPc}));
    assert(!verifyStaticBooleanBranchProof(astRoot, {...known, args: [39]}));
    assert(!verifyStaticBooleanBranchProof(astRoot, {...known, trace: known.trace.slice(1)}));
    assert.equal(JSON.stringify(astRoot), before);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('refuses a branch reachable from a path that bypasses the static call', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'boolean-alternate-entry-'));
  try {
    const file = path.join(root, 'Fixture.class');
    assembleJasminSource(`.version 49 0
.class public super Fixture
.super java/lang/Object
.method static gate : ()Z
  .code stack 1 locals 0
    iconst_1
    ireturn
  .end code
.end method
.method public static caller : (Z)I
  .code stack 1 locals 1
    iload_0
    ifeq Lcall
    iconst_0
    goto Lbranch
  Lcall:
    invokestatic Method Fixture gate ()Z
  Lbranch:
    ifeq Lfalse
    iconst_1
    ireturn
  Lfalse:
    iconst_0
    ireturn
  .end code
.end method
.end class
`, file);
    assert.deepEqual(collectStaticBooleanBranchProofs(parseClassFile(file).astRoot), []);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});
