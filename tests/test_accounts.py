import copy
import http.client
import io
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
from urllib.parse import parse_qs, urlparse

from accounts import Store, default_state, digest, oauth_config, yandex_identity
from main import Handler, ThreadingHTTPServer


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class AccountsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.temp.name) / 'data.sqlite3')
        self.store = Store(self.db_path)
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), QuietHandler)
        self.server.store = self.store
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.env = patch.dict('os.environ', {'APP_ORIGIN': 'https://pets.example', 'YANDEX_CLIENT_ID': 'test-client', 'YANDEX_CLIENT_SECRET': 'test-secret'})
        self.env.start()
        self.token_a = self.store.login({'id': 'a', 'display_name': 'Алиса'})
        self.token_b = self.store.login({'id': 'b', 'display_name': 'Борис'})

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.env.stop()
        self.temp.cleanup()

    def request(self, method, path, body=None, token=None, csrf=True, headers=None):
        request_headers = dict(headers or {})
        if token:
            request_headers['Cookie'] = 'pet_session=' + token
            if csrf:
                request_headers['X-CSRF-Token'] = self.store.session(token)['csrf']
        if body is not None:
            body = json.dumps(body).encode()
            request_headers['Content-Type'] = 'application/json'
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        connection.request(method, path, body=body, headers=request_headers)
        response = connection.getresponse()
        data = response.read()
        result = response.status, response.getheaders(), (json.loads(data) if 'application/json' in response.getheader('Content-Type', '') else data.decode()) if data else None
        connection.close()
        return result

    def test_guest_cannot_read_or_write_account(self):
        self.assertEqual(self.request('GET', '/api/state')[0], 401)
        self.assertEqual(self.request('PUT', '/api/state', {'state': default_state(), 'revision': 0})[0], 401)
        response = self.request('GET', '/api/session')
        self.assertIsNone(response[2]['user'])
        self.assertEqual(dict(response[1])['Cache-Control'], 'no-store')

    def test_isolation_collections_profile_and_restart(self):
        state = default_state()
        state['profile']['name'] = 'Мой маг'
        state['collections'].append({'id': 'campaign', 'name': 'Кампания', 'creatures': [], 'selected': None})
        state['activeCollection'] = 'campaign'
        response = self.request('PUT', '/api/state', {'state': state, 'revision': 0}, self.token_a)
        self.assertEqual(response[0], 200)
        self.assertEqual(self.request('GET', '/api/state', token=self.token_a)[2]['state'], state)
        self.assertEqual(self.request('GET', '/api/state', token=self.token_b)[2]['state'], default_state())
        self.server.store = Store(self.db_path)
        self.assertEqual(self.request('GET', '/api/state', token=self.token_a)[2]['state'], state)
        # Logging in again updates the name without resetting collections.
        self.store.login({'id': 'a', 'display_name': 'Новое имя'})
        self.assertEqual(self.store.read('a')['state'], state)
        self.assertEqual(self.store.session(self.token_a)['name'], 'Новое имя')

    def test_csrf_and_cross_origin_rejected(self):
        payload = {'state': default_state(), 'revision': 0}
        self.assertEqual(self.request('PUT', '/api/state', payload, self.token_a, csrf=False)[0], 403)
        self.assertEqual(self.request('PUT', '/api/state', payload, self.token_a, headers={'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(self.store.read('a')['revision'], 0)

    def test_atomic_conflict_does_not_overwrite(self):
        first, second = default_state(), default_state()
        first['profile']['name'] = 'Первый'
        second['profile']['name'] = 'Второй'
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda state: self.request('PUT', '/api/state', {'state': state, 'revision': 0}, self.token_a)[0], [first, second]))
        self.assertEqual(sorted(results), [200, 409])
        self.assertEqual(self.store.read('a')['revision'], 1)

    def test_validation_prevents_broken_state(self):
        malformed = default_state()
        malformed['activeCollection'] = 'missing'
        self.assertEqual(self.request('PUT', '/api/state', {'state': malformed, 'revision': 0}, self.token_a)[0], 400)
        malformed = default_state()
        malformed['collections'].append(copy.deepcopy(malformed['collections'][0]))
        self.assertEqual(self.request('PUT', '/api/state', {'state': malformed, 'revision': 0}, self.token_a)[0], 400)
        self.assertEqual(self.store.read('a')['state'], default_state())

    def test_logout_revokes_only_its_session(self):
        other = self.store.login({'id': 'a'})
        self.assertEqual(self.request('POST', '/api/logout', token=self.token_a, csrf=False)[0], 403)
        status, headers, _ = self.request('POST', '/api/logout', token=self.token_a)
        self.assertEqual(status, 200)
        self.assertIn('Max-Age=0', dict(headers)['Set-Cookie'])
        self.assertEqual(self.request('GET', '/api/state', token=self.token_a, csrf=False)[0], 401)
        self.assertIsNotNone(self.store.session(other))

    def test_oauth_browser_binding_pkce_and_single_use(self):
        status, headers, _ = self.request('GET', '/auth/yandex')
        self.assertEqual(status, 303)
        headers = dict(headers)
        params = parse_qs(urlparse(headers['Location']).query)
        self.assertEqual(params['redirect_uri'], ['https://pets.example/auth/yandex/callback'])
        self.assertEqual(params['code_challenge_method'], ['S256'])
        self.assertEqual(params['scope'], ['login:info login:avatar'])
        self.assertEqual(len(params['code_challenge'][0]), 43)
        self.assertIn('HttpOnly', headers['Set-Cookie'])
        self.assertIn('Secure', headers['Set-Cookie'])
        cookie = SimpleCookie(headers['Set-Cookie'])['pet_oauth'].value
        callback = '/auth/yandex/callback?state=' + params['state'][0] + '&code=authorization-code'
        with patch('main.yandex_identity', return_value={'id': 'new-user', 'login': 'Игрок', 'default_avatar_id': '123/player-photo', 'is_avatar_empty': False}) as exchange:
            # Missing browser cookie must never exchange the authorization code.
            self.assertEqual(dict(self.request('GET', callback)[1])['Location'], '/?auth_error=state')
            exchange.assert_not_called()
            status, response_headers, _ = self.request('GET', callback, headers={'Cookie': 'pet_oauth=' + cookie})
            self.assertEqual(status, 303)
            self.assertEqual(dict(response_headers)['Location'], '/')
            session_cookie = next(v for k, v in response_headers if k == 'Set-Cookie' and v.startswith('pet_session='))
            token = SimpleCookie(session_cookie)['pet_session'].value
            self.assertEqual(self.store.session(token)['id'], 'new-user')
            user = self.request('GET', '/api/session', token=token)[2]['user']
            self.assertEqual(user['avatarUrl'], 'https://avatars.yandex.net/get-yapic/123/player-photo/islands-200')
            self.assertEqual(self.store.read('new-user')['state']['collections'][0]['creatures'], [])
            self.request('GET', callback, headers={'Cookie': 'pet_oauth=' + cookie})
            self.assertEqual(exchange.call_count, 1)

    def test_expired_oauth_and_session_rejected(self):
        state, browser, _ = self.store.begin_login()
        with self.store.connect() as db:
            db.execute('UPDATE oauth SET expires = 0')
            db.execute('UPDATE sessions SET expires = 0 WHERE token = ?', (digest(self.token_a),))
        self.assertIsNone(self.store.consume_login(state, browser))
        self.assertEqual(self.request('GET', '/api/state', token=self.token_a, csrf=False)[0], 401)

    def test_oauth_denial_never_creates_session(self):
        state, browser, _ = self.store.begin_login()
        status, headers, _ = self.request('GET', '/auth/yandex/callback?state=' + state + '&error=access_denied', headers={'Cookie': 'pet_oauth=' + browser})
        self.assertEqual(status, 303)
        self.assertEqual(dict(headers)['Location'], '/?auth_error=denied')
        self.assertIsNone(self.store.consume_login(state, browser))

    def test_provider_exchange_keeps_token_out_of_url(self):
        identity = {'id': 'yandex-id', 'client_id': 'test-client', 'display_name': 'Игрок'}
        responses = [io.BytesIO(b'{"access_token":"provider-token"}'), io.BytesIO(json.dumps(identity).encode())]
        with patch('accounts.urlopen', side_effect=responses) as open_url:
            self.assertEqual(yandex_identity('one-time-code', 'pkce-verifier', oauth_config()), identity)
        token_request = open_url.call_args_list[0].args[0]
        self.assertEqual(token_request.full_url, 'https://oauth.yandex.ru/token')
        self.assertEqual(parse_qs(token_request.data.decode())['code_verifier'], ['pkce-verifier'])
        info_request = open_url.call_args_list[1].args[0]
        self.assertEqual(info_request.full_url, 'https://login.yandex.ru/info?format=json')
        self.assertEqual(info_request.get_header('Authorization'), 'OAuth provider-token')

    def test_disabled_oauth_keeps_guest_mode_available(self):
        with patch.dict('os.environ', {'YANDEX_CLIENT_SECRET': ''}):
            self.assertFalse(self.request('GET', '/api/session')[2]['loginAvailable'])
            self.assertEqual(dict(self.request('GET', '/auth/yandex')[1])['Location'], '/?auth_error=unavailable')
        with patch.dict('os.environ', {'APP_ORIGIN': 'ftp://public.example'}):
            self.assertIsNone(oauth_config())

    def test_http_origin_login_callback_and_saving(self):
        for origin in ['http://public.example', 'http://203.0.113.10:8080']:
            with self.subTest(origin=origin), patch.dict('os.environ', {'APP_ORIGIN': origin}):
                self.assertEqual(oauth_config()['origin'], origin)
                self.assertTrue(self.request('GET', '/api/session')[2]['loginAvailable'])
                status, headers, _ = self.request('GET', '/auth/yandex')
                self.assertEqual(status, 303)
                headers = dict(headers)
                params = parse_qs(urlparse(headers['Location']).query)
                self.assertEqual(params['redirect_uri'], [origin + '/auth/yandex/callback'])
                self.assertNotIn('Secure', headers['Set-Cookie'])
                self.assertIn('HttpOnly', headers['Set-Cookie'])
                self.assertIn('SameSite=Lax', headers['Set-Cookie'])
                cookie = SimpleCookie(headers['Set-Cookie'])['pet_oauth'].value
                callback = '/auth/yandex/callback?state=' + params['state'][0] + '&code=http-code'
                with patch('main.yandex_identity', return_value={'id': 'http-user', 'login': 'Игрок'}):
                    status, headers, _ = self.request('GET', callback, headers={'Cookie': 'pet_oauth=' + cookie})
                self.assertEqual(status, 303)
                session_cookie = next(v for k, v in headers if k == 'Set-Cookie' and v.startswith('pet_session='))
                self.assertNotIn('Secure', session_cookie)
                token = SimpleCookie(session_cookie)['pet_session'].value
                remote = self.request('GET', '/api/state', token=token)[2]
                remote['state']['profile']['name'] = 'HTTP-персонаж'
                self.assertEqual(self.request('PUT', '/api/state', remote, token, headers={'Origin': origin})[0], 200)
                self.assertEqual(self.request('GET', '/api/state', token=token)[2]['state']['profile']['name'], 'HTTP-персонаж')

    def test_secrets_and_database_not_served(self):
        # Sensitive paths are outside the web root.
        self.assertEqual(self.request('GET', '/accounts.py')[0], 404)


class AvatarPersistenceTest(unittest.TestCase):
    def test_existing_database_migration_and_avatar_refresh_preserve_data(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'legacy.sqlite3')
            state = default_state()
            state['profile']['name'] = 'Существующий персонаж'
            with sqlite3.connect(path) as db:
                db.executescript('''
                    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
                    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
                ''')
                db.execute('INSERT INTO users VALUES (?, ?, ?, ?)', ('legacy', 'Игрок', json.dumps(state), 7))
                db.execute('INSERT INTO sessions VALUES (?, ?, ?, ?)', (digest('existing-session'), 'legacy', 'csrf-token', int(time.time()) + 3600))
            store = Store(path)
            self.assertIsNone(store.session('existing-session')['avatar_url'])
            store.login({'id': 'legacy', 'display_name': 'Новое имя', 'default_avatar_id': '123/photo', 'is_avatar_empty': False})
            # Existing sessions see the updated avatar without touching collections or revisions.
            self.assertEqual(store.session('existing-session')['avatar_url'], 'https://avatars.yandex.net/get-yapic/123/photo/islands-200')
            self.assertEqual(store.read('legacy'), {'state': state, 'revision': 7})
            reopened = Store(path)
            self.assertEqual(reopened.session('existing-session')['name'], 'Новое имя')
            self.assertEqual(reopened.read('legacy'), {'state': state, 'revision': 7})
            # Removing the photo on Yandex clears it on the next login.
            reopened.login({'id': 'legacy', 'login': 'Игрок', 'default_avatar_id': 'placeholder', 'is_avatar_empty': True})
            self.assertIsNone(reopened.session('existing-session')['avatar_url'])
            self.assertEqual(reopened.read('legacy'), {'state': state, 'revision': 7})


if __name__ == '__main__':
    unittest.main()
