'use strict';

// Closed-world Wasm: every admitted guest method compiled into ONE module over
// the VM-owned closed representation (representation.js), with direct calls
// between admitted methods and in-module virtual dispatch on class ids.
//
// Admission is closed: a method is admitted only when each operation it can
// perform is either native to the module or one synchronous host import, and
// every guest method it can call is itself admitted (greatest fixed point).
// There is therefore no deoptimization and no frame reconstruction: an
// admitted invocation always runs to completion (or throws) inside Wasm.
//
// Not admitted in this version: exception handlers, monitors (synchronized
// methods, monitorenter/exit), jsr/ret, invokedynamic, irreducible control
// flow, field access on classes without a closed layout. Those methods keep
// running on the existing tiers, which call into the module through the entry
// adapters.
//
// Class initialization: an entry is used only once every class its admitted
// closure may initialize (static access, new, invokestatic owners) is already
// INITIALIZED, so nothing inside the module ever triggers <clinit>.

const { checkArrayStore } = require('../../core/arrayStore');
const { buildSsa, resolveHandlerRanges } = require('../../analysis/opgraph/ssa');
const { mayThrowOp } = require('../../analysis/opgraph/stackEffects');
const { VT, OP, GC, ModuleBuilder, structType, subType, refNull, ref, uleb, sleb } = require('./wasmBuilder');
const { closedTypes, OBJ_FIELDS, T_OBJ, T_PARR, T_RARR, T_REFS } = require('./representation');
const { ClosedCompiler, Unsupported, WT } = require('./ClosedCompiler');
const preparationCache = require('./preparationCache');
const { ASYNC_METHOD_SENTINEL } = require('../../core/constants');
const {yieldToEventLoop, hostPaintsBetweenTasks} = require('../../core/hostYield');

// Longest a thread runs in the module before it is parked at a host call.
const SLICE_MS = 10;
const now = typeof performance !== 'undefined' ? () => performance.now() : () => Date.now();
const REJECT_OPS = new Set(['jsr', 'jsr_w', 'ret', 'invokedynamic']);
const EMPTY_LIST = Object.freeze([]);
const NEWARRAY = { 4: 'boolean', 5: 'char', 6: 'float', 7: 'double', 8: 'byte', 9: 'short', 10: 'int', 11: 'long' };

class ClosedWorldError extends Error {}

function kindOf(descriptor) {
  switch (descriptor[0]) {
    case 'Z': case 'B': case 'C': case 'S': case 'I': return 'I';
    case 'J': return 'J';
    case 'F': return 'F';
    case 'D': return 'D';
    case 'V': return 'V';
    default: return 'A';
  }
}

function parseMethodDescriptor(descriptor) {
  const params = [];
  let i = 1;
  while (descriptor[i] !== ')') {
    const start = i;
    while (descriptor[i] === '[') i++;
    if (descriptor[i] === 'L') i = descriptor.indexOf(';', i);
    i++;
    params.push(descriptor.slice(start, i));
  }
  return { params, ret: descriptor.slice(i + 1) };
}

const flagsOf = (method) => method.flags || [];
const isStaticMethod = (method) => flagsOf(method).includes('static');

class ClosedWorld {
  constructor(jit) {
    this.jit = jit;
    this.jvm = jit.jvm;
    this.runtime = this.jvm.closedRuntime;
    this.entries = new Map();      // key -> admitted record
    this.entryByMethod = new Map(); // method object -> record
    this.rejected = new Map();     // key -> reason
    this.imports = new Map();      // import key -> {params, results, impl}
    this.globalImports = new Map(); // global key -> {valtype, mutable, value}
    this.sites = [];               // diagnostics for vmiss / cce
    this.built = false;
    this.building = false;
    this.buildPromise = null;
    this.preparation = null;
    this.preparationYieldAt = 0;
    this.cacheIdentity = null;
    this.preparationCache = preparationCache.browserCache();
    this.cacheStatus = {status: 'unavailable'};
    this.bindingEvents = [];
    this.counters = { entries: 0, entryFallbacks: 0, notReady: 0, preempted: 0 };
    this.sliceStart = 0;
    this.thread = null;
    // Java exceptions inside the module are this tag with the exception as
    // payload; host imports convert whatever JS throws into it.
    this.tag = new WebAssembly.Tag({ parameters: ['anyref'] });
    // Save states: every invoke reports its frame while this tag unwinds a
    // thread parked in the module. See captureThreads().
    this.saveStates = !!(jit.closedWorldSaveStates ??
      (typeof process !== 'undefined' && process.env?.JVM_CLOSED_WORLD_SAVE_STATES === '1'));
    this.captureTag = this.saveStates ? new WebAssembly.Tag({ parameters: [] }) : null;
    this.saveMethods = jit.closedWorldSaveMethods ? new Set(jit.closedWorldSaveMethods) : null;
    // While a save waits, every host call is a chance to stop at a capturable
    // site. Normal play never reads this: it is on the time-slice slow path.
    this.capturePending = false;
    this.saveSites = [];
    this.captureLog = null;
    // JS Promise Integration: a scheduler entry runs on its own suspendable
    // stack, so a thread that has to stop inside the module (sleep, wait, a
    // contended monitor, an asynchronous native) parks there and resumes at
    // the same instruction. See park().
    this.jspi = jspiAvailable();
    this.syncDepth = 0;
    this.pendingPark = null;
    // With suspension, an asynchronous native is just another park point.
    this.optimisticAsync = jit.closedWorldOptimisticAsync ?? (this.jspi ||
      (typeof process !== 'undefined' && process.env?.JVM_CLOSED_WORLD_OPTIMISTIC_ASYNC === '1'));
    if (typeof process !== 'undefined' && process.env?.JVM_CLOSED_WORLD_STATS) {
      process.once('exit', () => {
        const rejected = [...this.rejected].map(([key, reason]) => `${key}\t${reason}`).join('\n');
        // Synchronous: an asynchronous pipe write is truncated at exit.
        const write = (text) => require('fs').writeSync(2, text);
        write(`[closed-world] ${JSON.stringify(this.stats())}\n`);
        if (process.env.JVM_CLOSED_WORLD_STATS === 'rejects') write(`${rejected}\n`);
        if (this.importCalls) {
          const top = [...this.importCalls].filter(([, n]) => n).sort((x, y) => y[1] - x[1]).slice(0, 40);
          write(top.map(([key, n]) => `[closed-import] ${n}\t${key}`).join('\n') + '\n');
        }
      });
    }
  }

  stats() {
    return {
      built: this.built,
      cache: this.cacheStatus,
      building: this.building,
      preparation: this.preparation,
      admitted: this.entries.size,
      rejected: this.rejected.size,
      rejectReasons: [...this.rejected.values()].reduce((m, r) => { const k = r.split(':')[0]; m[k] = (m[k] || 0) + 1; return m; }, {}),
      imports: this.imports.size,
      moduleBytes: this.moduleBytes || 0,
      optimisticAsyncSites: this.optimisticAsyncSites || 0,
      adoptedArrays: this.runtime.adoptedArrays,
      spilledArrays: this.runtime.spilledArrays || 0,
      spilledArrayBytes: this.runtime.spilledArrayBytes || 0,
      spilledObjects: this.runtime.spilledObjects || 0,
      spilledObjectBytes: this.runtime.spilledObjectBytes || 0,
      ...this.counters,
    };
  }

  // ---- class model helpers ----------------------------------------------
  classAst(name) { return this.jvm.classes[name]?.ast?.classes?.[0] || null; }
  // Guest bytecode. An application-fallback JRE entry only overrides some
  // methods with natives; the class itself is still guest code.
  isGuestClass(name) {
    const data = this.jvm.classes[name];
    const jre = this.jvm.jre && this.jvm.jre[name];
    return !!(data && data.ast && !data.isJreStub && (!jre || jre.applicationFallback));
  }
  isInterface(name) {
    const ast = this.classAst(name);
    return !!ast && (ast.flags || []).includes('interface');
  }
  isAbstract(name) {
    const ast = this.classAst(name);
    return !!ast && ((ast.flags || []).includes('abstract') || (ast.flags || []).includes('interface'));
  }
  // Closed representation every value of a Java static type has inside the
  // module: 'obj' ($obj), 'parr' ($parr), 'rarr' ($rarr), or 'any' (anyref:
  // host values possible). Arrays are always closed storage (foreign arrays
  // are adopted when they cross in); a guest class with a closed layout and
  // no JRE shim only ever has closed instances.
  // One Wasm struct type per guest class with a closed layout, a subtype of
  // its superclass's (or $obj), holding the class chain's reference fields
  // in layout order after the $obj prefix. Superclasses come first.
  prepareClassTypes() {
    const types = new Map();
    const visit = (name) => {
      if (types.has(name)) return types.get(name);
      if (!this.isGuestClass(name) || this.isInterface(name)) return null;
      const layout = this.runtime.layout(name);
      if (!layout) return null;
      const superName = this.classAst(name)?.superClassName;
      const parent = superName ? visit(superName) : null;
      const entry = { name, layout, parent, index: types.size, key: `classes:${types.size}` };
      types.set(name, entry);
      return entry;
    };
    for (const name of Object.keys(this.jvm.classes)) visit(name);
    this.classTypes = types;
  }

  isSubclass(name, ancestor) {
    for (let current = name; current; current = this.classAst(current)?.superClassName) {
      if (current === ancestor) return true;
    }
    return false;
  }

  // Representation lattice: 'obj:C' <: 'obj' (some closed object) <: 'any';
  // 'parr', 'rarr' <: 'any'; 'null' <: everything.
  reprSubtype(a, b) {
    if (a === b || b === 'any' || a === 'null') return true;
    if (b === 'obj') return a.startsWith('obj:');
    if (a.startsWith('obj:') && b.startsWith('obj:')) return this.isSubclass(a.slice(4), b.slice(4));
    return false;
  }

  reprJoin(a, b) {
    if (!a || a === 'null') return b;
    if (!b || b === 'null') return a;
    if (a === b) return a;
    if (a.startsWith('obj') && b.startsWith('obj')) {
      if (a === 'obj' || b === 'obj') return 'obj';
      for (let current = a.slice(4); current; current = this.classAst(current)?.superClassName) {
        if (this.isSubclass(b.slice(4), current)) return this.classTypes?.has(current) ? `obj:${current}` : 'obj';
      }
      return 'obj';
    }
    return 'any';
  }

  // Wasm value type of a value of `kind` with representation `repr`.
  wasmType(kind, repr) {
    const type = kind === 'A' && repr ? this.typeOfRepr(repr) : null;
    return type ? refNull(type) : [WT[kind]];
  }

  // Heap type marker of a typed representation.
  typeOfRepr(repr) {
    if (repr === 'parr') return T_PARR;
    if (repr === 'rarr') return T_RARR;
    if (repr === 'obj') return T_OBJ;
    if (repr.startsWith('obj:')) return this.classTypes.get(repr.slice(4)).key;
    return null;
  }

  reprOfDescriptor(descriptor) {
    if (!descriptor) return 'any';
    this.reprCache ||= new Map();
    let repr = this.reprCache.get(descriptor);
    if (repr !== undefined) return repr;
    if (descriptor[0] === '[') repr = /^\[[ZBCSIJFD]$/.test(descriptor) ? 'parr' : 'rarr';
    else if (descriptor[0] === 'L') repr = this.reprOfClass(descriptor.slice(1, -1));
    else repr = 'any';
    this.reprCache.set(descriptor, repr);
    return repr;
  }

  reprOfClass(className) {
    if (!this.isGuestClass(className) || (this.jvm.jre && this.jvm.jre[className]) || this.isInterface(className)) return 'any';
    return this.classTypes?.has(className) ? `obj:${className}` : 'any';
  }

  classId(name) { return (this.objectModel ||= require('../../core/objectModel')).classIndexOf(this.jvm, name); }

  findDeclaredMethod(className, name, descriptor) {
    const ast = this.classAst(className);
    if (!ast) return null;
    this._declaredMethodCache ||= new WeakMap();
    let bySig = this._declaredMethodCache.get(ast);
    if (!bySig) {
      bySig = new Map();
      for (const item of ast.items) {
        if (item.type === 'method') {
          const m = item.method;
          const sig = `${m.name}${m.descriptor}`;
          if (!bySig.has(sig)) bySig.set(sig, m);
        }
      }
      this._declaredMethodCache.set(ast, bySig);
    }
    return bySig.get(`${name}${descriptor}`) || null;
  }

  // Resolve like invokevirtual: walk superclasses; a JRE class in the chain
  // answers with its native shim; finally default interface methods.
  resolveVirtual(className, name, descriptor) {
    this._ensureHierarchyCaches();
    const cacheKey = `${className}\0${name}\0${descriptor}`;
    const cached = this._virtualCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const jvm = this.jvm;
    let current = className;
    const interfaces = [];
    let resolved = null;
    while (current) {
      if (jvm.jre && jvm.jre[current]) {
        const native = jvm._jreFindMethod(current, name, descriptor);
        if (native) { resolved = { native, owner: current }; break; }
      }
      const ast = this.classAst(current);
      if (!ast) break;
      const method = this.findDeclaredMethod(current, name, descriptor);
      if (method && !flagsOf(method).includes('abstract') && !isStaticMethod(method)) { resolved = { method, owner: current }; break; }
      if (ast.interfaces && ast.interfaces.length) interfaces.push(...ast.interfaces);
      current = ast.superClassName || null;
    }
    if (!resolved && interfaces.length) {
      const seen = new Set();
      for (let i = 0; i < interfaces.length; i++) {
        const iface = interfaces[i];
        if (seen.has(iface)) continue;
        seen.add(iface);
        const method = this.findDeclaredMethod(iface, name, descriptor);
        if (method && !flagsOf(method).includes('abstract') && !isStaticMethod(method) &&
            method.attributes?.some((a) => a.type === 'code')) { resolved = { method, owner: iface }; break; }
        const parents = this.classAst(iface)?.interfaces;
        if (parents && parents.length) interfaces.push(...parents);
      }
    }
    this._virtualCache.set(cacheKey, resolved);
    return resolved;
  }

  // invokestatic / invokespecial resolution from a starting class.
  resolveFrom(className, name, descriptor, wantStatic) {
    this._ensureHierarchyCaches();
    const cacheKey = `${wantStatic ? 'S' : 'I'}\0${className}\0${name}\0${descriptor}`;
    const cached = this._resolveFromCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const jvm = this.jvm;
    let current = className;
    let resolved = null;
    while (current) {
      const native = jvm.jre && jvm.jre[current] ? jvm._jreFindMethod(current, name, descriptor) : null;
      if (native) { resolved = { native, owner: current }; break; }
      const ast = this.classAst(current);
      if (!ast) break;
      const method = this.findDeclaredMethod(current, name, descriptor);
      if (method) { resolved = isStaticMethod(method) === wantStatic ? { method, owner: current } : null; break; }
      if (name === '<init>') break;
      current = ast.superClassName || null;
    }
    this._resolveFromCache.set(cacheKey, resolved);
    return resolved;
  }

  // Declaring class of a static field reachable from `owner`.
  staticFieldOwner(owner, name, descriptor) {
    this._ensureHierarchyCaches();
    const cacheKey = `${owner}\0${name}\0${descriptor}`;
    const cached = this._staticOwnerCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const jvm = this.jvm;
    const queue = [owner];
    const seen = new Set();
    let resolved = null;
    for (let qi = 0; qi < queue.length; qi++) {
      const current = queue[qi];
      if (!current || seen.has(current)) continue;
      seen.add(current);
      const ast = this.classAst(current);
      if (ast?.items.some((item) => item.type === 'field' && item.field.name === name &&
          (item.field.flags || []).includes('static'))) { resolved = current; break; }
      const jreStatics = jvm.jre?.[current]?.staticFields;
      if (jreStatics && (jreStatics instanceof Map ? jreStatics.has(`${name}:${descriptor}`)
        : Object.hasOwn(jreStatics, `${name}:${descriptor}`))) { resolved = current; break; }
      if (ast) {
        if (ast.superClassName) queue.push(ast.superClassName);
        if (ast.interfaces && ast.interfaces.length) queue.push(...ast.interfaces);
      } else if (jvm.jre?.[current]?.super) {
        queue.push(jvm.jre[current].super);
      }
    }
    this._staticOwnerCache.set(cacheKey, resolved);
    return resolved;
  }

  staticStore(className) {
    return this.jvm.classes[className]?.staticFields || this.jvm.jre?.[className]?.staticFields || null;
  }

  // Build inverted subtype index once per class-loading epoch so every
  // virtual/interface/type-test lookup is O(1) instead of scanning every class.
  _ensureHierarchyCaches() {
    const epoch = this.jvm.classEpoch || 0;
    if (this._hierarchyEpoch === epoch && this._subclassIndex) return;
    // Detect whether any concrete guest class actually changed before discarding
    // the full index (getClassObjectSync can register JRE stubs mid-analysis).
    const jvm = this.jvm;
    const names = Object.keys(jvm.classes);
    let concreteCount = 0;
    for (let i = 0; i < names.length; i++) {
      const n = names[i];
      if (this.isGuestClass(n) && !this.isAbstract(n)) concreteCount++;
    }
    this._hierarchyEpoch = epoch;
    if (this._subclassIndex && this._concreteGuestCount === concreteCount && this._allClassCount === names.length) {
      return;
    }
    this._allClassCount = names.length;
    this._virtualCache = new Map();
    this._resolveFromCache = new Map();
    this._staticOwnerCache = new Map();
    if (this._subclassIndex && this._concreteGuestCount === concreteCount) {
      // Only non-guest / abstract classes changed (e.g. a JRE stub added during
      // ldc Class): concrete guest subclasses and virtual dispatch arms are unchanged.
      return;
    }
    this._concreteGuestCount = concreteCount;
    this._virtualArmsCache = new Map();
    const index = new Map();
    const addTarget = (target, entry, seenTargets) => {
      if (seenTargets.has(target)) return;
      seenTargets.add(target);
      let list = index.get(target);
      if (!list) { list = []; index.set(target, list); }
      list.push(entry);
    };
    const jre = jvm.jre || null;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (!this.isGuestClass(name) || this.isAbstract(name)) continue;
      const entry = { name, id: this.classId(name) };
      const visited = new Set();
      const seenTargets = new Set();
      const stack = [name];
      while (stack.length) {
        const cur = stack.pop();
        if (!cur || visited.has(cur)) continue;
        visited.add(cur);
        addTarget(cur, entry, seenTargets);
        const slash = cur.lastIndexOf('/');
        if (slash >= 0) addTarget(cur.slice(slash + 1), entry, seenTargets);
        const classData = jvm.classes[cur];
        const cls = classData && classData.ast && classData.ast.classes && classData.ast.classes[0];
        if (cls) {
          if (cls.superClassName) stack.push(cls.superClassName);
          const ifaces = cls.interfaces;
          if (ifaces) for (let j = 0; j < ifaces.length; j++) stack.push(ifaces[j]);
        } else if (jre && jre[cur]) {
          const jreClass = jre[cur];
          const superName = typeof jreClass.super === 'string'
            ? jreClass.super : (jreClass.super && jreClass.super.type) || null;
          if (superName) stack.push(superName);
          const ifaces = jreClass.interfaces;
          if (ifaces) for (let j = 0; j < ifaces.length; j++) stack.push(ifaces[j]);
        }
      }
      addTarget('java/lang/Object', entry, seenTargets);
      addTarget('Object', entry, seenTargets);
    }
    this._subclassIndex = index;
  }

  _subclassIdsRef(target) {
    this._ensureHierarchyCaches();
    return this._subclassIndex.get(target) || EMPTY_LIST;
  }

  // Concrete loaded classes assignable to `target` (class ids). Every call
  // site asks, so the answer is kept per target while no class is added
  // (classes are only ever added, so an unchanged epoch is an unchanged set).
  subclassIds(target) {
    return this._subclassIdsRef(target).slice();
  }

  // ---- imports ----------------------------------------------------------
  // The class index of Object[], whose stores need no element check.
  objectArrayClass() {
    return require('../../core/objectModel').classIndexOf(this.jvm, '[Ljava/lang/Object;');
  }

  hostImport(name, params, results) {
    const key = `h:${name}`;
    if (!this.imports.has(key)) {
      const impl = this.hostImpls()[name];
      if (!impl) throw new Error(`no host import ${name}`);
      this.imports.set(key, { field: name, params, results, impl });
    }
    return key;
  }

  siteImport(key, params, results, impl, binding = null) {
    if (!this.imports.has(key)) this.imports.set(key, { field: key, params, results, impl, binding });
    return key;
  }

  // An import that never throws: bound directly, with no conversion wrapper.
  pureImport(key, params, results, impl, binding = null) {
    if (!this.imports.has(key)) this.imports.set(key, { field: key, params, results, impl, pure: true, binding });
    return key;
  }

  // A static field the module defines (and exports for its cell to rebind to).
  staticGlobal(key, valtype, cell, binding = null) {
    this.staticGlobals ||= new Map();
    if (!this.staticGlobals.has(key)) {
      this.staticGlobals.set(key, { valtype, cell });
      this.bindingEvents.push({kind:'static', key, valtype, binding});
    }
    return key;
  }

  globalImport(key, valtype, mutable, value, binding = null) {
    if (!this.globalImports.has(key)) {
      this.globalImports.set(key, { valtype, mutable, value });
      this.bindingEvents.push({kind:'global', key, valtype, mutable, binding});
    }
    return key;
  }

  hostImpls() {
    if (this._hostImpls) return this._hostImpls;
    const jvm = this.jvm, runtime = this.runtime, toJs = runtime.toJs, toWasm = (v) => runtime.toWasm(v);
    const tag = this.tag, world = this;
    const throwJava = (type, message = null) => { throw new WebAssembly.Exception(tag, [{ type, message }]); };
    const isNull = (v) => v === null || v === undefined;
    const hostArray = (array) => {
      const value = toJs(array);
      if (isNull(value)) throwJava('java/lang/NullPointerException');
      return value;
    };
    const checkIndex = (value, index) => {
      if (index < 0 || index >= value.length) throwJava('java/lang/ArrayIndexOutOfBoundsException', `Index ${index} out of bounds for length ${value.length}`);
    };
    const load = (array, index) => { const value = hostArray(array); checkIndex(value, index); return value[index]; };
    const storeElement = (array, index, element) => { const value = hostArray(array); checkIndex(value, index); value[index] = element; };
    this._hostImpls = {
      ref_eq: (a, b) => (toJs(a) === toJs(b) ? 1 : 0),
      err_npe: () => throwJava('java/lang/NullPointerException'),
      err_soe: () => throwJava('java/lang/StackOverflowError'),
      err_npe_invoke: (siteId) => {
        const { items, item, owner, name } = this.sites[siteId].npe;
        throw new WebAssembly.Exception(tag, [{ type: 'java/lang/NullPointerException', message: null,
          context: { frame: { instructions: items }, pc: item.pc, className: owner, methodName: name } }]);
      },
      err_npe_at: (site) => {
        reportDiagnostic(`[closed-world] NullPointerException at ${this.sites[site]?.where}`);
        throwJava('java/lang/NullPointerException');
      },
      init: (id) => world.initializeSync(id),
      menter: (value) => {
        const monitor = toJs(value), thread = world.thread;
        if (isNull(monitor)) throwJava('java/lang/NullPointerException');
        // Park as BLOCKED; the scheduler makes the thread runnable once the
        // owner releases, and the retry takes the monitor.
        const acquire = () => {
          if (!monitor.isLocked) {
            monitor.isLocked = true; monitor.lockOwner = thread.id; monitor.lockCount = 1;
            thread.blockingOn = undefined;
            return true;
          }
          thread.status = 'BLOCKED'; thread.blockingOn = monitor;
          return false;
        };
        // A thread out of time gives way before it takes a free monitor, so
        // waiters (a notified thread reacquiring it) can run first.
        if (!monitor.isLocked && world.sliceExpired() && world.requestPark({ value: undefined, retry: acquire })) {
          world.counters.preempted += 1;
          return;
        }
        if (!monitor.isLocked) { monitor.isLocked = true; monitor.lockOwner = thread.id; monitor.lockCount = 1; }
        else if (monitor.lockOwner === thread.id) monitor.lockCount++;
        else {
          if (!world.requestPark({ value: undefined, retry: acquire })) {
            throw new ClosedWorldError('closed world: contended monitor (module code cannot block)');
          }
          thread.status = 'BLOCKED'; thread.blockingOn = monitor;
        }
      },
      mexit: (value) => {
        const monitor = toJs(value), thread = world.thread;
        if (isNull(monitor)) throwJava('java/lang/NullPointerException');
        if (!monitor.isLocked || monitor.lockOwner !== thread.id) throwJava('java/lang/IllegalMonitorStateException');
        if (--monitor.lockCount === 0) { monitor.isLocked = false; monitor.lockOwner = null; }
      },
      athrow: (exception) => { const value = toJs(exception); if (isNull(value)) throwJava('java/lang/NullPointerException'); throw value; },
      err_div0: () => throwJava('java/lang/ArithmeticException', '/ by zero'),
      err_aioob: (index, length) => throwJava('java/lang/ArrayIndexOutOfBoundsException', `Index ${index} out of bounds for length ${length}`),
      err_index: (array, index) => { const value = hostArray(array); checkIndex(value, index); },
      err_foreign: (array) => {
        const value = toJs(array);
        throw new ClosedWorldError(`closed world: ${value?.type || typeof value} array outside closed storage reached module code`);
      },
      err_cce: (value, siteId) => {
        const object = toJs(value);
        const site = this.sites[siteId];
        throwJava('java/lang/ClassCastException', `class ${String(object?.type || typeof object).replace(/\//g, '.')} cannot be cast to class ${String(site?.target).replace(/\//g, '.')}`);
      },
      vmiss: (cls, siteId) => {
        const site = this.sites[siteId];
        throw new ClosedWorldError(`closed world: no admitted implementation for class id ${cls} at ${site?.where}`);
      },
      frem: (a, b) => a % b,
      drem: (a, b) => a % b,
      alen: (array) => hostArray(array).length,
      aload_I: (a, i) => { const v = load(a, i); return typeof v === 'boolean' ? (v ? 1 : 0) : v; },
      aload_J: (a, i) => load(a, i), aload_F: (a, i) => load(a, i), aload_D: (a, i) => load(a, i),
      astore_I: (a, i, v) => storeElement(a, i, v), astore_J: (a, i, v) => storeElement(a, i, v),
      astore_F: (a, i, v) => storeElement(a, i, v), astore_D: (a, i, v) => storeElement(a, i, v),
      aaload: (a, i) => toWasm(load(a, i)),
      aastore: (a, i, v) => {
        const array = hostArray(a), element = toJs(v);
        checkIndex(array, i);
        checkArrayStore(this.jvm, array, element);
        array[i] = element;
      },
      // A module aastore whose element type and value class pair is not the
      // cached one: throws ArrayStoreException if the array refuses it.
      arraystore: (a, v) => checkArrayStore(this.jvm, toJs(a), toJs(v)),
    };
    return this._hostImpls;
  }

  // Catch-type test, matching jvm.js handler dispatch (isInstanceOf on .type).
  exceptionTypeImport(type) {
    const jvm = this.jvm, runtime = this.runtime;
    return this.siteImport(`exc:${type}`, [VT.anyref], [VT.i32], (payload) => {
      const exception = runtime.toJs(payload);
      return exception && jvm.isInstanceOf(exception.type, type) ? 1 : 0;
    }, {kind:'exception', type});
  }

  // A host import's JS throw as a module exception. Internal JS errors stay
  // JS errors: they must fail loudly, never reach a Java handler.
  hostThrow(error) {
    if (error instanceof WebAssembly.Exception || error instanceof Error) return error;
    return new WebAssembly.Exception(this.tag, [this.runtime.toWasm(error)]);
  }

  wrapHost(impl, arity) {
    const world = this;
    switch (arity) {
      case 0: return () => { try { return impl(); } catch (e) { throw world.hostThrow(e); } };
      case 1: return (a) => { try { return impl(a); } catch (e) { throw world.hostThrow(e); } };
      case 2: return (a, b) => { try { return impl(a, b); } catch (e) { throw world.hostThrow(e); } };
      case 3: return (a, b, c) => { try { return impl(a, b, c); } catch (e) { throw world.hostThrow(e); } };
      default: return (...args) => { try { return impl(...args); } catch (e) { throw world.hostThrow(e); } };
    }
  }

  // JS value -> Wasm argument / result conversions by kind.
  fromJs(kind, value) {
    switch (kind) {
      case 'A': return this.runtime.toWasm(value);
      case 'I': return typeof value === 'boolean' ? (value ? 1 : 0) : (value === undefined ? 0 : value);
      case 'J': return typeof value === 'bigint' ? value : BigInt(value || 0);
      case 'V': return undefined;
      default: return value === undefined ? 0 : value;
    }
  }
  toJsValue(kind, value) { return kind === 'A' ? this.runtime.toJs(value) : value; }

  // An asynchronous native is a suspension point; module code cannot wait
  // for it, so whoever can reach it stays on the suspending tiers.
  //
  // Obfuscated code defeats this static rule: opaque dummy-parameter branches
  // connect nearly every method to sockets, files and reflection, so one
  // async native excludes almost everything. With `optimisticAsync`
  // (JVM_CLOSED_WORLD_OPTIMISTIC_ASYNC=1) such calls are admitted and an
  // async native that actually runs inside the module fails loudly at run
  // time instead. Real suspension inside the module is not implemented.
  rejectAsyncNative(native, where) {
    if (native && native.constructor && native.constructor.name === 'AsyncFunction') {
      if (this.optimisticAsync) { this.optimisticAsyncSites = (this.optimisticAsyncSites || 0) + 1; return; }
      throw new Unsupported(`async-native: ${where}`);
    }
  }

  // A host call's result as a Wasm value, or a park request when the call
  // asked this thread to stop (sleep, wait) or returned a Promise. The call
  // site checks the module's park flag right after the call and, when it is
  // set, calls the suspending park import, which returns the real result.
  hostResult(kind, result, where, returnDesc) {
    if (result && typeof result.then === 'function') {
      if (this.requestPark({ promise: result, kind, returnDesc })) return parkDummy(kind);
      throw new ClosedWorldError(`closed world: host method ${where} returned a Promise`);
    }
    // The native pushed a guest frame (reflection, method handles, Thread
    // starts); what it returns lands on the entry frame's operand stack.
    if (result === ASYNC_METHOD_SENTINEL) {
      if (this.requestPark({ frameResult: kind })) return parkDummy(kind);
      throw new ClosedWorldError(`closed world: host method ${where} pushed a frame and this entry cannot park`);
    }
    const thread = this.thread;
    // A native that pushed guest frames (doClick runs its listeners) expects
    // them to run before its caller continues.
    if (thread && thread.closedEntryFrame && thread.callStack.peek() !== thread.closedEntryFrame
        && this.requestPark({ value: this.fromHost(kind, result, returnDesc) })) {
      return parkDummy(kind);
    }
    if (thread && thread.status !== 'runnable') {
      if (this.requestPark({ value: this.fromHost(kind, result, returnDesc) })) return parkDummy(kind);
      throw new ClosedWorldError(`closed world: host method ${where} asked thread ${thread.id} to ${thread.status}`);
    }
    if (this.sliceExpired() && this.requestPark({ value: this.fromHost(kind, result, returnDesc) })) {
      this.counters.preempted += 1;
      return parkDummy(kind);
    }
    return this.fromHost(kind, result, returnDesc);
  }

  // Module code runs a thread until it parks. A guest loop that never blocks
  // (a game loop running behind schedule never sleeps) would hold the event
  // loop and starve every other thread, so a thread that has run for a time
  // slice is parked at its next host call and goes back to the scheduler.
  sliceExpired() {
    return this.jspi && (this.capturePending || now() - this.sliceStart > SLICE_MS);
  }

  // JRE natives may return a bare JS array for a Java array result. The
  // interpreter tolerates that, but closed storage needs the array's type to
  // adopt it, and the declared return type is that type.
  fromHost(kind, result, returnDesc) {
    if (kind === 'A' && returnDesc && returnDesc[0] === '[' && result && typeof result === 'object'
        && typeof result.type !== 'string' && (Array.isArray(result) || ArrayBuffer.isView(result))) {
      result.type = returnDesc;
    }
    return this.fromJs(kind, result);
  }

  // Parking needs a suspendable stack with no JS frame between it and the
  // module: a promising scheduler entry, not a synchronous nested one.
  requestPark(request) {
    if (!this.jspi || !this.parkFlag || this.syncDepth !== 0 || !this.thread?.closedEntryFrame) return false;
    this.pendingPark = request;
    this.parkFlag.value = 1;
    return true;
  }

  // The suspending import behind every park check, one per result type.
  // A site inside capturable() parks through its own import, which is how a
  // park knows its frames can report themselves. Only the slow path differs.
  parkImport(kind, capturable = false) {
    const key = capturable ? `park:${kind}:capture` : `park:${kind}`;
    if (!this.imports.has(key)) {
      const world = this;
      this.imports.set(key, { field: key, params: capturable ? [VT.i32] : [], results: kind === 'V' ? [] : [WT[kind]],
        suspending: true, impl: capturable ? (proven) => world.park(kind, proven === 1) : () => world.park(kind) });
    }
    return key;
  }

  // Other threads enter the module while this one is parked; the depth
  // counter is per thread, so it comes back with the continuation.
  pollImport(kind) {
    const key = `poll:${kind}`;
    if (!this.imports.has(key)) {
      const world = this, value = kind === 'V' ? [] : [WT[kind]];
      this.imports.set(key, { field: key, params: [VT.i32, ...value], results: value, suspending: true,
        impl: (proven, result) => world.poll(kind, proven === 1, result) });
    }
    return key;
  }

  async poll(kind, proven, value) {
    const depth = this.getDepth(), thread = this.thread;
    if (!proven || !this.capturePending || this.syncDepth !== 0 || !thread?.closedEntryFrame) return value;
    try {
      const outcome = await this.yieldThread(thread, { kind, value });
      if (outcome?.capture) throw new WebAssembly.Exception(this.captureTag, []);
      if (outcome && 'thrown' in outcome) throw this.hostThrow(outcome.thrown);
      return value;
    } finally { this.setDepth(depth); }
  }

  get capturePending() { return this._capturePending; }
  set capturePending(value) {
    this._capturePending = value;
    if (this.pollGlobal) this.pollGlobal.value = value ? 1 : 0;
  }

  async park(kind, capturable = false) {
    const depth = this.getDepth();
    try { return await this.parkFor(kind, capturable); } finally { this.setDepth(depth); }
  }

  async parkFor(kind, capturable = false) {
    const request = this.pendingPark, thread = this.thread;
    this.pendingPark = null;
    this.parkFlag.value = 0;
    this.counters.parks = (this.counters.parks || 0) + 1;
    if (request.promise) {
      // An asynchronous native holds the scheduler, exactly as it does for
      // an interpreted caller: the tick that entered the module is pending.
      // A native can run guest frames above the entry frame (newInstance runs
      // the constructor); an exception they leave lands on the entry frame.
      const frame = thread.closedEntryFrame;
      frame.closedAwaiting = true;
      let value;
      try { value = await request.promise; } catch (error) { throw this.hostThrow(error); } finally {
        frame.closedAwaiting = undefined;
        this.thread = thread;
      }
      const outcome = frame.closedResumeWith;
      frame.closedResumeWith = undefined;
      if (outcome && 'thrown' in outcome) throw this.hostThrow(outcome.thrown);
      if (value === ASYNC_METHOD_SENTINEL) return this.frameResult(kind, thread);
      const result = this.fromHost(kind, value, request.returnDesc);
      if (thread.callStack.peek() !== frame) {
        const pushed = await this.yieldThread(thread);
        if (pushed && 'thrown' in pushed) throw this.hostThrow(pushed.thrown);
      }
      return result;
    }
    if (request.frameResult) return this.frameResult(request.frameResult, thread);
    if (request.invoke) return this.parkedInvoke(request, thread);
    if (request.init) return this.parkedInit(request.init, thread);
    for (;;) {
      const outcome = await this.yieldThread(thread, request.retry || !capturable ? null : { kind, value: request.value });
      if (outcome?.capture) throw new WebAssembly.Exception(this.captureTag, []);
      if (outcome && 'thrown' in outcome) throw this.hostThrow(outcome.thrown);
      if (!request.retry || request.retry()) return request.value;
    }
  }

  // ---- save states --------------------------------------------------------
  // A thread parked at a plain host call (a sleep, a wait, a time slice) can
  // leave the module: the park throws the capture tag, each invoke on the
  // Wasm stack reports its site and values, and the frames continue on the
  // bytecode tiers, whose calls re-enter the module at full speed. A thread
  // awaiting a Promise, a contended monitor or a call outside the module is
  // not at such a point; it is reported as pending and the caller retries on
  // a later tick.
  captureImport(kind) {
    const key = `cap:${kind}`;
    const world = this;
    const push = kind === 'site'
      ? (site) => { world.captureLog.push({ site: world.saveSites[site], values: [] }); }
      : (value) => { world.captureLog[world.captureLog.length - 1].values.push(world.toJsValue(kind, value)); };
    return this.pureImport(key, kind === 'site' ? [VT.i32] : [WT[kind]], [], push);
  }

  // Whether every thread can leave the module right now. A frame the module
  // waits on (a call outside it, a <clinit>) has an entry below it that can't.
  captureReady() {
    return this.jvm.threads.every((thread) => {
      const frame = thread.closedEntryFrame;
      return !frame || (!frame.closedOuterEntry && !thread.callStack.isEmpty() && thread.callStack.peek() === frame &&
        !!frame.closedPark && !!frame.closedPlainPark);
    });
  }

  // A restore abandons parked stacks, which is sound unless a host Promise
  // would later resume one.
  restoreReady() {
    return this.jvm.threads.every((thread) => {
      for (let frame = thread.closedEntryFrame; frame; frame = frame.closedOuterEntry) {
        if (frame.closedAwaiting || frame.closedTick) return false;
      }
      return true;
    });
  }

  afterRestore() {
    this.thread = null;
    this.pendingPark = null;
    if (this.parkFlag) this.parkFlag.value = 0;
    this.setDepth(0);
  }

  async captureThreads() {
    if (!this.saveStates) throw new ClosedWorldError('closed world: module was built without save states');
    let captured = 0, pending = 0;
    for (const thread of this.jvm.threads) {
      for (let frame = thread.closedEntryFrame; frame; frame = thread.closedEntryFrame) {
        if (thread.callStack.isEmpty() || thread.callStack.peek() !== frame || !frame.closedPark ||
            !frame.closedPlainPark) { pending += 1; break; }
        this.captureLog = [];
        frame.closedCapture = frame.closedPlainPark;
        frame.closedResumeWith = { capture: true };
        await this.resumeFrame(frame, thread);
        captured += 1;
      }
    }
    return { captured, pending };
  }

  // The entry frame becomes the outermost captured frame, keeping its place
  // and return wiring; frames the module called go above it.
  finishCapture(frame, thread) {
    const log = this.captureLog, parked = frame.closedCapture;
    this.captureLog = null;
    frame.closedCapture = undefined;
    frame.closedPlainPark = null;
    thread.closedEntryFrame = frame.closedOuterEntry;
    frame.closedOuterEntry = undefined;
    const Frame = (this.Frame ||= require('../../core/frame'));
    for (let i = log.length - 1; i >= 0; i--) {
      const { site, values } = log[i], record = this.entries.get(site.key);
      const target = i === log.length - 1 ? frame : new Frame(record.method);
      if (target !== frame) target.className = record.className;
      target.locals.fill(undefined);
      target.stack.clear();
      let next = 0;
      for (const [slot] of site.slots) target.locals[slot] = values[next++];
      for (const kind of site.stack) target.stack.push(kind ? values[next++] : undefined);
      target.pc = site.itemIdx + 1;
      if (record.loopEntry) target.closedLoopPc = record.loopEntry.pc - (target.method === record.loopEntry.method ? 0 : 1);
      if (record.synchronized) {
        // The module's wrapper holds one count, and its exit will not run. A
        // frame the scheduler entered holds a second one of its own; a frame
        // the module called takes the wrapper's over.
        const monitor = this.jvm.frameMonitorObject(target);
        if (target.monitorEntered) monitor.lockCount -= 1;
        target.monitorEntered = true;
        target.monitorOwnerThreadId = thread.id;
      }
      if (target !== frame) thread.callStack.push(target);
      if (i === 0 && parked.kind !== 'V') target.stack.push(this.toJsValue(parked.kind, parked.value));
    }
  }

  // A native pushed a guest frame: run it, then take its return value from
  // the entry frame's operand stack.
  async frameResult(kind, thread) {
    const entry = thread.closedEntryFrame;
    const outcome = await this.yieldThread(thread);
    if (outcome && 'thrown' in outcome) throw this.hostThrow(outcome.thrown);
    if (kind === 'V') return undefined;
    return this.fromJs(kind, entry.stack.isEmpty() ? null : entry.stack.pop());
  }

  // The callee runs as an ordinary frame above the parked entry frame; its
  // return value lands on the entry frame's operand stack, an exception that
  // reaches the entry frame comes back here (JVM.handleException).
  async parkedInvoke(request, thread) {
    const signature = request.invoke, entry = thread.closedEntryFrame;
    const Frame = (this.Frame ||= require('../../core/frame'));
    const frame = new Frame(signature.method);
    frame.className = signature.className;
    if (request.onStack) {
      // A synthetic invoke frame: the operands its one instruction pops.
      for (const value of request.args) frame.stack.push(value);
      frame.jitJsDisabled = true;
    } else {
      let slot = 0;
      signature.paramKinds.forEach((kind, i) => {
        frame.locals[slot] = request.args[i];
        slot += kind === 'J' || kind === 'D' ? 2 : 1;
      });
    }
    thread.callStack.push(frame);
    this.counters.slowCalls = (this.counters.slowCalls || 0) + 1;
    const outcome = await this.yieldThread(thread);
    if (outcome && 'thrown' in outcome) throw this.hostThrow(outcome.thrown);
    return signature.returnKind === 'V' ? undefined : this.fromJs(signature.returnKind, entry.stack.pop());
  }

  async parkedInit(className, thread) {
    const jvm = this.jvm;
    for (;;) {
      if (jvm.classInitializationState.get(className) === 'INITIALIZED') return;
      let pushed;
      try { pushed = await jvm.initializeClassIfNeeded(className, thread); } catch (error) { throw this.hostThrow(error); } finally { this.thread = thread; }
      if (!pushed) return;
      const outcome = await this.yieldThread(thread);
      if (outcome && 'thrown' in outcome) throw this.hostThrow(outcome.thrown);
    }
  }

  // JVM.handleException found the parked entry frame on top: the exception
  // came out of a frame the module was waiting for, so the module throws it.
  deliverException(frame, exception) {
    frame.closedResumeWith = { thrown: exception };
    return true;
  }

  // End this scheduler tick with the thread parked in the module; the next
  // tick that finds the entry frame on top resumes it.
  yieldThread(thread, plain = null) {
    const frame = thread.closedEntryFrame;
    return new Promise((resume) => {
      frame.closedPark = resume;
      frame.closedPlainPark = plain;
      endSegment(frame, PARKED);
    });
  }

  // A synchronous native call as an import: (receiver?, args...) -> result.
  nativeImport(key, native, descriptor, hasReceiver) {
    if (this.imports.has(key)) return key;
    // The standard currentThread native cannot suspend, push guest frames or
    // change thread state. Keep its time-slice poll, but avoid allocating an
    // argument array and testing the general host-result protocol on every
    // renderer/context lookup. Function identity preserves custom overrides.
    if (!hasReceiver && key === 'native:java/lang/Thread.currentThread()Ljava/lang/Thread;') {
      const threadJre = require('../../jre/java/lang/Thread');
      const implementation = this.jvm.jni?.builtinImplementationOf(native) || native;
      if (implementation === threadJre.staticMethods['currentThread()Ljava/lang/Thread;']) {
        const world = this;
        return this.siteImport(key, [], [VT.anyref], () => {
          const thread = world.thread || world.jvm.threads[world.jvm.currentThreadIndex];
          const value = world.runtime.toWasm(threadJre.ensureJavaThread(world.jvm, thread));
          if (world.sliceExpired() && world.requestPark({value})) {
            world.counters.preempted += 1;
            return null;
          }
          return value;
        }, {kind:'native', descriptor, hasReceiver});
      }
    }
    const { params, ret } = parseMethodDescriptor(descriptor);
    const kinds = params.map(kindOf), retKind = kindOf(ret);
    const wasmParams = [...(hasReceiver ? [VT.anyref] : []), ...kinds.map((k) => WT[k])];
    const world = this, jvm = this.jvm;
    const impl = (...wasmArgs) => {
      const receiver = hasReceiver ? world.runtime.toJs(wasmArgs[0]) : null;
      if (hasReceiver && (receiver === null || receiver === undefined)) throw { type: 'java/lang/NullPointerException', message: null };
      const offset = hasReceiver ? 1 : 0;
      const args = kinds.map((k, i) => world.toJsValue(k, wasmArgs[i + offset]));
      const result = native(jvm, receiver, args, world.thread);
      return world.hostResult(retKind, result, key, ret);
    };
    return this.siteImport(key, wasmParams, retKind === 'V' ? [] : [WT[retKind]], impl, {kind:'native', descriptor, hasReceiver});
  }

  // ---- admission ----------------------------------------------------------
  reportPreparation(phase, completed = null, total = null, current = null) {
    const progress = {phase, completed, total, current: typeof current === 'string' ? current.slice(0, 512) : null};
    this.preparation = progress;
    if (typeof this.jvm._reportPreparationProgress === 'function') this.jvm._reportPreparationProgress(progress);
    else try { this.jvm.onPreparationProgress?.({...progress}); } catch (_) {}
  }

  yieldPreparation() {
    if (now() - this.preparationYieldAt < 8) return null;
    const paints = hostPaintsBetweenTasks() && document.visibilityState !== 'hidden';
    return yieldToEventLoop(0, paints ? 'timer' : this.jvm.eventLoopYieldStrategy)
      .then(() => {this.preparationYieldAt = now();});
  }

  build(thread = null) {
    if (this.buildPromise) return this.buildPromise;
    this.building = true;
    this.buildPromise = Promise.resolve().then(() => this.buildModule(thread)).then(() => {
      this.built = true;
      this.building = false;
      this.reportPreparation('closed-ready', 1, 1);
    }, error => {
      this.building = false;
      this.reportPreparation('closed-failed');
      throw error;
    });
    return this.buildPromise;
  }

  async buildModule(thread = null) {
    this.reportPreparation('class-load', 0);
    if (typeof this.jvm.preloadClasspathClasses === 'function') {
      try { await this.jvm.preloadClasspathClasses(progress => this.reportPreparation(
        progress.tier || 'class-load', progress.completed, progress.total, progress.current),
      { scope: this.jvm.prepareScope }); } catch { /* referenced classes still load below */ }
    }
    await this.loadReferencedClasses();
    this.reportPreparation('closed-layout');
    await this.yieldPreparation();
    this.prepareClassTypes();
    this.knownClassLimit = this.computeKnownClassLimit();
    const candidates = [], methods = [];
    for (const className of Object.keys(this.jvm.classes)) {
      if (!this.isGuestClass(className)) continue;
      const ast = this.classAst(className);
      for (const item of ast.items) {
        if (item.type !== 'method') continue;
        const method = item.method;
        const key = `${className}.${method.name}${method.descriptor}`;
        methods.push({className, method, key});
      }
    }
    if (await preparationCache.restore(this, methods, thread)) return;
    this.reportPreparation('closed-analysis', 0, methods.length);
    for (let index = 0; index < methods.length; index++) {
      const {className, method, key} = methods[index];
      this.reportPreparation('closed-analysis', index, methods.length, key);
      const pending = this.yieldPreparation(); if (pending) await pending;
      const record = this.analyze(className, method, key);
      if (record) candidates.push(record);
    }
    this.reportPreparation('closed-analysis', methods.length, methods.length);
    this.addLoopEntries(candidates);
    for (const record of candidates) this.entries.set(record.key, record);
    // Greatest fixed point: drop methods that call something not admitted.
    // With JSPI such a call is a stub that runs the callee as an ordinary
    // frame (see slowCallStub), so nothing is dropped.
    for (let changed = !this.jspi; changed;) {
      changed = false;
      for (const [key, record] of this.entries) {
        const missing = [...record.calls].find((callee) => !this.entries.has(callee));
        if (missing) {
          this.entries.delete(key);
          this.rejected.set(key, `callee-not-admitted: ${missing}`);
          changed = true;
        }
      }
    }
    if (!this.entries.size) return;
    await this.assemble();
    this.reportPreparation('closed-initialize');
    if (thread) await this.initializeTrivialClasses(thread);
  }

  // A class with no <clinit> anywhere up its guest superclass chain has no
  // observable initialization, so initializing it early is invisible to Java.
  // Doing so keeps it from holding an admitted closure back from readiness.
  async initializeTrivialClasses(thread) {
    const wanted = new Set();
    for (const record of this.entries.values()) for (const c of this.readinessClasses(record)) wanted.add(c);
    const trivial = (name, seen = new Set()) => {
      if (seen.has(name)) return true;
      seen.add(name);
      if (this.jvm.classInitializationState.get(name) === 'INITIALIZED') return true;
      if (!this.isGuestClass(name)) return false;
      const ast = this.classAst(name);
      if (ast.items.some((item) => item.type === 'method' && item.method.name === '<clinit>')) return false;
      return !ast.superClassName || trivial(ast.superClassName, seen) || !!(this.jvm.jre && this.jvm.jre[ast.superClassName]);
    };
    for (const name of wanted) {
      if (!trivial(name)) continue;
      if (this.jvm.classInitializationState.get(name) === 'INITIALIZED') continue;
      try {
        const pushed = await this.jvm.initializeClassIfNeeded(name, thread);
        if (pushed) throw new ClosedWorldError(`closed world: trivial class ${name} pushed an initializer`);
      } catch (error) {
        if (error instanceof ClosedWorldError) throw error;
      }
    }
  }

  // Load the classes admitted code may reference (without initializing them),
  // so admission sees every implementation and layout it needs.
  async loadReferencedClasses() {
    const jvm = this.jvm;
    const done = new Set();
    for (let round = 0; round < 64; round++) {
      const wanted = new Set();
      for (const className of Object.keys(jvm.classes)) {
        if (done.has(className) || !this.isGuestClass(className)) continue;
        done.add(className);
        const ast = this.classAst(className);
        if (ast.superClassName) wanted.add(ast.superClassName);
        for (const iface of ast.interfaces || []) wanted.add(iface);
        for (const item of ast.items) {
          if (item.type !== 'method') continue;
          const code = item.method.attributes?.find((a) => a.type === 'code')?.code;
          for (const codeItem of code?.codeItems || []) {
            const arg = codeItem.instruction?.arg;
            if (Array.isArray(arg) && typeof arg[1] === 'string') wanted.add(arg[1]);
            else if (typeof arg === 'string' && /^[A-Za-z_$][\w$/]*$/.test(arg) && arg.includes('/')) wanted.add(arg);
          }
        }
      }
      const missing = [...wanted].filter((name) => name && !name.startsWith('[') && !jvm.classes[name] && !(jvm.jre && jvm.jre[name]));
      if (!missing.length) break;
      for (const name of missing) {
        try { await jvm.loadClassByName(name); } catch { /* absent classes leave their users rejected */ }
      }
    }
  }

  reject(key, reason) {
    this.rejected.set(key, reason);
    return null;
  }

  // A captured frame continues on the bytecode tiers, and a game loop never
  // returns, so without a way back every later call would cross into the
  // module from outside. Each listed loop therefore gets a second entry: a
  // copy of the method whose first instruction jumps to the outermost loop
  // head, taking every local as a parameter in its own slot. It is an ordinary
  // method to the rest of the pipeline, and a frame moves onto it at the head.
  addLoopEntries(candidates) {
    if (!this.saveMethods || !this.jspi) return;
    for (const record of [...candidates]) {
      if (!this.saveMethods.has(record.key) || record.synchronized) continue;
      const loop = this.loopEntryFor(record);
      if (loop) candidates.push(loop);
    }
  }

  loopEntryFor(record) {
    const built = this.loopMethod(record);
    if (!built) return null;
    const loop = this.analyze(record.className, built.method, built.key, { forceSaveStates: true });
    if (!loop) return null;
    this.linkLoopEntry(record, loop, built);
    return loop;
  }

  linkLoopEntry(record, loop, { method, key, pc }) {
    this.saveMethods.add(key);
    record.loopEntry = loop.loopEntry = { method, pc, record: loop };
  }

  // Derived only from the method, so a cached module gets the same copy back.
  loopMethod(record) {
    const { method, className } = record;
    const code = method.attributes.find((a) => a.type === 'code').code;
    const items = code.codeItems, labels = new Map();
    items.forEach((item, index) => { if (item.labelDef) labels.set(item.labelDef.replace(/:$/, ''), index); });
    let header = -1, span = 0;
    items.forEach((item, index) => {
      const op = item.instruction?.op;
      if (!op || !(op.startsWith('goto') || op.startsWith('if'))) return;
      const target = labels.get(String(item.instruction.arg));
      if (target !== undefined && target <= index && index - target > span) { header = target; span = index - target; }
    });
    if (header < 0) return null;
    let fn;
    try {
      fn = buildSsa({ codeItems: items, exceptionTable: code.exceptionTable || [], method, className },
        { slotDefsAt: (index) => index === header });
    } catch { return null; }
    if (fn.rejected || fn.depthBefore.get(header) !== 0) return null;
    const defs = fn.slotDefsBefore?.get(header) || new Map(), params = [];
    for (let slot = 0, size = parseInt(code.localsSize, 10); slot < size;) {
      const kind = defs.get(slot)?.kind;
      if (kind === 'A') params.push(slot === 0 && !record.isStatic ? `L${className};` : 'Ljava/lang/Object;');
      else params.push(kind === 'J' || kind === 'F' || kind === 'D' ? kind : 'I');
      slot += kind === 'J' || kind === 'D' ? 2 : 1;
    }
    const descriptor = `(${params.join('')})${method.descriptor.slice(method.descriptor.indexOf(')') + 1)}`;
    const name = `${method.name}$loop`, jump = { instruction: { op: 'goto', arg: items[header].labelDef.replace(/:$/, '') } };
    const copy = { name, descriptor, flags: [...flagsOf(method).filter((flag) => flag !== 'static'), 'static'],
      attributes: [{ type: 'code', code: { ...code, codeItems: [jump, ...items.map((item) => ({ ...item }))] } }] };
    return { method: copy, key: `${className}.${name}${descriptor}`, pc: header + 1 };
  }

  // At the loop head of a frame the module's loop entry can take over.
  enterLoop(frame, thread) {
    const loop = this.entryByMethod.get(frame.method)?.loopEntry;
    const here = frame.closedLoopPc;
    frame.closedLoopPc = undefined;
    if (!loop || frame.pc !== here || frame.stack.items.length || this.debugging() || !this.isReady(loop.record)) return null;
    if (frame.method !== loop.method) {
      const code = loop.method.attributes[0].code;
      frame.method = loop.method;
      frame.instructions = code.codeItems;
      frame.exceptionTable = code.exceptionTable || [];
      frame.pc = loop.pc;
    }
    const { paramKinds } = loop.record, args = new Array(paramKinds.length);
    for (let i = 0, slot = 0; i < paramKinds.length; i++) {
      args[i] = this.fromJs(paramKinds[i], frame.locals[slot]);
      slot += paramKinds[i] === 'J' || paramKinds[i] === 'D' ? 2 : 1;
    }
    this.counters.loopEntries = (this.counters.loopEntries || 0) + 1;
    return this.enterSuspendable(frame, thread, loop.record, args);
  }

  analyze(className, method, key, opts = null) {
    const flags = flagsOf(method);
    if (flags.includes('native') || flags.includes('abstract')) return null;
    const code = method.attributes?.find((a) => a.type === 'code')?.code;
    if (!code) return this.reject(key, 'no-code');
    const items = code.codeItems || [];
    const table = code.exceptionTable || [];
    let ranges = [];
    if (table.length) {
      try { ranges = resolveHandlerRanges(items, table); } catch { return this.reject(key, 'handler-ranges'); }
      const end = items.length;
      for (const range of ranges) {
        if (range.startItemIdx === undefined || range.startItemIdx === null) return this.reject(key, 'handler-range-start');
        if (range.endItemIdx === undefined || range.endItemIdx === null) range.endItemIdx = end;
      }
    }
    for (let i = 0; i < items.length; i++) {
      const inst = items[i].instruction;
      const op = typeof inst === 'string' ? inst : inst?.op;
      if (REJECT_OPS.has(op)) return this.reject(key, `op:${op}`);
    }
    let fn;
    try {
      let covered;
      if (ranges.length === 1) {
        const s = ranges[0].startItemIdx, e = ranges[0].endItemIdx;
        covered = (item, op) => item >= s && item < e && (op === 'frem' || op === 'drem' || mayThrowOp(op));
      } else if (ranges.length > 1) {
        const mask = new Uint8Array(items.length);
        for (let r = 0; r < ranges.length; r++) {
          const s = Math.max(0, ranges[r].startItemIdx);
          const e = Math.min(items.length, ranges[r].endItemIdx);
          mask.fill(1, s, e);
        }
        covered = (item, op) => mask[item] === 1 && (op === 'frem' || op === 'drem' || mayThrowOp(op));
      }
      const captureSlotState = !!(this.saveStates && (!this.saveMethods || opts?.forceSaveStates || this.saveMethods.has(key)));
      fn = buildSsa({ codeItems: items, exceptionTable: table, method, className }, {
        slotDefsAt: covered,
        handlerEntries: ranges,
        trackDepthBefore: false,
        trackStackKinds: false,
        trackSlotDefs: false,
        captureSlotState,
      });
    } catch (error) {
      return this.reject(key, `ssa-error: ${error.message}`);
    }
    if (fn.rejected) return this.reject(key, `ssa: ${fn.rejected}`);
    const { params, ret } = parseMethodDescriptor(method.descriptor);
    const isStatic = isStaticMethod(method);
    const record = {
      key, className, method, fn, isStatic,
      paramKinds: [...(isStatic ? [] : ['A']), ...params.map(kindOf)],
      paramDescriptors: params,
      paramReprs: [...(isStatic ? [] : [this.reprOfClass(className)]), ...params.map((p) => this.reprOfDescriptor(p))],
      returnKind: kindOf(ret),
      returnRepr: this.reprOfDescriptor(ret),
      plan: new Map(),
      calls: new Set(),
      initClasses: new Set(),
      synchronized: flags.includes('synchronized'),
      handlerEntries: null,
      handlerBlocks: null,
    };
    if (table.length) {
      const end = (code.codeItems || []).length;
      record.handlerEntries = fn.handlerEntries.map((h) => (h.endItemIdx === undefined || h.endItemIdx === null ? Object.assign(h, { endItemIdx: end }) : h));
      record.handlerBlocks = new Map();
      for (const block of fn.blocks) {
        if (!block.isHandlerEntry) continue;
        for (const h of block.handlers) record.handlerBlocks.set(h, block.id);
      }
      if (record.handlerEntries.some((h) => !record.handlerBlocks.has(h))) return this.reject(key, 'handler-block');
    }
    if (record.synchronized && isStatic) {
      const mirror = this.jvm.getClassObjectSync?.(className);
      if (!mirror) return this.reject(key, 'synchronized-static-mirror');
      record.lockGlobal = this.globalImport(`kc:${className}`, [VT.externref], false, mirror, {kind:'class', name:className});
    }
    try {
      for (const blockId of fn.reachable) {
        for (const node of fn.blocks[blockId].body) this.planNode(record, node);
      }
    } catch (error) {
      if (error instanceof Unsupported) return this.reject(key, error.message);
      throw error;
    }
    return record;
  }

  where(record, node) { return `${record.key}@${node.pc ?? '?'}`; }

  planNode(record, node) {
    const op = node.op, imm = node.imm, plan = record.plan;
    switch (op) {
      case 'getfield': case 'putfield': {
        const [, owner, [name, descriptor]] = imm;
        const layout = this.runtime.layout(owner);
        if (!layout) {
          // JRE objects and other host-shaped storage: the interpreter's own
          // field handler, one import per site.
          plan.set(node.id, this.hostFieldPlan(op, imm, kindOf(descriptor)));
          return;
        }
        let declaring = owner, field = null;
        for (let current = owner; current && !field; current = this.classAst(current)?.superClassName) {
          field = layout.byKey.get(`${current}.${name}`) || null;
          declaring = current;
        }
        if (!field) throw new Unsupported(`field-unresolved: ${owner}.${name}`);
        const reference = field.index !== undefined;
        if (reference && !this.classTypes.has(declaring)) throw new Unsupported(`field-without-class-type: ${declaring}.${name}`);
        plan.set(node.id, {
          kind: op === 'getfield' ? 'field-get' : 'field-put', reference,
          index: field.index, offset: field.offset, slotKind: field.kind, valueKind: kindOf(descriptor), declaring,
          // Reference fields are fields of the declaring class's struct.
          structType: reference ? this.classTypes.get(declaring).key : null,
          structIndex: reference ? OBJ_FIELDS.length + field.index : null,
          fieldRepr: reference ? this.reprOfDescriptor(descriptor) : null,
          spillFn: reference ? null : this.primitiveSpillFieldImport(op, field, kindOf(descriptor)),
        });
        return;
      }
      case 'getstatic': case 'putstatic': {
        const [, owner, [name, descriptor]] = imm;
        const declaring = this.staticFieldOwner(owner, name, descriptor);
        if (!declaring) throw new Unsupported(`static-unresolved: ${owner}.${name}`);
        const store = this.staticStore(declaring);
        if (!store || typeof store.cell !== 'function') throw new Unsupported(`static-store: ${declaring}`);
        const cell = store.cell(`${name}:${descriptor}`);
        if (!cell.closedGlobal) throw new Unsupported(`static-not-closed: ${declaring}.${name}`);
        const valueKind = kindOf(descriptor);
        const valtype = cell.closedType === 'anyref' ? this.wasmType('A', this.reprOfDescriptor(descriptor)) : [WT[valueKind]];
        const global = this.staticGlobal(`s:${declaring}.${name}:${descriptor}`, valtype, cell, {owner:declaring, name, descriptor});
        record.initClasses.add(declaring);
        plan.set(node.id, { kind: op === 'getstatic' ? 'static-get' : 'static-put', global, valueKind,
          initClass: this.initCheckFor(record, declaring) });
        return;
      }
      case 'invokestatic': case 'invokespecial': case 'invokevirtual': case 'invokeinterface':
        this.planInvoke(record, node);
        return;
      case 'new': {
        const className = imm;
        if (!this.jvm.classes[className] && !(this.jvm.jre && this.jvm.jre[className])) {
          // The interpreter throws NoClassDefFoundError when this executes.
          plan.set(node.id, { kind: 'import', argKinds: [], fn: this.throwingImport(`nocls:${className}`, [], [VT.anyref],
            'java/lang/NoClassDefFoundError', className) });
          return;
        }
        if (this.isGuestClass(className) && !this.runtime.layout(className)) throw new Unsupported(`new-without-layout: ${className}`);
        record.initClasses.add(className);
        const fn = this.allocationImport('object', className);
        plan.set(node.id, { kind: 'import', fn, argKinds: [], initClass: this.initCheckFor(record, className) });
        return;
      }
      case 'newarray': {
        const atype = typeof imm === 'number' ? NEWARRAY[imm] : imm;
        const fn = this.allocationImport('primitive', atype);
        plan.set(node.id, { kind: 'import', fn, argKinds: ['I'] });
        return;
      }
      case 'anewarray': {
        const fn = this.allocationImport('reference', imm);
        plan.set(node.id, { kind: 'import', fn, argKinds: ['I'] });
        return;
      }
      case 'multianewarray': {
        const className = Array.isArray(imm) ? imm[0] : imm;
        const dims = node.args.length;
        const fn = this.allocationImport('multi', className, dims);
        plan.set(node.id, { kind: 'import', fn, argKinds: new Array(dims).fill('I') });
        return;
      }
      case 'monitorenter': case 'monitorexit': {
        const name = op === 'monitorenter' ? 'menter' : 'mexit';
        plan.set(node.id, { kind: 'import', fn: this.hostImport(name, [VT.anyref], []), argKinds: ['A'] });
        return;
      }
      case 'checkcast': case 'instanceof':
        plan.set(node.id, this.planTypeTest(record, node, op === 'checkcast'));
        return;
      case 'ldc': case 'ldc_w': {
        if (typeof imm === 'string' || imm instanceof String) {
          const text = String(imm);
          const key = `ks:${text}`;
          const global = this.globalImports.has(key) ? key
            : this.globalImport(key, [VT.externref], false, this.jvm.internString(text), {kind:'string', value:text});
          plan.set(node.id, { kind: 'constant-global', global });
          return;
        }
        if (Array.isArray(imm) && imm[0] === 'Class') {
          const key = `kc:${imm[1]}`;
          let global = key;
          if (!this.globalImports.has(key)) {
            const mirror = this.jvm.getClassObjectSync?.(imm[1]);
            if (!mirror) throw new Unsupported(`ldc-class: ${imm[1]}`);
            global = this.globalImport(key, [VT.externref], false, mirror, {kind:'class', name:imm[1]});
          }
          plan.set(node.id, { kind: 'constant-global', global });
          return;
        }
        return;
      }
      default:
        return;
    }
  }

  planInvoke(record, node) {
    const op = node.op;
    const [, owner, [name, descriptor]] = node.imm;
    const { params, ret } = parseMethodDescriptor(descriptor);
    const argKinds = [...(op === 'invokestatic' ? [] : ['A']), ...params.map(kindOf)];
    const returnKind = kindOf(ret);
    const where = this.where(record, node);
    if (op === 'invokestatic' && (owner === 'java/lang/Math' || owner === 'java/lang/StrictMath') &&
        !this.jvm.jreOverridden?.has(`${owner}.${name}${descriptor}`)) {
      const intrinsic = this.mathIntrinsic(name, descriptor);
      if (intrinsic) { record.plan.set(node.id, { ...intrinsic, argKinds }); return; }
    }
    if (op === 'invokestatic' || op === 'invokespecial') {
      if (op === 'invokespecial' && name === '<init>' && owner === 'java/lang/Object') {
        record.plan.set(node.id, { kind: 'noop' });
        return;
      }
      const target = this.resolveFrom(owner, name, descriptor, op === 'invokestatic');
      if (!target) {
        const missingClass = !this.jvm.classes[owner] && !(this.jvm.jre && this.jvm.jre[owner]);
        record.plan.set(node.id, { kind: 'import', argKinds, fn: this.throwingImport(`nomethod:${owner}.${name}${descriptor}`,
          argKinds.map((k) => WT[k]), returnKind === 'V' ? [] : [WT[returnKind]],
          missingClass ? 'java/lang/NoClassDefFoundError' : 'java/lang/NoSuchMethodError',
          missingClass ? owner : `${owner}.${name}${descriptor}`) });
        return;
      }
      if (op === 'invokestatic') record.initClasses.add(target.owner);
      const initClass = op === 'invokestatic' ? this.initCheckFor(record, target.owner) : null;
      if (target.native) {
        this.rejectAsyncNative(target.native, `${target.owner}.${name}${descriptor}`);
        const fn = this.nativeImport(`native:${target.owner}.${name}${descriptor}`, target.native, descriptor, op !== 'invokestatic');
        record.plan.set(node.id, { kind: 'import', fn, argKinds, initClass });
        return;
      }
      if (!this.isGuestClass(target.owner)) throw new Unsupported(`invoke-nonguest: ${target.owner}.${name}`);
      if (this.jspi && target.method && flagsOf(target.method).includes('native')) {
        // A guest native (JNI registry): the interpreter's invoke resolves it.
        const siteId = this.sites.push({ where, target: `${owner}.${name}${descriptor}`,
          invoke: { op, imm: node.imm, className: record.className, argKinds, returnKind } }) - 1;
        record.plan.set(node.id, { kind: 'bytecode-invoke', fn: this.bytecodeInvokeImport(argKinds, returnKind), siteId, argKinds, initClass });
        return;
      }
      const calleeKey = `${target.owner}.${name}${descriptor}`;
      record.calls.add(calleeKey);
      record.plan.set(node.id, { kind: 'call', fn: `m:${calleeKey}`, argKinds, initClass,
        nullCheckReceiver: op === 'invokespecial' && name !== '<init>' });
      return;
    }
    // invokevirtual / invokeinterface: class-hierarchy analysis over loaded
    // concrete guest classes; host receivers allowed when the static type
    // admits JRE instances.
    const hostCapable = !this.isGuestClass(owner);
    this._ensureHierarchyCaches();
    const armsKey = `${owner}\0${name}\0${descriptor}`;
    let resolvedArms = this._virtualArmsCache.get(armsKey);
    if (!resolvedArms) {
      const arms = new Map();
      const calls = [];
      let asyncSites = 0;
      let errorMessage = null;
      const subclasses = this._subclassIdsRef(owner);
      for (let i = 0; i < subclasses.length; i++) {
        const { name: className, id } = subclasses[i];
        const impl = this.resolveVirtual(className, name, descriptor);
        if (!impl) { errorMessage = `virtual-unresolved: ${className}.${name}${descriptor}`; break; }
        let fn;
        if (impl.native) {
          if (impl.native.constructor && impl.native.constructor.name === 'AsyncFunction') {
            if (!this.optimisticAsync) { errorMessage = `async-native: ${impl.owner}.${name}${descriptor}`; break; }
            asyncSites++;
          }
          fn = this.nativeImport(`native:${impl.owner}.${name}${descriptor}`, impl.native, descriptor, true);
        } else {
          if (!this.isGuestClass(impl.owner)) { errorMessage = `virtual-nonguest: ${impl.owner}.${name}`; break; }
          const calleeKey = `${impl.owner}.${name}${descriptor}`;
          fn = `m:${calleeKey}`;
          if (!arms.has(fn)) calls.push(calleeKey);
        }
        let ids = arms.get(fn);
        if (!ids) { ids = []; arms.set(fn, ids); }
        ids.push(id);
      }
      resolvedArms = errorMessage
        ? { errorMessage }
        : { targets: [...arms].map(([fn, classIds]) => ({ fn, classIds })), calls, asyncSites };
      this._virtualArmsCache.set(armsKey, resolvedArms);
    }
    if (resolvedArms.errorMessage) throw new Unsupported(resolvedArms.errorMessage);
    if (resolvedArms.asyncSites) this.optimisticAsyncSites = (this.optimisticAsyncSites || 0) + resolvedArms.asyncSites;
    for (let i = 0; i < resolvedArms.calls.length; i++) record.calls.add(resolvedArms.calls[i]);
    // Every arm resolves to a known implementation. A wide class hierarchy
    // changes dispatch size, not whether the caller can execute in Wasm.
    const siteId = this.sites.push({ where, target: `${owner}.${name}${descriptor}`,
      invoke: { op, imm: node.imm, className: record.className, argKinds, returnKind } }) - 1;
    // With JSPI, a receiver the module has no code for (a class newer than
    // the module, a lambda, any host object without a native) runs this very
    // instruction in an ordinary frame while the caller is parked.
    const fallbackFn = this.jspi ? this.bytecodeInvokeImport(argKinds, returnKind) : null;
    let hostFn = null;
    if (hostCapable) {
      // The static owner's own native (if any) is what most host receivers run.
      for (let current = owner; current;) {
        const native = this.jvm._jreFindMethod?.(current, name, descriptor);
        if (native) { this.rejectAsyncNative(native, `${current}.${name}${descriptor}`); break; }
        current = this.jvm.jre?.[current]?.super || this.classAst(current)?.superClassName || null;
      }
      hostFn = this.virtualHostImport(owner, name, descriptor, argKinds, returnKind, siteId, !!fallbackFn);
    }
    record.plan.set(node.id, {
      kind: 'virtual', argKinds, returnKind, siteId, hostFn, fallbackFn,
      targets: resolvedArms.targets,
    });
  }

  virtualHostImport(owner, name, descriptor, argKinds, returnKind, siteId, fallbackFn) {
    const key = `vhost:${owner}.${name}${descriptor}`;
    if (this.imports.has(key)) return key;
    const { params } = parseMethodDescriptor(descriptor);
    const world = this;
    const { resolveVirtualHost } = this;
    const { runtimeClassName } = (this.objectInstructions ||= require('../../instructions/object'));
    // Resolution depends only on the receiver's class.
    const byClass = new Map();
    return this.siteImport(key, argKinds.map((k) => WT[k]),
      returnKind === 'V' ? [] : [WT[returnKind]], (...wasmArgs) => {
        const receiver = world.runtime.toJs(wasmArgs[0]);
        if (receiver === null || receiver === undefined) throw { type: 'java/lang/NullPointerException', message: null };
        const className = runtimeClassName(receiver);
        let native = byClass.get(className);
        if (native === undefined) {
          native = resolveVirtualHost.call(world, receiver, owner, name, descriptor);
          if (className !== undefined) byClass.set(className, native);
        }
        if (!native) {
          if (fallbackFn) return world.parkBytecodeInvoke(siteId, wasmArgs);
          throw new ClosedWorldError(`closed world: no host implementation of ${owner}.${name}${descriptor} for ${className}`);
        }
        const args = params.map((p, i) => world.toJsValue(kindOf(p), wasmArgs[i + 1]));
        const result = native(world.jvm, receiver, args, world.thread);
        return world.hostResult(returnKind, result, `${owner}.${name}${descriptor}`, descriptor.slice(descriptor.lastIndexOf(')') + 1));
      }, {kind:'virtual-host', owner, name, descriptor, argKinds, returnKind, siteId, fallback:!!fallbackFn});
  }

  // java.lang.Math/StrictMath without the shim adapter. Native Wasm where
  // the operation is bit-exact with Java (IEEE abs/min/max/sqrt/floor/ceil/
  // rint, integer abs/min/max); otherwise the JS Math builtin imported
  // directly, which is the function every other jvm.js tier already uses.
  mathIntrinsic(name, descriptor) {
    const native = {
      'sqrt(D)D': 'f64.sqrt', 'abs(F)F': 'f32.abs', 'abs(D)D': 'f64.abs', 'floor(D)D': 'f64.floor',
      'ceil(D)D': 'f64.ceil', 'rint(D)D': 'f64.nearest', 'min(FF)F': 'f32.min', 'max(FF)F': 'f32.max',
      'min(DD)D': 'f64.min', 'max(DD)D': 'f64.max', 'abs(I)I': 'i32.abs', 'abs(J)J': 'i64.abs',
      'min(II)I': 'i32.min', 'max(II)I': 'i32.max', 'min(JJ)J': 'i64.min', 'max(JJ)J': 'i64.max',
    }[name + descriptor];
    if (native) return { kind: 'intrinsic', op: native };
    if ((name === 'sin' || name === 'cos') && descriptor === '(D)D') {
      // fdlibm in Wasm (fdlibm.js), bit-identical to the JS builtin; huge
      // arguments still reach the builtin through the pure import.
      this.pureImport(`math:${name}`, [VT.f64], [VT.f64], Math[name], {kind:'math', name});
      (this.trigFunctions ||= new Set()).add(name);
      return { kind: 'call', fn: `fdlibm:${name}` };
    }
    const unary = ['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'exp', 'log', 'log10', 'cbrt', 'sinh', 'cosh', 'tanh', 'expm1', 'log1p'];
    const binary = ['atan2', 'pow', 'hypot'];
    if (descriptor === '(D)D' && unary.includes(name)) {
      return { kind: 'import', fn: this.pureImport(`math:${name}`, [VT.f64], [VT.f64], Math[name], {kind:'math', name}) };
    }
    if (descriptor === '(DD)D' && binary.includes(name)) {
      return { kind: 'import', fn: this.pureImport(`math:${name}`, [VT.f64, VT.f64], [VT.f64], Math[name], {kind:'math', name}) };
    }
    return null;
  }

  resolveVirtualHost(receiver, owner, name, descriptor) {
    const { runtimeClassName } = (this.objectInstructions ||= require('../../instructions/object'));
    const className = runtimeClassName(receiver);
    let current = className || owner;
    while (current) {
      const native = this.jvm._jreFindMethod(current, name, descriptor);
      if (native) return native;
      const data = this.jvm.classes[current];
      current = this.jvm.jre?.[current]?.super || data?.ast?.classes?.[0]?.superClassName || null;
    }
    // java/lang/Object methods on strings and other host values.
    return this.jvm._jreFindMethod('java/lang/Object', name, descriptor) || null;
  }

  bytecodeInvokeImport(argKinds, returnKind) {
    const world = this;
    const key = `vslow:${argKinds.join('')}:${returnKind}`;
    if (this.imports.has(key)) return key;
    return this.siteImport(key, [VT.i32, ...argKinds.map((k) => WT[k])], returnKind === 'V' ? [] : [WT[returnKind]],
      (siteId, ...wasmArgs) => world.parkBytecodeInvoke(siteId, wasmArgs),
      { kind: 'bytecode-invoke', argKinds, returnKind });
  }

  // Park, then run the site's own invoke instruction in a one-instruction
  // frame: the interpreter dispatches on the receiver exactly as it would
  // for any caller, and its result comes back to the parked module.
  parkBytecodeInvoke(siteId, wasmArgs) {
    const site = this.sites[siteId], { argKinds, returnKind } = site.invoke;
    const signature = site.invokeSignature ||= this.bytecodeInvokeSignature(site.invoke);
    const args = argKinds.map((k, i) => this.toJsValue(k, wasmArgs[i]));
    if (!this.requestPark({ invoke: signature, args, onStack: true })) {
      throw new ClosedWorldError(`closed world: no module code for ${site.target} at ${site.where} and this entry cannot park`);
    }
    return parkDummy(returnKind);
  }

  bytecodeInvokeSignature({ op, imm, className, argKinds, returnKind }) {
    const ret = { V: 'return', I: 'ireturn', J: 'lreturn', F: 'freturn', D: 'dreturn', A: 'areturn' }[returnKind];
    const method = {
      name: `<closed-invoke ${imm[2][0]}>`, descriptor: '()V', flags: ['static', 'synthetic'],
      attributes: [{ type: 'code', code: {
        localsSize: '0', stackSize: String(argKinds.length + 2),
        codeItems: [{ labelDef: 'L0:', instruction: { op, arg: imm } }, { labelDef: 'L1:', instruction: ret }],
        exceptionTable: [],
      } }],
    };
    return { key: method.name, className, method, isStatic: true, synthetic: true, paramKinds: argKinds, returnKind };
  }

  planTypeTest(record, node, isCast) {
    const target = node.imm;
    const siteId = this.sites.push({ where: this.where(record, node), target }) - 1;
    if (target === 'java/lang/Object') return { kind: isCast ? 'checkcast' : 'instanceof', always: true, siteId };
    if (/^\[[ZBCSIJFD]$/.test(target)) {
      return { kind: isCast ? 'checkcast' : 'instanceof', primitiveKind: require('./representation').KIND[target], siteId };
    }
    const hostFn = this.instanceOfImport(target);
    const plan = { kind: isCast ? 'checkcast' : 'instanceof', hostFn, siteId };
    if (this.isGuestClass(target)) {
      // A class target tests the receiver's struct type, which every later
      // subclass type extends; an interface target lists the implementing
      // classes loaded now. Either way a closed object of a class this
      // module never saw, or a guest object that is not closed storage (the
      // heap was spent), is answered by JS rather than taken as a miss.
      plan.knownClassLimit = this.knownClassLimit;
      const classType = this.classTypes.get(target);
      if (classType) return { ...plan, structType: classType.key };
      const classIds = this._subclassIdsRef(target).map((c) => c.id);
      if (classIds.length <= 32) return { ...plan, classIds };
    }
    return plan;
  }

  instanceOfImport(target) {
    const key = `isa:${target}`;
    if (this.imports.has(key)) return key;
    const jvm = this.jvm, runtime = this.runtime;
    const { runtimeClassName } = (this.objectInstructions ||= require('../../instructions/object'));
    return this.siteImport(key, [VT.anyref], [VT.i32], (value) => {
      const object = runtime.toJs(value);
      return object !== null && object !== undefined && jvm.isInstanceOfSync(runtimeClassName(object), target) ? 1 : 0;
    }, {kind:'instanceof', target});
  }

  allocationImport(kind, name, dims = 1) {
    const key = kind === 'object' ? `new:${name}`
      : kind === 'primitive' ? `newarray:${name}`
      : kind === 'reference' ? `anewarray:${name}`
      : kind === 'multi' ? `multianewarray:${name}:${dims}` : null;
    if (key && this.imports.has(key)) return key;
    const binding = {kind:'allocation', allocation:kind, name, dims};
    if (kind === 'object') return this.siteImport(key, [], [VT.anyref],
      () => this.runtime.toWasm(this.jit.allocateObject(name)), binding);
    if (kind === 'primitive') {
      const desc = {boolean:'[Z', byte:'[B', char:'[C', short:'[S', int:'[I', long:'[J', float:'[F', double:'[D'}[name];
      return this.siteImport(key, [VT.i32], [VT.anyref],
        count => this.runtime.newPrimitiveArray(desc,count), binding);
    }
    if (kind === 'reference') return this.siteImport(key, [VT.i32], [VT.anyref],
      count => this.runtime.toWasm(require('../../instructions/object').allocReferenceArray(this.jvm,name,count)), binding);
    if (kind === 'multi') return this.siteImport(key, new Array(dims).fill(VT.i32), [VT.anyref],
      (...counts) => this.runtime.toWasm(require('../../instructions/object').allocMultiArray(this.jvm,name,counts)), binding);
    throw new Error('Unknown cached allocation: '+kind);
  }

  // Class ids below the limit belong to guest classes loaded when the module
  // was built (or to JRE classes, which no guest type test accepts); a class
  // loaded later gets an id at or above it.
  computeKnownClassLimit() {
    for (const name of Object.keys(this.jvm.classes)) this.classId(name);
    const indices = this.jvm._classIndices;
    let limit = indices.size;
    for (const [name, id] of indices) {
      if (id < limit && name[0] !== '[' && !this.jvm.classes[name] && !(this.jvm.jre && this.jvm.jre[name])) limit = id;
    }
    return limit;
  }

  // An operation whose execution throws a linkage error, like the interpreter.
  throwingImport(key, params, results, type, message) {
    const tag = this.tag;
    return this.siteImport(key, params, results, () => { throw new WebAssembly.Exception(tag, [{ type, message }]); }, {kind:'throw', type, message});
  }

  // Resolved primitive fields on a typed spilled object need no interpreter lookup.
  primitiveSpillFieldImport(op, field, valueKind) {
    const key = field.key, put = op === 'putfield';
    const importKey = `spillfield:${op}:${key}`;
    if (this.imports.has(importKey)) return importKey;
    return this.pureImport(importKey, put ? [VT.externref, WT[valueKind]] : [VT.externref],
      put ? [] : [WT[valueKind]], put
        ? (wrapper, value) => { wrapper.fields[key] = value; }
        : wrapper => wrapper.fields[key], {kind:'spill-field', op, key, valueKind});
  }

  hostFieldPlan(op, imm, valueKind) {
    const handlers = (this.objectInstructions ||= require('../../instructions/object'));
    const handler = handlers[op], instruction = { op, arg: imm }, jvm = this.jvm, world = this;
    const items = [];
    const frame = { stack: { items, pop: () => items.pop(), push: (v) => { items.push(v); }, isEmpty: () => !items.length } };
    const key = `hostfield:${op}:${imm[1]}.${imm[2][0]}`;
    if (op === 'getfield') {
      return { kind: 'import', argKinds: ['A'], fn: this.siteImport(key, [VT.anyref], [WT[valueKind]], (object) => {
        items.length = 0;
        items.push(world.runtime.toJs(object));
        handler(frame, instruction, jvm);
        return world.fromJs(valueKind, items.pop());
      }, {kind:'host-field', op, imm, valueKind}) };
    }
    return { kind: 'import', argKinds: ['A', valueKind], fn: this.siteImport(key, [VT.anyref, WT[valueKind]], [], (object, value) => {
      items.length = 0;
      items.push(world.runtime.toJs(object), world.toJsValue(valueKind, value));
      handler(frame, instruction, jvm);
    }, {kind:'host-field', op, imm, valueKind}) };
  }

  // ---- lazy class initialization -----------------------------------------
  // A class needs a check at a site unless it is the method's own class or a
  // superclass of it: those are initialized (or initializing on this thread)
  // whenever the method runs.
  initCheckFor(record, className) {
    for (let current = record.className; current; current = this.classAst(current)?.superClassName) {
      if (current === className) return null;
    }
    return this.initTarget(className);
  }

  initTarget(className) {
    this.initTargets ||= new Map();
    let target = this.initTargets.get(className);
    if (!target) {
      const token = this.jvm.getClassInitializationToken(className);
      const address = token.wasmReadinessAddress?.(this.runtime.heap);
      target = { className, id: this.initTargets.size, address: Number.isInteger(address) ? address : null };
      this.initTargets.set(className, target);
      this.bindingEvents.push({kind:'init', ...target});
    }
    return target;
  }

  initImport() {
    const world = this, jvm = this.jvm;
    return this.hostImport('init', [VT.i32], []);
  }

  initializeSync(id) {
    const target = [...this.initTargets.values()][id];
    if (this.jspi && this.needsScheduledInit(target.className) && this.requestPark({ init: target.className })) return;
    const ok = this.jvm.initializeClassSync(target.className, this.thread, (className) => this.runClinit(className));
    if (!ok) throw new ClosedWorldError(`closed world: cannot initialize ${target.className} without blocking`);
  }

  runClinit(className) {
    const record = this.entries.get(`${className}.<clinit>()V`);
    if (!record || !record.fn) throw new ClosedWorldError(`closed world: <clinit> of ${className} is not in the module`);
    // A nested synchronous entry: a JS frame now sits between it and any
    // suspendable stack, so nothing below may park.
    this.syncDepth++;
    try {
      record.fn();
    } catch (error) {
      if (!(error instanceof WebAssembly.Exception && error.is(this.tag))) throw error;
      const thrown = this.runtime.toJs(error.getArg(this.tag, 0));
      const wrapped = this.jvm.initializerError(thrown);
      throw wrapped === thrown ? error : new WebAssembly.Exception(this.tag, [this.runtime.toWasm(wrapped)]);
    } finally { this.syncDepth--; }
  }

  // The calling convention of `key`: its record when admitted, otherwise
  // (JSPI) the same signature derived from its descriptor, for a stub.
  signatureOf(key) {
    const record = this.entries.get(key);
    if (record || !this.jspi) return record || null;
    this.stubSignatures ||= new Map();
    if (this.stubSignatures.has(key)) return this.stubSignatures.get(key);
    let signature = null;
    const dot = key.indexOf('.'), paren = key.indexOf('(');
    const className = key.slice(0, dot), name = key.slice(dot + 1, paren), descriptor = key.slice(paren);
    const method = this.findDeclaredMethod(className, name, descriptor);
    if (method) {
      const { params, ret } = parseMethodDescriptor(descriptor);
      const isStatic = isStaticMethod(method);
      signature = {
        key, className, method, isStatic, stub: true,
        paramKinds: [...(isStatic ? [] : ['A']), ...params.map(kindOf)],
        paramReprs: [...(isStatic ? [] : [this.reprOfClass(className)]), ...params.map((p) => this.reprOfDescriptor(p))],
        returnKind: kindOf(ret),
        returnRepr: this.reprOfDescriptor(ret),
      };
    }
    this.stubSignatures.set(key, signature);
    return signature;
  }

  // A method outside the module, called from inside it: hand the arguments
  // over, park, and return what the callee's frame returned.
  slowCallStub(signature) {
    const code = [];
    for (let i = 0; i < signature.paramKinds.length; i++) code.push(OP.local_get, ...uleb(i));
    code.push(OP.call, { fn: this.slowCallImport(signature) }, OP.call, { fn: this.parkImport(signature.returnKind) });
    const type = signature.returnKind === 'A' ? this.typeOfRepr(signature.returnRepr) : null;
    if (type) code.push(...GC.ref_cast_null, { stype: type });
    return code;
  }

  slowCallImport(signature) {
    const world = this;
    return this.siteImport(`slow:${signature.key}`, signature.paramKinds.map((k) => WT[k]), [], (...wasmArgs) => {
      const args = signature.paramKinds.map((k, i) => world.toJsValue(k, wasmArgs[i]));
      if (!world.requestPark({ invoke: signature, args })) {
        throw new ClosedWorldError(`closed world: ${signature.key} runs outside the module and this entry cannot park`);
      }
    }, {kind:'slow-call', key:signature.key});
  }

  // Initialization the module cannot finish synchronously: a <clinit> that
  // is not in the module, or a class another thread is initializing.
  needsScheduledInit(className) {
    const jvm = this.jvm, thread = this.thread;
    for (let current = className; current; current = this.classAst(current)?.superClassName) {
      const state = jvm.classInitializationState.get(current);
      if (state === 'INITIALIZED') return false;
      if (state === 'INITIALIZING' && jvm.classInitializationOwners.get(current) !== thread?.id) return true;
      const classData = jvm.classes[current];
      if (classData && jvm.findStaticInitializer(classData) && !this.entries.get(`${current}.<clinit>()V`)?.fn) return true;
    }
    return false;
  }

  // Module frames are invisible to the scheduler's maxStackDepth check, so
  // methods on a call cycle count their own depth (a `depth` global) and
  // throw StackOverflowError past the limit; Wasm stack exhaustion is a trap
  // no Java handler can catch. Tarjan's SCCs over module calls (virtual
  // calls record every implementation); entries only shrink afterwards, so
  // this over-approximates.
  markRecursion() {
    const index = new Map(), low = new Map(), onStack = new Set(), stack = [];
    let next = 0;
    const visit = (root) => {
      const work = [[root, root.calls.values()]];
      index.set(root.key, next); low.set(root.key, next); next++;
      stack.push(root); onStack.add(root.key);
      while (work.length) {
        const top = work[work.length - 1], [record, iterator] = top;
        const step = iterator.next();
        if (!step.done) {
          const callee = this.entries.get(step.value);
          if (!callee) continue;
          if (callee === record) record.recursive = true;
          if (!index.has(callee.key)) {
            index.set(callee.key, next); low.set(callee.key, next); next++;
            stack.push(callee); onStack.add(callee.key);
            work.push([callee, callee.calls.values()]);
          } else if (onStack.has(callee.key)) {
            low.set(record.key, Math.min(low.get(record.key), index.get(callee.key)));
          }
          continue;
        }
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1][0];
          low.set(parent.key, Math.min(low.get(parent.key), low.get(record.key)));
        }
        if (low.get(record.key) !== index.get(record.key)) continue;
        const component = [];
        for (let member; member !== record;) { member = stack.pop(); onStack.delete(member.key); component.push(member); }
        if (component.length > 1) for (const member of component) member.recursive = true;
      }
    };
    for (const record of this.entries.values()) {
      record.recursive = false;
    }
    for (const record of this.entries.values()) if (!index.has(record.key)) visit(record);
    this.counters.recursive = [...this.entries.values()].filter((r) => r.recursive).length;
  }

  // The module's depth counter at an entry from the scheduler: the thread's
  // interpreter frames (module frames below a parked entry are not counted).
  setDepth(value) { if (this.depthGlobal) this.depthGlobal.value = value; }
  getDepth() { return this.depthGlobal ? this.depthGlobal.value : 0; }

  // ---- module assembly ----------------------------------------------------
  // Unwinding through a frame with no capture code loses that frame. Listed
  // methods prove the chain at run time instead: an entry or a listed call site
  // names the callee in the token, the callee keeps whether it was named, and
  // parks only count as capturable when it was. Unlisted methods never touch
  // the token, so they are unchanged and any path through one breaks the chain.
  saveMethodId(key) {
    if (!this.saveMethods?.has(key)) return 0;
    this.saveMethodIds ||= new Map([...this.saveMethods].sort().map((name, index) => [name, index + 1]));
    return this.saveMethodIds.get(key);
  }

  async assemble() {
    this.reportPreparation('closed-link');
    await this.yieldPreparation();
    this.markRecursion();
    // Compile bodies first: they register the imports they need.
    const bodies = new Map();
    // Each pass can only remove entries, so this reaches a fixed point.
    for (let pass = 0; ; pass++) {
      const total = this.entries.size;
      let completed = 0;
      for (const [key, record] of this.entries) {
        this.reportPreparation('closed-compile', completed++, total, key);
        const pending = this.yieldPreparation(); if (pending) await pending;
        if (bodies.has(key)) continue;
        const sites = this.sites.length, saveSites = this.saveSites.length;
        try {
          bodies.set(key, new ClosedCompiler(this, record).compile());
        } catch (error) {
          if (!(error instanceof Unsupported)) throw error;
          // Sites only the discarded body referred to.
          this.sites.length = sites;
          this.saveSites.length = saveSites;
          this.entries.delete(key);
          this.rejected.set(key, `compile: ${error.message}`);
        }
      }
      this.reportPreparation('closed-compile', total, total);
      // A compile rejection can strand callers; recompute the fixed point.
      let changed = false;
      for (const [key, record] of this.jspi ? [] : this.entries) {
        const missing = [...record.calls].find((callee) => !this.entries.has(callee));
        if (missing) {
          this.entries.delete(key);
          bodies.delete(key);
          this.rejected.set(key, `callee-not-admitted: ${missing}`);
          changed = true;
        }
      }
      if (!changed) break;
    }
    for (const key of [...bodies.keys()]) if (!this.entries.has(key)) bodies.delete(key);
    if (!this.entries.size) return;

    this.reportPreparation('closed-assemble');
    await this.yieldPreparation();
    const builder = new ModuleBuilder();
    builder.addRecGroup('closed', closedTypes());
    const classTypes = [...this.classTypes.values()];
    builder.addRecGroup('classes', classTypes.map((t) => subType([t.parent ? t.parent.key : T_OBJ], structType([
      ...OBJ_FIELDS,
      ...t.layout.references.map((f) => ({ type: this.wasmType('A', this.reprOfDescriptor(f.descriptor)), mutable: true })),
    ]))));
    builder.addGlobal('emptyRefs', ref(T_REFS), false, [...GC.array_new_fixed, { type: T_REFS }, 0]);
    builder.addGlobal('park', [VT.i32], true, [OP.i32_const, 0]);
    builder.exportGlobal('park', 'park');
    if (this.saveMethods) {
      builder.addGlobal('capexpect', [VT.i32], true, [OP.i32_const, 0]);
      builder.exportGlobal('capexpect', 'capexpect');
      builder.addGlobal('cappoll', [VT.i32], true, [OP.i32_const, 0]);
      builder.exportGlobal('cappoll', 'cappoll');
    }
    builder.addGlobal('depth', [VT.i32], true, [OP.i32_const, 0]);
    // The last (array class, value class) pair a module aastore accepted.
    builder.addGlobal('storeArrayClass', [VT.i32], true, [OP.i32_const, ...sleb(-1)]);
    builder.addGlobal('storeValueClass', [VT.i32], true, [OP.i32_const, ...sleb(-2)]);
    builder.exportGlobal('depth', 'depth');
    builder.importMemory('c', 'mem', this.runtime.heap.memory.buffer.byteLength >>> 16);
    builder.importTag('t', 'jx', [[VT.anyref]], 'jx');
    const importObject = { c: { mem: this.runtime.heap.memory }, t: { jx: this.tag }, s: {}, f: {} };
    if (this.saveStates) {
      builder.importTag('t', 'cap', [], 'cap');
      importObject.t.cap = this.captureTag;
    }
    // Synchronized methods: their body is compiled separately and called by
    // a wrapper that holds the monitor and releases it on every exit.
    const stubs = new Map();
    if (this.jspi) {
      for (const record of this.entries.values()) {
        for (const callee of record.calls) {
          if (this.entries.has(callee) || stubs.has(callee)) continue;
          const signature = this.signatureOf(callee);
          if (!signature) throw new Error(`closed world: no method ${callee} for a stub`);
          stubs.set(callee, signature);
          this.slowCallImport(signature);
          this.parkImport(signature.returnKind);
        }
      }
      this.parkImport('V');
    }
    for (const record of this.entries.values()) {
      if (record.synchronized) {
        this.hostImport('menter', [VT.anyref], []);
        this.hostImport('mexit', [VT.anyref], []);
        if (this.jspi) this.parkImport('V');
      }
    }
    let globalIndex = 0;
    for (const [key, g] of this.globalImports) {
      const field = `g${globalIndex++}`;
      builder.importGlobal('s', field, g.valtype, g.mutable, key);
      importObject.s[field] = g.mutable ? g.value : new WebAssembly.Global({ value: 'externref', mutable: false }, g.value);
    }
    const { OP: O, HT: H, f32bytes: f32b, f64bytes: f64b } = require('./wasmBuilder');
    let staticIndex = 0;
    for (const [key, g] of this.staticGlobals || []) {
      const init = { [VT.i32]: [O.i32_const, 0], [VT.i64]: [O.i64_const, 0], [VT.f32]: [O.f32_const, ...f32b(0)],
        [VT.f64]: [O.f64_const, ...f64b(0)] }[g.valtype[0]] || [O.ref_null, H.none];
      builder.addGlobal(key, g.valtype, true, init);
      g.exportName = `s${staticIndex++}`;
      builder.exportGlobal(g.exportName, key);
    }
    let importIndex = 0;
    const countImports = process.env?.JVM_CLOSED_WORLD_STATS === 'imports';
    if (countImports) this.importCalls = new Map();
    for (const [key, imp] of this.imports) {
      const field = `f${importIndex++}`;
      builder.importFunction('f', field, imp.params.map((p) => [p]), imp.results.map((r) => [r]), key);
      const bound = imp.suspending ? new WebAssembly.Suspending(imp.impl)
        : imp.pure ? imp.impl : this.wrapHost(imp.impl, imp.params.length);
      if (countImports && !imp.suspending) {
        const calls = this.importCalls;
        calls.set(key, 0);
        importObject.f[field] = (...args) => { calls.set(key, calls.get(key) + 1); return bound(...args); };
      } else {
        importObject.f[field] = bound;
      }
    }
    for (const name of this.trigFunctions || []) {
      require('./fdlibm').defineTrig(builder, name, (which) => `math:${which}`);
    }
    // Per-class allocation and per-field access for the VM's JS side.
    for (const t of classTypes) {
      if (!this.isAbstract(t.name)) {
        builder.declareFunction(`alloc:${t.name}`, [[VT.i32]], [ref(t.key)]);
        builder.defineFunction(`alloc:${t.name}`, [], [OP.local_get, 0, OP.i32_const, ...sleb(t.layout.classId),
          OP.global_get, { global: 'emptyRefs' }, OP.ref_null, VT.externref,
          ...t.layout.references.flatMap(() => [OP.ref_null, 0x71]), ...GC.struct_new, { type: t.key }]);
        builder.exportFunction(`a${t.index}`, `alloc:${t.name}`);
      }
      t.layout.references.forEach((f, j) => {
        if (f.owner !== t.name) return;
        const index = OBJ_FIELDS.length + f.index, fieldType = this.typeOfRepr(this.reprOfDescriptor(f.descriptor));
        builder.declareFunction(`get:${f.key}`, [[VT.anyref]], [[VT.anyref]]);
        builder.defineFunction(`get:${f.key}`, [], [OP.local_get, 0, ...GC.ref_cast, { stype: t.key }, ...GC.struct_get, { type: t.key }, ...uleb(index)]);
        builder.exportFunction(`g${t.index}_${j}`, `get:${f.key}`);
        builder.declareFunction(`set:${f.key}`, [[VT.anyref], [VT.anyref]], []);
        builder.defineFunction(`set:${f.key}`, [], [OP.local_get, 0, ...GC.ref_cast, { stype: t.key }, OP.local_get, 1,
          ...(fieldType ? [...GC.ref_cast_null, { stype: fieldType }] : []), ...GC.struct_set, { type: t.key }, ...uleb(index)]);
        builder.exportFunction(`p${t.index}_${j}`, `set:${f.key}`);
      });
    }
    let exportIndex = 0;
    for (const [key, record] of this.entries) {
      record.exportName = `m${exportIndex++}`;
      const params = record.paramKinds.map((k, i) => this.wasmType(k, record.paramReprs[i]));
      const results = record.returnKind === 'V' ? [] : [this.wasmType(record.returnKind, record.returnRepr)];
      builder.declareFunction(`m:${key}`, params, results);
      if (record.synchronized) builder.declareFunction(`m:${key}$body`, params, results);
      builder.exportFunction(record.exportName, `m:${key}`);
    }
    for (const [key, signature] of stubs) {
      const params = signature.paramKinds.map((k, i) => this.wasmType(k, signature.paramReprs[i]));
      const results = signature.returnKind === 'V' ? [] : [this.wasmType(signature.returnKind, signature.returnRepr)];
      builder.declareFunction(`m:${key}`, params, results);
      builder.defineFunction(`m:${key}`, [], this.slowCallStub(signature));
    }
    this.counters.stubs = stubs.size;
    for (const [key, body] of bodies) {
      const record = this.entries.get(key);
      if (!record.synchronized) { builder.defineFunction(`m:${key}`, body.locals, body.code); continue; }
      builder.defineFunction(`m:${key}$body`, body.locals, body.code);
      builder.defineFunction(`m:${key}`, ...this.synchronizedWrapper(record, key));
    }
    let bytes = builder.build();
    const cacheEntry = await preparationCache.capture(this, bytes);
    if (cacheEntry) bytes = preparationCache.markedBytes(cacheEntry);
    this.moduleBytes = bytes.length;
    if (process.env.JVM_CLOSED_WORLD_DUMP) {
      require('fs').writeFileSync(process.env.JVM_CLOSED_WORLD_DUMP, bytes);
      require('fs').writeFileSync(`${process.env.JVM_CLOSED_WORLD_DUMP}.imports`, [...this.imports.keys()].map((k, i) => `${i}\t${k}`).join('\n'));
    }
    this.reportPreparation('closed-module', 0, 1);
    const module = await WebAssembly.compile(bytes);
    const instance = await WebAssembly.instantiate(module, importObject);
    this.reportPreparation('closed-module', 1, 1);
    this.installInstance(instance);
    await preparationCache.save(this, cacheEntry, module);
  }

  installInstance(instance) {
    const classTypes = [...this.classTypes.values()];
    this.instance = instance;
    this.parkFlag = instance.exports.park;
    this.expectGlobal = instance.exports.capexpect;
    this.pollGlobal = instance.exports.cappoll;
    if (this.saveMethods) for (const record of this.entries.values()) record.saveId = this.saveMethodId(record.key);
    this.depthGlobal = instance.exports.depth;
    for (const g of (this.staticGlobals || new Map()).values()) g.cell.rebind(instance.exports[g.exportName]);
    const alloc = new Map(), fields = new Map();
    for (const t of classTypes) {
      if (!this.isAbstract(t.name)) alloc.set(t.name, instance.exports[`a${t.index}`]);
      t.layout.references.forEach((f, j) => {
        if (f.owner === t.name) fields.set(f.key, { get: instance.exports[`g${t.index}_${j}`], set: instance.exports[`p${t.index}_${j}`] });
      });
    }
    this.runtime.installClassTypes({ alloc, fields });
    for (const record of this.entries.values()) {
      record.fn = instance.exports[record.exportName];
      record.ready = false;
      record.readinessClasses = null;
      this.entryByMethod.set(record.method, record);
      // Release the SSA: execution needs only the export and its signature.
      record.ssa = undefined;
      record.plan = undefined;
    }
    for (const record of this.entries.values()) record.fnSsa = undefined;
  }

  synchronizedWrapper(record, key) {
    const { OP, GC, uleb } = require('./wasmBuilder');
    const n = record.paramKinds.length;
    const lock = n, result = n + 1;
    const hasResult = record.returnKind !== 'V';
    const locals = [[VT.anyref], ...(hasResult ? [this.wasmType(record.returnKind, record.returnRepr)] : [])];
    const lockCode = record.isStatic ? [OP.global_get, { global: record.lockGlobal }, ...GC.any_convert_extern] : [OP.local_get, 0];
    const call = (name) => [OP.local_get, ...uleb(lock), OP.call, { fn: this.hostImport(name, [VT.anyref], []) }];
    // A contended entry parks the thread (see park()) before the body runs.
    const enter = this.jspi ? [...call('menter'), OP.global_get, { global: 'park' }, OP.if, 0x40,
      OP.call, { fn: this.parkImport('V') }, OP.end] : call('menter');
    const code = [...lockCode, OP.local_set, ...uleb(lock), ...enter,
      OP.try, ...(hasResult ? this.wasmType(record.returnKind, record.returnRepr) : [0x40])];
    for (let i = 0; i < n; i++) code.push(OP.local_get, ...uleb(i));
    code.push(OP.call, { fn: `m:${key}$body` });
    // A capture moves the frame to the bytecode tiers still holding the monitor.
    if (this.saveStates && (!this.saveMethods || this.saveMethods.has(key))) code.push(OP.catch, { tag: 'cap' }, OP.rethrow, 0);
    code.push(OP.catch_all, ...call('mexit'), OP.rethrow, 0, OP.end);
    if (hasResult) code.push(OP.local_set, ...uleb(result));
    code.push(...call('mexit'));
    if (hasResult) code.push(OP.local_get, ...uleb(result));
    return [locals, code];
  }

  // Classes the admitted closure of `record` may initialize.
  readinessClasses(record) {
    if (record.readinessClasses) return record.readinessClasses;
    const classes = new Set(), seen = new Set(), stack = [record];
    while (stack.length) {
      const current = stack.pop();
      if (seen.has(current.key)) continue;
      seen.add(current.key);
      for (const c of current.initClasses) classes.add(c);
      for (const callee of current.calls) {
        const next = this.entries.get(callee);
        if (next) stack.push(next);
      }
    }
    record.readinessClasses = [...classes];
    return record.readinessClasses;
  }

  // Classes initialize lazily at their sites inside the module, so every
  // admitted method is always ready.
  isReady(record) {
    return true;
  }

  isReadyByClosure(record) {
    if (record.ready) return true;
    const state = this.jvm.classInitializationState;
    for (const className of this.readinessClasses(record)) {
      if (this.jvm.jre && this.jvm.jre[className] && !this.jvm.classes[className]?.ast) continue;
      if (state.get(className) !== 'INITIALIZED') return false;
    }
    record.ready = true;
    return true;
  }

  // ---- entry adapters ---------------------------------------------------
  captureTrap(error, thread = this.thread, frame = thread?.closedEntryFrame) {
    // Failure-only, bounded diagnostics: retain no frames, values or SSA.
    try {
      this.trapReports ||= new WeakSet();
      if (this.trapReports.has(error) || (this.trapReportCount || 0) >= 16) return null;
      this.trapReports.add(error);
      this.trapReportCount = (this.trapReportCount || 0) + 1;
      const usage = this.runtime?.heap?.usage?.();
      const text = value => value == null ? null : String(value).slice(0, 500);
      const heap = {};
      for (const key of ['allocated', 'free', 'live', 'limit', 'reserved']) {
        if (Number.isFinite(usage?.[key])) heap[key] = usage[key];
      }
      const detail = {
        kind: 'closed-world-trap', message: String(error.message).slice(0, 1000),
        stack: String(error.stack || '').slice(0, 8000),
        thread: {id: Number.isFinite(thread?.id) ? thread.id : null, name: text(thread?.name)},
        javaEntry: frame ? {className: text(frame.className),
          methodName: text(frame.method?.name), descriptor: text(frame.method?.descriptor)} : null,
        heap, spilledArrays: this.runtime?.spilledArrays || 0,
        spilledArrayBytes: this.runtime?.spilledArrayBytes || 0,
        spilledObjects: this.runtime?.spilledObjects || 0,
        spilledObjectBytes: this.runtime?.spilledObjectBytes || 0,
        moduleBytes: this.moduleBytes || 0,
      };
      try { Object.defineProperty(error, 'jvmClosedWorld', {value: detail, configurable: true}); } catch (_) {}
      try {
        const pending = this.jvm?.onRuntimeDiagnostic?.(detail);
        if (pending && typeof pending.then === 'function') Promise.resolve(pending).catch(() => {});
      } catch (_) {}
      return detail;
    } catch (_) { return null; }
  }

  translateTrap(error, thread = this.thread, frame = thread?.closedEntryFrame) {
    if (error instanceof WebAssembly.RuntimeError && /null/i.test(error.message)) {
      return { type: 'java/lang/NullPointerException', message: null };
    }
    // The depth counter keeps module recursion below the engine's limit;
    // this is the backstop when frames are larger than it allows for.
    if (error instanceof RangeError && /call stack/i.test(error.message)) {
      return { type: 'java/lang/StackOverflowError', message: null };
    }
    const detail = error instanceof WebAssembly.RuntimeError ? this.captureTrap(error, thread, frame) : null;
    if (error instanceof WebAssembly.RuntimeError && !this.reportedTrap) {
      // Any other trap is a closed-world defect, never Java semantics.
      this.reportedTrap = true;
      let context = '';
      // A collector may mutate the record, including introducing cycles.
      try { if (detail) context = `\n[closed-world] context: ${JSON.stringify({...detail, stack: undefined})}`; } catch (_) {}
      reportDiagnostic(`[closed-world] trap: ${error.message}\n${error.stack || ''}${context}`);
    }
    return error;
  }

  invokeEntry(record, wasmArgs, thread) {
    const previous = this.thread;
    this.thread = thread;
    this.counters.entries += 1;
    this.syncDepth++;
    const depth = this.getDepth();
    this.setDepth(thread ? thread.callStack.size() : 0);
    try {
      return record.fn(...wasmArgs);
    } catch (error) {
      if (error instanceof WebAssembly.Exception && error.is(this.tag)) throw this.runtime.toJs(error.getArg(this.tag, 0));
      throw this.translateTrap(error, thread, thread?.callStack?.peek?.());
    } finally {
      this.setDepth(depth);
      this.syncDepth--;
      this.thread = previous;
    }
  }

  // Scheduler entry: a frame at pc 0 of an admitted, ready method.
  tryRunFrame(frame, thread) {
    if (frame.closedPark) return this.resumeFrame(frame, thread);
    if (frame.pc !== 0 && frame.closedLoopPc !== undefined) return this.enterLoop(frame, thread);
    if (frame.pc !== 0 || this.debugging()) return null;
    const record = this.entryByMethod.get(frame.method);
    if (!record) return null;
    if (!this.isReady(record)) { this.counters.notReady += 1; return null; }
    const args = new Array(record.paramKinds.length);
    let slot = 0;
    for (let i = 0; i < record.paramKinds.length; i++) {
      const kind = record.paramKinds[i];
      args[i] = this.fromJs(kind, frame.locals[slot]);
      slot += kind === 'J' || kind === 'D' ? 2 : 1;
    }
    if (this.jspi) return this.enterSuspendable(frame, thread, record, args);
    let result;
    try {
      result = this.invokeEntry(record, args, thread);
    } catch (error) {
      // An internal (non-Java) failure leaves the frame in place, so the
      // scheduler reports it against the method that was running.
      if (error instanceof Error) throw error;
      // Every handler inside the module already ran. Replace the callee frame
      // with a handler-less tombstone so the scheduler dispatches in the
      // caller at its invoke, exactly as for an unwinding interpreter frame.
      if (frame.initializingClassName) this.jvm.failClassInitialization(frame);
      thread.callStack.pop();
      this.throwThroughTombstone(record, thread, error);
    }
    if (frame.initializingClassName) this.jvm.completeClassInitialization(frame);
    thread.callStack.pop();
    this.deliverReturn(frame, thread, record.returnKind, result);
    return { handled: true, returned: true };
  }

  // Module frames cannot be stepped or hit breakpoints, so a debugging
  // session keeps new calls on the interpreted tiers.
  debugging() {
    const debug = this.jvm.debugManager;
    return !!debug && (debug.debugMode || debug.breakpoints?.size > 0);
  }

  // A scheduler entry on its own suspendable stack. The returned promise
  // settles when the thread parks (the entry frame stays on top, holding the
  // continuation) or when the method completes.
  enterSuspendable(frame, thread, record, args) {
    const fn = record.promising ||= WebAssembly.promising(record.fn);
    const tick = beginSegment(frame);
    if (record.saveId) this.expectGlobal.value = record.saveId;
    // Entries nest on one thread: a frame the module waits for (a slow call,
    // a <clinit>) can itself enter the module.
    frame.closedOuterEntry = thread.closedEntryFrame;
    thread.closedEntryFrame = frame;
    this.thread = thread;
    this.sliceStart = now();
    this.counters.entries += 1;
    this.setDepth(thread.callStack.size());
    fn(...args).then(
      (result) => this.completeSuspendable(frame, thread, record, result),
      (error) => this.failSuspendable(frame, thread, record, error));
    return tick;
  }

  resumeFrame(frame, thread) {
    const resume = frame.closedPark, outcome = frame.closedResumeWith;
    frame.closedPark = null;
    frame.closedResumeWith = undefined;
    const tick = beginSegment(frame);
    this.thread = thread;
    this.sliceStart = now();
    resume(outcome);
    return tick;
  }

  // A popped entry frame's return value, delivered as the interpreter's
  // return does: to a pending Method.invoke, or to the frame's return parent.
  deliverReturn(frame, thread, kind, result) {
    const explicitParent = frame.jitGeneratedReturnParent;
    frame.jitGeneratedReturnParent = undefined;
    frame.jitGeneratedReturnType = undefined;
    const { isReflectiveTarget, completeReflectiveCall } = (this.control ||= require('../../instructions/control'));
    if (isReflectiveTarget(thread, frame)) {
      completeReflectiveCall(thread, kind === 'V' ? null : this.toJsValue(kind, result));
      return;
    }
    if (kind === 'V') return;
    const parent = explicitParent || (thread.callStack.isEmpty() ? null : thread.callStack.peek());
    if (parent) parent.stack.push(this.toJsValue(kind, result));
  }

  completeSuspendable(frame, thread, record, result) {
    thread.closedEntryFrame = frame.closedOuterEntry;
    frame.closedOuterEntry = undefined;
    if (frame.initializingClassName) this.jvm.completeClassInitialization(frame);
    thread.callStack.pop();
    this.deliverReturn(frame, thread, record.returnKind, result);
    endSegment(frame, RETURNED);
  }

  failSuspendable(frame, thread, record, error) {
    if (this.saveStates && error instanceof WebAssembly.Exception && error.is(this.captureTag)) {
      try { this.finishCapture(frame, thread); endSegment(frame, RETURNED); } catch (failure) {
        const tick = frame.closedTick; frame.closedTick = null; tick.reject(failure);
      }
      return;
    }
    thread.closedEntryFrame = frame.closedOuterEntry;
    frame.closedOuterEntry = undefined;
    const tick = frame.closedTick;
    frame.closedTick = null;
    try {
      let thrown = error;
      if (error instanceof WebAssembly.Exception && error.is(this.tag)) thrown = this.runtime.toJs(error.getArg(this.tag, 0));
      else thrown = this.translateTrap(error, thread, frame);
      if (thrown instanceof Error) { tick.reject(thrown); return; }
      if (frame.initializingClassName) this.jvm.failClassInitialization(frame);
      thread.callStack.pop();
      this.throwThroughTombstone(record, thread, thrown);
    } catch (error) { tick.reject(error); }
  }

  // Synchronous call from generated JS code: consumes the operands.
  tryInvoke(method, frame, thread) {
    // A JS caller's frame would sit between the module and any suspension,
    // so with JSPI the callee runs as its own scheduler frame instead.
    if (this.jspi || this.debugging()) return NOT_CLOSED;
    const record = this.entryByMethod.get(method);
    if (!record || !this.isReady(record)) return NOT_CLOSED;
    const items = frame.stack.items;
    const count = record.paramKinds.length;
    const base = items.length - count;
    if (base < 0) return NOT_CLOSED;
    const args = new Array(count);
    for (let i = 0; i < count; i++) args[i] = this.fromJs(record.paramKinds[i], items[base + i]);
    items.length = base;
    let result;
    try {
      result = this.invokeEntry(record, args, thread);
    } catch (error) {
      // The generated caller materialized its post-invoke pc; a tombstone
      // callee frame makes propagation use that pc - 1, the invoke itself.
      this.throwThroughTombstone(record, thread, error);
    }
    return record.returnKind === 'V' ? undefined : this.toJsValue(record.returnKind, result);
  }

  throwThroughTombstone(record, thread, error) {
    if (error instanceof Error) throw error;
    const Frame = (this.Frame ||= require('../../core/frame'));
    const tombstone = new Frame(record.method);
    tombstone.className = record.className;
    tombstone.exceptionTable = [];
    thread.callStack.push(tombstone);
    throw error;
  }
}

const NOT_CLOSED = Symbol('closed.not-closed');
const PARKED = Object.freeze({ handled: true });
const RETURNED = Object.freeze({ handled: true, returned: true });

function jspiAvailable() {
  if (typeof WebAssembly === 'undefined' || typeof WebAssembly.Suspending !== 'function' ||
      typeof WebAssembly.promising !== 'function') return false;
  const env = typeof process !== 'undefined' ? process.env : null;
  return env?.JVM_CLOSED_WORLD_JSPI !== '0';
}

function parkDummy(kind) {
  switch (kind) {
    case 'J': return 0n;
    case 'A': return null;
    case 'V': return undefined;
    default: return 0;
  }
}

function reportDiagnostic(message) {
  // Diagnostics must never replace the guest failure or strand a scheduler
  // segment. Browser process shims have no stderr, and host loggers may throw.
  try {
    if (typeof process !== 'undefined' && typeof process.stderr?.write === 'function') {
      process.stderr.write(message + '\n');
    } else if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(message);
    }
  } catch (_) { /* Preserve the original failure even if logging fails. */ }
}

function beginSegment(frame) {
  return new Promise((resolve, reject) => { frame.closedTick = { resolve, reject }; });
}

function endSegment(frame, value) {
  const tick = frame.closedTick;
  frame.closedTick = null;
  tick.resolve(value);
}

module.exports = { ClosedWorld, ClosedWorldError, NOT_CLOSED, parseMethodDescriptor, kindOf, jspiAvailable };
