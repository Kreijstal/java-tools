'use strict';

// Minimal Wasm (GC + legacy EH) binary builder for the closed-world backend.
//
// Code is written as flat arrays of bytes interleaved with symbolic markers
// ({fn:key}, {global:key}, {type:key}); build() resolves every marker once all
// imports, functions and globals are known. That lets a compiler emit bodies
// in any order and request imports while it emits, with no index renumbering.

const VT = {
  i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c,
  anyref: 0x6e, externref: 0x6f, funcref: 0x70, eqref: 0x6d,
};
const HT = { any: 0x6e, eq: 0x6d, i31: 0x6c, struct: 0x6b, array: 0x6a, extern: 0x6f, func: 0x70, none: 0x71 };

const textEncoder = new TextEncoder();

function uleb(value) {
  let v = value >>> 0;
  if (value > 0xffffffff || value < 0) throw new Error(`uleb out of range: ${value}`);
  if (v < 0x80) return [v];
  if (v < 0x4000) return [(v & 0x7f) | 0x80, v >>> 7];
  const out = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function sleb(value) {
  if (typeof value === 'bigint') {
    const out = [];
    let v = value;
    for (;;) {
      const byte = Number(v & 0x7fn);
      v >>= 7n;
      if ((v === 0n && (byte & 0x40) === 0) || (v === -1n && (byte & 0x40) !== 0)) {
        out.push(byte);
        return out;
      }
      out.push(byte | 0x80);
    }
  }
  let v = value | 0;
  if (v !== value) throw new Error(`sleb32 out of range: ${value}`);
  if (v >= -64 && v <= 63) return [v & 0x7f];
  const out = [];
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

const f32Buffer = new DataView(new ArrayBuffer(8));
function f32bytes(value) {
  f32Buffer.setFloat32(0, value, true);
  return [f32Buffer.getUint8(0), f32Buffer.getUint8(1), f32Buffer.getUint8(2), f32Buffer.getUint8(3)];
}
function f64bytes(value) {
  f32Buffer.setFloat64(0, value, true);
  return [
    f32Buffer.getUint8(0), f32Buffer.getUint8(1), f32Buffer.getUint8(2), f32Buffer.getUint8(3),
    f32Buffer.getUint8(4), f32Buffer.getUint8(5), f32Buffer.getUint8(6), f32Buffer.getUint8(7),
  ];
}
function vec(items) {
  return [...uleb(items.length), ...items.flat()];
}

class ByteWriter {
  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
    this.len = 0;
  }

  reset() {
    this.len = 0;
  }

  ensure(extra) {
    const needed = this.len + extra;
    if (needed <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < needed) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  writeByte(b) {
    if (this.len >= this.buf.length) this.ensure(1);
    this.buf[this.len++] = b;
  }

  writeBytes(bytes) {
    const n = bytes.length;
    this.ensure(n);
    this.buf.set(bytes, this.len);
    this.len += n;
  }

  writeWriter(other) {
    const n = other.len;
    this.ensure(n);
    this.buf.set(other.buf.subarray(0, n), this.len);
    this.len += n;
  }

  writeUleb(value) {
    let v = value >>> 0;
    if (value > 0xffffffff || value < 0) throw new Error(`uleb out of range: ${value}`);
    this.ensure(5);
    const buf = this.buf;
    let len = this.len;
    do {
      let byte = v & 0x7f;
      v >>>= 7;
      if (v !== 0) byte |= 0x80;
      buf[len++] = byte;
    } while (v !== 0);
    this.len = len;
  }

  writeSleb(value) {
    if (typeof value === 'bigint') {
      this.ensure(10);
      const buf = this.buf;
      let len = this.len;
      let v = value;
      for (;;) {
        const byte = Number(v & 0x7fn);
        v >>= 7n;
        if ((v === 0n && (byte & 0x40) === 0) || (v === -1n && (byte & 0x40) !== 0)) {
          buf[len++] = byte;
          this.len = len;
          return;
        }
        buf[len++] = byte | 0x80;
      }
    }
    let v = value | 0;
    if (v !== value) throw new Error(`sleb32 out of range: ${value}`);
    this.ensure(5);
    const buf = this.buf;
    let len = this.len;
    for (;;) {
      const byte = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
        buf[len++] = byte;
        this.len = len;
        return;
      }
      buf[len++] = byte | 0x80;
    }
  }

  writeName(text) {
    const str = String(text);
    const n = str.length;
    // Fast path for ASCII identifiers (almost all Wasm names).
    let ascii = true;
    for (let i = 0; i < n; i++) {
      if (str.charCodeAt(i) >= 0x80) { ascii = false; break; }
    }
    if (ascii) {
      this.writeUleb(n);
      this.ensure(n);
      const buf = this.buf;
      let len = this.len;
      for (let i = 0; i < n; i++) buf[len++] = str.charCodeAt(i);
      this.len = len;
      return;
    }
    const encoded = textEncoder.encode(str);
    this.writeUleb(encoded.length);
    this.writeBytes(encoded);
  }

  writeSection(id, contentWriter) {
    if (contentWriter.len === 0) return;
    this.writeByte(id);
    this.writeUleb(contentWriter.len);
    this.writeWriter(contentWriter);
  }

  toUint8Array() {
    return this.buf.slice(0, this.len);
  }
}

function sameLocalType(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const n = a.length;
  if (n !== b.length) return false;
  for (let i = 0; i < n; i++) {
    const x = a[i], y = b[i];
    if (x === y) continue;
    if (!x || !y || typeof x !== 'object' || typeof y !== 'object') return false;
    if (x.stype !== y.stype || x.type !== y.type) return false;
  }
  return true;
}

function typeListSignature(list) {
  let out = '';
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (i) out += ',';
    if (typeof item === 'number') out += item;
    else if (item.length === 1) out += item[0];
    else {
      const h = item[1];
      out += typeof h === 'object' ? `${item[0]}:${h.stype ?? h.type}` : `${item[0]}:${h}`;
    }
  }
  return out;
}

// Value-type encodings for typed references: (ref null $t) / (ref $t).
// A type operand may be a symbolic marker resolved at build time.
// Abstract heap types are named ('any', 'extern', ...); anything else is a
// concrete type index or a rec-group key ('closed:1').
const heapType = (type) => (typeof type === 'string' && HT[type] !== undefined ? HT[type] : { stype: type });
const refNull = (type) => [0x63, heapType(type)];
const ref = (type) => [0x64, heapType(type)];

// Opcodes (subset used by the closed backend).
const OP = {
  unreachable: 0x00, nop: 0x01, block: 0x02, loop: 0x03, if: 0x04, else: 0x05,
  try: 0x06, catch: 0x07, throw: 0x08, rethrow: 0x09, end: 0x0b, br: 0x0c, br_if: 0x0d,
  br_table: 0x0e, return: 0x0f, call: 0x10, call_indirect: 0x11, catch_all: 0x19,
  drop: 0x1a, select: 0x1b,
  local_get: 0x20, local_set: 0x21, local_tee: 0x22, global_get: 0x23, global_set: 0x24,
  i32_load: 0x28, i64_load: 0x29, f32_load: 0x2a, f64_load: 0x2b,
  i32_load8_s: 0x2c, i32_load8_u: 0x2d, i32_load16_s: 0x2e, i32_load16_u: 0x2f,
  i32_store: 0x36, i64_store: 0x37, f32_store: 0x38, f64_store: 0x39,
  i32_store8: 0x3a, i32_store16: 0x3b,
  i32_const: 0x41, i64_const: 0x42, f32_const: 0x43, f64_const: 0x44,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49,
  i32_gt_s: 0x4a, i32_gt_u: 0x4b, i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i64_eqz: 0x50, i64_eq: 0x51, i64_ne: 0x52, i64_lt_s: 0x53, i64_gt_s: 0x55,
  f32_eq: 0x5b, f32_ne: 0x5c, f32_lt: 0x5d, f32_gt: 0x5e,
  f64_eq: 0x61, f64_ne: 0x62, f64_lt: 0x63, f64_gt: 0x64,
  i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_s: 0x6d, i32_rem_s: 0x6f,
  i32_and: 0x71, i32_or: 0x72, i32_xor: 0x73, i32_shl: 0x74, i32_shr_s: 0x75, i32_shr_u: 0x76,
  i64_add: 0x7c, i64_sub: 0x7d, i64_mul: 0x7e, i64_div_s: 0x7f, i64_rem_s: 0x81,
  i64_and: 0x83, i64_or: 0x84, i64_xor: 0x85, i64_shl: 0x86, i64_shr_s: 0x87, i64_shr_u: 0x88,
  f32_abs: 0x8b, f32_neg: 0x8c, f32_add: 0x92, f32_min: 0x96, f32_max: 0x97,
  f64_abs: 0x99, f64_ceil: 0x9b, f64_floor: 0x9c, f64_nearest: 0x9e, f64_sqrt: 0x9f, f64_min: 0xa4, f64_max: 0xa5, f32_sub: 0x93, f32_mul: 0x94, f32_div: 0x95,
  f64_neg: 0x9a, f64_add: 0xa0, f64_sub: 0xa1, f64_mul: 0xa2, f64_div: 0xa3,
  i32_wrap_i64: 0xa7, i64_extend_i32_s: 0xac,
  f32_convert_i32_s: 0xb2, f32_convert_i64_s: 0xb4, f32_demote_f64: 0xb6,
  f64_convert_i32_s: 0xb7, f64_convert_i64_s: 0xb9, f64_promote_f32: 0xbb,
  i32_extend8_s: 0xc0, i32_extend16_s: 0xc1,
  ref_null: 0xd0, ref_is_null: 0xd1, ref_func: 0xd2, ref_eq: 0xd3, ref_as_non_null: 0xd4,
  br_on_null: 0xd5, br_on_non_null: 0xd6,
};
// 0xfb-prefixed GC ops and 0xfc-prefixed saturating truncations.
const GC = {
  struct_new: [0xfb, 0x00], struct_get: [0xfb, 0x02], struct_set: [0xfb, 0x05],
  array_new: [0xfb, 0x06], array_new_default: [0xfb, 0x07], array_new_fixed: [0xfb, 0x08], array_get: [0xfb, 0x0b],
  array_set: [0xfb, 0x0e], array_len: [0xfb, 0x0f], array_fill: [0xfb, 0x10], array_copy: [0xfb, 0x11],
  ref_test: [0xfb, 0x14], ref_test_null: [0xfb, 0x15], ref_cast: [0xfb, 0x16], ref_cast_null: [0xfb, 0x17],
  br_on_cast: [0xfb, 0x18], br_on_cast_fail: [0xfb, 0x19],
  any_convert_extern: [0xfb, 0x1a], extern_convert_any: [0xfb, 0x1b],
};
const SAT = {
  i32_trunc_sat_f32_s: [0xfc, 0], i32_trunc_sat_f64_s: [0xfc, 2],
  i64_trunc_sat_f32_s: [0xfc, 4], i64_trunc_sat_f64_s: [0xfc, 6],
};

// Composite type encodings.
const storage = (type, mutable) => [...(Array.isArray(type) ? type : [type]), mutable ? 1 : 0];
const structType = (fields) => [0x5f, ...vec(fields.map((f) => storage(f.type, f.mutable)))];
const arrayType = (type, mutable) => [0x5e, ...storage(type, mutable)];
// A declared subtype: non-final unless `final`, with the given supertypes
// (type markers or indices).
const subType = (supers, composite, final = false) => [final ? 0x4f : 0x50,
  ...uleb(supers.length), ...supers.map((t) => (typeof t === 'number' ? uleb(t) : [{ type: t }])).flat(), ...composite];
const funcType = (params, results) => [0x60,
  ...uleb(params.length), ...params.flat(), ...uleb(results.length), ...results.flat()];

class ModuleBuilder {
  constructor() {
    this.recGroups = [];     // [{key, entries:[bytes]}] occupying the first type indices
    this.types = [];         // flat list of type entries after rec groups (function types)
    this.typeKeys = new Map();
    this.imports = [];       // {module, name, kind, desc, key}
    this.importFuncCount = 0;
    this.importGlobalCount = 0;
    this.functions = [];     // {key, type, locals:[valtype bytes], code:[...]}
    this.functionByKey = new Map();
    this.definedByKey = new Map();
    this.globals = [];       // {key, type, mutable, init:[bytes]}
    this.exports = [];
    this.declaredFuncs = new Set();
    this.nextTypeIndex = 0;
  }

  // A rec group occupies consecutive type indices starting at the current
  // count. Groups must be added before any function type.
  addRecGroup(key, entries) {
    if (this.types.length) throw new Error('rec groups must precede function types');
    const base = this.nextTypeIndex;
    this.recGroups.push({ key, entries });
    this.nextTypeIndex += entries.length;
    return base;
  }

  funcType(params, results) {
    const signature = `${typeListSignature(params)}=>${typeListSignature(results)}`;
    let index = this.typeKeys.get(signature);
    if (index === undefined) {
      index = this.nextTypeIndex++;
      this.types.push(funcType(params, results));
      this.typeKeys.set(signature, index);
    }
    return index;
  }

  importFunction(module, field, params, results, key = `${module}.${field}`) {
    if (this.functionByKey.has(key)) return key;
    if (this.functions.length) throw new Error('imports must precede defined functions');
    const type = this.funcType(params, results);
    this.imports.push({ module, name: field, kind: 0, desc: uleb(type), key });
    this.functionByKey.set(key, this.importFuncCount++);
    return key;
  }

  importGlobal(module, field, valtype, mutable, key = `${module}.${field}`) {
    if (this.globalIndex(key) !== undefined) return key;
    this.imports.push({ module, name: field, kind: 3, desc: [...valtype, mutable ? 1 : 0], key, global: true });
    (this.globalKeys ||= new Map()).set(key, this.importGlobalCount++);
    return key;
  }

  importMemory(module, field, minimumPages, maximumPages) {
    const limits = maximumPages === undefined ? [0, ...uleb(minimumPages)]
      : [1, ...uleb(minimumPages), ...uleb(maximumPages)];
    this.imports.push({ module, name: field, kind: 2, desc: limits, key: `${module}.${field}` });
  }

  importTag(module, field, params, key) {
    const type = this.funcType(params, []);
    this.imports.push({ module, name: field, kind: 4, desc: [0, ...uleb(type)], key, tag: true });
    (this.tagKeys ||= new Map()).set(key, (this.tagCount = (this.tagCount || 0)));
    this.tagCount += 1;
    return key;
  }

  globalIndex(key) { return this.globalKeys?.get(key); }

  // Reserve a defined function; its body can be supplied later.
  declareFunction(key, params, results) {
    if (this.functionByKey.has(key) || this.definedByKey.has(key)) throw new Error(`duplicate function ${key}`);
    const type = this.funcType(params, results);
    const entry = { key, type, params, results, locals: [], code: null };
    this.functions.push(entry);
    this.definedByKey.set(key, entry);
    return entry;
  }

  defineFunction(key, locals, code) {
    const entry = this.definedByKey.get(key);
    if (!entry) throw new Error(`undeclared function ${key}`);
    entry.locals = locals;
    entry.code = code;
  }

  addGlobal(key, valtype, mutable, init) {
    this.globals.push({ key, valtype, mutable, init });
  }

  exportFunction(field, key) { this.exports.push({ name: field, kind: 0, key }); }
  exportGlobal(field, key) { this.exports.push({ name: field, kind: 3, key, global: true }); }
  declareRefFunc(key) { this.declaredFuncs.add(key); }

  build() {
    const funcIndex = new Map(this.functionByKey);
    const functions = this.functions;
    for (let i = 0; i < functions.length; i++) funcIndex.set(functions[i].key, this.importFuncCount + i);
    const globalIndex = new Map(this.globalKeys || []);
    const globals = this.globals;
    for (let i = 0; i < globals.length; i++) globalIndex.set(globals[i].key, this.importGlobalCount + i);
    const recTypeIndex = new Map();
    let at = 0;
    for (const group of this.recGroups) {
      for (let i = 0; i < group.entries.length; i++) recTypeIndex.set(`${group.key}:${i}`, at + i);
      at += group.entries.length;
    }
    const tagKeys = this.tagKeys;

    const resolveInto = (writer, code, where) => {
      const n = code.length;
      // Reserve worst-case headroom for pure bytes; markers re-ensure if needed.
      writer.ensure(n + 16);
      let buf = writer.buf;
      let len = writer.len;
      for (let i = 0; i < n; i++) {
        const item = code[i];
        if (typeof item === 'number') {
          if (item < 0 || item > 255 || (item | 0) !== item) throw new Error(`code byte ${item} out of range in ${where}`);
          if (len >= buf.length) { writer.len = len; writer.ensure(n - i + 16); buf = writer.buf; }
          buf[len++] = item;
          continue;
        }
        if (item === undefined || item === null) throw new Error(`undefined code byte in ${where}`);
        writer.len = len;
        if (item.fn !== undefined) {
          const index = funcIndex.get(item.fn);
          if (index === undefined) throw new Error(`unresolved function ${item.fn} in ${where}`);
          writer.writeUleb(index);
        } else if (item.global !== undefined) {
          const index = globalIndex.get(item.global);
          if (index === undefined) throw new Error(`unresolved global ${item.global} in ${where}`);
          writer.writeUleb(index);
        } else if (item.type !== undefined) {
          const index = typeof item.type === 'number' ? item.type : recTypeIndex.get(item.type);
          if (index === undefined) throw new Error(`unresolved type ${item.type} in ${where}`);
          writer.writeUleb(index);
        } else if (item.stype !== undefined) {
          const index = typeof item.stype === 'number' ? item.stype : recTypeIndex.get(item.stype);
          if (index === undefined) throw new Error(`unresolved type ${item.stype} in ${where}`);
          writer.writeSleb(index);
        } else if (item.tag !== undefined) {
          const index = tagKeys?.get(item.tag);
          if (index === undefined) throw new Error(`unresolved tag ${item.tag} in ${where}`);
          writer.writeUleb(index);
        } else {
          throw new Error(`unknown code marker ${JSON.stringify(item)} in ${where}`);
        }
        buf = writer.buf;
        len = writer.len;
      }
      writer.len = len;
    };

    // Estimate total size to minimize main buffer reallocations.
    let estCodeBytes = 0;
    for (let i = 0; i < functions.length; i++) estCodeBytes += functions[i].code ? functions[i].code.length : 0;
    const out = new ByteWriter(Math.max(4096, Math.min(64 << 20, estCodeBytes + (estCodeBytes >>> 2) + 65536)));
    const sec = new ByteWriter(Math.max(4096, Math.min(32 << 20, estCodeBytes + 16384)));
    const body = new ByteWriter(16384);

    // Wasm magic + version.
    out.writeBytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    // Section 1: Type section.
    const totalTypeEntries = this.recGroups.length + this.types.length;
    if (totalTypeEntries) {
      sec.reset();
      sec.writeUleb(totalTypeEntries);
      for (const group of this.recGroups) {
        sec.writeByte(0x4e);
        sec.writeUleb(group.entries.length);
        for (let i = 0; i < group.entries.length; i++) {
          resolveInto(sec, group.entries[i], `rec ${group.key}`);
        }
      }
      for (let i = 0; i < this.types.length; i++) resolveInto(sec, this.types[i], 'type');
      out.writeSection(1, sec);
    }

    // Section 2: Import section.
    if (this.imports.length) {
      sec.reset();
      sec.writeUleb(this.imports.length);
      for (let i = 0; i < this.imports.length; i++) {
        const imp = this.imports[i];
        sec.writeName(imp.module);
        sec.writeName(imp.name);
        sec.writeByte(imp.kind);
        resolveInto(sec, imp.desc, `import ${imp.key}`);
      }
      out.writeSection(2, sec);
    }

    // Section 3: Function section.
    if (functions.length) {
      sec.reset();
      sec.writeUleb(functions.length);
      for (let i = 0; i < functions.length; i++) sec.writeUleb(functions[i].type);
      out.writeSection(3, sec);
    }

    // Section 6: Global section.
    if (globals.length) {
      sec.reset();
      sec.writeUleb(globals.length);
      for (let i = 0; i < globals.length; i++) {
        const g = globals[i];
        resolveInto(sec, g.valtype, `global ${g.key}`);
        sec.writeByte(g.mutable ? 1 : 0);
        resolveInto(sec, g.init, `global ${g.key}`);
        sec.writeByte(OP.end);
      }
      out.writeSection(6, sec);
    }

    // Section 7: Export section.
    if (this.exports.length) {
      sec.reset();
      sec.writeUleb(this.exports.length);
      for (let i = 0; i < this.exports.length; i++) {
        const e = this.exports[i];
        const index = e.global ? globalIndex.get(e.key) : funcIndex.get(e.key);
        if (index === undefined) throw new Error(`unresolved export ${e.key}`);
        sec.writeName(e.name);
        sec.writeByte(e.kind);
        sec.writeUleb(index);
      }
      out.writeSection(7, sec);
    }

    // Section 9: Declarative element segment (flags 3) for ref.func.
    if (this.declaredFuncs.size) {
      sec.reset();
      sec.writeUleb(1);
      sec.writeByte(3);
      sec.writeByte(0);
      sec.writeUleb(this.declaredFuncs.size);
      for (const key of this.declaredFuncs) {
        const index = funcIndex.get(key);
        if (index === undefined) throw new Error(`unresolved ref.func ${key}`);
        sec.writeUleb(index);
      }
      out.writeSection(9, sec);
    }

    // Section 10: Code section.
    if (functions.length) {
      sec.reset();
      sec.writeUleb(functions.length);
      const groupTypes = [];
      const groupCounts = [];
      for (let fi = 0; fi < functions.length; fi++) {
        const f = functions[fi];
        if (!f.code) throw new Error(`function ${f.key} has no body`);
        body.reset();
        groupTypes.length = 0;
        groupCounts.length = 0;
        const locals = f.locals;
        for (let i = 0; i < locals.length; i++) {
          const local = locals[i];
          const lastIdx = groupTypes.length - 1;
          if (lastIdx >= 0 && sameLocalType(groupTypes[lastIdx], local)) {
            groupCounts[lastIdx] += 1;
          } else {
            groupTypes.push(local);
            groupCounts.push(1);
          }
        }
        body.writeUleb(groupTypes.length);
        for (let i = 0; i < groupTypes.length; i++) {
          body.writeUleb(groupCounts[i]);
          const t = groupTypes[i];
          if (Array.isArray(t)) resolveInto(body, t, f.key);
          else body.writeByte(t);
        }
        resolveInto(body, f.code, f.key);
        body.writeByte(OP.end);
        sec.writeUleb(body.len);
        sec.writeWriter(body);
      }
      out.writeSection(10, sec);
    }

    // Custom section: name section.
    this.writeNameSection(out, sec, body, funcIndex);
    return out.toUint8Array();
  }
}

ModuleBuilder.prototype.writeNameSection = function writeNameSection(out, sec, sub, funcIndex) {
  // Function names make Wasm stack traces and CPU profiles name the Java
  // method instead of wasm-function[n].
  // funcIndex already has imports (0..importFuncCount-1) followed by defined
  // functions in ascending index order; verify order before sorting.
  const entries = new Array(funcIndex.size);
  let idx = 0, sorted = true, prev = -1;
  for (const pair of funcIndex) {
    entries[idx++] = pair;
    if (pair[1] < prev) sorted = false;
    prev = pair[1];
  }
  if (!sorted) entries.sort((a, b) => a[1] - b[1]);

  sub.reset();
  sub.writeUleb(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const [key, index] = entries[i];
    sub.writeUleb(index);
    const str = String(key);
    const trimmed = str.startsWith('m:') ? str.slice(2, 202) : str.slice(0, 200);
    sub.writeName(trimmed);
  }
  sec.reset();
  sec.writeName('name');
  sec.writeByte(1);
  sec.writeUleb(sub.len);
  sec.writeWriter(sub);
  out.writeSection(0, sec);
};

ModuleBuilder.prototype.nameSection = function nameSection(funcIndex) {
  const out = new ByteWriter(1024), sec = new ByteWriter(1024), sub = new ByteWriter(1024);
  this.writeNameSection(out, sec, sub, funcIndex);
  return [...out.toUint8Array()];
};

module.exports = {
  VT, HT, OP, GC, SAT, uleb, sleb, f32bytes, f64bytes, refNull, ref, heapType,
  structType, arrayType, subType, funcType, ModuleBuilder,
};
