import base64
import json
import re
from pathlib import Path
from urllib.parse import urlsplit
from xml.sax.saxutils import escape, quoteattr


TERMS_FILE = Path(__file__).resolve().parent / "static" / "dcterms.json"
CATALOG = json.loads(TERMS_FILE.read_text(encoding="utf-8"))
DC_NAMESPACE = CATALOG["namespace"]
TERMS = frozenset(term for term, _, _ in CATALOG["properties"])
RDF_NAMESPACE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
BASE64_TYPE = "http://www.w3.org/2001/XMLSchema#base64Binary"
XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n'
XML_ROOT = f'<rdf:RDF xmlns:rdf="{RDF_NAMESPACE}"\n         xmlns:dcterms="{DC_NAMESPACE}">\n'
XML_INVALID = re.compile(r"[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\U00010000-\U0010FFFF]")
IRI_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:.+\Z")
IRI_FORBIDDEN = re.compile(r'[\s\x00-\x1f\x7f-\x9f<>"{}|\\^`]|%(?![0-9a-fA-F]{2})')
WEB_SCHEMES = {"http", "https", "ftp"}


def valid_iri(value):
    if (
        not isinstance(value, str) or len(value) > 4096 or not IRI_SCHEME.fullmatch(value)
        or IRI_FORBIDDEN.search(value) or XML_INVALID.search(value) or value.count("#") > 1
    ):
        return False
    try:
        parts = urlsplit(value)
        if parts.scheme in WEB_SCHEMES and not parts.hostname:
            return False
        if parts.netloc:
            # Accessing port also checks that the authority has a valid port.
            parts.port
        return not any(char in parts.path + parts.query + parts.fragment for char in "[]")
    except ValueError:
        return False


def export_mapping(pairs, overrides):
    if not isinstance(pairs, list) or not pairs or not isinstance(overrides, list):
        raise ValueError("Il mapping da esportare non è valido.")
    properties = []
    seen = set()
    for pair in pairs:
        if not isinstance(pair, dict):
            raise ValueError("Una corrispondenza del mapping non è valida.")
        column, term = pair.get("column"), pair.get("term")
        if not isinstance(column, str) or not isinstance(term, str) or term not in TERMS:
            raise ValueError("Una corrispondenza del mapping non è valida.")
        entry = (column, term)
        if entry in seen:
            raise ValueError("Il mapping contiene una corrispondenza duplicata.")
        seen.add(entry)
        properties.append(entry)

    replacements = {}
    for item in overrides:
        if not isinstance(item, dict):
            raise ValueError("Una sostituzione URI/IRI non è valida.")
        row, position, iri = item.get("row"), item.get("pairIndex"), item.get("iri")
        if (type(row) is not int or not 0 <= row < 2**63
                or type(position) is not int or not 0 <= position < len(properties)
                or (row, position) in replacements or not valid_iri(iri)):
            raise ValueError("Una sostituzione URI/IRI non è valida.")
        replacements[row, position] = iri
    return properties, replacements


def write_rdf_xml(output, rows, fields, properties, replacements):
    field_positions = {field: position for position, field in enumerate(fields)}
    layout = [(field_positions[column], f"dcterms:{term}") for column, term in properties]
    output.write((XML_DECLARATION + XML_ROOT).encode("utf-8"))
    for row_number, row in enumerate(rows):
        output.write(b"  <rdf:Description>\n")
        for pair_index, (column_index, tag) in enumerate(layout):
            replacement = replacements.get((row_number, pair_index))
            value = row[column_index]
            if replacement is not None:
                element = f"<{tag} rdf:resource={quoteattr(replacement)}/>"
            elif isinstance(value, bytes):
                literal = base64.b64encode(value).decode("ascii")
                element = f'<{tag} rdf:datatype="{BASE64_TYPE}">{literal}</{tag}>'
            elif value is not None:
                literal = escape(XML_INVALID.sub("\uFFFD", str(value)), {"\r": "&#13;"})
                element = f"<{tag}>{literal}</{tag}>"
            else:
                continue
            output.write(f"    {element}\n".encode("utf-8"))
        output.write(b"  </rdf:Description>\n")
    output.write(b"</rdf:RDF>\n")
