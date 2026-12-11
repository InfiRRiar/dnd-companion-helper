import copy
import http.client
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.cookies import SimpleCookie
from pathlib import Path
from unittest.mock import patch

from accounts import AuthError, Store, default_state, digest
from main import Handler, ThreadingHTTPServer

PASSWORD = 'A test password with spaces 42'


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class Client:
    def __init__(self, server, token=None, csrf=None):
        self.server = server
        self.cookies = {'pet_session': token} if token else {}
        self.csrf = csrf

    def request(self, method, path, body=None, csrf=True, headers=None):
        request_headers = dict(headers or {})
        if self.cookies:
            request_headers['Cookie'] = '; '.join(k + '=' + v for k, v in self.cookies.items())
        if csrf and self.csrf:
            request_headers['X-CSRF-Token'] = self.csrf
        if body is not None:
            body = json.dumps(body).encode()
            request_headers.setdefault('Content-Type', 'application/json')
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=10)
        connection.request(method, path, body=body, headers=request_headers)
        response = connection.getresponse()
        raw = response.read()
        data = (json.loads(raw) if 'application/json' in response.getheader('Content-Type', '') else raw.decode()) if raw else None
        response_headers = response.getheaders()
        for name, value in response_headers:
            if name.lower() == 'set-cookie':
                for key, morsel in SimpleCookie(value).items():
                    if morsel['max-age'] == '0':
                        self.cookies.pop(key, None)
                    else:
                        self.cookies[key] = morsel.value
        if isinstance(data, dict) and 'csrf' in data:
            self.csrf = data['csrf']
        result = response.status, response_headers, data
        connection.close()
        return result

    def form(self, action, username, password=PASSWORD, **kwargs):
        return self.request('POST', '/api/' + action, {'username': username, 'password': password}, **kwargs)


class AccountsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.temp.name) / 'data.sqlite3')
        self.store = Store(self.db_path)
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), QuietHandler)
        self.server.store = self.store
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.env = patch.dict('os.environ', {'APP_ORIGIN': 'https://pets.example', 'TRUST_PROXY': '0'})
        self.env.start()
        self.a = self.signed_in('alice')
        self.b = self.signed_in('bob')
        self.user_a = self.store.session(self.a.cookies['pet_session'])['id']
        self.user_b = self.store.session(self.b.cookies['pet_session'])['id']

    def signed_in(self, username):
        token = self.store.register(username, PASSWORD)
        return Client(self.server, token, self.store.session(token)['csrf'])

    def guest(self):
        client = Client(self.server)
        client.request('GET', '/api/session')
        return client

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.env.stop()
        self.temp.cleanup()

    def test_guest_auth_is_available_without_oauth_and_private_state_is_protected(self):
        client = self.guest()
        status, headers, data = client.request('GET', '/api/session')
        self.assertEqual(status, 200)
        self.assertIsNone(data['user'])
        self.assertTrue(data['loginAvailable'])
        self.assertEqual(len(data['csrf']), 43)
        self.assertEqual(dict(headers)['Cache-Control'], 'no-store')
        self.assertEqual(client.request('GET', '/api/state')[0], 401)
        self.assertEqual(client.request('PUT', '/api/state', {'state': default_state(), 'revision': 0})[0], 401)
        for path in ['/auth/yandex', '/auth/yandex/callback']:
            self.assertEqual(client.request('GET', path)[0], 404)

    def test_registration_password_hashes_and_case_insensitive_uniqueness(self):
        client = self.guest()
        status, headers, data = client.form('register', 'Player_1')
        self.assertEqual(status, 201)
        self.assertEqual(data['user']['username'], 'player_1')
        self.assertIsNone(data['user']['avatarUrl'])
        self.assertNotIn(PASSWORD, json.dumps(data))
        cookie = next(v for k, v in headers if k == 'Set-Cookie' and v.startswith('pet_session='))
        for flag in ['Secure', 'HttpOnly', 'SameSite=Lax']:
            self.assertIn(flag, cookie)
        state = client.request('GET', '/api/state')[2]['state']
        self.assertEqual(state, default_state())
        with self.store.connect() as db:
            encoded = db.execute('SELECT password_hash FROM credentials WHERE username = ?', ('player_1',)).fetchone()[0]
            other = db.execute('SELECT password_hash FROM credentials WHERE username = ?', ('alice',)).fetchone()[0]
        self.assertTrue(encoded.startswith('scrypt$'))
        self.assertNotIn(PASSWORD, encoded)
        self.assertNotEqual(encoded, other)  # Identical passwords get independent salts.
        duplicate = self.guest().form('register', 'PLAYER_1')
        self.assertEqual(duplicate[0], 409)
        self.assertEqual(client.request('GET', '/api/state')[2]['state'], state)

    def test_login_wrong_password_unknown_user_and_session_rotation(self):
        client = self.guest()
        wrong = client.form('login', 'alice', 'wrong password')
        unknown = client.form('login', 'unknown', 'wrong password')
        self.assertEqual((wrong[0], wrong[2]), (unknown[0], unknown[2]))
        self.assertEqual(wrong[0], 401)
        self.assertNotIn('pet_session', client.cookies)
        self.assertEqual(client.form('login', 'ALICE')[0], 200)
        original = client.cookies['pet_session']
        self.assertEqual(client.form('login', 'alice')[0], 200)
        self.assertNotEqual(client.cookies['pet_session'], original)
        self.assertIsNone(self.store.session(original))
        # A session on another device remains valid.
        self.assertIsNotNone(self.store.session(self.a.cookies['pet_session']))

    def test_password_validation_unicode_and_preserved_whitespace(self):
        client = self.guest()
        for username, password in [('abc', 'short'), ('друг', PASSWORD), ('a', PASSWORD), ('name<script>', PASSWORD), ('abc', None)]:
            with self.subTest(username=username, password_length=len(password) if isinstance(password, str) else None):
                self.assertEqual(client.form('register', username, password)[0], 400)
        self.assertEqual(client.form('register', 'sixchr', '123456')[0], 201)
        self.assertEqual(client.request('POST', '/api/logout')[0], 200)
        client.request('GET', '/api/session')
        self.assertEqual(client.form('register', 'longpw', 'a' * 129)[0], 201)
        self.assertEqual(client.request('POST', '/api/logout')[0], 200)
        client.request('GET', '/api/session')
        password = '  пароль с пробелами 🐱  '
        self.assertEqual(client.form('register', 'spaces', password)[0], 201)
        self.assertEqual(client.request('POST', '/api/logout')[0], 200)
        client.request('GET', '/api/session')
        self.assertEqual(client.form('login', 'spaces', password.strip())[0], 401)
        self.assertEqual(client.form('login', 'spaces', password)[0], 200)

    def test_csrf_origin_and_json_required_for_auth_and_writes(self):
        unprepared = Client(self.server)
        self.assertEqual(unprepared.form('register', 'newuser')[0], 403)
        client = self.guest()
        self.assertEqual(client.form('register', 'newuser', csrf=False)[0], 403)
        self.assertEqual(client.form('register', 'newuser', headers={'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(client.form('login', 'alice', headers={'Sec-Fetch-Site': 'cross-site'})[0], 403)
        self.assertEqual(client.form('register', 'newuser', headers={'Content-Type': 'text/plain'})[0], 400)
        payload = {'state': default_state(), 'revision': 0}
        self.assertEqual(self.a.request('PUT', '/api/state', payload, csrf=False)[0], 403)
        self.assertEqual(self.a.request('PUT', '/api/state', payload, headers={'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(self.store.read(self.user_a)['revision'], 0)

    def test_isolation_collections_profile_and_restart(self):
        state = default_state()
        state['profile']['name'] = 'Мой маг'
        state['collections'].append({'id': 'campaign', 'name': 'Кампания', 'creatures': [], 'selected': None})
        state['activeCollection'] = 'campaign'
        self.assertEqual(self.a.request('PUT', '/api/state', {'state': state, 'revision': 0})[0], 200)
        self.assertEqual(self.b.request('GET', '/api/state')[2]['state'], default_state())
        self.server.store = Store(self.db_path)
        again = self.guest()
        self.assertEqual(again.form('login', 'alice')[0], 200)
        self.assertEqual(again.request('GET', '/api/state')[2]['state'], state)

    def test_atomic_conflict_does_not_overwrite(self):
        first, second = default_state(), default_state()
        first['profile']['name'] = 'Первый'
        second['profile']['name'] = 'Второй'
        def write(state):
            token = self.a.cookies['pet_session']
            client = Client(self.server, token, self.a.csrf)
            return client.request('PUT', '/api/state', {'state': state, 'revision': 0})[0]
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(write, [first, second]))
        self.assertEqual(sorted(results), [200, 409])
        self.assertEqual(self.store.read(self.user_a)['revision'], 1)

    def test_validation_prevents_broken_state(self):
        malformed = default_state()
        malformed['activeCollection'] = 'missing'
        self.assertEqual(self.a.request('PUT', '/api/state', {'state': malformed, 'revision': 0})[0], 400)
        malformed = default_state()
        malformed['collections'].append(copy.deepcopy(malformed['collections'][0]))
        self.assertEqual(self.a.request('PUT', '/api/state', {'state': malformed, 'revision': 0})[0], 400)
        self.assertEqual(self.store.read(self.user_a)['state'], default_state())

    def test_rate_limit_is_persistent_and_expires(self):
        for _ in range(10):
            self.store.reserve_attempt('login:alice', 10)
        self.server.store = Store(self.db_path)
        client = self.guest()
        status, headers, _ = client.form('login', 'alice')
        self.assertEqual(status, 429)
        self.assertGreater(int(dict(headers)['Retry-After']), 0)
        with patch('accounts.time.time', return_value=time.time() + 901):
            self.assertEqual(client.form('login', 'alice')[0], 200)

    def test_ip_limit_blocks_password_guessing_across_usernames(self):
        for _ in range(60):
            self.store.reserve_attempt('login:ip:127.0.0.1', 60)
        self.assertEqual(self.guest().form('login', 'anotheruser')[0], 429)

    def test_logout_revokes_only_its_session(self):
        other = self.store.authenticate('alice', PASSWORD)
        token = self.a.cookies['pet_session']
        self.assertEqual(self.a.request('POST', '/api/logout', csrf=False)[0], 403)
        self.assertEqual(self.a.request('POST', '/api/logout')[0], 200)
        self.assertIsNone(self.store.session(token))
        self.assertNotIn('pet_session', self.a.cookies)
        self.assertIsNotNone(self.store.session(other))

    def test_expired_session_cannot_access_data(self):
        with self.store.connect() as db:
            db.execute('UPDATE sessions SET expires = 0 WHERE token = ?', (digest(self.a.cookies['pet_session']),))
        self.assertEqual(self.a.request('GET', '/api/state')[0], 401)
        session = self.a.request('GET', '/api/session')[2]
        self.assertIsNone(session['user'])
        self.assertTrue(session['csrf'])

    def test_http_and_local_launch_do_not_need_oauth_configuration(self):
        with patch.dict('os.environ', {'APP_ORIGIN': 'http://203.0.113.10'}):
            client = self.guest()
            status, headers, _ = client.form('register', 'httpuser', headers={'Origin': 'http://203.0.113.10'})
            self.assertEqual(status, 201)
            cookie = next(v for k, v in headers if k == 'Set-Cookie' and v.startswith('pet_session='))
            self.assertNotIn('Secure', cookie)
        with patch.dict('os.environ', {'APP_ORIGIN': ''}):
            client = self.guest()
            origin = 'http://127.0.0.1:' + str(self.server.server_address[1])
            self.assertEqual(client.form('register', 'localhost', headers={'Origin': origin})[0], 201)

    def test_unauthenticated_user_cannot_set_an_existing_accounts_password(self):
        self.assertEqual(self.guest().form('account/credentials', 'intruder')[0], 401)
        self.assertEqual(self.a.form('account/credentials', 'replacement')[0], 409)
        self.assertEqual(self.store.session(self.a.cookies['pet_session'])['username'], 'alice')

    def test_secrets_and_database_not_served(self):
        self.assertEqual(self.guest().request('GET', '/accounts.py')[0], 404)
        self.assertEqual(self.guest().request('GET', '/data/pet-book.sqlite3')[0], 404)


class LegacyMigrationTest(unittest.TestCase):
    def test_old_schema_sessions_and_collections_can_gain_password_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'legacy.sqlite3')
            state = default_state()
            state['profile']['name'] = 'Существующий персонаж'
            with sqlite3.connect(path) as db:
                db.executescript('''
                    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
                    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
                ''')
                db.execute('INSERT INTO users VALUES (?, ?, ?, ?)', ('100500', 'Игрок', json.dumps(state), 7))
                db.execute('INSERT INTO sessions VALUES (?, ?, ?, ?)', (digest('existing-session'), '100500', 'csrf-token', int(time.time()) + 3600))
            store = Store(path)
            self.assertIsNone(store.session('existing-session')['username'])
            # Registering a matching username cannot claim the old account.
            stranger = store.register('100500', PASSWORD)
            self.assertNotEqual(store.session(stranger)['id'], '100500')
            store.set_credentials('100500', 'my_login', PASSWORD)
            self.assertEqual(store.session('existing-session')['username'], 'my_login')
            self.assertEqual(store.session(store.authenticate('MY_LOGIN', PASSWORD))['id'], '100500')
            reopened = Store(path)
            self.assertEqual(reopened.read('100500'), {'state': state, 'revision': 7})
            self.assertEqual(reopened.session('existing-session')['csrf'], 'csrf-token')
            with self.assertRaises(AuthError):
                reopened.set_credentials('100500', 'someone_else', PASSWORD)
            self.assertEqual(reopened.session(reopened.authenticate('my_login', PASSWORD))['id'], '100500')


if __name__ == '__main__':
    unittest.main()
