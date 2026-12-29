import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildResetUrl,
  createResetToken,
  hashResetToken,
  isValidEmail,
  isValidNewPassword,
  resetTokenMatches,
  sendPasswordResetEmail,
} from '../password-reset.js';

test('reset token is hashed, time limited and single purpose', () => {
  const now = Date.parse('2026-12-29T12:00:00Z');
  const created = createResetToken(now);
  assert.ok(created.token.length >= 40);
  assert.equal(created.tokenHash, hashResetToken(created.token));
  assert.notEqual(created.tokenHash, created.token);
  assert.equal(resetTokenMatches(created.token, created.tokenHash, created.expiresAt, now + 1000), true);
  assert.equal(resetTokenMatches('wrong-token', created.tokenHash, created.expiresAt, now + 1000), false);
  assert.equal(resetTokenMatches(created.token, created.tokenHash, created.expiresAt, now + 31 * 60 * 1000), false);
});

test('email and password rules are explicit', () => {
  assert.equal(isValidEmail(' Personne@Example.com '), true);
  assert.equal(isValidEmail('pas-un-email'), false);
  assert.equal(isValidNewPassword('123456789'), false);
  assert.equal(isValidNewPassword('1234567890'), true);
  assert.equal(isValidNewPassword('x'.repeat(129)), false);
});

test('reset URL targets the public frontend without exposing the token in a path', () => {
  const url = buildResetUrl('https://nexus-ai-608af.web.app/', 'abc def');
  assert.equal(url, 'https://nexus-ai-608af.web.app/?reset_token=abc%20def#reset-password');
});

test('email sender uses Resend payload and fails clearly when unconfigured', async () => {
  await assert.rejects(
    () => sendPasswordResetEmail({ to: 'a@example.com', resetUrl: 'https://example.com/reset' }),
    error => error.code === 'EMAIL_NOT_CONFIGURED'
  );

  let request;
  const ok = await sendPasswordResetEmail({
    to: 'a@example.com',
    resetUrl: 'https://example.com/reset?token=secret',
    apiKey: 'test-key',
    from: 'Nexus AI <no-reply@example.com>',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200 };
    },
  });
  assert.equal(ok, true);
  assert.equal(request.url, 'https://api.resend.com/emails');
  const payload = JSON.parse(request.options.body);
  assert.deepEqual(payload.to, ['a@example.com']);
  assert.match(payload.text, /30 minutes/);
});

test('reset endpoints stay neutral and reject invalid tokens', async () => {
  process.env.VERCEL = '1';
  process.env.USE_FIRESTORE = 'false';
  delete process.env.MONGODB_URI;
  const { default: app } = await import('../server.js');
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (path, body) => {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify(body),
      });
      return { status: response.status, data: await response.json() };
    };

    const noTerms = await post('/auth/register', {
      username: 'Reset', email: 'reset@example.test', password: 'reset-password-123',
    });
    assert.equal(noTerms.status, 400);

    const registered = await post('/auth/register', {
      username: 'Reset', email: 'reset@example.test', password: 'reset-password-123', termsAccepted: true,
    });
    assert.equal(registered.status, 200);

    const known = await post('/auth/forgot-password', { email: 'reset@example.test' });
    const unknown = await post('/auth/forgot-password', { email: 'unknown@example.test' });
    assert.equal(known.status, 200);
    assert.deepEqual(known.data, unknown.data);

    const invalid = await post('/auth/reset-password', {
      token: 'invalid-token', newPassword: 'new-reset-password-123',
    });
    assert.equal(invalid.status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
