#!/usr/bin/env node
'use strict';

const {runClassProofReport} = require('./lib/class-proof-report');
const {collectStaticBooleanBranchProofs} = require('../src/passes/staticBooleanBranchProof');

try {
  runClassProofReport('scripts/prove-static-boolean-branches.js', collectStaticBooleanBranchProofs, process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
