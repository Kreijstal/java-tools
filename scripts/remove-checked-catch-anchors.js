#!/usr/bin/env node
'use strict';

const {spawnSync, execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {tokenizeJava, translateUnicodeEscapes} = require('../src/java-frontend/lexer');

// Match the standalone statement CFR-JS emits at the start of a try body.
const ANCHOR = /^([ \t]*)if \(false\) throw \(([$\p{ID_Start}][$\p{ID_Continue}]*(?:\.[$\p{ID_Start}][$\p{ID_Continue}]*)*)\) null;[ \t]*(?:\r?\n|$)/gmu;

function anchorsIn(source) {
  const matches = [...source.matchAll(ANCHOR)];
  if (!matches.length) return [];
  const {tokens} = tokenizeJava(source);
  const tryStarts = new Set();
  for (const [index, token] of tokens.entries()) {
    if (token.text === 'if' && tokens[index - 1]?.text === '{' && tokens[index - 2]?.text === 'try') {
      tryStarts.add(token.range.startOffset);
    }
  }
  return matches.filter(match => tryStarts.has(translateUnicodeEscapes(
    source.slice(0, match.index + match[1].length)).length)).map(match => ({
    start: match.index,
    end: match.index + match[0].length,
    line: source.slice(0, match.index).split('\n').length,
    type: match[2],
  }));
}

function treeFiles(root, extension, dir = '') {
  return fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(entry => {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) return treeFiles(root, extension, relative);
    return entry.isFile() && entry.name.endsWith(extension) ? [relative] : [];
  });
}

function treeDigest(files) {
  const digest = createHash('sha256');
  for (const [file, bytes] of files) {
    digest.update(file.split(path.sep).join('/') + '\0');
    digest.update(createHash('sha256').update(bytes).digest());
  }
  return digest.digest('hex');
}

function removeCheckedCatchAnchors(sourceDir, destination, {release = '8', classpath = ''} = {}) {
  sourceDir = fs.realpathSync(sourceDir);
  destination = path.resolve(destination);
  const parent = fs.realpathSync(path.dirname(destination));
  destination = path.join(parent, path.basename(destination));
  const relative = path.relative(sourceDir, destination);
  if (!relative || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative))) {
    throw new Error('Output directory must be outside the input tree');
  }
  if (fs.existsSync(destination)) throw new Error('Output directory already exists: ' + destination);
  if (!/^\d+$/.test(release)) throw new Error('Expected a numeric --release');
  classpath = classpath ? classpath.split(path.delimiter).map(entry => path.resolve(entry)).join(path.delimiter) : '';
  const input = new Map(treeFiles(sourceDir, '.java').sort().map(file =>
    [file, fs.readFileSync(path.join(sourceDir, file))]));
  if (!input.size) throw new Error('No Java sources found in ' + sourceDir);
  const candidates = new Map();
  for (const [file, bytes] of input) {
    const source = bytes.toString('utf8');
    const edits = anchorsIn(source);
    if (edits.length) candidates.set(file, {source, edits});
  }

  const work = fs.mkdtempSync(path.join(parent, '.catch-anchors-'));
  try {
    const src = path.join(work, 'src');
    const classes = path.join(work, 'classes');
    const empty = path.join(work, 'empty-classpath');
    fs.mkdirSync(empty);
    for (const [file, bytes] of input) {
      const target = path.join(src, file);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, bytes);
    }
    const argsFile = path.join(work, 'sources.args');
    const quoted = file => '"./' + file.split(path.sep).join('/').replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
    fs.writeFileSync(argsFile, [...input.keys()].map(quoted).join('\n') + '\n');
    const compiler = execFileSync('javac', ['-version'], {encoding: 'utf8'}).trim();
    const args = ['--release', release, '-g:none', '-proc:none', '-implicit:none', '-encoding', 'UTF-8',
      '-sourcepath', '', '-classpath', classpath || empty, '-d', classes, '@' + argsFile];

    function compile() {
      fs.rmSync(classes, {recursive: true, force: true});
      fs.mkdirSync(classes);
      const result = spawnSync('javac', args, {cwd: src, encoding: 'utf8'});
      if (result.error) throw result.error;
      if (result.status !== 0 && result.status !== 1) {
        throw new Error('javac failed: ' + (result.stderr || result.signal || result.status));
      }
      if (result.status === 1) return {error: result.stderr};
      return {files: new Map(treeFiles(classes, '.class').sort().map(file =>
        [file, fs.readFileSync(path.join(classes, file))]))};
    }

    const baseline = compile();
    if (!baseline.files) throw new Error('Original sources did not compile:\n' + baseline.error);
    const accepted = new Set();
    const retained = new Map();
    function stage(edits) {
      for (const [file, {source, edits: sites}] of candidates) {
        let text = source;
        for (const site of sites.slice().reverse()) {
          if (edits.has(site)) text = text.slice(0, site.start) + text.slice(site.end);
        }
        fs.writeFileSync(path.join(src, file), text);
      }
    }

    function tryBatch(sites) {
      if (!sites.length) return;
      stage(new Set([...accepted, ...sites]));
      const trial = compile();
      if (trial.files?.size === baseline.files.size && [...baseline.files].every(([file, bytes]) =>
        trial.files.get(file)?.equals(bytes))) {
        for (const site of sites) accepted.add(site);
      } else if (sites.length === 1) {
        retained.set(sites[0], trial.files ? 'compiled-class-files-differ' : 'javac-rejected-removal');
      } else {
        const split = Math.floor(sites.length / 2);
        tryBatch(sites.slice(0, split));
        tryBatch(sites.slice(split));
      }
    }

    tryBatch([...candidates.values()].flatMap(({edits}) => edits));
    stage(accepted);
    const report = {compiler, release, compiledClasses: baseline.files.size,
      classTreeSha256: treeDigest(baseline.files), inputSourceTreeSha256: treeDigest(input),
      outputSourceTreeSha256: treeDigest(new Map([...input.keys()].map(file =>
        [file, fs.readFileSync(path.join(src, file))]))), removed: [], retained: []};
    for (const [file, {edits}] of candidates) {
      for (const site of edits) {
        const location = {file: file.split(path.sep).join('/'), line: site.line, type: site.type};
        if (accepted.has(site)) report.removed.push(location);
        else report.retained.push({...location, reason: retained.get(site)});
      }
    }
    fs.renameSync(src, destination);
    return report;
  } finally {
    fs.rmSync(work, {recursive: true, force: true});
  }
}

function main(argv) {
  const [sourceDir, output, ...flags] = argv;
  const options = {};
  if (!sourceDir || !output || flags.length % 2 !== 0) {
    throw new Error('Usage: node scripts/remove-checked-catch-anchors.js <sources> <new-output> [--release N] [--classpath PATH]');
  }
  for (let i = 0; i < flags.length; i += 2) {
    const [, name] = /^--(release|classpath)$/.exec(flags[i]) || [];
    if (!name || Object.hasOwn(options, name)) throw new Error('Unexpected option: ' + flags[i]);
    options[name] = flags[i + 1];
  }
  console.log(JSON.stringify(removeCheckedCatchAnchors(sourceDir, output, options), null, 2));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {removeCheckedCatchAnchors};
