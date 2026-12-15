"use strict";

// Class parsing and structured cloning duplicate bytecode names and type
// descriptors. Share their string values without retaining the class graphs.
// The cap also bounds retention across many unrelated classes.
class ClassDataStrings {
  constructor({ maxEntries = 65536, maxLength = 128 } = {}) {
    for (const value of [maxEntries, maxLength]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError("String sharing limits must be nonnegative integers");
      }
    }
    this.maxEntries = maxEntries;
    this.maxLength = maxLength;
    this.values = new Map();
  }

  share(root) {
    if (this.maxEntries === 0) return root;
    const seen = new Set();
    const pending = [root];
    const values = this.values;
    const maxLength = this.maxLength;
    const maxEntries = this.maxEntries;
    while (pending.length) {
      const object = pending.pop();
      if (!object || typeof object !== "object" || seen.has(object)) continue;
      if (Array.isArray(object)) {
        seen.add(object);
        for (let i = 0, n = object.length; i < n; i++) {
          const value = object[i];
          if (typeof value === "string") {
            if (value.length <= maxLength) {
              const shared = values.get(value);
              if (shared !== undefined) object[i] = shared;
              else if (values.size < maxEntries) values.set(value, value);
            }
          } else if (value && typeof value === "object") {
            pending.push(value);
          }
        }
        continue;
      }
      // Class ASTs and constant pools contain plain records and arrays. Leave
      // binary buffers and other transport objects untouched.
      const ctor = object.constructor;
      if (ctor !== Object) {
        const prototype = Object.getPrototypeOf(object);
        if (prototype !== Object.prototype && prototype !== null) continue;
      }
      seen.add(object);
      for (const key in object) {
        if (ctor !== Object && !Object.prototype.hasOwnProperty.call(object, key)) continue;
        const value = object[key];
        if (typeof value === "string") {
          if (value.length <= maxLength) {
            const shared = values.get(value);
            if (shared !== undefined) object[key] = shared;
            else if (values.size < maxEntries) values.set(value, value);
          }
        } else if (value && typeof value === "object") {
          pending.push(value);
        }
      }
    }
    return root;
  }

  // Fast acyclic traversal for freshly parsed class trees (no WeakSet/Set overhead).
  shareTree(root) {
    if (this.maxEntries === 0) return root;
    const pending = [root];
    const values = this.values;
    const maxLength = this.maxLength;
    const maxEntries = this.maxEntries;
    while (pending.length) {
      const object = pending.pop();
      if (Array.isArray(object)) {
        for (let i = 0, n = object.length; i < n; i++) {
          const value = object[i];
          if (typeof value === "string") {
            if (value.length <= maxLength) {
              const shared = values.get(value);
              if (shared !== undefined) object[i] = shared;
              else if (values.size < maxEntries) values.set(value, value);
            }
          } else if (value && typeof value === "object") {
            pending.push(value);
          }
        }
        continue;
      }
      const ctor = object.constructor;
      if (ctor !== Object) {
        const prototype = Object.getPrototypeOf(object);
        if (prototype !== Object.prototype && prototype !== null) continue;
      }
      for (const key in object) {
        if (ctor !== Object && !Object.prototype.hasOwnProperty.call(object, key)) continue;
        const value = object[key];
        if (typeof value === "string") {
          if (value.length <= maxLength) {
            const shared = values.get(value);
            if (shared !== undefined) object[key] = shared;
            else if (values.size < maxEntries) values.set(value, value);
          }
        } else if (value && typeof value === "object") {
          pending.push(value);
        }
      }
    }
    return root;
  }
}

module.exports = { ClassDataStrings };
