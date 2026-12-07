import { namespace, terms } from "./dcterms.js?v=3";

const termsById = new Map(terms.map(term => [term.id, term]));

export function savedTables(data) {
  if (data?.version !== 1 || !Array.isArray(data.mappings) || !data.mappings.length) {
    throw new Error("Scegli un file JSON creato con Scarica mapping JSON.");
  }
  const tables = new Map();
  for (const pair of data.mappings) {
    if (!pair || typeof pair.table !== "string" || typeof pair.column !== "string"
        || typeof pair.property !== "string" || !pair.property.startsWith("dcterms:")) {
      throw new Error("Il file contiene una corrispondenza non valida.");
    }
    const term = pair.property.slice("dcterms:".length);
    if (!termsById.has(term) || (pair.uri !== undefined && pair.uri !== namespace + term)) {
      throw new Error("Il file contiene una proprietà Dublin Core non valida.");
    }
    if (!tables.has(pair.table)) tables.set(pair.table, new Map());
    tables.get(pair.table).set(JSON.stringify([pair.column, term]), { column: pair.column, term });
  }
  return new Map([...tables].map(([table, pairs]) => [table, [...pairs.values()]]));
}

export class Mapping {
  constructor() {
    this.database = null;
    this.tableIndex = 0;
    this.pairs = [];
    this.pending = null;
    this.nextNumber = 1;
  }

  load(name, tables, id) {
    this.database = { name, tables, id };
    this.tableIndex = 0;
    this.replacePairs([]);
  }

  get table() {
    return this.database?.tables[this.tableIndex] ?? null;
  }

  chooseTable(index) {
    if (!this.database?.tables[index] || this.tableIndex === index) return;
    this.tableIndex = index;
    this.replacePairs([]);
  }

  replacePairs(pairs) {
    this.pairs = pairs.map(({ column, term }, index) => ({
      number: index + 1, table: this.table.name, column, term
    }));
    this.pending = null;
    this.nextNumber = this.pairs.length + 1;
  }

  chooseField(name) {
    const field = this.table?.fields.find(item => item.name === name);
    if (!field) return { action: "idle" };
    return this.choose({ side: "field", name: field.name, table: this.table.name });
  }

  chooseTerm(id) {
    if (!this.table?.fields.length || !termsById.has(id)) return { action: "idle" };
    return this.choose({ side: "term", name: id });
  }

  choose(item) {
    if (!this.pending || this.pending.side === item.side) {
      if (this.pending?.name === item.name) {
        this.pending = null;
        return { action: "idle" };
      }
      this.pending = item;
      return { action: "pending", item };
    }

    const field = item.side === "field" ? item : this.pending;
    const term = item.side === "term" ? item : this.pending;
    const existing = this.pairs.find(pair =>
      pair.table === field.table && pair.column === field.name && pair.term === term.name
    );
    this.pending = null;
    if (existing) return { action: "duplicate", pair: existing };
    const pair = {
      number: this.nextNumber,
      table: field.table,
      column: field.name,
      term: term.name
    };
    this.nextNumber += 1;
    this.pairs.push(pair);
    return { action: "added", pair };
  }

  remove(number) {
    this.pairs = this.pairs.filter(pair => pair.number !== number);
  }

  exportData() {
    return {
      version: 1,
      source: { format: "SQLite", file: this.database.name },
      target: { prefix: "dcterms", namespace },
      mappings: this.pairs.map(({ table, column, term }) => ({
        table,
        column,
        property: "dcterms:" + term,
        uri: namespace + term
      }))
    };
  }
}
