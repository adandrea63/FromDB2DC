import { terms } from "./dcterms.js?v=3";
import { downloadBlob, filePart } from "./download.js";

const byId = id => document.getElementById(id);
const ui = {
  file: byId("records-file"),
  controls: byId("records-controls"),
  table: byId("records-table"),
  count: byId("records-count"),
  scroll: byId("records-scroll"),
  head: byId("records-head"),
  body: byId("records-body"),
  empty: byId("records-empty"),
  error: byId("records-error"),
  footer: byId("records-footer"),
  more: byId("records-more"),
  toolbar: byId("rdf-toolbar"),
  includeIris: byId("rdf-include-iris"),
  export: byId("rdf-export"),
  exportMessage: byId("rdf-message"),
  iriDialog: byId("iri-dialog"),
  iriContext: byId("iri-context"),
  iriOriginal: byId("iri-original"),
  iriForm: byId("iri-form"),
  iriInput: byId("iri-input"),
  iriError: byId("iri-error"),
  iriCancel: byId("iri-cancel"),
  iriReset: byId("iri-reset")
};
const numbers = new Intl.NumberFormat("it-IT");
const editable = new WeakMap();
const tableOverrides = new Map();
let snapshot;
let active;
let editing;

function readSnapshot() {
  const data = JSON.parse(decodeURIComponent(window.location.hash.slice(1)));
  if (!data || typeof data.file !== "string" || typeof data.databaseId !== "string"
      || data.databaseId.length !== 32 || !Array.isArray(data.pairs) || !data.pairs.length) {
    throw new Error("Mapping mancante.");
  }
  const termIds = new Set(terms.map(term => term.id));
  const tables = new Map();
  for (const pair of data.pairs) {
    if (!pair || typeof pair.table !== "string" || typeof pair.column !== "string" || !termIds.has(pair.term)) {
      throw new Error("Corrispondenza non valida.");
    }
    if (!tables.has(pair.table)) tables.set(pair.table, []);
    tables.get(pair.table).push(pair);
  }
  return { databaseId: data.databaseId, file: data.file, table: data.table, tables };
}

function showError(message) {
  ui.error.textContent = message;
  ui.error.hidden = !message;
}

function columnLayout(pairs) {
  const fields = [...new Set(pairs.map(pair => pair.column))];
  const index = new Map(fields.map((field, position) => [field, position]));
  const groups = new Map();
  pairs.forEach((pair, pairIndex) => {
    if (!groups.has(pair.term)) groups.set(pair.term, []);
    groups.get(pair.term).push({ fieldIndex: index.get(pair.column), pairIndex });
  });
  const properties = [...groups].map(([term, positions]) => ({ term, positions }));
  return { fields, properties };
}

function selectTable() {
  active?.controller.abort();
  const table = ui.table.value;
  const pairs = snapshot.tables.get(table);
  const { fields, properties } = columnLayout(pairs);
  if (!tableOverrides.has(table)) tableOverrides.set(table, new Map());
  active = {
    table, fields, properties, pairs, offset: 0, loaded: 0, total: null,
    overrides: tableOverrides.get(table), exporting: false, expired: false,
    loading: false, failed: false, controller: new AbortController()
  };
  ui.head.replaceChildren(...properties.map(({ term, positions }) => {
    const header = document.createElement("th");
    const label = document.createElement("code");
    label.textContent = "dcterms:" + term;
    header.scope = "col";
    header.title = positions.map(position => fields[position.fieldIndex]).join(" · ");
    header.append(label);
    return header;
  }));
  ui.body.replaceChildren();
  ui.scroll.scrollTop = 0;
  ui.scroll.scrollLeft = 0;
  ui.scroll.hidden = false;
  ui.empty.hidden = true;
  ui.count.textContent = "Caricamento dei record…";
  showExportMessage("");
  refreshExport(active);
  loadRecords();
}

function updateValue(button, entry) {
  const replacement = entry.view.overrides.get(entry.key);
  button.textContent = replacement?.iri ?? entry.value ?? "—";
  button.classList.toggle("is-iri", Boolean(replacement));
  button.classList.toggle("is-null", entry.value === null && !replacement);
  button.title = "Modifica " + entry.column + " con un URI o IRI";
  const label = replacement?.iri ?? entry.value ?? "Valore NULL";
  button.setAttribute("aria-label", "Modifica " + entry.column + ". " + label.slice(0, 180));
}

function recordRow(values, view, rowIndex) {
  const row = document.createElement("tr");
  for (const property of view.properties) {
    const cell = document.createElement("td");
    for (const { fieldIndex, pairIndex } of property.positions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "record-value";
      const entry = {
        view, row: rowIndex, pairIndex, column: view.fields[fieldIndex], term: property.term,
        key: rowIndex + ":" + pairIndex, value: values[fieldIndex]
      };
      editable.set(button, entry);
      updateValue(button, entry);
      cell.append(button);
    }
    row.append(cell);
  }
  return row;
}

function updateMore(view) {
  ui.footer.hidden = view.offset === null || (view.loading && view.loaded === 0);
  ui.more.disabled = view.loading;
  ui.more.textContent = view.loading ? "Caricamento…" : view.failed ? "Riprova" : "Mostra altri record";
  ui.scroll.setAttribute("aria-busy", String(view.loading));
}

function showIriError(message) {
  ui.iriError.textContent = message;
  ui.iriError.hidden = !message;
  ui.iriInput.setAttribute("aria-invalid", String(Boolean(message)));
}

function openIriEditor(button) {
  const entry = editable.get(button);
  if (!entry || entry.view !== active) return;
  const current = entry.view.overrides.get(entry.key);
  editing = { button, entry };
  ui.iriContext.textContent = "dcterms:" + entry.term + " · " + entry.column;
  ui.iriOriginal.textContent = entry.value ?? "—";
  ui.iriInput.value = current?.iri ?? "";
  ui.iriReset.disabled = !current;
  showIriError("");
  ui.iriDialog.showModal();
}

function validIri(value) {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:.+$/u.test(value) || value.length > 4096
      || /[\s\u0000-\u001F\u007F-\u009F\uD800-\uDFFF\uFFFE\uFFFF<>"{}|\\^`]|%(?![\da-fA-F]{2})/u.test(value)
      || value.indexOf("#") !== value.lastIndexOf("#")
      || (/^(https?|ftp):/i.test(value) && !/^(https?|ftp):\/\/[^/?#]/i.test(value))) return false;
  try {
    const url = new URL(value);
    return !/[\[\]]/.test(url.pathname + url.search + url.hash);
  } catch {
    return false;
  }
}

function setIri(iri) {
  const { button, entry } = editing;
  if (iri === null) {
    entry.view.overrides.delete(entry.key);
  } else {
    entry.view.overrides.set(entry.key, { row: entry.row, pairIndex: entry.pairIndex, iri });
  }
  updateValue(button, entry);
  refreshExport(entry.view);
  ui.iriDialog.close();
}

function showExportMessage(message, isError = false) {
  ui.exportMessage.textContent = message;
  ui.exportMessage.hidden = !message;
  ui.exportMessage.classList.toggle("is-error", isError);
}

function refreshExport(view) {
  ui.export.disabled = view.exporting || view.total === null || view.expired;
  ui.includeIris.disabled = view.exporting || view.overrides.size === 0;
}

async function exportRdf() {
  const view = active;
  if (!view || ui.export.disabled) return;
  view.exporting = true;
  refreshExport(view);
  showExportMessage("Preparazione del file RDF/XML…");
  try {
    const response = await fetch("./esporta-rdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        databaseId: snapshot.databaseId,
        table: view.table,
        pairs: view.pairs.map(({ column, term }) => ({ column, term })),
        overrides: ui.includeIris.checked ? [...view.overrides.values()] : []
      }),
      signal: view.controller.signal
    });
    if (!response.ok) {
      if (response.status === 410) view.expired = true;
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || "Impossibile preparare il file RDF/XML.");
    }
    const file = await response.blob();
    if (active !== view) return;
    downloadBlob(file, "dublin_core_" + filePart(view.table, "tabella") + ".xml");
    showExportMessage("File RDF/XML pronto.");
  } catch (error) {
    if (active === view) {
      showExportMessage(error instanceof TypeError ? "Connessione interrotta. Riprova il download." : error.message, true);
    }
  } finally {
    view.exporting = false;
    if (active === view) refreshExport(view);
  }
}

async function loadRecords() {
  const view = active;
  if (!view || view.loading || view.offset === null) return;
  view.loading = true;
  view.failed = false;
  showError("");
  updateMore(view);
  try {
    const response = await fetch("./records", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        databaseId: snapshot.databaseId, table: view.table, columns: view.fields, offset: view.offset
      }),
      signal: view.controller.signal
    });
    const result = await response.json().catch(() => ({}));
    if (active !== view) return;
    if (!response.ok) {
      if (response.status === 410) {
        view.offset = null;
        view.expired = true;
      }
      throw new Error(result.error || "Impossibile caricare i record.");
    }
    if (!Array.isArray(result.rows)) throw new Error("Il server non ha restituito i record.");
    ui.body.append(...result.rows.map((row, index) => recordRow(row, view, view.offset + index)));
    view.loaded += result.rows.length;
    view.offset = result.nextOffset;
    view.total = result.total ?? view.total;
    ui.empty.hidden = view.loaded !== 0;
    const total = numbers.format(view.total);
    ui.count.textContent = view.offset === null
      ? total + " record"
      : numbers.format(view.loaded) + " di " + total + " record";
  } catch (error) {
    if (active !== view) return;
    view.failed = true;
    if (view.loaded === 0) ui.count.textContent = "";
    showError(error instanceof TypeError ? "Connessione interrotta. Riprova a caricare i record." : error.message);
  } finally {
    if (active === view) {
      view.loading = false;
      updateMore(view);
      refreshExport(view);
    }
  }
}

try {
  snapshot = readSnapshot();
  ui.file.textContent = snapshot.file;
  ui.file.hidden = false;
  ui.controls.hidden = false;
  ui.toolbar.hidden = false;
  for (const name of snapshot.tables.keys()) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    ui.table.append(option);
  }
  ui.table.value = snapshot.tables.has(snapshot.table) ? snapshot.table : snapshot.tables.keys().next().value;
  ui.table.disabled = snapshot.tables.size === 1;
  ui.table.addEventListener("change", selectTable);
  ui.more.addEventListener("click", loadRecords);
  ui.export.addEventListener("click", exportRdf);
  ui.body.addEventListener("click", event => {
    const button = event.target.closest("button.record-value");
    if (button) openIriEditor(button);
  });
  ui.iriForm.addEventListener("submit", event => {
    event.preventDefault();
    if (!editing) return;
    const value = ui.iriInput.value.trim();
    if (validIri(value)) {
      setIri(value);
    } else {
      showIriError("Inserisci un URI o IRI assoluto, per esempio https://esempio.it/risorsa o urn:isbn:9780000000000.");
      ui.iriInput.focus();
    }
  });
  ui.iriInput.addEventListener("input", () => showIriError(""));
  ui.iriReset.addEventListener("click", () => { if (editing) setIri(null); });
  ui.iriCancel.addEventListener("click", () => ui.iriDialog.close());
  ui.iriDialog.addEventListener("close", () => { editing = null; });
  ui.scroll.addEventListener("scroll", () => {
    if (!active.failed && ui.scroll.scrollHeight - ui.scroll.scrollTop - ui.scroll.clientHeight < 120) {
      loadRecords();
    }
  }, { passive: true });
  selectTable();
} catch {
  showError("Apri questa pagina con il pulsante «Visualizza record mappati» nella mappatura.");
}
