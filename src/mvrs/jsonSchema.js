// src/mvrs/jsonSchema.js
//
// Dependency-free validator for the JSON Schema (2020-12) subset that the
// MVRS schemas use (docs/MVRS_v0.1.md). It is STRICT: a schema keyword it
// does not implement throws at compile time, so a schema can never silently
// rely on an unchecked rule.
//
// Supported: $id, $ref (same-document "#/$defs/..." and cross-document
// "<file>#/$defs/..."), $defs, type, enum, const, pattern, format
// (date-time, date, uuid, uri), minLength, maxLength, minimum, maximum,
// exclusiveMinimum, properties, required, additionalProperties,
// dependentRequired, items, minItems, maxItems, uniqueItems, allOf, anyOf,
// oneOf, not, if/then/else. Annotations (title, description, $schema,
// $comment, examples, default, and any "x-" keyword) are ignored.

'use strict';

const ANNOTATIONS = new Set(['title', 'description', '$schema', '$comment', 'examples', 'default', '$id', '$defs']);
const KEYWORDS = new Set([
  '$ref', 'type', 'enum', 'const', 'pattern', 'format', 'minLength', 'maxLength', 'minimum', 'maximum',
  'exclusiveMinimum', 'properties', 'required', 'additionalProperties', 'dependentRequired', 'items',
  'minItems', 'maxItems', 'uniqueItems', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
]);

const FORMATS = {
  // RFC 3339 date-time with an explicit offset.
  'date-time': (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(s) && !Number.isNaN(Date.parse(s)),
  date: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)),
  uuid: (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s),
  uri: (s) => /^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(s),
};

const typeOf = (v) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
};
const typeMatches = (v, t) => t === typeOf(v) || (t === 'number' && typeOf(v) === 'integer');
const equal = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    // Null prototype: a "__proto__" key is ordinary data, never dropped.
    return Object.keys(v).sort().reduce((o, k) => { o[k] = canonical(v[k]); return o; }, Object.create(null));
  }
  return v;
}

function pointer(doc, frag) {
  if (!frag || frag === '#') return doc;
  if (!frag.startsWith('#/')) throw new Error(`unsupported $ref fragment ${frag}`);
  return frag.slice(2).split('/').reduce((node, part) => {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node == null || !(key in node)) throw new Error(`unresolvable $ref ${frag}`);
    return node[key];
  }, doc);
}

/**
 * Build a validator over a set of schema documents keyed by their $id.
 * validate(id, value) → { valid, errors: [{ path, message }] }
 */
function createValidator(schemaDocs) {
  const docs = new Map();
  for (const d of schemaDocs) {
    if (!d || typeof d.$id !== 'string') throw new Error('every schema document needs an $id');
    docs.set(d.$id, d);
  }

  const resolveRef = (ref, baseId) => {
    const [file, frag] = ref.includes('#') ? [ref.slice(0, ref.indexOf('#')), ref.slice(ref.indexOf('#'))] : [ref, '#'];
    const id = file === '' ? baseId : file;
    const doc = docs.get(id);
    if (!doc) throw new Error(`unknown schema ${id} (from $ref ${ref})`);
    return { schema: pointer(doc, frag), baseId: id };
  };

  // Compile-time strictness: walk every schema once.
  const checked = new Set();
  const check = (schema, baseId, where) => {
    if (typeof schema === 'boolean') return;
    if (!schema || typeof schema !== 'object' || checked.has(schema)) return;
    checked.add(schema);
    for (const k of Object.keys(schema)) {
      if (k.startsWith('x-') || ANNOTATIONS.has(k)) continue;
      if (!KEYWORDS.has(k)) throw new Error(`unsupported schema keyword "${k}" at ${where}`);
    }
    if (schema.format && !FORMATS[schema.format]) throw new Error(`unsupported format "${schema.format}" at ${where}`);
    if (schema.$ref) resolveRef(schema.$ref, baseId);
    for (const k of ['properties', '$defs']) {
      for (const [p, s] of Object.entries(schema[k] || {})) check(s, baseId, `${where}/${k}/${p}`);
    }
    for (const k of ['allOf', 'anyOf', 'oneOf']) (schema[k] || []).forEach((s, i) => check(s, baseId, `${where}/${k}/${i}`));
    for (const k of ['items', 'not', 'if', 'then', 'else', 'additionalProperties']) {
      if (schema[k] && typeof schema[k] === 'object') check(schema[k], baseId, `${where}/${k}`);
    }
  };
  for (const [id, d] of docs) check(d, id, id);

  function run(schema, value, path, baseId, errors) {
    if (schema === true) return;
    if (schema === false) { errors.push({ path, message: 'is not allowed' }); return; }
    const err = (message) => errors.push({ path, message });

    if (schema.$ref) {
      const r = resolveRef(schema.$ref, baseId);
      run(r.schema, value, path, r.baseId, errors);
    }
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some((t) => typeMatches(value, t))) { err(`must be ${types.join(' or ')}`); return; }
    }
    if (schema.const !== undefined && !equal(value, schema.const)) err(`must equal ${JSON.stringify(schema.const)}`);
    if (schema.enum && !schema.enum.some((e) => equal(e, value))) err(`must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);

    if (typeof value === 'string') {
      if (schema.minLength !== undefined && [...value].length < schema.minLength) err(`must be at least ${schema.minLength} characters`);
      if (schema.maxLength !== undefined && [...value].length > schema.maxLength) err(`must be at most ${schema.maxLength} characters`);
      if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) err(`must match ${schema.pattern}`);
      if (schema.format && !FORMATS[schema.format](value)) err(`must be a valid ${schema.format}`);
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) err(`must be >= ${schema.minimum}`);
      if (schema.maximum !== undefined && value > schema.maximum) err(`must be <= ${schema.maximum}`);
      if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) err(`must be > ${schema.exclusiveMinimum}`);
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) err(`must have at least ${schema.minItems} items`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) err(`must have at most ${schema.maxItems} items`);
      if (schema.uniqueItems && new Set(value.map((v) => JSON.stringify(canonical(v)))).size !== value.length) err('items must be unique');
      if (schema.items !== undefined) value.forEach((v, i) => run(schema.items, v, `${path}/${i}`, baseId, errors));
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const r of schema.required || []) if (!Object.hasOwn(value, r)) errors.push({ path: `${path}/${r}`, message: 'is required' });
      for (const [k, deps] of Object.entries(schema.dependentRequired || {})) {
        if (k in value) for (const d of deps) if (!(d in value)) errors.push({ path: `${path}/${d}`, message: `is required when ${k} is present` });
      }
      const props = schema.properties || {};
      for (const [k, v] of Object.entries(value)) {
        if (Object.hasOwn(props, k)) run(props[k], v, `${path}/${k}`, baseId, errors);
        else if (schema.additionalProperties === false) errors.push({ path: `${path}/${k}`, message: 'is not an allowed property' });
        else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') run(schema.additionalProperties, v, `${path}/${k}`, baseId, errors);
      }
    }
    for (const s of schema.allOf || []) run(s, value, path, baseId, errors);
    const passes = (s) => { const e = []; run(s, value, path, baseId, e); return e.length === 0; };
    if (schema.anyOf && !schema.anyOf.some(passes)) err('must match at least one allowed form');
    if (schema.oneOf && schema.oneOf.filter(passes).length !== 1) err('must match exactly one allowed form');
    if (schema.not && passes(schema.not)) err('matches a forbidden form');
    if (schema.if !== undefined) {
      if (passes(schema.if)) { if (schema.then !== undefined) run(schema.then, value, path, baseId, errors); }
      else if (schema.else !== undefined) run(schema.else, value, path, baseId, errors);
    }
  }

  return {
    has: (id) => docs.has(id),
    validate(id, value) {
      const doc = docs.get(id);
      if (!doc) throw new Error(`unknown schema ${id}`);
      const errors = [];
      run(doc, value, '', id, errors);
      return { valid: errors.length === 0, errors };
    },
  };
}

module.exports = { createValidator, canonical, FORMATS };
