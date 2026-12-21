import { describe, expect, it } from "vitest";
import { escapeLiteral, literalTerm, recordToNTriples, recordsToNTriples, RELATON_NS } from "../src/rdf";

// relaton-api-js#180: the RDF dump expansion of a Relaton JSON record —
// N-Triples of the generated Relaton ontology.

describe("recordToNTriples", () => {
  it("expands a record: class as rdf:type, nested objects as blank nodes, scalars as literals", () => {
    const record = {
      class: "BibliographicItem",
      docidentifier: [{ content: "RFC 1", type: "RFC", primary: true }],
      title: [{ content: 'Host "Software"', type: "main", language: ["en"] }],
      date: [{ type: "published", at: "2020-01-01" }],
    };
    const { lines } = recordToNTriples(record, 0);
    const text = lines.join("\n");

    expect(text).toContain(
      "_:b0 <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <https://relaton.org/ontology#BibliographicItem> .",
    );
    expect(text).toContain(`_:b0 <${RELATON_NS}docidentifier> _:b1 .`);
    expect(text).toContain(`_:b1 <${RELATON_NS}content> "RFC 1" .`);
    expect(text).toContain(`_:b1 <${RELATON_NS}type> "RFC" .`);
    expect(text).toContain(
      `_:b1 <${RELATON_NS}primary> "true"^^<http://www.w3.org/2001/XMLSchema#boolean> .`,
    );
    // quotes inside the text are escaped
    expect(text).toContain(`_:b2 <${RELATON_NS}content> "Host \\"Software\\"" .`);
  });

  it("numbers blank nodes across a shard's records without collision", () => {
    const nt = recordsToNTriples([
      { title: [{ content: "One" }] },
      { title: [{ content: "Two" }] },
    ]);
    const subjects = [...nt.matchAll(/^(_:b\d+) </gm)].map((m) => m[1]);
    expect(new Set(subjects).size).toBe(subjects.length);
  });

  it("types numbers and booleans, and escapes literals", () => {
    expect(literalTerm(42)).toBe('"42"^^<http://www.w3.org/2001/XMLSchema#integer>');
    expect(literalTerm(1.5)).toBe('"1.5"^^<http://www.w3.org/2001/XMLSchema#decimal>');
    expect(literalTerm(false)).toBe('"false"^^<http://www.w3.org/2001/XMLSchema#boolean>');
    expect(escapeLiteral('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd');
  });

  it("skips null values and an unparseable record still yields a statement", () => {
    expect(recordsToNTriples([{ title: null }])).toBe("");
    expect(recordsToNTriples([{ unparseable: true }])).toContain("unparseable");
  });
});
