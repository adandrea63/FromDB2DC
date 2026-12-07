import asyncio
import logging
import os
import secrets
import sqlite3
from contextlib import asynccontextmanager, closing, contextmanager, suppress
from hashlib import sha256
from pathlib import Path
from tempfile import gettempdir
from time import time

from starlette.concurrency import run_in_threadpool


COOKIE = "mappatura_sqlite_session"
LIFETIME = 60 * 60
MAX_FILES = 64
MAX_STORAGE = 300 * 1024 * 1024
LOGGER = logging.getLogger(__name__)


class StorageFull(Exception):
    pass


class Uploads:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(mode=0o700, exist_ok=True)
        if self.directory.is_symlink() or (
            os.name == "posix" and self.directory.stat().st_uid != os.getuid()
        ):
            raise OSError("La cartella temporanea non appartiene all'applicazione.")
        if os.name == "posix":
            self.directory.chmod(0o700)
        self.index = self.directory / "sessioni.sqlite"
        self.slots = asyncio.Semaphore(3)
        with self.write_index() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS uploads (
                    id TEXT PRIMARY KEY,
                    owner TEXT NOT NULL,
                    filename TEXT NOT NULL UNIQUE,
                    size INTEGER NOT NULL,
                    expires REAL NOT NULL
                )
            """)

    @contextmanager
    def write_index(self):
        with closing(sqlite3.connect(self.index, timeout=5)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    def get(self, database_id, owner):
        if not owner:
            return None
        with closing(sqlite3.connect(self.index, timeout=5)) as db:
            row = db.execute(
                "SELECT filename FROM uploads WHERE id = ? AND owner = ? AND expires > ?",
                (database_id, owner, time()),
            ).fetchone()
        return self.directory / row[0] if row else None

    def install(self, path, owner, previous):
        size = path.stat().st_size
        database_id = secrets.token_urlsafe(24)
        now = time()
        with self.write_index() as db:
            self.remove_expired(db, now)
            db.execute("UPDATE uploads SET expires = 0 WHERE id = ? AND owner = ?", (previous, owner))
            count, total_size = db.execute(
                "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM uploads WHERE expires > ?", (now,),
            ).fetchone()
            if count >= MAX_FILES or total_size + size > MAX_STORAGE:
                raise StorageFull
            db.execute(
                "INSERT INTO uploads (id, owner, filename, size, expires) VALUES (?, ?, ?, ?, ?)",
                (database_id, owner, path.name, size, now + LIFETIME),
            )
        return database_id

    @staticmethod
    def remove_file(path):
        try:
            path.unlink(missing_ok=True)
        except PermissionError:
            # Windows may retain the file until an in-progress query closes it.
            return False
        return True

    def remove_expired(self, db, now):
        entries = db.execute("SELECT filename FROM uploads WHERE expires <= ?", (now,)).fetchall()
        for filename, in entries:
            if self.remove_file(self.directory / filename):
                db.execute("DELETE FROM uploads WHERE filename = ?", (filename,))

    def prune(self):
        now = time()
        with self.write_index() as db:
            self.remove_expired(db, now)
            registered = {name for name, in db.execute("SELECT filename FROM uploads")}
            for path in self.directory.glob("db-*.db"):
                # A worker may have stopped before recording a file in the index.
                with suppress(FileNotFoundError):
                    if path.name not in registered and path.stat().st_mtime < now - LIFETIME:
                        self.remove_file(path)


def new_session():
    return secrets.token_urlsafe(32)


def set_session_cookie(request, response, owner):
    response.set_cookie(
        COOKIE, owner,
        path=request.scope.get("root_path", "").rstrip("/") + "/",
        httponly=True,
        samesite="strict",
        secure=request.url.scheme == "https" or os.environ.get("RENDER") == "true",
    )


@asynccontextmanager
async def lifespan(app):
    project = str(Path(__file__).resolve().parent)
    suffix = sha256(os.fsencode(project)).hexdigest()[:20]
    directory = Path(gettempdir()) / f"mappatura-dc-{suffix}"
    store = Uploads(directory)
    app.state.uploads = store

    async def purge_expired():
        while True:
            try:
                await run_in_threadpool(store.prune)
            except (OSError, sqlite3.Error):
                LOGGER.exception("Impossibile eliminare i caricamenti scaduti.")
            await asyncio.sleep(60)

    cleanup = asyncio.create_task(purge_expired())
    try:
        yield
    finally:
        cleanup.cancel()
        with suppress(asyncio.CancelledError):
            await cleanup
