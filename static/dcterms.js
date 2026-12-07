const response = await fetch(new URL("./dcterms.json", import.meta.url));
if (!response.ok) throw new Error("Impossibile caricare le proprietà Dublin Core.");
const catalog = await response.json();

export const namespace = catalog.namespace;
export const terms = catalog.properties.map(([id, label, description]) => ({ id, label, description }));
