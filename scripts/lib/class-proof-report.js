'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {isDeepStrictEqual} = require('node:util');
const {parseClassBytes} = require('../../src/utils/jasminAssembly');

function classFiles(directory) {
  return fs.readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return classFiles(file);
    return entry.isFile() && entry.name.endsWith('.class') ? [file] : [];
  });
}

function runClassProofReport(script, collect, [directory, operation, proofFile, ...extra]) {
  if (!directory || extra.length || (operation !== undefined && (operation !== '--verify' || !proofFile))) {
    throw new Error(`Usage: node ${script} <class-directory> [--verify <proof-file>]`);
  }
  const files = classFiles(directory).sort();
  if (!files.length) throw new Error('No class files found in ' + directory);
  const digest = createHash('sha256');
  const classes = files.flatMap(file => {
    const bytes = fs.readFileSync(file);
    digest.update(path.relative(directory, file).split(path.sep).join('/') + '\0');
    digest.update(createHash('sha256').update(bytes).digest());
    return parseClassBytes(bytes).astRoot.classes;
  });
  const proofs = collect({classes});
  const report = {classTreeSha256: digest.digest('hex'), classes: classes.length, proofs};
  if (operation === '--verify') {
    if (!isDeepStrictEqual(report, JSON.parse(fs.readFileSync(proofFile, 'utf8')))) {
      throw new Error('Proof file does not match replay on this class directory');
    }
    console.log(`Verified ${proofs.length} proofs`);
  } else console.log(JSON.stringify(report, null, 2));
}

module.exports = {runClassProofReport};
