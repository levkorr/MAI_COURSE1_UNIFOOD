import argparse
from contextlib import closing, contextmanager
import os
from pathlib import Path
import sqlite3


class PostgresDatabase:
    def __init__(self, connection):
        self.connection = connection

    def execute(self, query, params=()):
        # Application queries use positional SQLite placeholders in both backends.
        return self.connection.execute(query.replace('?', '%s'), params)


@contextmanager
def postgres_database(url):
    from psycopg import connect
    from psycopg.rows import dict_row

    with connect(url, row_factory=dict_row, prepare_threshold=None,
                 sslmode='require', connect_timeout=5) as connection:
        yield PostgresDatabase(connection)


def absolute_path(value):
    path = Path(value)
    if not path.is_absolute():
        raise ValueError(f'SQLite path must be absolute: {value!r}')
    return path


def prepare_schema(db):
    db.execute('''CREATE TABLE IF NOT EXISTS reports (
        place_id TEXT PRIMARY KEY, people_range TEXT NOT NULL, observed_at REAL NOT NULL)''')
    db.execute('''CREATE TABLE IF NOT EXISTS visitor_observations (
        id INTEGER PRIMARY KEY, place_id TEXT NOT NULL,
        people_range TEXT NOT NULL, observed_at REAL NOT NULL)''')
    db.execute('''CREATE INDEX IF NOT EXISTS observations_place_time
        ON visitor_observations(place_id, observed_at)''')
    db.execute('''CREATE TABLE IF NOT EXISTS visit_plans (
        visitor_id TEXT NOT NULL, visit_date TEXT NOT NULL,
        place_id TEXT NOT NULL, slot TEXT NOT NULL,
        university TEXT NOT NULL DEFAULT 'mai', PRIMARY KEY (visitor_id, visit_date))''')
    if 'university' not in [row['name'] for row in db.execute('PRAGMA table_info(visit_plans)')]:
        db.execute("ALTER TABLE visit_plans ADD COLUMN university TEXT NOT NULL DEFAULT 'mai'")
    if 'created_at' not in [row['name'] for row in db.execute('PRAGMA table_info(visit_plans)')]:
        db.execute('ALTER TABLE visit_plans ADD COLUMN created_at REAL')
    columns = {row['name'] for row in db.execute('PRAGMA table_info(visitor_observations)')}
    for name, kind in [('visitor_id', 'TEXT'), ('first_at', 'REAL'), ('planned_at', 'REAL')]:
        if name not in columns:
            db.execute(f'ALTER TABLE visitor_observations ADD COLUMN {name} {kind}')
    db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS observation_per_visitor
        ON visitor_observations(place_id, visitor_id)""")
    db.execute('''INSERT INTO visitor_observations (place_id, people_range, observed_at)
        SELECT r.place_id, r.people_range, r.observed_at FROM reports r
        WHERE NOT EXISTS (
            SELECT 1 FROM visitor_observations o
            WHERE o.place_id = r.place_id AND o.people_range = r.people_range
              AND o.observed_at = r.observed_at)''')


@contextmanager
def database(path, *, existing=False, write=False):
    # SQLite's mode=rw also prevents recreation if the mounted file disappears later.
    target = Path(path).as_uri() + '?mode=rw' if existing else path
    try:
        connection = sqlite3.connect(target, timeout=10, uri=existing)
    except sqlite3.Error as error:
        raise sqlite3.OperationalError(f'Cannot open SQLite database {path}: {error}') from error
    with closing(connection) as db, db:
        db.row_factory = sqlite3.Row
        if db.execute('PRAGMA user_version').fetchone()[0] < 2:
            with db:
                db.execute('BEGIN IMMEDIATE')
                # A different connection may have migrated the file while we waited.
                if db.execute('PRAGMA user_version').fetchone()[0] < 2:
                    prepare_schema(db)
                    db.execute('PRAGMA user_version = 2')
        db.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        yield db


def import_sqlite(path, url):
    # Work on an in-memory copy so even legacy schema upgrades leave the file intact.
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as source:
        with closing(sqlite3.connect(':memory:')) as snapshot:
            source.backup(snapshot)
            snapshot.row_factory = sqlite3.Row
            prepare_schema(snapshot)
            observations = snapshot.execute(
                'SELECT place_id, people_range, observed_at, visitor_id, first_at, planned_at FROM visitor_observations ORDER BY id')
            plans = snapshot.execute(
                'SELECT visitor_id, visit_date, place_id, slot, university, created_at FROM visit_plans')
            with postgres_database(url) as target:
                target.execute('LOCK TABLE visitor_observations, visit_plans IN SHARE ROW EXCLUSIVE MODE')
                contents = target.execute('''SELECT EXISTS (SELECT 1 FROM visitor_observations)
                    OR EXISTS (SELECT 1 FROM visit_plans) AS has_data''').fetchone()
                if contents['has_data']:
                    raise ValueError('Supabase app tables must be empty before importing')
                for row in observations:
                    target.execute('''INSERT INTO visitor_observations (place_id, people_range, observed_at, visitor_id, first_at, planned_at)
                        VALUES (?, ?, ?, ?, ?, ?)''', tuple(row))
                for row in plans:
                    target.execute('''INSERT INTO visit_plans (visitor_id, visit_date, place_id, slot, university, created_at)
                        VALUES (?, ?, ?, ?, ?, ?)''', tuple(row))


def main():
    parser = argparse.ArgumentParser(description='Provision the reports database')
    parser.add_argument('command', choices=['init', 'import-sqlite'])
    parser.add_argument('path')
    args = parser.parse_args()
    if args.command == 'import-sqlite':
        url = os.environ.get('DATABASE_URL')
        if not url:
            parser.error('DATABASE_URL is required for import-sqlite')
        try:
            import_sqlite(absolute_path(args.path), url)
        except (OSError, ValueError, sqlite3.Error) as error:
            parser.exit(1, f'Cannot import SQLite database: {error}\n')
        return
    try:
        path = absolute_path(args.path)
        path.touch(exist_ok=False)
        try:
            with database(path, existing=True):
                pass
        except sqlite3.Error:
            path.unlink()
            raise
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, f'Cannot initialize SQLite database: {error}\n')


if __name__ == '__main__':
    main()
