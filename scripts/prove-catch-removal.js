#!/usr/bin/env node
'use strict';

const {runClassProofReport} = require('./lib/class-proof-report');
const {collectCatchRemovalProofs} = require('../src/passes/catchRemovalProof');

try {
  runClassProofReport('scripts/prove-catch-removal.js', collectCatchRemovalProofs, process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
