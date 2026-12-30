import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import ssh2 from 'ssh2';
import {
  SSH_LIMITS, encryptionKeyFromEnv, sshEncryptionConfigured,
  encryptPrivateKey, decryptPrivateKey, generateSshKeyPair,
  hostKeyFingerprint, normalizeFingerprint, isPrivateIp,
  validateSshServerInput, publicSshServer, validateReadOnlyCommand,
  sanitizeSshJournalEntry, runSshCommand, SSH_ACTIONS_PROMPT,
} from '../ssh.js';

const TEST_SECRET = 'secret-de-test-suffisamment-long-pour-ssh-0123456789';

test('chiffrement : refus sans clé maître, aller-retour avec', () => {
  assert.equal(sshEncryptionConfigured({}), false);
  assert.equal(encryptionKeyFromEnv({}), null);
  assert.equal(encryptionKeyFromEnv({ SSH_KEY_ENCRYPTION_SECRET: 'trop-court' }), null);
  const key = encryptionKeyFromEnv({ SSH_KEY_ENCRYPTION_SECRET: TEST_SECRET });
  assert.ok(key);
  const pair = generateSshKeyPair('nexus-ai-test');
  const encrypted = encryptPrivateKey(pair.privateKeyPem, key);
  assert.equal(JSON.stringify(encrypted).includes('PRIVATE KEY'), false);
  assert.equal(decryptPrivateKey(encrypted, key), pair.privateKeyPem);
  const wrongKey = encryptionKeyFromEnv({
    SSH_KEY_ENCRYPTION_SECRET: 'autre-secret-aussi-long-mais-different-9876543210',
  });
  assert.throws(() => decryptPrivateKey(encrypted, wrongKey));
  assert.throws(() => encryptPrivateKey(pair.privateKeyPem, null));
});

test('clé générée : Ed25519 OpenSSH lisible par ssh2, publique cohérente', () => {
  const pair = generateSshKeyPair('nexus-ai');
  assert.match(pair.publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+ nexus-ai$/);
  const parsed = ssh2.utils.parseKey(pair.privateKeyPem);
  assert.equal(parsed.type, 'ssh-ed25519');
  assert.equal(
    parsed.getPublicSSH().toString('base64'),
    pair.publicKey.split(' ')[1]);
});

test('vue publique : jamais de clé privée, même chiffrée', () => {
  const server = {
    id: '1', userId: 'u1', name: 'VPS', host: 'example.com', port: 22,
    username: 'debian', hostFingerprint: '', publicKey: 'ssh-ed25519 AAAA nexus-ai',
    encryptedPrivateKey: { alg: 'aes-256-gcm', iv: 'x', tag: 'y', data: 'z' },
    createdAt: '2026-12-30T00:00:00Z', updatedAt: '2026-12-30T00:00:00Z',
  };
  const view = publicSshServer(server);
  assert.equal('encryptedPrivateKey' in view, false);
  assert.equal('userId' in view, false);
  assert.equal(view.readOnly, true);
});

test('validation serveur : hôtes publics uniquement, champs stricts', () => {
  const ok = validateSshServerInput({
    name: 'VPS étudiant', host: 'mmi25b11.mmi-troyes.fr', username: 'mmi25b11',
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.value.port, 22);
  assert.equal(ok.value.readOnly, true);
  for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.10',
    '172.16.0.1', '169.254.169.254', 'serveur.local', 'https://example.com',
    'example.com/chemin', 'exa mple.com', '-oProxyCommand=evil']) {
    assert.ok(validateSshServerInput({ name: 'X', host, username: 'debian' }).error, host);
  }
  assert.ok(validateSshServerInput({ name: 'X', host: 'example.com', username: '-oProxyCommand' }).error);
  assert.ok(validateSshServerInput({ name: 'X', host: 'example.com', username: 'debian', port: 70000 }).error);
  assert.ok(validateSshServerInput({ name: '', host: 'example.com', username: 'debian' }).error);
  assert.ok(validateSshServerInput({
    name: 'X', host: 'example.com', username: 'debian', hostFingerprint: 'pas-une-empreinte',
  }).error);
  const pinned = validateSshServerInput({
    name: 'X', host: 'example.com', username: 'debian',
    hostFingerprint: 'a'.repeat(43),
  });
  assert.equal(pinned.value.hostFingerprint, `SHA256:${'a'.repeat(43)}`);
});

test('adresses privées reconnues', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.31.255.1', '192.168.0.1',
    '169.254.1.1', '100.64.0.1', '::1', 'fe80::1', 'fd00::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '193.0.0.1', '2001:4860:4860::8888']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('liste blanche : lecture seule acceptée, tout le reste refusé', () => {
  for (const command of ['whoami', 'hostname', 'pwd', 'uptime', 'date', 'id',
    'uname -a', 'df -h', 'free -h', 'ls', 'ls -la', 'ls -la /var/www',
    'cat /etc/os-release', 'tail -n 50 /var/log/nginx/error.log',
    'head -n 20 notes.txt', 'systemctl status nginx --no-pager',
    'systemctl is-active nginx', 'journalctl -n 50 --no-pager -u nginx', 'ps aux']) {
    assert.equal(validateReadOnlyCommand(command).command, command, command);
  }
  for (const command of ['rm -rf /', 'sudo reboot', 'systemctl restart nginx',
    'apt install curl', 'ls; rm fichier', 'ls && whoami', 'cat /etc/passwd | grep root',
    'echo x > fichier', 'uptime $(whoami)', 'ls `pwd`', 'ls *', 'cat ~/.ssh/id_ed25519',
    'tail -n 50 ../secret.log', 'bash', 'sh -c whoami', 'curl https://example.com',
    'ls -la /var/www\nwhoami', "ls 'dossier'", 'systemctl status nginx; reboot',
    'journalctl -n 999 --no-pager -u nginx', 'tail -n 0 /var/log/syslog',
    'df -h /dev/sda1 extra', 'whoami extra', '']) {
    assert.ok(validateReadOnlyCommand(command).error, command);
  }
});

test('journal SSH : types fermés, secrets masqués, tronqué', () => {
  const entry = sanitizeSshJournalEntry({
    action: 'command_run', serverName: 'VPS', command: 'uptime', exitCode: 0,
    detail: 'OK', outputPreview: 'up 3 days',
  });
  assert.equal(entry.action, 'command_run');
  assert.equal(sanitizeSshJournalEntry({ action: 'delete_everything' }), null);
  const leaked = sanitizeSshJournalEntry({
    action: 'command_error', serverName: 'VPS', command: 'whoami',
    detail: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
    outputPreview: 'x'.repeat(900),
  });
  assert.equal(leaked.detail.includes('abc'), false);
  assert.match(leaked.detail, /masquée/);
  assert.equal(leaked.outputPreview.length, 500);
});

test('empreinte d’hôte : format OpenSSH et normalisation', () => {
  const fp = hostKeyFingerprint(Buffer.from('fake-host-key'));
  assert.match(fp, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(normalizeFingerprint(fp), fp);
  assert.equal(normalizeFingerprint(fp.slice(7) + '='), fp);
  assert.equal(normalizeFingerprint(''), '');
  assert.equal(normalizeFingerprint('nimporte-quoi'), null);
});

// Faux client SSH pour tester l'exécution sans serveur réel.
function fakeClientClass({ output = 'ok\n', exitCode = 0, hang = false, hostKey = Buffer.from('host-key') } = {}) {
  return class FakeClient extends EventEmitter {
    connect(options) {
      this.options = options;
      const accepted = options.hostVerifier(hostKey);
      queueMicrotask(() => {
        if (!accepted) {
          this.emit('error', new Error('Host key verification failed'));
          return;
        }
        this.emit('ready');
      });
    }
    exec(command, callback) {
      this.command = command;
      if (hang) return; // ne répond jamais : le timeout doit couper
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      callback(null, stream);
      queueMicrotask(() => {
        stream.emit('data', Buffer.from(output));
        stream.emit('exit', exitCode);
        stream.emit('close', exitCode);
      });
    }
    end() {}
  };
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const baseServer = {
  id: '1', name: 'VPS', host: 'example.com', port: 22,
  username: 'debian', hostFingerprint: '',
};

test('exécution : sortie, code, empreinte observée', async () => {
  const result = await runSshCommand({
    server: baseServer, privateKeyPem: 'pem-de-test', command: 'uptime',
    ClientClass: fakeClientClass({ output: 'up 3 days\n' }), lookup: publicLookup,
  });
  assert.equal(result.output, 'up 3 days\n');
  assert.equal(result.exitCode, 0);
  assert.equal(result.observedFingerprint, hostKeyFingerprint(Buffer.from('host-key')));
});

test('exécution : empreinte épinglée différente refusée', async () => {
  const server = { ...baseServer, hostFingerprint: `SHA256:${'b'.repeat(43)}` };
  await assert.rejects(
    runSshCommand({
      server, privateKeyPem: 'pem', command: 'whoami',
      ClientClass: fakeClientClass(), lookup: publicLookup,
    }),
    error => error.code === 'SSH_HOST_KEY_MISMATCH' && Boolean(error.observedFingerprint));
});

test('exécution : timeout et sortie tronquée', async () => {
  await assert.rejects(
    runSshCommand({
      server: baseServer, privateKeyPem: 'pem', command: 'uptime',
      timeoutMs: 50, ClientClass: fakeClientClass({ hang: true }), lookup: publicLookup,
    }),
    error => error.code === 'SSH_TIMEOUT');
  const result = await runSshCommand({
    server: baseServer, privateKeyPem: 'pem', command: 'ls -la',
    maxOutputChars: 10,
    ClientClass: fakeClientClass({ output: 'x'.repeat(100) }), lookup: publicLookup,
  });
  assert.equal(result.output.length, 10);
  assert.equal(result.truncated, true);
});

test('exécution : commande hors liste blanche et hôte privé refusés avant connexion', async () => {
  await assert.rejects(
    runSshCommand({
      server: baseServer, privateKeyPem: 'pem', command: 'rm -rf /',
      ClientClass: fakeClientClass(), lookup: publicLookup,
    }),
    /refusée/);
  await assert.rejects(
    runSshCommand({
      server: baseServer, privateKeyPem: 'pem', command: 'whoami',
      ClientClass: fakeClientClass(),
      lookup: async () => [{ address: '192.168.1.5', family: 4 }],
    }),
    /adresse privée/);
});

test('prompt SSH : proposition confirmée, jamais de fausse exécution ni de secret', () => {
  assert.match(SSH_ACTIONS_PROMPT, /nexus-ssh-actions/);
  assert.match(SSH_ACTIONS_PROMPT, /confirme chaque commande/);
  assert.match(SSH_ACTIONS_PROMPT, /Ne dis jamais que la commande a été exécutée/);
  assert.match(SSH_ACTIONS_PROMPT, /Ne demande jamais de mot de passe, de clé privée/);
  assert.ok(SSH_LIMITS.maxServers >= 1);
});

import { createMemoryStore } from '../store.js';

test('isolation : un compte ne voit ni ne supprime les serveurs d’un autre', async () => {
  const store = createMemoryStore();
  const mine = { id: 's1', userId: 'alice', name: 'VPS Alice', createdAt: '2026-12-30T00:00:00Z' };
  const his = { id: 's2', userId: 'bob', name: 'VPS Bob', createdAt: '2026-12-30T00:00:00Z' };
  await store.sshSaveServer(mine);
  await store.sshSaveServer(his);
  assert.deepEqual((await store.sshListServers('alice')).map(s => s.id), ['s1']);
  assert.equal(await store.sshGetServer('alice', 's2'), null);
  assert.equal(await store.sshDeleteServer('alice', 's2'), false);
  assert.equal((await store.sshGetServer('bob', 's2')).name, 'VPS Bob');
  await store.sshAddJournal(
    { id: 'j1', userId: 'alice', action: 'command_run', createdAt: '2026-12-30T00:00:00Z' }, 100);
  assert.equal((await store.sshListJournal('bob', 100)).length, 0);
  assert.equal((await store.sshListJournal('alice', 100)).length, 1);
});

test('routes SSH : refus sans chiffrement, clé publique seule exposée, isolation, confirmation', async () => {
  process.env.VERCEL = '1';
  process.env.USE_FIRESTORE = 'false';
  delete process.env.MONGODB_URI;
  delete process.env.SSH_KEY_ENCRYPTION_SECRET;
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
password: ['mot','de','passe','test','123'].join('-'), termsAccepted: true,
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.token;
    };
    const alice = await register('alice-ssh@example.test');
    const bob = await register('bob-ssh@example.test');

    // Sans authentification : refusé.
    assert.equal((await call('GET', '/ssh/servers', null)).status, 401);

    // Sans clé maître : aucun enregistrement, message de configuration clair.
    const refused = await call('POST', '/ssh/servers', alice, {
      name: 'VPS test', host: 'example.com', username: 'debian',
    });
    assert.equal(refused.status, 503);
    assert.match(refused.data.error, /SSH_KEY_ENCRYPTION_SECRET/);
    const listBefore = await call('GET', '/ssh/servers', alice);
    assert.equal(listBefore.data.encryptionConfigured, false);
    assert.equal(listBefore.data.servers.length, 0);

    // Avec clé maître : création, seule la clé publique sort.
    process.env.SSH_KEY_ENCRYPTION_SECRET = TEST_SECRET;
    const created = await call('POST', '/ssh/servers', alice, {
      name: 'VPS test', host: 'example.com', username: 'debian',
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.match(created.data.server.publicKey, /^ssh-ed25519 /);
    assert.equal(JSON.stringify(created.data).includes('PRIVATE KEY'), false);
    assert.equal('encryptedPrivateKey' in created.data.server, false);
    const serverId = created.data.server.id;

    // Bob ne voit pas le serveur d'Alice et ne peut pas l'utiliser.
    assert.equal((await call('GET', '/ssh/servers', bob)).data.servers.length, 0);
    assert.equal((await call('POST', `/ssh/servers/${serverId}/run`, bob,
      { command: 'whoami', confirm: true })).status, 404);

    // Confirmation obligatoire et liste blanche appliquée avant connexion.
    assert.equal((await call('POST', `/ssh/servers/${serverId}/run`, alice,
      { command: 'whoami' })).status, 400);
    const dangerous = await call('POST', `/ssh/servers/${serverId}/run`, alice,
      { command: 'rm -rf /', confirm: true });
    assert.equal(dangerous.status, 400);
    assert.match(dangerous.data.error, /refusée/);

    // Journal : ajout et refus tracés, aucun secret.
    const journal = await call('GET', '/ssh/journal', alice);
    const actions = journal.data.entries.map(e => e.action);
    assert.ok(actions.includes('server_added'));
    assert.ok(actions.includes('command_refused'));
    assert.equal(JSON.stringify(journal.data).includes('PRIVATE KEY'), false);

    // Suppression confirmée uniquement.
    assert.equal((await call('DELETE', `/ssh/servers/${serverId}`, alice)).status, 400);
    assert.equal((await call('DELETE', `/ssh/servers/${serverId}?confirm=true`, alice)).status, 200);
  } finally {
    delete process.env.SSH_KEY_ENCRYPTION_SECRET;
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
