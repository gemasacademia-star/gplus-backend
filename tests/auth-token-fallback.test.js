import test from 'node:test';
import assert from 'node:assert/strict';

import { authController } from '../src/features/auth/auth.controller.js';
import { authService } from '../src/features/auth/auth.service.js';

// G-32: el fallback por sessionStorage necesita los tokens en el body sin importar el navegador.
const CHROME_IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1';
const TOKENS = { accessToken: 'acc', refreshToken: 'ref', user: { id: 1, rol: 'Alumno' } };

const llamar = async (handler, req) => {
  const res = { cookie() {}, status() { return this; }, json(body) { this.body = body; return this; } };
  let error;
  await handler({ headers: { 'user-agent': CHROME_IOS_UA }, ip: '::1', ...req }, res, (e) => { error = e; });
  if (error) throw error;
  return res.body.data;
};

test('login devuelve los tokens en el body aunque el navegador no sea Safari', async (t) => {
  t.mock.method(authService, 'login', async () => TOKENS);
  const data = await llamar(authController.login, { body: { username: 'a', password: 'b' } });
  assert.deepEqual(data, TOKENS);
});

test('refresh devuelve tokens solo si el refreshToken vino en el body (cliente en fallback)', async (t) => {
  t.mock.method(authService, 'refreshAccessToken', async () => TOKENS);

  const porBody = await llamar(authController.refresh, { body: { refreshToken: 'ref' } });
  assert.deepEqual(porBody, TOKENS);

  const porCookie = await llamar(authController.refresh, { cookies: { refreshToken: 'ref' }, body: {} });
  assert.deepEqual(porCookie, { user: TOKENS.user });
});
