import { terms } from "./dcterms.js?v=3";
import { downloadBlob, filePart } from "./download.js";
import { Mapping, savedTables } from "./mapping.js?v=3";

const mapping = new Mapping();
const maxUpload = 50 * 1024 * 1024;
const byId = id => document.getElementById(id);
const ui = {
  status: byId("mapping-status"),
  file: byId("database-file"),
  fileName: byId("database-name"),
  uploadMessage: byId("upload-message"),
  table: byId("table-select"),
  fields: byId("fields"),
  fieldsEmpty: byId("fields-empty"),
  fieldCount: byId("field-count"),
  search: byId("term-search"),
  terms: byId("terms"),
  termsEmpty: byId("terms-empty"),
  termCount: byId("term-count"),
  mappingCount: byId("mapping-count"),
  mappingRows: byId("mapping-rows"),
  mappingTable: byId("mapping-table"),
  mappingEmpty: byId("mapping-empty"),
  preview: byId("open-preview"),
  export: byId("export-mapping"),
  import: byId("import-mapping"),
  mappingFile: byId("mapping-file"),
  importMessage: byId("mapping-import-message"),
  change: byId("mapping-replace-dialog"),
  changeTitle: byId("mapping-replace-title"),
  changeDetail: byId("mapping-replace-detail"),
  changeCancel: byId("mapping-replace-cancel"),
  changeProceed: byId("mapping-replace-proceed"),
  changeSave: byId("mapping-replace-save"),
  source: byId("mapping-source-dialog"),
  sourceTable: byId("mapping-source-table"),
  sourceApply: byId("mapping-source-apply"),
  sourceCancel: byId("mapping-source-cancel")
};
let uploading = false;
let pendingChange;
let pendingImport;
let importSequence = 0;

function node(tag, name, classes) {
  const element = document.createElement(tag);
  if (name !== undefined) element.textContent = name;
  if (classes) element.className = classes;
  return element;
}

function choice(key, label, detail, isTerm) {
  const item = node("li");
  const button = node("button", undefined, "choice");
  button.type = "button";
  button.dataset.key = key;
  button.setAttribute("aria-pressed", "false");
  const content = node("span", undefined, "choice-content");
  content.append(
    node(isTerm ? "code" : "span", label, isTerm ? "choice-label term-id" : "choice-label"),
    node("span", detail, "choice-detail")
  );
  const mark = node("span", undefined, "pair-count");
  mark.hidden = true;
  button.append(content, mark);
  item.append(button);
  return item;
}

function normalize(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function renderTables() {
  ui.fileName.textContent = mapping.database?.name ?? "Nessun database aperto";
  const tables = mapping.database?.tables ?? [];
  ui.table.replaceChildren(...tables.map((table, index) => {
    const option = node("option", table.name);
    option.value = String(index);
    return option;
  }));
  ui.table.disabled = uploading || tables.length === 0;
  if (tables.length) {
    ui.table.value = String(mapping.tableIndex);
  } else {
    ui.table.append(node("option", mapping.database ? "Nessuna tabella disponibile" : "Scegli prima un file"));
  }
}

function renderFields() {
  const fields = mapping.table?.fields ?? [];
  ui.fields.replaceChildren(...fields.map(field => {
    const type = field.type || "Tipo non dichiarato";
    return choice(field.name, field.name, field.primaryKey ? type + " · Chiave primaria" : type, false);
  }));
  ui.fields.scrollTop = 0;
  ui.fieldCount.textContent = mapping.table ? String(fields.length) : "";
  ui.fieldsEmpty.hidden = fields.length > 0;
  ui.fieldsEmpty.textContent = mapping.database
    ? "La tabella selezionata non contiene campi disponibili."
    : "Dopo il caricamento, qui compaiono i campi della tabella selezionata.";
}

function renderTerms() {
  const query = normalize(ui.search.value);
  const visible = terms.filter(term =>
    normalize("dcterms:" + term.id + " " + term.label + " " + term.description).includes(query)
  );
  ui.terms.replaceChildren(...visible.map(term => choice(
    term.id, "dcterms:" + term.id, term.label + " · " + term.description, true
  )));
  ui.terms.scrollTop = 0;
  ui.termsEmpty.hidden = visible.length > 0;
  ui.termCount.textContent = query ? visible.length + " su " + terms.length : terms.length + " termini";
}

function addNumber(numbers, key, number) {
  const list = numbers.get(key) ?? [];
  list.push(number);
  numbers.set(key, list);
}

function paint(list, numbers, side, disabled) {
  for (const button of list.querySelectorAll("button")) {
    const ids = numbers.get(button.dataset.key) ?? [];
    const selected = mapping.pending?.side === side && mapping.pending.name === button.dataset.key;
    button.classList.toggle("is-mapped", ids.length > 0);
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    button.disabled = disabled;
    const mark = button.querySelector(".pair-count");
    mark.hidden = ids.length === 0;
    mark.textContent = ids.length <= 2 ? ids.join(" / ") : ids.length + " coppie";
    mark.title = ids.length ? "Corrispondenze " + ids.join(", ") : "";
  }
}

function paintChoices() {
  const fields = new Map();
  const targets = new Map();
  for (const pair of mapping.pairs) {
    if (pair.table === mapping.table?.name) addNumber(fields, pair.column, pair.number);
    addNumber(targets, pair.term, pair.number);
  }
  paint(ui.fields, fields, "field", uploading);
  paint(ui.terms, targets, "term", uploading || !mapping.table?.fields.length);
}

function renderMappings() {
  ui.mappingRows.replaceChildren(...mapping.pairs.map(pair => {
    const row = node("tr");
    const field = node("td");
    field.append(
      node("strong", pair.column, "mapping-field"),
      node("span", "#" + pair.number + " · " + pair.table, "mapping-source")
    );
    const term = node("td");
    term.append(node("code", "dcterms:" + pair.term, "mapping-term"));
    const action = node("td");
    const remove = node("button", "Rimuovi", "remove");
    remove.type = "button";
    remove.dataset.number = String(pair.number);
    remove.setAttribute("aria-label", "Rimuovi la corrispondenza tra " + pair.column + " e dcterms:" + pair.term);
    remove.disabled = uploading;
    action.append(remove);
    row.append(field, term, action);
    return row;
  }));
  const count = mapping.pairs.length;
  ui.mappingCount.textContent = count + (count === 1 ? " corrispondenza" : " corrispondenze");
  ui.mappingTable.hidden = count === 0;
  ui.mappingEmpty.hidden = count > 0;
  ui.export.disabled = uploading || count === 0;
  ui.import.disabled = uploading || !mapping.table?.fields.length;
  renderPreviewLink();
}

function renderPreviewLink() {
  const enabled = !uploading && mapping.pairs.length > 0 && Boolean(mapping.database?.id);
  ui.preview.setAttribute("aria-disabled", String(!enabled));
  if (!enabled) {
    ui.preview.removeAttribute("href");
    return;
  }
  const snapshot = {
    databaseId: mapping.database.id,
    file: mapping.database.name,
    table: mapping.table?.name,
    pairs: mapping.pairs.map(({ table, column, term }) => ({ table, column, term }))
  };
  // The fragment stays in the browser. The preview requests the values
  // through the browser's session only when it needs them.
  ui.preview.href = "./anteprima#" + encodeURIComponent(JSON.stringify(snapshot));
}

function setSelectionStatus(message) {
  ui.status.classList.toggle("is-pending", mapping.pending !== null);
  ui.status.textContent = message ?? (mapping.table?.fields.length
    ? "Seleziona un campo e un termine per collegarli."
    : mapping.database
      ? "Scegli una tabella con campi da collegare."
      : "Apri un database SQLite per iniziare.");
}

function setUploadMessage(message, isError = false) {
  ui.uploadMessage.hidden = !message;
  ui.uploadMessage.classList.toggle("is-error", isError);
  ui.uploadMessage.textContent = message;
}

function setImportMessage(message, isError = false) {
  ui.importMessage.hidden = !message;
  ui.importMessage.classList.toggle("is-error", isError);
  ui.importMessage.textContent = message;
}

function setUploading(active) {
  uploading = active;
  ui.file.disabled = active;
  ui.file.closest(".file-control").setAttribute("aria-busy", String(active));
  ui.table.disabled = active || !mapping.database?.tables.length;
  paintChoices();
  renderMappings();
}

async function openFile(file) {
  setUploading(true);
  setUploadMessage("Lettura della struttura del file…");
  try {
    const response = await fetch("./schema", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Database-Id": mapping.database?.id ?? ""
      },
      body: file
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Impossibile aprire il file SQLite.");
    if (!Array.isArray(result.tables) || typeof result.databaseId !== "string") {
      throw new Error("Il server non ha restituito la struttura del database.");
    }

    mapping.load(file.name, result.tables, result.databaseId);
    setImportMessage("");
    renderTables();
    renderFields();
    const count = result.tables.length;
    setUploadMessage(count === 1 ? "1 tabella trovata" : count + " tabelle trovate");
    setSelectionStatus();
  } catch (error) {
    const message = error instanceof TypeError ? "Connessione interrotta. Riprova il caricamento." : error.message;
    setUploadMessage(message, true);
  } finally {
    setUploading(false);
  }
}

function saveMapping() {
  const content = JSON.stringify(mapping.exportData(), null, 2) + "\n";
  const name = filePart(mapping.database.name.replace(/\.[^.]*$/, ""), "sqlite");
  const table = filePart(mapping.table.name, "tabella");
  downloadBlob(new Blob([content], { type: "application/json" }), "mapping_" + name + "_" + table + ".json");
  setSelectionStatus("Mapping JSON scaricato.");
}

function confirmChange(title, detail, proceedLabel, saveLabel, apply) {
  if (!mapping.pairs.length) {
    apply();
    return;
  }
  pendingChange = apply;
  ui.changeTitle.textContent = title;
  ui.changeDetail.textContent = detail + " Puoi salvare il mapping di «" + mapping.table.name + "» prima di proseguire.";
  ui.changeProceed.textContent = proceedLabel;
  ui.changeSave.textContent = saveLabel;
  ui.change.showModal();
}

function finishChange(save) {
  const apply = pendingChange;
  pendingChange = null;
  ui.change.close();
  if (!apply) return;
  if (save) saveMapping();
  apply();
}

function applySavedMapping(pairs) {
  const fields = new Set(mapping.table.fields.map(field => field.name));
  const matched = pairs.filter(pair => fields.has(pair.column));
  if (!matched.length) {
    setImportMessage("Nessun campo del mapping coincide con quelli della tabella selezionata.", true);
    return;
  }
  const omitted = pairs.length - matched.length;
  confirmChange("Applica il mapping salvato",
    "Il file sostituirà le corrispondenze della tabella corrente.", "Applica mapping", "Salva e applica", () => {
      mapping.replacePairs(matched);
      paintChoices();
      renderMappings();
      setSelectionStatus();
      const applied = matched.length === 1 ? "Applicata 1 corrispondenza." : "Applicate " + matched.length + " corrispondenze.";
      const skipped = omitted === 0 ? "" : omitted === 1
        ? " Una corrispondenza riguarda un campo assente."
        : " " + omitted + " corrispondenze riguardano campi assenti.";
      setImportMessage(applied + skipped);
    });
}

async function openMappingFile(file) {
  const sequence = ++importSequence;
  const target = mapping.table;
  const database = mapping.database;
  setImportMessage("");
  try {
    const groups = savedTables(JSON.parse(await file.text()));
    if (sequence !== importSequence || uploading || mapping.database !== database || mapping.table !== target) return;
    if (groups.has(target.name)) {
      applySavedMapping(groups.get(target.name));
    } else if (groups.size === 1) {
      applySavedMapping(groups.values().next().value);
    } else {
      pendingImport = groups;
      ui.sourceTable.replaceChildren(...[...groups.keys()].map(name => {
        const option = node("option", name);
        option.value = name;
        return option;
      }));
      ui.sourceTable.value = groups.keys().next().value;
      ui.source.showModal();
    }
  } catch (error) {
    if (sequence !== importSequence) return;
    setImportMessage(error instanceof SyntaxError ? "Il file selezionato non contiene JSON valido." : error.message, true);
  }
}

function handleChoice(result) {
  if (result.action === "pending") {
    const item = result.item;
    const message = item.side === "field"
      ? "Campo selezionato «" + item.name + "». Scegli un termine a destra."
      : "Termine selezionato dcterms:" + item.name + ". Scegli un campo a sinistra.";
    setSelectionStatus(message);
  } else if (result.action === "added" || result.action === "duplicate") {
    const pair = result.pair;
    setSelectionStatus(result.action === "added"
      ? "Corrispondenza " + pair.number + " aggiunta. " + pair.column + " → dcterms:" + pair.term
      : "Questa corrispondenza è già nel mapping.");
  } else {
    setSelectionStatus();
  }
  paintChoices();
  renderMappings();
}

ui.file.addEventListener("change", () => {
  const file = ui.file.files[0];
  ui.file.value = "";
  if (!file || uploading) return;
  if (file.size > maxUpload) {
    setUploadMessage("Il file supera il limite di 50 MiB.", true);
    return;
  }
  importSequence += 1;
  confirmChange("Apri un altro database", "Il nuovo file avvierà una mappatura vuota.", "Apri file", "Salva e apri",
    () => openFile(file));
});
ui.table.addEventListener("change", () => {
  const index = Number(ui.table.value);
  const next = mapping.database?.tables[index];
  if (!next || index === mapping.tableIndex || uploading) return;
  importSequence += 1;
  ui.table.value = String(mapping.tableIndex);
  confirmChange("Cambia tabella", "La tabella «" + next.name + "» partirà con una mappatura vuota.",
    "Cambia tabella", "Salva e cambia", () => {
      mapping.chooseTable(index);
      ui.table.value = String(mapping.tableIndex);
      setImportMessage("");
      renderFields();
      paintChoices();
      renderMappings();
      setSelectionStatus();
    });
});
ui.search.addEventListener("input", () => {
  renderTerms();
  paintChoices();
});
ui.fields.addEventListener("click", event => {
  const button = event.target.closest("button[data-key]");
  if (button && !uploading) handleChoice(mapping.chooseField(button.dataset.key));
});
ui.terms.addEventListener("click", event => {
  const button = event.target.closest("button[data-key]");
  if (button && !uploading) handleChoice(mapping.chooseTerm(button.dataset.key));
});
ui.mappingRows.addEventListener("click", event => {
  const button = event.target.closest("button[data-number]");
  if (!button || uploading) return;
  mapping.remove(Number(button.dataset.number));
  paintChoices();
  renderMappings();
  setSelectionStatus("Corrispondenza rimossa.");
  const next = ui.mappingRows.querySelector("button") ?? ui.table;
  next.focus();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || !mapping.pending || ui.change.open || ui.source.open) return;
  mapping.pending = null;
  setSelectionStatus();
  paintChoices();
});
ui.export.addEventListener("click", () => {
  if (mapping.pairs.length && !uploading) saveMapping();
});
ui.import.addEventListener("click", () => ui.mappingFile.click());
ui.mappingFile.addEventListener("change", () => {
  const file = ui.mappingFile.files[0];
  ui.mappingFile.value = "";
  if (file && !uploading && mapping.table?.fields.length) openMappingFile(file);
});
ui.changeProceed.addEventListener("click", () => finishChange(false));
ui.changeSave.addEventListener("click", () => finishChange(true));
ui.changeCancel.addEventListener("click", () => ui.change.close());
ui.change.addEventListener("close", () => { pendingChange = null; });
ui.sourceApply.addEventListener("click", () => {
  const pairs = pendingImport?.get(ui.sourceTable.value);
  ui.source.close();
  if (pairs) applySavedMapping(pairs);
});
ui.sourceCancel.addEventListener("click", () => ui.source.close());
ui.source.addEventListener("close", () => { pendingImport = null; });

renderTables();
renderFields();
renderTerms();
paintChoices();
renderMappings();
