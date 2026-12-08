<p align="center">
  <img src="docs/images/jvm-js-logo.svg" alt="jvm.js" width="140">
</p>

# JVM Tools - Advanced Java Bytecode Analysis & Execution

[![CI](https://github.com/Kreijstal/java-tools/actions/workflows/ci.yml/badge.svg)](https://github.com/Kreijstal/java-tools/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![Node.js](https://img.shields.io/badge/node.js-20.x-green.svg)](https://nodejs.org/)
[![Java](https://img.shields.io/badge/java-11%20%7C%2017-orange.svg)](https://adoptopenjdk.net/)

A comprehensive toolkit for Java bytecode analysis, manipulation, and execution. This project provides advanced tools for working with Java `.class` files, including a custom JVM implementation, web-based debugging interface, and extensive bytecode analysis capabilities.

## 🌟 Key Features

### 🔍 Advanced Bytecode Analysis
- **Class File Parsing**: Complete Java class file format support using `jvm_parser`
- **AST Generation**: Convert bytecode to structured Abstract Syntax Trees
- **Method Analysis**: Deep inspection of methods, fields, and class hierarchies
- **Bytecode Manipulation**: Modify and reassemble Java bytecode

### 🚀 Custom JVM Implementation
- **Full Instruction Set**: Comprehensive Java bytecode instruction support
- **Runtime Execution**: Execute Java classes directly in Node.js
- **Multi-threading**: Java threading model implementation
- **Memory Management**: Stack, heap, and garbage collection

### 🐛 Web-Based Debugging
- **Visual Debugger**: Instruction-level execution control in the web interface
- **Real-Time Inspection**: Examine JVM state, stack, and local variables
- **Breakpoint Management**: Set and manage execution breakpoints
- **State Serialization**: Save and restore JVM execution state

### 🎨 Browser Integration
- **AWT Support**: Run Java GUI applications in browsers
- **Web Assembly**: Java bytecode execution in web environments
- **Cross-Platform**: Same code runs in Node.js and browsers

### 🛠️ Development Tools
- **Native Assembly/Disassembly**: JavaScript Jasmin parser, class-file writer, and class disassembler
- **Class Manipulation**: Load, modify, and generate class files
- **Native Methods**: JNI (Java Native Interface) support
- **Build System**: Webpack builds for the standalone site; source builds for browser consumers

Browser consumers can build `src/` directly using `config/browser-build.json` and
the committed npm lockfile. That configuration is also consumed by Webpack so
entry points and browser substitutions stay shared. Generate `src/jre/index.js`
from the JRE modules before a filesystem build; the browser cloner generates its
equivalent in memory. Runtime bundles are generated artifacts and belong in build
output or browser caches, not source control.

## 📋 Use Cases

### Development & Analysis
- **Java Learning**: Study JVM internals and bytecode execution
- **Reverse Engineering**: Analyze and understand Java applications
- **Code Analysis**: Build static analysis tools for Java bytecode
- **Security Research**: Examine compiled Java applications

### Web Deployment
- **Legacy Migration**: Run Java applications in modern browsers
- **Cross-Platform Apps**: Deploy Java applications without JVM installation
- **Educational Tools**: Teach Java programming with browser execution

### Tool Development
- **Custom JVMs**: Build specialized Java runtime environments
- **Bytecode Tools**: Create advanced Java development utilities
- **Testing Frameworks**: Develop Java testing and debugging tools

## 🚀 Quick Start

### Installation

```bash
npm install
```

### Documentation

- [Browser workbench](docs/workbench.md) — files, directories, `.class`/`.j`
  behavior, Java documents, Run, Debug, xterm, and JARs
- [Java compiler](docs/compiler.md) — command line, Node.js API, browser API,
  supported input, and limitations
- [Interactive Java shell](docs/jshell.md) — compile and run Java snippets in a
  persistent `jvm.js` session
- [Assembler and disassembler](docs/assembly.md)
- [Unified CLI, MCP, and LSP tooling](docs/tooling.md)
- [Debugger API](DEBUG_API.md)
- [Decompiler](docs/decompiler.md)
- [Language server protocol](docs/lsp.md)
- [Browser IDE](docs/ide.md) — the GoldenLayout IDE at `dist/index.html`
- [Working on this repository](docs/workflow.md) — build, test, and benchmark
  commands, what the suites do and do not cover, and the documentation index
- [Runtime options](docs/runtime-options.md) — every `JVM_*` option read from
  `src/`, its consumers, and the nine that cross module boundaries
- [Repository map](docs/repository-map.md) — areas, ownership, verified
  structural findings, and the migration backlog

Plans and experiment records, kept as written rather than updated to match
current behavior: [plan-linear-runtime.md](docs/plan-linear-runtime.md),
[region-compiler-emission-plan.md](docs/region-compiler-emission-plan.md),
[phase1-worker-audit.md](docs/phase1-worker-audit.md).

### Basic Usage

#### Compile and inspect a Java class

```bash
# Compile with the repository JavaScript compiler (no host javac fallback)
node scripts/compileJava.js sources/Hello.java --out build/classes

# Disassemble the emitted class
node scripts/jvm-cli.js disassemble build/classes/Hello.class --stdout
```

See [docs/compiler.md](docs/compiler.md) for multi-file compilation and the
Node.js/browser APIs.

#### Run the interactive Java shell

```bash
npm run jshell
```

The shell compiles snippets with the repository JavaScript compiler and runs
them in one persistent `jvm.js` instance. Variables, methods, types, imports,
and their static state remain available to later snippets. It does not invoke
the JDK `jshell` executable. See [docs/jshell.md](docs/jshell.md) for commands,
piped use, the Node.js API, and current language limitations.

#### Run the native JavaScript CFR-style decompiler

```bash
npm run cfr -- sources/VerySimple.class
npm run cfr -- --outputdir /tmp/decompiled sources/VerySimple.class
```

`npm run cfr` uses `src/decompiler/cfr.js`, so it does not require `CFR.jar` or a Java process. The CFR fixture tests under `test/fixtures/cfr` assemble bytecode with the repo-native Jasmin assembler and compare the JavaScript decompiler against ported CFR expected-output bodies.

CFR-JS removes proven unreachable exception-table rows before emitting Java.
It also removes code reachable only through those rows. The proof uses the
loaded exception hierarchy, JVM handler order, and the protected instructions.
Try-with-resources reconstruction uses the original exception table to recover
the resource scopes and suppressed exceptions.
To inspect or replay a proof against the same class files, run the following.

```bash
node scripts/prove-catch-removal.js classes > catch-proof.json
node scripts/prove-catch-removal.js classes --verify catch-proof.json
```

A `shadowed-or-disjoint` proof records the earlier rows that cover the
handler's protected instructions. It also records the exception roots possible
at uncovered instructions. Every uncovered instruction must exclude the
handler's catch type. The report lists unreachable handler entries separately
because a removed row can share an entry with a live row or a normal branch.
A row with `unreachable-protected-range` protects code that cannot be reached
from the method entry through normal control flow or the remaining exception
edges. This also removes catches nested inside a dead handler.

After decompiling a complete Java source set, you can remove redundant
`if (false) throw (Type) null;` statements from the start of `try` bodies.
The cleanup compiles the original and candidate trees with `javac -g:none`
and writes the cleaned Java to a new directory only after comparing every
class file byte for byte. It keeps placeholders that the compiler still needs.
Use the same JDK release and dependency classpath for each run.

```bash
node scripts/remove-checked-catch-anchors.js decompiled cleaned --release 8 --classpath stubs.jar > catch-anchor-proof.json
```

With `--literal-branches`, the same check also folds `if (true)` and
`if (false)` with two braced alternatives, keeping the selected block's scope.
The report records the original file, line and condition for each candidate.

#### Provably goto-free structurer

`src/decompiler/structurer.js` turns any **reducible** control-flow graph into a
goto-free statement tree (loops + labeled `break`/`continue`), `src/passes/regionSplit.js`
makes irreducible graphs reducible by controlled node splitting, and
`src/decompiler/exceptionStructurer.js` adds a conservative try/catch layer that
bails with a reason rather than ever emitting wrong Java. Together they clear the
control-flow shapes on which CFR and Vineflower give up. See
[docs/decompiler.md](docs/decompiler.md) for the design, the algorithms, and the
rationale for owning the structurer instead of chasing third-party decompiler
heuristics.

#### Execute Java Bytecode

```bash
# Run a Java class with the custom JVM
node scripts/runJvm.js sources/Hello.class
```

```bash
# Run an executable jar using META-INF/MANIFEST.MF Main-Class
node scripts/runJar.js app.jar

# Run an applet-style jar by naming the entry class
node scripts/runJar.js --class VecDemo vector.jar
```

The JVM JIT selects methods from bytecode shape and observed execution; it does
not use application class names or method-signature allowlists. Exception and
monitor control flow (`athrow`, `monitorenter`, and `monitorexit`) is compiled by
default only for leaf normal-flow regions, where generated execution cannot move
a Java call across an interpreter scheduler boundary. Calls that are reachable
only from an exception handler do not disqualify the leaf body. Set
`JVM_JIT_EXPERIMENTAL_CONTROL_FLOW=1` to enable the broader capability globally
for runtime experiments. Calls to unsupported methods permanently deopt their
compiled caller instead of using application-specific resume rules.

For generated JavaScript, bounded straight-line integer regions are compiled
across static call chains. Verified static leaves are emitted directly into the
caller, while monomorphic virtual and interface sites cache the observed target
and execute its collapsed integer region without child frames. Debugging,
class initialization, unsupported bytecodes, exceptions, recursion, and
oversized regions retain the normal dispatch path. Direct source emission is
disabled when per-method profiling is enabled so call-site counters remain
available.

The structured Wasm inliner uses proven receiver types as well as the loaded
class hierarchy. An unchanged `this` is bounded by its declaring class; a
successful `checkcast` bounds the receiver by the cast type. These facts narrow
virtual/interface target selection before the inline limit is applied, including
inside inlined bodies, so unrelated sibling implementations do not block a
specialization. Casts still execute, nullable receivers retain their guards,
and class-load revalidation watches the narrower hierarchy for new overrides.
The proof stops at ambiguous branches, calls and stack shuffles; those sites
retain the existing target-selection and fallback rules. This analysis runs
automatically without an additional option.

Shared SSA graphs expose a lazy `fn.referenceFacts` analysis from
`src/analysis/opgraph/referenceFacts.js`. `get(value)` returns nullness, Java
reference upper bounds and any proven exact allocation type; `at(value, node)`
adds facts valid before that instruction (`at(value, blockId)` queries the
terminator). Copies share their SSA value, phis merge incoming facts, and normal
edges carry null-check proofs. Handler locals remain opaque and loop re-entry
kills facts about fresh definitions. Bounded analysis falls back to unknown.
The analysis reuses SSA def-use links, compresses cast-identity chains, and
checks its sparse-state budget while propagating individual switch edges.
The call inliner uses these facts for receiver types through locals and joins;
the structured Wasm emitter uses them for redundant null conditions and
known-null casts. Facts stay with the temporary graph and are never installed
or transported with compiled bodies. This is intraprocedural analysis; method
return bounds currently come from descriptors rather than inferred summaries.

Verified handler-free integer loops also have a scalar tier. It derives CFG and
operand-stack depths from bytecode, keeps used locals and stack expressions in
JavaScript scalars, and emits bounded backedge safe points that reconstruct the
ordinary `Frame` before yielding. Static callees are accepted only when their
entire integer body is structurally inlineable; no class or method names take
part in selection. Set `jit: { scalarLoops: false }` to retain the existing
generated implementation for differential tests.

An experimental extension accepts structurally verified array/field loops,
rethrow-only reporter handlers, and synchronous static call islands. It keeps
internal CFG joins in fixed scalar slots and materializes the `Frame` only at
calls, safe points, returns, and throwing bytecodes. This broader tier is off by
default because its reference workload result remains below the renderer acceptance
target; enable it with `jit: { scalarGuestBodies: true }` or
`JVM_ENABLE_SCALAR_GUEST_BODIES=1`.

#### Portable save states

`JVM.saveState()` captures a JSON-compatible execution checkpoint and
`await JVM.loadState(state)` restores it into a fresh JVM. Unlike the debugger's
lightweight `serialize()` history, a save state includes loaded-class statics,
the shared/cyclic Java heap, frame locals and operand stacks, thread and monitor
references, class initialization, interned strings, relative sleep deadlines,
and `long`/BigInt values.

```js
const checkpoint = jvm.saveState();
fs.writeFileSync('game.state.json', JSON.stringify(checkpoint));

const resumed = new JVM({ classpath });
await resumed.loadState(JSON.parse(fs.readFileSync('game.state.json', 'utf8')));
await resumed.execute();
```

Generated JS and Wasm are rebuilt after loading, keeping states portable across
JavaScript engines. Random-access files reopen from their saved path, mode, and
position. Host sockets, audio devices, and canvas objects are not serialized;
`externalResources` lists omissions so an embedding can reconnect or recreate
them. Capture at a scheduler boundary rather than during a pending native call.

#### Web-Based Debugging

```bash
# Start the development server
npm run serve
```

Then open http://localhost:3000 to access the debugging interface.

To load your own application, choose **File → Open file…** and select a `.jar`,
`.class`, `.j`, or `.java` file. JAR class files and resources are extracted in
the browser, and `META-INF/MANIFEST.MF`'s `Main-Class` becomes the default entry
point when present. If the JAR does not declare one, choose a runnable class
from the entry-class picker.

The workbench is file-centric: opening a `.class` presents a class-backed `.j`
document, selecting Java opens the Java representation linked to that class,
and the browser workspace supports nested directories. See
[docs/workbench.md](docs/workbench.md).

## 🏗️ Architecture

### Core Components

```
src/
├── core/
│   ├── jvm.js             # Main JVM implementation and execution engine
│   ├── frame.js           # Stack frame management and local variables
│   └── classLoader.js     # Dynamic class loading and resolution
├── debug/
│   └── debugController.js # Debugging functionality and controls
├── platform/
│   ├── browser-entry.js   # Browser API
│   └── workbench-ui.js    # File-centric browser workbench
├── java-frontend/         # Java parser, IR, and compiler
├── instructions/         # Complete bytecode instruction set
├── jre/                  # Java Runtime Environment implementation
└── parsing/              # Class/Jasmin parsing and class-file emission
```

### Key Features

#### JVM Runtime
- **Complete Bytecode Support**: All major JVM instructions implemented
- **Multi-threading**: Java thread model with synchronization
- **Exception Handling**: Full Java exception system
- **Memory Model**: Stack and heap management

#### Class Loading System
- **Dynamic Resolution**: Load classes at runtime
- **Verification**: Bytecode format validation
- **Linking**: Class preparation and initialization

#### Web Integration
- **Browser JVM**: Execute Java in web browsers
- **Visual Debugging**: Step-through interface
- **State Management**: Serialize and restore execution state

## 📚 Usage Examples

### 1. Basic Class Analysis

```javascript
const { loadClassByPath } = require('./src/core/classLoader');

// Load and parse a class file
const classData = await loadClassByPath('MyClass.class');
console.log('Class name:', classData.ast.classes[0].className);
console.log('Methods:', classData.ast.classes[0].items.filter(item => item.type === 'method'));
```

### 2. JVM Execution

```javascript
const { JVM } = require('./src/core/jvm');

const jvm = new JVM({
    verbose: true,
    classpath: ['sources']
});

// Execute a Java class
await jvm.run('Hello');
```

### 3. Web-Based Debugging

```javascript
// In a browser page that loaded the bundle
const { BrowserJVMDebug } = window.JVMDebug;

const debug = new BrowserJVMDebug();
await debug.initialize();

// `classFile` is a browser File selected by the user.
const loaded = await debug.loadFile(classFile);

await debug.start(loaded.virtualPath);

// Control execution
debug.setBreakpoint(10);
await debug.stepInstruction();
await debug.continue();
```

`dataUrl` accepts a JSON data-package URL; it does not accept the workbench ZIP
archive. See [DEBUG_API.md](DEBUG_API.md) for initialization, thread selection,
inspection, snapshots, and current stepping limitations.

### 4. Bytecode Manipulation

```javascript
const fs = require('fs');
const { getAST } = require('jvm_parser');
const {
    convertJson,
    unparseDataStructures
} = require('./src/parsing/convert_tree');

// Parse class file
const parsed = getAST(new Uint8Array(fs.readFileSync('MyClass.class')));
const converted = convertJson(parsed.ast, parsed.constantPool);

// Modify the AST as needed
// ... modify converted.classes[0] ...

// Emit canonical Jasmin; assemble it with src/utils/jasminAssembly.js.
const jasmin = unparseDataStructures(
    converted.classes[0],
    parsed.constantPool
);
```

See [docs/tooling.md](docs/tooling.md) for assembly, disassembly, linting,
optimization, and structural-refactoring workflows.

### Jasmin Lint & Fix CLI

Use the unified JVM CLI to surface the same dead-code diagnostics and jump-handler fixes that power the LSP workflow:

```bash
# Show diagnostics for a Jasmin file
node scripts/jvm-cli.js lint examples/sources/jasmin/MisplacedCatch.j

# Apply the recommended fix in place
node scripts/jvm-cli.js lint --fix examples/sources/jasmin/MisplacedCatch.j

# Or write the fix to a separate file
node scripts/jvm-cli.js lint --fix --out /tmp/MisplacedCatch.fixed.j examples/sources/jasmin/MisplacedCatch.j

# Need cross-reference breadcrumbs plus purity/exception summaries in the resulting Jasmin? Add
# `--xref-comments` and point the command at a classpath so it can index the surrounding workspace:
node scripts/jvm-cli.js lint --fix --classpath sources --xref-comments examples/sources/jasmin/MisplacedCatch.j

# Need the optimized Jasmin on stdout without touching the file? Pair `--fix` with `--stdout`
# (and optionally `--classpath` / `--xref-comments`):
node scripts/jvm-cli.js lint --fix --stdout examples/sources/jasmin/MisplacedCatch.j

# npm shortcut
npm run lint:jasmin -- --fix examples/sources/jasmin/MisplacedCatch.j
```

When `--fix` is supplied, the tool rewrites the target file (or the path provided via `--out`) with the optimized handler layout.

### Unified JVM CLI

The helper `scripts/jvm-cli.js` centralizes common JVM/Jasmin workflows:

```bash
# Assemble/disassemble
node scripts/jvm-cli.js assemble examples/sources/jasmin/MisplacedCatch.j
node scripts/jvm-cli.js disassemble build/classes/Hello.class --out /tmp/Hello.j

# Rename classes or methods in-place (works for .j and .class)
node scripts/jvm-cli.js rename-class examples/sources/jasmin/MisplacedCatch.j \
    --from MisplacedCatch --to MCatch -n   # dry-run; prints diff
node scripts/jvm-cli.js rename-method build/classes/Hello.class \
    --class Hello --from greet --to greetSafe --descriptor '()V'

# Dead-code optimization (alias for `lint --fix`)
node scripts/jvm-cli.js optimize examples/sources/jasmin/MisplacedCatch.j --out /tmp/MisplacedCatch.opt.j

# Canonical Jasmin formatting
node scripts/jvm-cli.js format examples/sources/jasmin/MisplacedCatch.j -n   # preview diff only
```

Use `node scripts/jvm-cli.js --help` to see the complete list of subcommands and
flags. Refactoring, formatting, and optimization commands document
`-n/--dry-run` when supported. Assembly and disassembly use `--out`;
disassembly additionally supports `--stdout`.

See [docs/tooling.md](docs/tooling.md) for the CLI, workspace TUI, MCP server
JSON-RPC surface, and LSP integration.

## 🔧 Configuration

### JVM Options

```javascript
const jvm = new JVM({
    verbose: true,           // Enable detailed logging
    maxStackDepth: 1024,     // Maximum call stack depth
    classpath: 'lib',        // Default classpath
    debugMode: true,         // Enable debugging features
    enableAWT: true         // Enable AWT graphics support
});
```

### Build System

```bash
# Install dependencies
npm install

# Build Java sources
npm run build:java

# Build web bundle
npm run build

# Run tests
npm test

# Start development server
npm run serve
```

## 🌐 Web Interface

### Visual Debugger Features
- **Disassembly View**: Syntax-highlighted bytecode with current instruction indicator
- **Execution Controls**: Continue, pause, instruction stepping, and rewind
- **State Inspection**: Real-time display of stack, locals, and JVM state
- **Thread Selection**: Select a live JVM thread; the selector has an explicit empty state
- **Breakpoint Management**: Set numeric bytecode-PC breakpoints
- **Terminal**: The same xterm.js session is available in Run and Debug

### Sample Applications
- **Built-in Examples**: Pre-compiled Java test cases
- **File Workspace**: Open `.java`, `.j`, `.class`, and `.jar` files and create directories
- **Class Browser**: Navigate methods and fields

The complete UI guide is [docs/workbench.md](docs/workbench.md).

### AWT Graphics
- **Canvas Rendering**: Java GUI components in HTML5 Canvas
- **Event Translation**: Browser events converted to AWT events
- **Layout Support**: Proper component layout and rendering

## 🧪 Testing

Run the comprehensive test suite:

```bash
# Run all tests
npm test

# Skip test files by substring or glob
npm test -- --skip roundtrip
JVM_TEST_SKIP=roundtrip npm test

# Continue through later test files after a failure
npm test -- --continue-on-failure

# Run specific test files/categories
npm test -- arithmetic
npm run test:cfr  # integration plus ported CFR fixture coverage

# Run browser tests
npm run test:playwright
```

## 📁 Project Structure

```
├── src/                    # Core implementation
│   ├── core/              # JVM, frames, class loading
│   ├── debug/             # Debug controller
│   ├── java-frontend/     # Java compiler
│   ├── platform/          # Browser API and workbench
│   ├── instructions/      # Bytecode instructions
│   ├── jre/               # Java Runtime Environment
│   └── parsing/           # Assembly/class-file conversion
├── sources/               # Java source files and examples
├── test/                  # Test files and test runners
├── scripts/               # Build and utility scripts
├── examples/              # Web interface examples
├── tools/                 # Optional external bytecode tools
└── dist/                  # Built distribution files
```

## 🔗 JVM Assembly and Disassembly

The repository has native JavaScript bytecode tooling:

- **Disassembly**: `node scripts/jvm-cli.js disassemble Foo.class --stdout`
- **Assembly**: `node scripts/jvm-cli.js assemble Foo.j --out Foo.class`
- **Manipulation**: Modify class ASTs and write `.class` files with `src/parsing/classAstToClassFile.js`
- **Decompilation**: `npm run cfr -- Foo.class` uses the JavaScript CFR-style decompiler

See [docs/tooling.md](docs/tooling.md) for command behavior and
[docs/workbench.md](docs/workbench.md) for class-backed `.j` editing in the
browser.

## 🤝 Contributing

We welcome contributions! Areas for improvement:

- Additional bytecode instruction implementations
- Enhanced JRE class library coverage
- Improved web interface features
- Performance optimizations
- Documentation enhancements

## 📄 License

This project is licensed under the GNU Affero General Public License v3.0 (AGPL-3.0). See [LICENSE](LICENSE) for details.

## 🧬 Bytecode Deobfuscation Pipeline

`scripts/jvm-cli.js` exposes a series of bytecode-rewriting passes designed to
turn obfuscated `.class` files into shapes that decompilers (CFR, Vineflower,
…) can structure cleanly.

### Available passes

| CLI subcommand | What it does |
|---|---|
| `peephole-clean` | Removes nops, safe conditional-branch goto bridges, single-use fall-through gotos, unreferenced labels. Run it twice — once before structural passes (cleans up obfuscator noise) and once after (collapses anything the structural passes leave behind). |
| `strip-rethrow-handlers --keep-handler-code` | Drops trivial catch-and-rethrow exception-table entries while retaining bare `athrow` sentinels in the instruction stream. Removing both made CFR worse; the Diobfuscator-style "table-only" strip is the right move. |
| `multi-entry-normalize` | Clones loop-header blocks for each forward edge so loops have a single semantic entry. Includes a forward-only join splitter for fallthrough-joined CFG diamonds. |
| `coalesce-loop-load` | Folds `LOAD X; goto T2; T1: LOAD X; T2: <use X>` into `goto T1`, eliminating the duplicate prefix that multi-entry normalization tends to leave. Handles local loads, `getstatic`, constants, and `aload_0` (gated on no `astore_0` in the method). |
| `dead-flag-eliminate` | Removes dead conditionals on caller-supplied always-false static boolean flags. Pass `--flags Cls.f,Other.g`. |
| `inline-shared-exit-goto` | Tail-duplicates a shared exit/merge target's body at the goto-site reached as the fallthrough of a conditional jump. Targets the exact CFG shape javac produces inline but the obfuscator collapsed into a shared `goto EXIT`. See `src/inlineSharedExitGoto.js` for the gates (≥4 forward predecessors, body ≥5 and ≤50 insns ending in goto/return, an "inner predecessor" inside the conditional's then-target body, etc.). |

### Recommended pipeline

```bash
node scripts/jvm-cli.js peephole-clean foo.class --out foo.class
node scripts/jvm-cli.js strip-rethrow-handlers foo.class --keep-handler-code --out foo.class
node scripts/jvm-cli.js multi-entry-normalize foo.class --out foo.class
node scripts/jvm-cli.js coalesce-loop-load foo.class --out foo.class
node scripts/jvm-cli.js dead-flag-eliminate foo.class --flags Cls.f,Other.g --out foo.class
node scripts/jvm-cli.js inline-shared-exit-goto foo.class --max-body-insns 50 --out foo.class
node scripts/jvm-cli.js peephole-clean foo.class --out foo.class
```

**Important: round-trip the bytecode between passes.** Each CLI invocation
parses the `.class`, applies the pass, and serializes back to bytecode. The
serialize/parse round-trip normalizes stack-map frames, label aliases, and
constant-pool ordering — and several passes assume that normalized state. The
`scripts/bulk-pipeline.js` helper demonstrates the correct in-process
round-trip flow for batch use.

### Discovered transform: `inline-shared-exit-goto`

The new pass came from a javac-roundtrip experiment. Hand-writing Java that
matches the obfuscated semantics for `td.c(Lvl;)V` (including the unusual
"var10==0 → method exit, not loop continue" branch) and letting javac compile
it produces bytecode that CFR decompiles cleanly. Diffing that against the
obfuscated bytecode revealed the difference: javac inlines the method-exit
prologue at certain conditional-fallthrough sites; the obfuscator collapsed
those inlines into a shared `goto EXIT` chain. Reproducing javac's inline
shape (tail-duplicating the exit prologue at the right predecessor) drove
`td` from 2 markers to 0 and `lk` from 3 to 0.

### Bulk pipeline runner

For batch deobfuscation:

```bash
# scripts/bulk-pipeline.js IN_DIR OUT_DIR [--skip-inline]
node scripts/bulk-pipeline.js classes-original/ output/
```

Single Node.js process; round-trips between every pass.

## 🙏 Acknowledgments

- **jvm_parser**: Java class file parsing library
- **Jasmin/Krakatau-style syntax**: Inspiration for the assembly representation
- **Java Community**: Inspiration from various JVM implementations

---

**JVM Tools** - Advanced Java bytecode analysis and execution for modern development.
