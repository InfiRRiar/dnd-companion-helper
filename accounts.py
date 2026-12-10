"""SQLite account data and server-side Yandex OAuth sessions (stdlib only)."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote, urlencode, urlparse
from urllib.request import Request, urlopen

SESSION_TTL = 30 * 24 * 3600
OAUTH_TTL = 600
MAX_STATE = 5_000_000


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def yandex_avatar_url(identity: dict) -> str | None:
    avatar_id = identity.get('default_avatar_id')
    if not isinstance(avatar_id, str) or not avatar_id or identity.get('is_avatar_empty'):
        return None
    return 'https://avatars.yandex.net/get-yapic/' + quote(avatar_id, safe='/') + '/islands-200'


def default_state() -> dict:
    return {'version': 4, 'profile': {'name': 'Мой персонаж', 'level': 5, 'spellLevel': 3,
            'spellAbility': 'CHA', 'abilities': {'STR': 10, 'DEX': 10, 'CON': 10, 'INT': 10, 'WIS': 10, 'CHA': 14}},
            'collections': [{'id': 'pets', 'name': 'Питомцы', 'creatures': [], 'selected': None}],
            'activeCollection': 'pets'}


def validate_state(data: dict) -> None:
    if not isinstance(data, dict) or data.get('version') != 4 or not isinstance(data.get('profile'), dict):
        raise ValueError('Неверный формат настроек')
    profile = data['profile']
    for key, low, high in [('level', 1, 20), ('spellLevel', 1, 9)]:
        if type(profile.get(key)) is not int or not low <= profile[key] <= high:
            raise ValueError('Некорректный уровень персонажа')
    abilities = profile.get('abilities')
    if not isinstance(abilities, dict) or any(type(abilities.get(k)) is not int or not 1 <= abilities[k] <= 30 for k in ('STR','DEX','CON','INT','WIS','CHA')):
        raise ValueError('Некорректные характеристики персонажа')
    if profile.get('spellAbility') not in abilities:
        raise ValueError('Некорректная заклинательная характеристика')
    collections = data.get('collections')
    if not isinstance(collections, list) or not 1 <= len(collections) <= 200:
        raise ValueError('Нужно от 1 до 200 коллекций')
    ids = set()
    for collection in collections:
        if not isinstance(collection, dict) or not isinstance(collection.get('id'), str) or not collection['id'] or collection['id'] in ids:
            raise ValueError('Некорректный идентификатор коллекции')
        ids.add(collection['id'])
        if not isinstance(collection.get('name'), str) or not 1 <= len(collection['name'].strip()) <= 100:
            raise ValueError('Название коллекции: от 1 до 100 символов')
        creatures = collection.get('creatures')
        if not isinstance(creatures, list) or len(creatures) > 2000:
            raise ValueError('Некорректный список существ')
        creature_ids = set()
        for creature in creatures:
            if not isinstance(creature, dict) or not isinstance(creature.get('id'), str) or not creature['id'] or creature['id'] in creature_ids or not isinstance(creature.get('name'), str) or not isinstance(creature.get('sections'), list) or not isinstance(creature.get('metrics'), list):
                raise ValueError('Некорректная карточка существа')
            creature_ids.add(creature['id'])
        if collection.get('selected') is not None and collection['selected'] not in creature_ids:
            raise ValueError('Выбранное существо отсутствует в коллекции')
    if data.get('activeCollection') not in ids:
        raise ValueError('Выбранная коллекция отсутствует')


class Store:
    def __init__(self, path: str):
        self.path = path
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript('''
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, avatar_url TEXT);
                CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), csrf TEXT NOT NULL, expires INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS oauth (state TEXT PRIMARY KEY, browser TEXT NOT NULL, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
            ''')
            if 'avatar_url' not in {row['name'] for row in db.execute('PRAGMA table_info(users)')}:
                db.execute('ALTER TABLE users ADD COLUMN avatar_url TEXT')

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def begin_login(self):
        state, browser, verifier = (secrets.token_urlsafe(32) for _ in range(3))
        with self.connect() as db:
            db.execute('DELETE FROM oauth WHERE expires < ?', (int(time.time()),))
            db.execute('INSERT INTO oauth VALUES (?, ?, ?, ?)', (digest(state), digest(browser), verifier, int(time.time()) + OAUTH_TTL))
        return state, browser, verifier

    def consume_login(self, state, browser):
        with self.connect() as db:
            row = db.execute('DELETE FROM oauth WHERE state = ? AND browser = ? AND expires > ? RETURNING verifier', (digest(state), digest(browser), int(time.time()))).fetchone()
        return row['verifier'] if row else None

    def login(self, identity):
        user_id = str(identity['id'])
        if not user_id:
            raise ValueError('Пустой идентификатор пользователя')
        name = str(identity.get('display_name') or identity.get('real_name') or identity.get('login') or 'Игрок')[:200]
        avatar_url = yandex_avatar_url(identity)
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with self.connect() as db:
            db.execute('INSERT INTO users (id, name, state, avatar_url) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url', (user_id, name, json.dumps(default_state(), ensure_ascii=False), avatar_url))
            db.execute('DELETE FROM sessions WHERE expires < ?', (int(time.time()),))
            db.execute('INSERT INTO sessions VALUES (?, ?, ?, ?)', (digest(token), user_id, csrf, int(time.time()) + SESSION_TTL))
        return token

    def session(self, token):
        with self.connect() as db:
            row = db.execute('SELECT users.id, users.name, users.avatar_url, sessions.csrf FROM sessions JOIN users ON users.id = sessions.user_id WHERE token = ? AND expires > ?', (digest(token), int(time.time()))).fetchone()
        return dict(row) if row else None

    def logout(self, token):
        with self.connect() as db:
            db.execute('DELETE FROM sessions WHERE token = ?', (digest(token),))

    def read(self, user_id):
        with self.connect() as db:
            row = db.execute('SELECT state, revision FROM users WHERE id = ?', (user_id,)).fetchone()
        return {'state': json.loads(row['state']), 'revision': row['revision']}

    def write(self, user_id, state, revision):
        validate_state(state)
        with self.connect() as db:
            updated = db.execute('UPDATE users SET state = ?, revision = revision + 1 WHERE id = ? AND revision = ?', (json.dumps(state, ensure_ascii=False), user_id, revision))
        return updated.rowcount == 1


def oauth_config():
    client_id = os.environ.get('YANDEX_CLIENT_ID', '')
    secret = os.environ.get('YANDEX_CLIENT_SECRET', '')
    origin = os.environ.get('APP_ORIGIN', '').rstrip('/')
    parsed = urlparse(origin)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.path or parsed.query or parsed.fragment or parsed.username is not None:
        return None
    if not client_id or not secret:
        return None
    return {'client_id': client_id, 'client_secret': secret, 'origin': origin, 'redirect_uri': origin + '/auth/yandex/callback'}


def yandex_identity(code, verifier, config):
    body = urlencode({'grant_type': 'authorization_code', 'code': code, 'code_verifier': verifier,
                      'client_id': config['client_id'], 'client_secret': config['client_secret']}).encode()
    request = Request('https://oauth.yandex.ru/token', data=body, headers={'Content-Type': 'application/x-www-form-urlencoded'})
    with urlopen(request, timeout=15) as response:
        token = json.load(response)['access_token']
    request = Request('https://login.yandex.ru/info?format=json', headers={'Authorization': 'OAuth ' + token})
    with urlopen(request, timeout=15) as response:
        identity = json.load(response)
    if identity.get('client_id') != config['client_id'] or not identity.get('id'):
        raise ValueError('Некорректный ответ Яндекса')
    return identity
