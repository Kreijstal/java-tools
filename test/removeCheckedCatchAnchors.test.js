'use strict';

const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {removeCheckedCatchAnchors} = require('../scripts/remove-checked-catch-anchors');

const source = `package example;
import java.io.IOException;
import java.io.FileNotFoundException;

public class TryExample {
    static void mayThrow() throws IOException {
        throw new FileNotFoundException();
    }

    public static int redundant() throws IOException {
        try {
            if (false) throw (FileNotFoundException) null;
            mayThrow();
            return 0;
        } catch (FileNotFoundException ex) {
            return 1;
        }
    }

    static int required() {
        try {
            if (false) throw (IOException) null;
            return 0;
        } catch (IOException ex) {
            return 1;
        }
    }

    /* try {
            if (false) throw (IOException) null;
       } */
}
`;

test('only removes catch anchors whose source still compiles to identical classes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checked-catch-anchors-'));
  try {
    const input = path.join(root, 'input sources');
    const file = path.join('example', 'TryExample.java');
    fs.mkdirSync(path.join(input, 'example'), {recursive: true});
    fs.writeFileSync(path.join(input, file), source);
    const cli = path.resolve(__dirname, '../scripts/remove-checked-catch-anchors.js');
    const output = path.join(root, 'clean sources');
    const report = JSON.parse(execFileSync(process.execPath, [cli, input, output], {encoding: 'utf8'}));
    assert.deepEqual(report.removed, [{file: 'example/TryExample.java', line: 12, type: 'FileNotFoundException'}]);
    assert.deepEqual(report.retained, [{file: 'example/TryExample.java', line: 22, type: 'IOException',
      reason: 'javac-rejected-removal'}]);
    assert.equal(report.compiledClasses, 1);
    assert.equal(fs.readFileSync(path.join(input, file), 'utf8'), source);
    const expected = source.replace('            if (false) throw (FileNotFoundException) null;\n', '');
    assert.equal(fs.readFileSync(path.join(output, file), 'utf8'), expected);

    const replay = path.join(root, 'replay');
    assert.deepEqual(removeCheckedCatchAnchors(input, replay), report);
    assert.equal(fs.readFileSync(path.join(replay, file), 'utf8'), expected);
    assert.throws(() => removeCheckedCatchAnchors(input, replay), /already exists/);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
