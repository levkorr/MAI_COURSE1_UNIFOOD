import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from werkzeug.serving import make_server

root = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(root))
scratch = Path(sys.argv[1])
db_path = scratch / 'mobile.sqlite3'
db_path.touch(exist_ok=False)
os.environ['REPORT_DB'] = str(db_path)
import app


class FixtureDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        instant = cls(2026, 11, 25, 10, 30, tzinfo=app.MOSCOW)
        return instant.astimezone(tz) if tz is not None else instant.replace(tzinfo=None)


def load_fixture(university):
    name = 'places-cache.json' if university == 'mai' else f'places-cache-{university}.json'
    return json.loads((root / name).read_text(encoding='utf-8')), False

app.get_places = load_fixture
app.datetime = FixtureDateTime


def seed_follow_up():
    # Use a dedicated visitor and a place away from the first card used by the other tests.
    catalog, _ = load_fixture('mai')
    place = sorted(catalog['places'], key=lambda item: item['distance'])[3]
    guests = [app.app.test_client() for _ in range(2)]
    now = time.time()
    with patch('app.time') as clock:
        clock.time.return_value = now - 300
        for guest in guests:
            response = guest.post('/api/plans', json={'place_id': place['id'], 'time': '10:35'})
            assert response.status_code == 201
        report = {'place_id': place['id'], 'people_range': '15-20'}
        clock.time.return_value = now - 200
        for _ in range(5):
            response = app.app.test_client().post('/api/check-ins', json=report)
            assert response.status_code == 201
    response = guests[0].post('/api/check-ins', json=report)
    assert response.status_code == 201
    visitor = guests[1].get_cookie('mp-visitor')
    (scratch / 'follow-up.json').write_text(json.dumps(dict(
        cookie=visitor.key, value=visitor.value, id=place['id'], name=place['name'])), encoding='utf-8')


seed_follow_up()
with make_server('127.0.0.1', 0, app.app, threaded=True) as server:
    port_file = scratch / 'flask-port.tmp'
    port_file.write_text(str(server.server_port), encoding='ascii')
    port_file.replace(scratch / 'flask-port')
    server.serve_forever()
