// RDF bulk dumps (relaton-api-js#180): the NDJSON snapshots' records are
// also written as N-Triples, one shard file per NDJSON shard, using the
// Relaton ontology namespace and the JSON-LD context generated from the
// LML models (relaton/relaton-models relaton/schema/relaton-ontology.ttl
// and relaton-context.jsonld — `@vocab` is the ontology namespace and
// `class` aliases `@type`).
//
// The expansion is the deterministic JSON-LD subset the context defines:
// a JSON object is a node (a blank node; the model carries no @id), its
// `class` is its rdf:type in the ontology, every other key is an ontology
// property, arrays repeat the property, and scalars become literals
// (numbers and booleans typed xsd:integer/xsd:decimal/xsd:boolean).

export const RELATON_NS = "https://relaton.org/ontology#";
const XSD = "http://www.w3.org/2001/XMLSchema#";

/** Escape a string for an N-Triples quoted literal. */
export function escapeLiteral(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function iri(term: string): string {
  return `<${RELATON_NS}${term}>`;
}

/** A literal term for a scalar JSON value. */
export function literalTerm(value: unknown): string {
  if (typeof value === "boolean") return `"${value}"^^<${XSD}boolean>`;
  if (typeof value === "number") {
    if (Number.isInteger(value)) return `"${value}"^^<${XSD}integer>`;
    return `"${value}"^^<${XSD}decimal>`;
  }
  return `"${escapeLiteral(String(value ?? ""))}"`;
}

interface NodeContext {
  lines: string[];
  next: () => string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandNode(node: Record<string, unknown>, subject: string, ctx: NodeContext): void {
  for (const [key, value] of Object.entries(node)) {
    if (key === "@context") continue;
    if (key === "class") {
      for (const cls of Array.isArray(value) ? value : [value]) {
        if (typeof cls === "string" && cls !== "") ctx.lines.push(`${subject} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> ${iri(cls)} .`);
      }
      continue;
    }
    const predicate = iri(key);
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === null || item === undefined) continue;
      if (isObject(item)) {
        const child = ctx.next();
        ctx.lines.push(`${subject} ${predicate} ${child} .`);
        expandNode(item, child, ctx);
      } else if (Array.isArray(item)) {
        // nested arrays are not a Relaton shape; render their scalars
        for (const inner of item) {
          if (inner === null || inner === undefined) continue;
          if (isObject(inner)) {
            const child = ctx.next();
            ctx.lines.push(`${subject} ${predicate} ${child} .`);
            expandNode(inner, child, ctx);
          } else {
            ctx.lines.push(`${subject} ${predicate} ${literalTerm(inner)} .`);
          }
        }
      } else {
        ctx.lines.push(`${subject} ${predicate} ${literalTerm(item)} .`);
      }
    }
  }
}

/**
 * The N-Triples lines of one Relaton JSON record. Blank node labels are
 * numbered from `start` (and the returned `next` is the counter after
 * the record), so a shard's labels stay unique across its records.
 */
export function recordToNTriples(
  record: unknown,
  start: number,
): { lines: string[]; next: number } {
  let counter = start;
  const ctx: NodeContext = {
    lines: [],
    next: () => {
      const label = `_:b${counter}`;
      counter += 1;
      return label;
    },
  };
  if (isObject(record)) {
    const root = ctx.next();
    expandNode(record, root, ctx);
  } else {
    // an unparseable or scalar record still leaves one literal statement
    ctx.lines.push(`${ctx.next()} ${iri("value")} ${literalTerm(record)} .`);
  }
  return { lines: ctx.lines, next: counter };
}

/** The N-Triples document of a shard's records (blank nodes numbered per shard). */
export function recordsToNTriples(records: unknown[]): string {
  const lines: string[] = [];
  let counter = 0;
  for (const record of records) {
    const out = recordToNTriples(record, counter);
    counter = out.next;
    lines.push(...out.lines);
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}
