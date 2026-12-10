"""Password accounts, SQLite state and server-side sessions (stdlib only)."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlparse

SESSION_TTL = 30 * 24 * 3600
MAX_STATE = 5_000_000
PASSWORD_WORKERS = threading.BoundedSemaphore(2)
USERNAME = re.compile(r"[a-z0-9_][a-z0-9_.-]{2,31}\Z")
DUMMY_HASH = 'scrypt$32768$8$3$' + '00' * 16 + '$' + '00' * 32


class AuthError(ValueError):
    def __init__(self, message, status=400, retry_after=None):
        super().__init__(message)
        self.status = status
        self.retry_after = retry_after


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def normalize_username(username):
    if not isinstance(username, str) or not USERNAME.fullmatch(username.strip().lower()):
        raise AuthError('Логин: 3–32 символа, латиница, цифры, _, - или .')
    return username.strip().lower()


def validate_password(password):
    if not isinstance(password, str) or not 12 <= len(password) <= 128:
        raise AuthError('Пароль должен содержать от 12 до 128 символов')


def password_key(password, salt):
    with PASSWORD_WORKERS:
        return hashlib.scrypt(password.encode('utf-8'), salt=salt, n=32768, r=8, p=3, dklen=32, maxmem=64 * 1024 * 1024)


def hash_password(password):
    salt = secrets.token_bytes(16)
    return 'scrypt$32768$8$3$' + salt.hex() + '$' + password_key(password, salt).hex()


def password_matches(password, encoded):
    try:
        algorithm, n, r, p, salt, expected = encoded.split('$')
        if (algorithm, n, r, p) != ('scrypt', '32768', '8', '3') or len(salt) != 32 or len(expected) != 64:
            return False
        return hmac.compare_digest(password_key(password, bytes.fromhex(salt)), bytes.fromhex(expected))
    except (ValueError, TypeError, AttributeError):
        return False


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
                CREATE TABLE IF NOT EXISTS credentials (username TEXT PRIMARY KEY COLLATE NOCASE, user_id TEXT UNIQUE NOT NULL REFERENCES users(id), password_hash TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS auth_attempts (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, resets_at INTEGER NOT NULL);
            ''')
            if 'avatar_url' not in {row['name'] for row in db.execute('PRAGMA table_info(users)')}:
                db.execute('ALTER TABLE users ADD COLUMN avatar_url TEXT')

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        try:
            with db:
                yield db
        finally:
            db.close()

    def reserve_attempt(self, key, limit, window=900):
        now = int(time.time())
        with self.connect() as db:
            db.execute('DELETE FROM auth_attempts WHERE resets_at <= ?', (now,))
            row = db.execute('INSERT INTO auth_attempts VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET attempts = attempts + 1 RETURNING attempts, resets_at', (digest(key), now + window)).fetchone()
        if row['attempts'] > limit:
            raise AuthError('Слишком много попыток. Попробуйте позже.', 429, max(1, row['resets_at'] - now))

    def _create_session(self, db, user_id):
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        now = int(time.time())
        db.execute('DELETE FROM sessions WHERE expires <= ?', (now,))
        db.execute('INSERT INTO sessions VALUES (?, ?, ?, ?)', (digest(token), user_id, csrf, now + SESSION_TTL))
        return token

    def register(self, username, password):
        username = normalize_username(username)
        validate_password(password)
        # Avoid expensive hashing for a name that is already taken; the UNIQUE key
        # also handles concurrent registrations after this read.
        with self.connect() as db:
            if db.execute('SELECT 1 FROM credentials WHERE username = ?', (username,)).fetchone():
                raise AuthError('Этот логин уже занят', 409)
        encoded = hash_password(password)
        user_id = 'local:' + secrets.token_urlsafe(24)
        try:
            with self.connect() as db:
                db.execute('INSERT INTO users (id, name, state) VALUES (?, ?, ?)', (user_id, username, json.dumps(default_state(), ensure_ascii=False)))
                db.execute('INSERT INTO credentials VALUES (?, ?, ?)', (username, user_id, encoded))
                return self._create_session(db, user_id)
        except sqlite3.IntegrityError:
            raise AuthError('Этот логин уже занят', 409) from None

    def authenticate(self, username, password):
        username = normalize_username(username)
        if not isinstance(password, str) or not 1 <= len(password) <= 128:
            raise AuthError('Неверный логин или пароль', 401)
        self.reserve_attempt('login:' + username, 10)
        with self.connect() as db:
            row = db.execute('SELECT user_id, password_hash FROM credentials WHERE username = ?', (username,)).fetchone()
        valid = password_matches(password, row['password_hash'] if row else DUMMY_HASH)
        if not valid or not row:
            raise AuthError('Неверный логин или пароль', 401)
        with self.connect() as db:
            token = self._create_session(db, row['user_id'])
        return token

    def set_credentials(self, user_id, username, password):
        username = normalize_username(username)
        validate_password(password)
        encoded = hash_password(password)
        try:
            with self.connect() as db:
                db.execute('INSERT INTO credentials VALUES (?, ?, ?)', (username, user_id, encoded))
        except sqlite3.IntegrityError:
            raise AuthError('Логин уже занят или для аккаунта уже задан пароль', 409) from None

    def session(self, token):
        with self.connect() as db:
            row = db.execute('SELECT users.id, users.name, users.avatar_url, credentials.username, sessions.csrf FROM sessions JOIN users ON users.id = sessions.user_id LEFT JOIN credentials ON credentials.user_id = users.id WHERE token = ? AND expires > ?', (digest(token), int(time.time()))).fetchone()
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


def app_origin():
    origin = os.environ.get('APP_ORIGIN', '').strip().rstrip('/')
    try:
        parsed = urlparse(origin)
        port = parsed.port
        if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.path or parsed.query or parsed.fragment or parsed.username is not None:
            return None
        host = parsed.hostname.lower()
        if ':' in host:
            host = '[' + host + ']'
        if port is not None and port != (443 if parsed.scheme == 'https' else 80):
            host += ':' + str(port)
        return parsed.scheme + '://' + host
    except ValueError:
        return None
