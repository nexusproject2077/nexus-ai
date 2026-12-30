import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import {
  WORKSPACE_LIMITS, sanitizeFileName, validateFileContent,
  checkQuota, sanitizeJournalEntry, PC_ACTIONS_PROMPT,
} from '../workspace.js';

test('noms de fichiers : plats, texte/code uniquement, aucune traversée', () => {
  assert.equal(sanitizeFileName('script.js'), 'script.js');
  assert.equal(sanitizeFileName('notes.md'), 'notes.md');
  assert.equal(sanitizeFileName('../../etc/passwd.js'), 'passwd.js');
  assert.equal(sanitizeFileName('dossier/sous/script.py'), 'script.py');
  assert.equal(sanitizeFileName('.env'), null);
  assert.equal(sanitizeFileName('photo.png'), null);
  assert.equal(sanitizeFileName('archive.zip'), null);
  assert.equal(sanitizeFileName('sans-extension'), null);
  assert.equal(sanitizeFileName(''), null);
  assert.equal(sanitizeFileName('a'.repeat(200) + '.js'), null);
});

test('contenu : texte uniquement, taille bornée', () => {
  assert.equal(validateFileContent('console.log(1)'), null);
  assert.match(validateFileContent('a\x00b'), /binaire/);
  assert.match(validateFileContent('x'.repeat(WORKSPACE_LIMITS.maxFileBytes + 1)), /trop grand/);
  assert.match(validateFileContent(42), /requis/);
});

test('quotas : nombre de fichiers et taille totale', () => {
  const many = Array.from({ length: WORKSPACE_LIMITS.maxFiles },
    (_, i) => ({ id: String(i), name: `f${i}.js`, size: 10 }));
  assert.match(checkQuota(many, { newSize: 10 }), /Limite atteinte/);
  assert.equal(checkQuota(many, { replacingId: '0', newSize: 10 }), null);
  const heavy = [{ id: 'a', name: 'a.js', size: WORKSPACE_LIMITS.maxTotalBytes }];
  assert.match(checkQuota(heavy, { newSize: 1 }), /Espace plein/);
  assert.equal(checkQuota([], { newSize: 100 }), null);
});

test('journal : types fermés, détail tronqué, nom assaini', () => {
  assert.deepEqual(
    sanitizeJournalEntry({ action: 'code_run', fileName: '../x.js', detail: 'OK' }),
    { action: 'code_run', fileName: 'x.js', detail: 'OK' });
  assert.equal(sanitizeJournalEntry({ action: 'delete_everything' }), null);
  const long = sanitizeJournalEntry({ action: 'file_created', detail: 'y'.repeat(500) });
  assert.equal(long.detail.length, 200);
});

test('prompt PC : proposition confirmée, jamais de fausse réussite', () => {
  assert.match(PC_ACTIONS_PROMPT, /nexus-pc-actions/);
  assert.match(PC_ACTIONS_PROMPT, /confirme chaque action/);
  assert.match(PC_ACTIONS_PROMPT, /Ne dis jamais que le fichier est créé/);
});

// ---- Bac à sable navigateur, testé via worker_threads ----------
// On charge le vrai pc-worker.js avec un shim `self`, comme dans le
// navigateur, et on termine le thread pour la boucle infinie,
// exactement comme l'interface termine le Worker après 2 s.
async function runInSandbox(code, timeoutMs = 2000) {
  const source = await readFile(new URL('../../frontend/js/pc-worker.js', import.meta.url), 'utf8');
  const shim = `
    const { parentPort } = require('node:worker_threads');
    globalThis.self = globalThis;
    self.postMessage = msg => parentPort.postMessage(msg);
    parentPort.on('message', data => self.onmessage({ data }));
  `;
  return new Promise(resolve => {
    const worker = new Worker(shim + source, { eval: true });
    const timer = setTimeout(async () => {
      await worker.terminate();
      resolve({ ok: false, timeout: true, output: '', error: 'timeout' });
    }, timeoutMs);
    worker.on('message', async msg => {
      clearTimeout(timer);
      await worker.terminate();
      resolve(msg);
    });
    worker.on('error', async error => {
      clearTimeout(timer);
      await worker.terminate();
      resolve({ ok: false, output: '', error: String(error.message || error) });
    });
    worker.postMessage({ code });
  });
}

test('bac à sable : code normal et sortie console', async () => {
  const result = await runInSandbox('console.log("bonjour", 2 + 3);');
  assert.equal(result.ok, true);
  assert.equal(result.output, 'bonjour 5');
});

test('bac à sable : boucle infinie coupée par le délai', async () => {
  const result = await runInSandbox('while (true) {}', 600);
  assert.equal(result.timeout, true);
});

test('bac à sable : accès réseau et système refusés', async () => {
  for (const code of [
    'fetch("https://example.com")',
    'require("node:fs")',
    'process.exit(1)',
    'importScripts("https://example.com/x.js")',
    'localStorage.getItem("nexus_token")',
  ]) {
    const result = await runInSandbox(code);
    assert.equal(result.ok, false, code);
  }
});

test('bac à sable : sortie trop longue tronquée', async () => {
  const result = await runInSandbox(
    'for (let i = 0; i < 5000; i++) console.log("ligne " + i + " " + "x".repeat(50));');
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.ok(result.output.length < 9000);
  assert.match(result.output, /tronquée/);
});

test('routes PC : isolation par compte et suppression confirmée', async () => {
  process.env.VERCEL = '1';
  process.env.USE_FIRESTORE = 'false';
  delete process.env.MONGODB_URI;
  const { default: app } = await import('../server.js');
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, token, body) => {
      const response = await fetch(base + path, {
        method,
        headers: {
          'Content-Type': 'application/json', Connection: 'close',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, data: await response.json().catch(() => null) };
    };
    const register = async email => {
      const r = await call('POST', '/auth/register', null, {
        username: email.split('@')[0], email,
        password: 'mot-de-passe-test-123', termsAccepted: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.token;
    };
    const alice = await register('alice-pc@example.test');
    const bob = await register('bob-pc@example.test');

    const created = await call('POST', '/workspace/files', alice,
      { name: 'script.js', content: 'console.log(1);' });
    assert.equal(created.status, 201);
    const fileId = created.data.file.id;

    // Bob ne voit pas, ne lit pas et ne supprime pas le fichier d'Alice.
    const bobList = await call('GET', '/workspace/files', bob);
    assert.equal(bobList.data.files.length, 0);
    assert.equal((await call('GET', `/workspace/files/${fileId}`, bob)).status, 404);
    assert.equal((await call('DELETE', `/workspace/files/${fileId}?confirm=true`, bob)).status, 404);

    // Nom interdit et doublon refusés.
    assert.equal((await call('POST', '/workspace/files', alice,
      { name: '.env', content: 'SECRET=1' })).status, 400);
    assert.equal((await call('POST', '/workspace/files', alice,
      { name: 'script.js', content: 'x' })).status, 409);

    // Suppression sans confirmation refusée, avec confirmation OK.
    assert.equal((await call('DELETE', `/workspace/files/${fileId}`, alice)).status, 400);
    assert.equal((await call('DELETE', `/workspace/files/${fileId}?confirm=true`, alice)).status, 200);

    // Journal : création et suppression tracées, sans contenu.
    const journal = await call('GET', '/workspace/journal', alice);
    const actions = journal.data.entries.map(e => e.action);
    assert.ok(actions.includes('file_created'));
    assert.ok(actions.includes('file_deleted'));
    assert.ok(!JSON.stringify(journal.data).includes('console.log'));

    // Sans authentification : refusé.
    assert.equal((await call('GET', '/workspace/files', null)).status, 401);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
