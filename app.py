import json
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryFile
from time import monotonic
from urllib.parse import quote

from starlette.applications import Starlette
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import FileResponse, JSONResponse, StreamingResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from rdf_xml import export_mapping, write_rdf_xml
from sessioni import COOKIE, StorageFull, lifespan, new_session, set_session_cookie


STATIC = Path(__file__).resolve().parent / "static"
MAX_UPLOAD = 50 * 1024 * 1024
MAX_RECORD_REQUEST = 128 * 1024
MAX_EXPORT_REQUEST = 8 * 1024 * 1024
PAGE_SIZE = 80
SQLITE_SIGNATURE = b"SQLite format 3\x00"
PRIVATE_HEADERS = {"Cache-Control": "private, no-store"}
EXPIRED_MESSAGE = "La copia temporanea non è disponibile. Torna alla mappatura e riapri il database SQLite."


class RequestError(Exception):
    def __init__(self, message, status):
        super().__init__(message)
        self.status = status


@contextmanager
def open_sqlite(path, seconds=6):
    uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
        if hasattr(db, "setconfig") and hasattr(sqlite3, "SQLITE_DBCONFIG_DEFENSIVE"):
            db.setconfig(sqlite3.SQLITE_DBCONFIG_DEFENSIVE, True)
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA cell_size_check=ON")
        deadline = monotonic() + seconds
        db.set_progress_handler(lambda: monotonic() >= deadline, 2000)
        yield db


def read_fields(db, table):
    fields = db.execute(
        'SELECT name, type, pk FROM pragma_table_xinfo(?) WHERE hidden <> 1 ORDER BY cid',
        (table,),
    ).fetchall()
    return [
        {"name": name, "type": field_type, "primaryKey": position}
        for name, field_type, position in fields
    ]


def read_schema(path):
    with path.open("rb") as source:
        if source.read(len(SQLITE_SIGNATURE)) != SQLITE_SIGNATURE:
            raise RequestError("Scegli un file in formato SQLite 3.", 422)

    with open_sqlite(path) as db:
        names = db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' "
            "AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name COLLATE NOCASE"
        ).fetchall()
        return {"tables": [{"name": name, "fields": read_fields(db, name)} for name, in names]}


async def receive_database(request, path):
    size = 0
    with path.open("wb") as target:
        async for part in request.stream():
            size += len(part)
            if size > MAX_UPLOAD:
                raise RequestError("Il file supera il limite di 50 MiB.", 413)
            target.write(part)


def json_error(message, status):
    return JSONResponse({"error": message}, status_code=status, headers=PRIVATE_HEADERS)


def media_type(request):
    return request.headers.get("content-type", "").split(";", 1)[0].strip().lower()


async def inspect_database(request):
    if media_type(request) != "application/octet-stream":
        return json_error("Apri il file con il pulsante Apri file SQLite.", 415)
    try:
        length = int(request.headers.get("content-length", "0"))
    except ValueError:
        return json_error("La dimensione dichiarata del file non è valida.", 400)
    if length < 0:
        return json_error("La dimensione dichiarata del file non è valida.", 400)
    if length > MAX_UPLOAD:
        return json_error("Il file supera il limite di 50 MiB.", 413)

    store = request.app.state.uploads
    current_owner = request.cookies.get(COOKIE)
    owner = current_owner or new_session()
    previous = request.headers.get("x-database-id")
    path = None
    try:
        async with store.slots:
            with NamedTemporaryFile(dir=store.directory, prefix="db-", suffix=".db", delete=False) as target:
                path = Path(target.name)
            await receive_database(request, path)
            schema = await run_in_threadpool(read_schema, path)
            schema["databaseId"] = await run_in_threadpool(store.install, path, owner, previous)
            path = None
        response = JSONResponse(schema, headers=PRIVATE_HEADERS)
        if not current_owner:
            set_session_cookie(request, response, owner)
        return response
    except RequestError as error:
        return json_error(str(error), error.status)
    except StorageFull:
        return json_error("Lo spazio per i caricamenti è momentaneamente occupato. Riprova tra poco.", 503)
    except ClientDisconnect:
        return json_error("Caricamento interrotto. Seleziona di nuovo il file.", 400)
    except (sqlite3.Error, UnicodeError):
        return json_error("Impossibile leggere la struttura. Verifica che il database SQLite sia integro e salvo.", 422)
    except OSError:
        return json_error("Impossibile leggere la copia temporanea del file.", 503)
    finally:
        if path is not None:
            store.remove_file(path)


async def request_json(request, limit):
    if media_type(request) != "application/json":
        raise RequestError("Il formato della richiesta non è valido.", 415)
    payload = bytearray()
    async for chunk in request.stream():
        if len(payload) + len(chunk) > limit:
            raise RequestError("La richiesta è troppo grande.", 413)
        payload.extend(chunk)
    try:
        data = json.loads(payload)
    except (ValueError, RecursionError) as error:
        raise RequestError("La richiesta non è valida.", 400) from error
    if not isinstance(data, dict):
        raise RequestError("La richiesta non è valida.", 400)
    return data


def source_parameters(data):
    database_id = data.get("databaseId")
    table = data.get("table")
    if not isinstance(database_id, str) or len(database_id) != 32 or not isinstance(table, str):
        raise RequestError("Indica il database e la tabella del mapping.", 400)
    return database_id, table


async def database_path(request, database_id):
    path = await run_in_threadpool(request.app.state.uploads.get, database_id, request.cookies.get(COOKIE))
    if path is None or not path.is_file():
        raise RequestError(EXPIRED_MESSAGE, 410)
    return path


async def record_parameters(request):
    data = await request_json(request, MAX_RECORD_REQUEST)
    database_id, table = source_parameters(data)
    columns = data.get("columns")
    offset = data.get("offset")
    if (
        not isinstance(columns, list) or not columns
        or any(not isinstance(column, str) for column in columns)
        or len(set(columns)) != len(columns)
        or type(offset) is not int or not 0 <= offset < 2**63 - PAGE_SIZE
    ):
        raise RequestError("Indica una tabella, i campi mappati e la posizione dei record.", 400)
    return database_id, table, columns, offset


def quote_identifier(name):
    return '"' + name.replace('"', '""') + '"'


def display_value(value):
    if value is None:
        return None
    if isinstance(value, bytes):
        return f"[BLOB · {len(value)} byte]"
    return str(value)


def table_projection(db, table, columns):
    exists = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? "
        "AND substr(name, 1, 7) <> 'sqlite_'", (table,),
    ).fetchone()
    if not exists:
        raise RequestError("La tabella del mapping non è presente nel database.", 422)
    available = {field["name"] for field in read_fields(db, table)}
    if not set(columns) <= available:
        raise RequestError("Uno o più campi del mapping non sono presenti nella tabella.", 422)
    # Preview and export share the scan order of the immutable copy.
    source = f"main.{quote_identifier(table)} NOT INDEXED"
    projection = ", ".join(quote_identifier(column) for column in columns)
    return source, projection


def decode_sqlite_text(value):
    return value.decode("utf-8", errors="replace")


def read_records(path, table, columns, offset):
    with open_sqlite(path) as db:
        source, projection = table_projection(db, table, columns)
        total = db.execute(f"SELECT COUNT(*) FROM {source}").fetchone()[0] if offset == 0 else None
        db.text_factory = decode_sqlite_text
        rows = db.execute(
            f"SELECT {projection} FROM {source} LIMIT ? OFFSET ?", (PAGE_SIZE + 1, offset),
        ).fetchall()
    return {
        "rows": [[display_value(value) for value in row] for row in rows[:PAGE_SIZE]],
        "nextOffset": offset + PAGE_SIZE if len(rows) > PAGE_SIZE else None,
        "total": total,
    }


async def records(request):
    path = None
    try:
        database_id, table, columns, offset = await record_parameters(request)
        path = await database_path(request, database_id)
        result = await run_in_threadpool(read_records, path, table, columns, offset)
        return JSONResponse(result, headers=PRIVATE_HEADERS)
    except RequestError as error:
        return json_error(str(error), error.status)
    except ClientDisconnect:
        return json_error("Lettura interrotta. Riprova a caricare i record.", 400)
    except UnicodeError:
        return json_error("Il nome della tabella o del campo non è valido.", 400)
    except (sqlite3.Error, OSError):
        if path is not None and not path.is_file():
            return json_error(EXPIRED_MESSAGE, 410)
        return json_error("Impossibile leggere i record della tabella SQLite.", 422)


def create_rdf(path, table, properties, replacements):
    fields = list(dict.fromkeys(column for column, _ in properties))
    with open_sqlite(path, seconds=60) as db:
        source, projection = table_projection(db, table, fields)
        if replacements:
            total = db.execute(f"SELECT COUNT(*) FROM {source}").fetchone()[0]
            if max(row for row, _ in replacements) >= total:
                raise RequestError("Un record con URI/IRI non è presente nella tabella.", 422)
        db.text_factory = decode_sqlite_text
        rows = db.execute(f"SELECT {projection} FROM {source}")
        output = TemporaryFile(mode="w+b", dir=path.parent)
        try:
            write_rdf_xml(output, rows, fields, properties, replacements)
            size = output.tell()
            output.seek(0)
        except BaseException:
            output.close()
            raise
    return output, size


def file_chunks(output):
    with output:
        while chunk := output.read(64 * 1024):
            yield chunk


async def export_rdf(request):
    path = None
    try:
        data = await request_json(request, MAX_EXPORT_REQUEST)
        database_id, table = source_parameters(data)
        path = await database_path(request, database_id)
        properties, replacements = export_mapping(data.get("pairs"), data.get("overrides", []))
        async with request.app.state.uploads.slots:
            output, size = await run_in_threadpool(create_rdf, path, table, properties, replacements)
    except RequestError as error:
        return json_error(str(error), error.status)
    except UnicodeError:
        return json_error("Il nome della tabella o del campo non è valido.", 400)
    except ValueError as error:
        return json_error(str(error), 422)
    except ClientDisconnect:
        return json_error("Esportazione interrotta. Riprova il download.", 400)
    except (sqlite3.Error, OSError):
        if path is not None and not path.is_file():
            return json_error(EXPIRED_MESSAGE, 410)
        return json_error("Impossibile preparare il file RDF/XML.", 503)

    stem = "".join(char if char.isalnum() or char in "._-" else "_" for char in table)
    name = quote(f"dublin_core_{stem.strip('._')[:100] or 'tabella'}.xml")
    return StreamingResponse(
        file_chunks(output),
        media_type="application/rdf+xml",
        headers={
            **PRIVATE_HEADERS,
            "Content-Length": str(size),
            "Content-Disposition": f"attachment; filename*=UTF-8''{name}",
        },
        background=BackgroundTask(output.close),
    )


def index(request):
    response = FileResponse(STATIC / "index.html", headers=PRIVATE_HEADERS)
    if not request.cookies.get(COOKIE):
        set_session_cookie(request, response, new_session())
    return response


def preview(request):
    return FileResponse(STATIC / "anteprima.html", headers=PRIVATE_HEADERS)


app = Starlette(lifespan=lifespan, routes=[
    Route("/", index),
    Route("/schema", inspect_database, methods=["POST"]),
    Route("/anteprima", preview),
    Route("/records", records, methods=["POST"]),
    Route("/esporta-rdf", export_rdf, methods=["POST"]),
    Mount("/static", app=StaticFiles(directory=STATIC)),
])


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=8001)
