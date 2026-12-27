from collections import Counter
from flask import Flask, jsonify, render_template, request, g
from places_source import get_places
from pathlib import Path
from contextlib import contextmanager
import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from universities import UNIVERSITIES
from database import database, absolute_path, postgres_database

app = Flask(__name__)
configured_db = os.environ.get('REPORT_DB')
app.config['DATABASE_URL'] = os.environ.get('DATABASE_URL')
app.config['REPORT_DB'] = str(Path(__file__).with_name('reports.sqlite3'))
if configured_db is not None and not app.config['DATABASE_URL'] and not os.environ.get('VERCEL'):
    path = absolute_path(configured_db)
    with database(path, existing=True, write=True) as db:
        # Opening an existing SQLite file can fall back to read-only access.
        db.execute('UPDATE visit_plans SET slot=slot WHERE 0')
    app.config['REPORT_DB'] = str(path)
PEOPLE_RANGES = ('0-5', '5-10', '10-15', '15-20')
REPORT_LIFETIME = 30 * 60
GROUP_WINDOW = 120
FOLLOW_UP_DELAY = 180
REQUIRED_CHECKS = 2
PLAN_WINDOW = 5
MOSCOW = timezone(timedelta(hours=3))


@app.before_request
def identify_visitor():
    try:
        g.visitor_id = str(uuid.UUID(request.cookies.get('mp-visitor', '')))
    except ValueError:
        g.visitor_id = str(uuid.uuid4())
    payload = request.get_json(silent=True)
    g.university = request.args.get('university', payload.get('university', 'mai') if isinstance(payload, dict) else 'mai')
    if not isinstance(g.university, str) or g.university not in UNIVERSITIES:
        return jsonify(error='Университет не найден'), 400
    today = datetime.now(MOSCOW).date()
    g.visit_date = request.args.get('date', payload.get('date', today.isoformat()) if isinstance(payload, dict) else today.isoformat())
    if g.visit_date not in (today.isoformat(), (today + timedelta(days=1)).isoformat()):
        return jsonify(error='Выберите сегодня или завтра'), 400


@app.after_request
def remember_visitor(response):
    if request.cookies.get('mp-visitor') != g.visitor_id:
        response.set_cookie('mp-visitor', g.visitor_id, max_age=365*86400,
                            httponly=True, samesite='Lax', secure=request.is_secure)
    if request.path.startswith('/api/'):
        response.headers['Cache-Control'] = 'no-store'
    return response


@contextmanager
def report_database(*, write=False):
    if app.config['DATABASE_URL']:
        with postgres_database(app.config['DATABASE_URL']) as db:
            yield db
        return
    if os.environ.get('VERCEL'):
        raise RuntimeError('DATABASE_URL is required on Vercel')
    with database(app.config['REPORT_DB'], existing=configured_db is not None, write=write) as db:
        yield db


def report_json(row):
    return dict(people_range=row['people_range'], observed_at=row['observed_at'],
                expires_at=row['observed_at'] + REPORT_LIFETIME)
BREAKS = UNIVERSITIES['mai']['breaks']
SLOTS = UNIVERSITIES['mai']['slots']



def nearby_plan(plan, place_id, now):
    if not plan or plan['place_id'] != place_id or plan['created_at'] is None:
        return None
    if abs(slot_minutes(plan['slot']) - (now.hour * 60 + now.minute)) <= PLAN_WINDOW:
        return plan['created_at']
    return None


def occupancy(place, observations, *, plan=None, now=None):
    result = {key: value for key, value in place.items() if key not in ('price', 'base')}
    result.update(load=0, people=None, report_count=0, status='Нет оценок', tone='neutral',
                  current_report=None, confidence='empty', request_check=False, reported_range=None)
    if not observations:
        return result

    start = min(row['first_at'] for row in observations)
    planned_at = nearby_plan(plan, place['id'], now) if plan else None
    # Keep the answer blind on the list, detail page and map, including before the prompt.
    if (planned_at is not None and planned_at < start
            and not any(row['visitor_id'] == g.visitor_id for row in observations)):
        if time.time() >= start + FOLLOW_UP_DELAY:
            result.update(request_check=True, status='Нужна ваша оценка', confidence='requested')
        return result

    ranges = {row['people_range'] for row in observations}
    result.update(report_count=len(observations), current_report=report_json(observations[-1]),
                  confidence='pending', status='Ждём подтверждения')
    if len(ranges) == 1:
        result['reported_range'] = observations[0]['people_range']
    indices = [PEOPLE_RANGES.index(value) for value in ranges]
    if max(indices) - min(indices) >= 2:
        result.update(confidence='conflict', status='Оценки расходятся')
        return result

    # A burst supplies one initial signal, regardless of how many browsers sent it.
    initial = {row['people_range'] for row in observations if row['first_at'] < start + GROUP_WINDOW}
    checks = Counter(row['people_range'] for row in observations
                     if row['first_at'] >= start + FOLLOW_UP_DELAY
                     and row['planned_at'] is not None and row['planned_at'] < start)
    matches = [interval for interval in initial if checks[interval] >= REQUIRED_CHECKS]
    if len(matches) > 1:
        # Two qualifying ranges have no unique answer. Never depend on set iteration order.
        result.update(confidence='conflict', status='Оценки расходятся')
    elif matches:
        interval = matches[0]
        low, high = map(int, interval.split('-'))
        people = (low + high) / 2
        load = round(people / 20 * 100)
        result.update(confidence='confirmed', people=people, load=load, reported_range=interval,
                      status='Свободно' if load < 45 else 'Умеренно' if load < 70 else 'Много людей',
                      tone='green' if load < 45 else 'amber' if load < 70 else 'red')
    return result


def active_observations(db, timestamp):
    result = {}
    for row in db.execute("""SELECT place_id, visitor_id, people_range, observed_at, planned_at,
                                    COALESCE(first_at, observed_at) AS first_at
                             FROM visitor_observations WHERE observed_at > ?
                             ORDER BY observed_at, id""", (timestamp - REPORT_LIFETIME,)):
        result.setdefault(row['place_id'], []).append(row)
    return result


@app.get('/')
def index():
    return render_template('index.html', breaks=BREAKS, universities=UNIVERSITIES)


@app.get('/ui-kit')
def ui_kit():
    return render_template('ui-kit.html')


@app.get('/ui-kit/layout-example')
def ui_kit_layout_example():
    return render_template('ui-kit-layout.html')


@app.get('/ui-kit/place-card-example')
def ui_kit_place_card_example():
    return render_template('ui-kit-place-card-example.html')


@app.get('/ui-kit/check-in-example')
def ui_kit_check_in_example():
    return render_template('ui-kit-check-in-example.html')


@app.get('/api/places')
def places():
    slot = request.args.get('time', 'now')
    if slot != 'now' and slot not in UNIVERSITIES[g.university]['slots']:
        return jsonify(error='Выберите время из списка'), 400
    try:
        data, stale = get_places(g.university)
    except RuntimeError as error:
        return jsonify(error=str(error)), 503
    with report_database() as db:
        now = datetime.now(MOSCOW)
        today = now.date().isoformat() if slot == 'now' else g.visit_date
        own = db.execute('SELECT place_id, slot, created_at FROM visit_plans WHERE visitor_id=? AND visit_date=? AND university=?',
                         (g.visitor_id, today, g.university)).fetchone()
        if slot == 'now':
            reports = active_observations(db, time.time())
            result = [occupancy(p, reports.get(p['id'], []), plan=own, now=now) for p in data['places']]
        else:
            minute = slot_minutes(slot)
            counts = {}
            for row in db.execute('SELECT place_id, slot FROM visit_plans WHERE visit_date=? AND university=?', (today, g.university)):
                if abs(slot_minutes(row['slot']) - minute) <= PLAN_WINDOW:
                    counts[row['place_id']] = counts.get(row['place_id'], 0) + 1
            result = []
            for place in data['places']:
                count = counts.get(place['id'], 0)
                item = occupancy(place, [])
                item.update(planned_count=count, people=count, load=0,
                            status=f'Планируют: {count} чел.', tone='green' if count else 'neutral')
                result.append(item)
    return jsonify(places=result, time=slot, mode='now' if slot == 'now' else 'planned',
                   visit_date=today, window_minutes=PLAN_WINDOW, my_plan=dict(place_id=own['place_id'], slot=own['slot']) if own else None,
                   can_plan=slot != 'now' and (today > now.date().isoformat() or slot_minutes(slot) > now.hour*60 + now.minute),
                   demo=False, source=data['source'], fetched_at=data['fetched_at'],
                   stale=stale, university=g.university, campus=UNIVERSITIES[g.university]['campus'])


def slot_minutes(slot):
    return int(slot[:2])*60 + int(slot[3:])


@app.post('/api/plans')
def plan_visit():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or payload.get('time') not in UNIVERSITIES[g.university]['slots']:
        return jsonify(error='Выберите время из списка'), 400
    now = datetime.now(MOSCOW)
    if g.visit_date == now.date().isoformat() and slot_minutes(payload['time']) <= now.hour*60 + now.minute:
        return jsonify(error='Это время уже прошло. Записаться нельзя.'), 400
    try:
        data, _ = get_places(g.university)
    except RuntimeError as error:
        return jsonify(error=str(error)), 503
    place_id = payload.get('place_id')
    if not isinstance(place_id, str) or not any(p['id'] == place_id for p in data['places']):
        return jsonify(error='Заведение не найдено'), 404
    today = g.visit_date
    with report_database(write=True) as db:
        db.execute('INSERT INTO visit_plans (visitor_id, visit_date, place_id, slot, university, created_at) VALUES (?, ?, ?, ?, ?, ?) '
                   'ON CONFLICT(visitor_id, visit_date) DO UPDATE SET place_id=excluded.place_id, slot=excluded.slot, university=excluded.university, created_at=excluded.created_at',
                   (g.visitor_id, today, place_id, payload['time'], g.university, time.time()))
    return jsonify(my_plan=dict(place_id=place_id, slot=payload['time']), visit_date=today), 201


@app.delete('/api/plans')
def cancel_plan():
    with report_database(write=True) as db:
        db.execute('DELETE FROM visit_plans WHERE visitor_id=? AND visit_date=? AND university=?',
                   (g.visitor_id, g.visit_date, g.university))
    return jsonify(my_plan=None)


@app.post('/api/check-ins')
def check_in():
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or payload.get('people_range') not in PEOPLE_RANGES:
        return jsonify(error='Выберите число посетителей: 0–5, 5–10, 10–15 или 15–20'), 400
    place_id = payload.get('place_id')
    try:
        data, _ = get_places(g.university)
    except RuntimeError as error:
        return jsonify(error=str(error)), 503
    if not isinstance(place_id, str) or not any(p['id'] == place_id for p in data['places']):
        return jsonify(error='Заведение не найдено'), 404
    observed_at = time.time()
    with report_database(write=True) as db:
        now = datetime.now(MOSCOW)
        plan = db.execute("""SELECT place_id, slot, created_at FROM visit_plans
                             WHERE visitor_id=? AND visit_date=? AND university=?""",
                          (g.visitor_id, now.date().isoformat(), g.university)).fetchone()
        # Updating an early vote must not turn it into a later confirmation.
        db.execute("""INSERT INTO visitor_observations
                      (place_id, visitor_id, people_range, observed_at, first_at, planned_at)
                      VALUES (?, ?, ?, ?, ?, ?)
                      ON CONFLICT(place_id, visitor_id) DO UPDATE SET
                        people_range=excluded.people_range, observed_at=excluded.observed_at,
                        first_at=CASE WHEN visitor_observations.observed_at <= ?
                                      THEN excluded.first_at ELSE visitor_observations.first_at END,
                        planned_at=CASE WHEN visitor_observations.observed_at <= ?
                                        THEN excluded.planned_at ELSE visitor_observations.planned_at END""",
                   (place_id, g.visitor_id, payload['people_range'], observed_at, observed_at,
                    nearby_plan(plan, place_id, now), observed_at - REPORT_LIFETIME, observed_at - REPORT_LIFETIME))
        observations = active_observations(db, observed_at).get(place_id, [])
    place = next(p for p in data['places'] if p['id'] == place_id)
    result = occupancy(place, observations)
    return jsonify(place=result, current_report=result['current_report']), 201



if __name__ == '__main__':
    app.run(host='127.0.0.1', port=5051, debug=False)
