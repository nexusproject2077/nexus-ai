import crypto from 'node:crypto';

export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

export function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

export function isValidEmail(value) {
  const email = normalizeEmail(value);
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isValidNewPassword(value) {
  return typeof value === 'string'
    && value.length >= PASSWORD_MIN_LENGTH
    && value.length <= PASSWORD_MAX_LENGTH;
}

export function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

export function createResetToken(now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  return {
    token,
    tokenHash: hashResetToken(token),
    expiresAt: new Date(now + PASSWORD_RESET_TTL_MS).toISOString(),
  };
}

export function resetTokenMatches(token, expectedHash, expiresAt, now = Date.now()) {
  if (!token || !expectedHash || !expiresAt) return false;
  if (new Date(expiresAt).getTime() <= now) return false;
  const actual = Buffer.from(hashResetToken(token), 'hex');
  const expected = Buffer.from(String(expectedHash), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function buildResetUrl(frontendOrigin, token) {
  const origin = String(frontendOrigin || 'https://nexus-ai-608af.web.app').replace(/\/$/, '');
  return `${origin}/?reset_token=${encodeURIComponent(token)}#reset-password`;
}

export async function sendPasswordResetEmail({ to, resetUrl, apiKey, from, fetchImpl = fetch }) {
  if (!apiKey || !from) {
    const error = new Error('Email provider not configured');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
  }
  const response = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject: 'Réinitialise ton mot de passe Nexus AI',
      text: [
        'Tu as demandé à réinitialiser ton mot de passe Nexus AI.',
        '',
        `Ouvre ce lien dans les 30 minutes : ${resetUrl}`,
        '',
        "Si tu n'es pas à l'origine de cette demande, ignore cet email. Ton mot de passe actuel reste inchangé.",
      ].join('\n'),
      html: `<p>Tu as demandé à réinitialiser ton mot de passe Nexus AI.</p><p><a href="${resetUrl}">Choisir un nouveau mot de passe</a></p><p>Ce lien expire dans 30 minutes et ne peut servir qu'une fois.</p><p>Si tu n'es pas à l'origine de cette demande, ignore cet email. Ton mot de passe actuel reste inchangé.</p>`,
    }),
  });
  if (!response.ok) {
    const error = new Error(`Email provider responded ${response.status}`);
    error.code = 'EMAIL_SEND_FAILED';
    throw error;
  }
  return true;
}
