// ===============================================================
//  NEXUS AI — Connexion SSH sécurisée, lecture seule d'abord
// ---------------------------------------------------------------
//  Chaque compte authentifié peut enregistrer ses propres
//  serveurs. Une clé Ed25519 dédiée est générée côté serveur par
//  serveur enregistré : la clé publique est affichée pour être
//  ajoutée dans authorized_keys, la clé privée est chiffrée au
//  repos (AES-256-GCM, clé maître d'environnement
//  SSH_KEY_ENCRYPTION_SECRET) et n'est jamais renvoyée au
//  navigateur, jamais journalisée, jamais injectée dans le
//  prompt du modèle.
//
//  Sans SSH_KEY_ENCRYPTION_SECRET configurée, la fonction refuse
//  de générer ou d'utiliser une clé : aucun stockage en clair.
//
//  Exécution côté backend uniquement, via la bibliothèque ssh2 :
//  timeout court, sortie bornée, empreinte d'hôte vérifiée quand
//  elle est connue (refus si elle change), liste blanche stricte
//  de commandes de lecture seule. Toute écriture, suppression,
//  installation, redémarrage, redirection, pipe, enchaînement ou
//  substitution shell est refusé par défaut.
//
//  Limites assumées v1 : pas de terminal interactif, pas de
//  commande d'écriture, pas de transfert de fichiers, serveurs
//  publics uniquement (adresses privées et localhost refusés
//  pour éviter de sonder le réseau interne de l'hébergeur).
// ===============================================================

import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

export const SSH_LIMITS = {
  maxServers: 5,
  maxJournalEntries: 100,
  commandTimeoutMs: 10_000,
  readyTimeoutMs: 8_000,
  maxOutputChars: 8_000,
  maxRunsPerMinute: 10,
};

export const SSH_ENCRYPTION_ENV = 'SSH_KEY_ENCRYPTION_SECRET';

// Commandes proposées dans l'interface et au modèle. La liste
// blanche réelle est validateReadOnlyCommand ci-dessous.
export const SSH_COMMAND_EXAMPLES = [
  'whoami', 'hostname', 'pwd', 'uptime', 'date', 'uname -a',
  'df -h', 'free -h', 'ls -la', 'ls -la /var/www',
  'systemctl status nginx --no-pager',
  'tail -n 50 /var/log/nginx/error.log',
];

// ---------------------------------------------------------------
//  Chiffrement de la clé privée au repos
// ---------------------------------------------------------------

// La clé maître vient de l'environnement serveur uniquement.
// Format accepté : 32 octets en base64 ou hexadécimal, ou toute
// chaîne aléatoire d'au moins 32 caractères (dérivée par SHA-256).
// Génération conseillée : openssl rand -base64 32
export function encryptionKeyFromEnv(env = process.env) {
  const raw = String(env[SSH_ENCRYPTION_ENV] || '').trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(raw)) {
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 32) return buf;
  }
  if (raw.length < 32) return null;
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function sshEncryptionConfigured(env = process.env) {
  return encryptionKeyFromEnv(env) !== null;
}

export function encryptPrivateKey(privateKeyPem, key) {
  if (!key) throw new Error('Chiffrement SSH non configuré.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(String(privateKeyPem), 'utf8'), cipher.final(),
  ]);
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: ciphertext.toString('base64'),
  };
}

export function decryptPrivateKey(encrypted, key) {
  if (!key) throw new Error('Chiffrement SSH non configuré.');
  if (!encrypted || encrypted.alg !== 'aes-256-gcm') {
    throw new Error('Clé SSH stockée dans un format inconnu.');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm', key, Buffer.from(encrypted.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(encrypted.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------------------------------------------------------------
//  Génération de clé Ed25519 au format OpenSSH
// ---------------------------------------------------------------

function sshString(buf) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length, 0);
  return Buffer.concat([len, buf]);
}

function base64UrlToBuffer(value) {
  return Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// Génère une paire Ed25519 dédiée. Retourne la clé publique au
// format authorized_keys et la clé privée au format OpenSSH
// (celle que ssh2 sait lire). La clé privée ne doit jamais
// quitter le backend autrement que chiffrée.
export function generateSshKeyPair(comment = 'nexus-ai') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  const pubRaw = base64UrlToBuffer(pubJwk.x);   // 32 octets
  const seed = base64UrlToBuffer(privJwk.d);    // 32 octets
  const type = Buffer.from('ssh-ed25519', 'utf8');
  const publicBlob = Buffer.concat([sshString(type), sshString(pubRaw)]);
  const safeComment = String(comment).replace(/[^\w.@-]/g, '-').slice(0, 64) || 'nexus-ai';
  const publicKeyLine = `ssh-ed25519 ${publicBlob.toString('base64')} ${safeComment}`;

  const check = crypto.randomBytes(4);
  const privateSectionPlain = Buffer.concat([
    check, check,
    sshString(type),
    sshString(pubRaw),
    sshString(Buffer.concat([seed, pubRaw])),
    sshString(Buffer.from(safeComment, 'utf8')),
  ]);
  const padLength = (8 - (privateSectionPlain.length % 8)) % 8;
  const padding = Buffer.from(
    Array.from({ length: padLength }, (_, i) => i + 1));
  const nkeys = Buffer.alloc(4);
  nkeys.writeUInt32BE(1, 0);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'utf8'),
    sshString(Buffer.from('none', 'utf8')),
    sshString(Buffer.from('none', 'utf8')),
    sshString(Buffer.alloc(0)),
    nkeys,
    sshString(publicBlob),
    sshString(Buffer.concat([privateSectionPlain, padding])),
  ]);
  const b64 = body.toString('base64').replace(/.{70}/g, '$&\n');
  const privateKeyPem =
    `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`;
  return { publicKey: publicKeyLine, privateKeyPem };
}

// Empreinte d'hôte au format OpenSSH : SHA256:<base64 sans = >
export function hostKeyFingerprint(hostKeyBuffer) {
  const digest = crypto.createHash('sha256').update(hostKeyBuffer).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

export function normalizeFingerprint(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const match = value.match(/^(?:SHA256:)?([A-Za-z0-9+/]{43})=?$/);
  return match ? `SHA256:${match[1]}` : null;
}

// ---------------------------------------------------------------
//  Validation d'un serveur enregistré
// ---------------------------------------------------------------

export function isPrivateIp(ip) {
  const value = String(ip || '').trim().toLowerCase();
  if (net.isIPv4(value)) {
    const [a, b] = value.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224;
  }
  if (net.isIPv6(value)) {
    return value === '::1' || value === '::' ||
      value.startsWith('fe8') || value.startsWith('fe9') ||
      value.startsWith('fea') || value.startsWith('feb') ||
      value.startsWith('fc') || value.startsWith('fd') ||
      value.startsWith('::ffff:127.') || value.startsWith('::ffff:10.') ||
      value.startsWith('::ffff:192.168.');
  }
  return false;
}

export function validateSshServerInput(raw) {
  const name = String(raw?.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 60 || /[\x00-\x1f\x7f<>]/.test(name)) {
    return { error: 'Nom de serveur requis, 60 caractères maximum.' };
  }
  const host = String(raw?.host ?? '').trim().toLowerCase().replace(/\.$/, '');
  const isIp = net.isIP(host) !== 0;
  const isHostname = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host);
  if (!isIp && !isHostname) {
    return { error: 'Hôte invalide : nom de domaine ou adresse IP publique attendu, sans protocole ni chemin.' };
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
      (isIp && isPrivateIp(host))) {
    return { error: 'Hôte refusé : seuls les serveurs publics sont autorisés, pas localhost ni les adresses privées.' };
  }
  const port = raw?.port === undefined || raw?.port === '' ? 22 : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: 'Port invalide : nombre entre 1 et 65535.' };
  }
  const username = String(raw?.username ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(username)) {
    return { error: 'Utilisateur SSH invalide : lettres, chiffres, point, tiret et underscore uniquement.' };
  }
  const hostFingerprint = normalizeFingerprint(raw?.hostFingerprint);
  if (hostFingerprint === null) {
    return { error: 'Empreinte d’hôte invalide : format SHA256:… attendu, ou laisser vide pour la découvrir au premier test.' };
  }
  return { value: { name, host, port, username, hostFingerprint, readOnly: true } };
}

// Vue publique d'un serveur : jamais la clé privée, même chiffrée.
export function publicSshServer(server) {
  return {
    id: server.id,
    name: server.name,
    host: server.host,
    port: server.port,
    username: server.username,
    hostFingerprint: server.hostFingerprint || '',
    readOnly: true,
    publicKey: server.publicKey || '',
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
    lastTestAt: server.lastTestAt || null,
    lastTestOk: server.lastTestOk ?? null,
  };
}

// ---------------------------------------------------------------
//  Liste blanche de commandes de lecture seule
// ---------------------------------------------------------------

const SAFE_PATH = /^\/?[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SAFE_UNIT = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,80}$/;

function isSafePath(path) {
  return typeof path === 'string' && path.length <= 200 &&
    SAFE_PATH.test(path) && !path.split('/').includes('..') &&
    !path.includes('//');
}

// Valide une commande contre la liste blanche. Retourne
// { command } normalisée, ou { error }. Aucun caractère shell
// n'est toléré : pas de pipe, redirection, enchaînement,
// substitution, joker, guillemet ni caractère de contrôle.
export function validateReadOnlyCommand(raw) {
  const command = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!command) return { error: 'Commande vide.' };
  if (command.length > 200) return { error: 'Commande trop longue.' };
  if (/[;|&><`$(){}[\]\\'"*?~#!\x00-\x1f\x7f]/.test(command)) {
    return { error: 'Commande refusée : aucun caractère shell (pipe, redirection, enchaînement, substitution, joker) n’est autorisé en lecture seule.' };
  }
  const parts = command.split(' ');
  const [bin, ...args] = parts;
  const noArgs = ['pwd', 'whoami', 'hostname', 'uptime', 'date', 'id'];
  if (noArgs.includes(bin) && args.length === 0) return { command };
  if (bin === 'uname' && args.length <= 1 && (!args[0] || ['-a', '-s', '-r', '-m', '-n'].includes(args[0]))) {
    return { command };
  }
  if ((bin === 'df' || bin === 'free') && args.length === 1 && args[0] === '-h') {
    return { command };
  }
  if (bin === 'ls') {
    const flags = args.filter(a => a.startsWith('-'));
    const paths = args.filter(a => !a.startsWith('-'));
    if (flags.length <= 1 && (!flags[0] || ['-l', '-a', '-la', '-al', '-lh', '-lah'].includes(flags[0])) &&
        paths.length <= 1 && (!paths[0] || isSafePath(paths[0]))) {
      return { command };
    }
    return { error: 'ls refusé : options -l, -a, -la, -lh et un seul chemin simple sont autorisés.' };
  }
  if (bin === 'cat' && args.length === 1 && isSafePath(args[0])) return { command };
  if ((bin === 'head' || bin === 'tail') && args.length === 3 &&
      args[0] === '-n' && /^\d{1,3}$/.test(args[1]) &&
      Number(args[1]) >= 1 && Number(args[1]) <= 200 && isSafePath(args[2])) {
    return { command };
  }
  if (bin === 'systemctl' && args[0] === 'status' &&
      SAFE_UNIT.test(args[1] || '') &&
      (args.length === 2 || (args.length === 3 && args[2] === '--no-pager'))) {
    return { command };
  }
  if (bin === 'systemctl' && args[0] === 'is-active' &&
      args.length === 2 && SAFE_UNIT.test(args[1])) {
    return { command };
  }
  if (bin === 'journalctl' && args.length === 5 &&
      args[0] === '-n' && /^\d{1,3}$/.test(args[1]) &&
      Number(args[1]) >= 1 && Number(args[1]) <= 200 &&
      args[2] === '--no-pager' && args[3] === '-u' && SAFE_UNIT.test(args[4])) {
    return { command };
  }
  if (bin === 'ps' && args.length === 1 && args[0] === 'aux') return { command };
  return {
    error: `Commande refusée en lecture seule. Autorisées par exemple : ${SSH_COMMAND_EXAMPLES.slice(0, 6).join(', ')}.`,
  };
}

// ---------------------------------------------------------------
//  Journal SSH : sans secret, sortie tronquée
// ---------------------------------------------------------------

export const SSH_JOURNAL_ACTIONS = new Set([
  'server_added', 'server_deleted', 'fingerprint_pinned',
  'command_run', 'command_refused', 'command_error',
  'host_key_mismatch', 'connection_test',
]);

function stripSecrets(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[clé privée masquée]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
}

export function sanitizeSshJournalEntry(raw) {
  const action = String(raw?.action || '');
  if (!SSH_JOURNAL_ACTIONS.has(action)) return null;
  return {
    action,
    serverId: String(raw?.serverId || '').slice(0, 80),
    serverName: stripSecrets(raw?.serverName).slice(0, 60).trim(),
    command: stripSecrets(raw?.command).slice(0, 200).trim(),
    exitCode: Number.isInteger(raw?.exitCode) ? raw.exitCode : null,
    detail: stripSecrets(raw?.detail).slice(0, 300).trim(),
    outputPreview: stripSecrets(raw?.outputPreview).slice(0, 500),
  };
}

// ---------------------------------------------------------------
//  Exécution SSH (backend uniquement)
// ---------------------------------------------------------------

// Refuse les hôtes qui résolvent vers une adresse privée, pour
// ne pas sonder le réseau interne de l'hébergeur via un nom DNS.
export async function assertPublicHost(host, lookup = dns.lookup) {
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Hôte refusé : adresse privée.');
    return;
  }
  const records = await lookup(host, { all: true });
  if (!records.length) throw new Error('Hôte introuvable.');
  if (records.some(r => isPrivateIp(r.address))) {
    throw new Error('Hôte refusé : ce nom résout vers une adresse privée.');
  }
}

// Exécute une commande déjà validée par la liste blanche.
// ClientClass injectable pour les tests, ssh2 par défaut.
export async function runSshCommand({
  server, privateKeyPem, command,
  timeoutMs = SSH_LIMITS.commandTimeoutMs,
  readyTimeoutMs = SSH_LIMITS.readyTimeoutMs,
  maxOutputChars = SSH_LIMITS.maxOutputChars,
  ClientClass = null,
  lookup = dns.lookup,
} = {}) {
  const checked = validateReadOnlyCommand(command);
  if (checked.error) throw new Error(checked.error);
  await assertPublicHost(server.host, lookup);
  const Client = ClientClass || (await import('ssh2')).Client;

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    let observedFingerprint = '';
    let hostKeyMismatch = false;
    let output = '';
    let truncated = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { conn.end(); } catch { /* déjà fermée */ }
      fn(value);
    };
    const timer = setTimeout(() => {
      const error = new Error(`Délai dépassé : commande coupée après ${Math.round(timeoutMs / 1000)} secondes.`);
      error.code = 'SSH_TIMEOUT';
      finish(reject, error);
    }, timeoutMs);

    conn.on('ready', () => {
      conn.exec(checked.command, (err, stream) => {
        if (err) return finish(reject, err);
        let exitCode = null;
        const collect = chunk => {
          if (output.length >= maxOutputChars) { truncated = true; return; }
          output += chunk.toString('utf8');
          if (output.length > maxOutputChars) {
            output = output.slice(0, maxOutputChars);
            truncated = true;
          }
        };
        stream.on('data', collect);
        if (stream.stderr) stream.stderr.on('data', collect);
        stream.on('exit', code => { exitCode = code; });
        stream.on('close', code => {
          finish(resolve, {
            command: checked.command,
            exitCode: exitCode ?? code ?? null,
            output, truncated, observedFingerprint,
          });
        });
      });
    });
    conn.on('error', err => {
      if (hostKeyMismatch) {
        const error = new Error('Empreinte d’hôte différente de celle enregistrée : connexion refusée. Vérifie le serveur avant de mettre à jour l’empreinte.');
        error.code = 'SSH_HOST_KEY_MISMATCH';
        error.observedFingerprint = observedFingerprint;
        return finish(reject, error);
      }
      finish(reject, err);
    });
    conn.connect({
      host: server.host,
      port: server.port,
      username: server.username,
      privateKey: privateKeyPem,
      readyTimeout: readyTimeoutMs,
      hostVerifier: hostKey => {
        observedFingerprint = hostKeyFingerprint(hostKey);
        if (!server.hostFingerprint) return true; // découverte, à épingler ensuite
        if (observedFingerprint === server.hostFingerprint) return true;
        hostKeyMismatch = true;
        return false;
      },
    });
  });
}

// Instruction donnée au modèle : il peut PROPOSER une commande
// SSH de lecture seule, l'utilisateur la confirme dans
// l'interface. Jamais de fausse exécution, jamais de clé.
export const SSH_ACTIONS_PROMPT = [
  'SERVEURS SSH DE L’UTILISATEUR (lecture seule)',
  "- L'utilisateur peut enregistrer ses serveurs SSH dans Mon PC. Seules des commandes de lecture seule d'une liste blanche sont exécutables, par exemple whoami, hostname, uptime, df -h, free -h, ls -la, systemctl status <service> --no-pager, tail -n 50 <fichier log>. Aucune écriture, suppression, installation, redémarrage, pipe ou redirection n'est possible.",
  '- Quand l’utilisateur demande de vérifier un serveur, propose la commande dans un bloc JSON étiqueté nexus-ssh-actions, sans markdown à l’intérieur, avec cette forme exacte : {"actions":[{"type":"ssh_run","server":"nom du serveur","command":"uptime"}]}.',
  "- Explique brièvement en texte normal ce que tu proposes, puis le bloc. Ne dis jamais que la commande a été exécutée ou que tu t'es connecté : l'utilisateur confirme chaque commande dans l'interface, et seul le résultat affiché par l'app fait foi.",
  "- Ne demande jamais de mot de passe, de clé privée ou de secret SSH, et n'invente jamais le nom d'un serveur que l'utilisateur n'a pas mentionné.",
].join('\n');
