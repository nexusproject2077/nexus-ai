// ===============================================================
//  NEXUS AI — PC : espace de travail par utilisateur
// ---------------------------------------------------------------
//  Première version du « PC » Nexus AI. Ce n'est pas une machine
//  virtuelle : chaque compte authentifié possède un espace de
//  fichiers texte/code isolé, persisté dans la base du backend
//  (MongoDB Atlas en production, Firestore en secours, mémoire
//  en développement local). L'exécution JavaScript se fait côté
//  navigateur, dans un Web Worker isolé (voir frontend/js/
//  pc-worker.js) : aucun code utilisateur ne tourne sur le
//  serveur, aucun accès réseau ou disque serveur n'est exposé.
//
//  Limites assumées : quotas ci-dessous, noms de fichiers plats
//  (pas de dossiers), texte uniquement, journal borné sans
//  contenu de fichier ni secret.
// ===============================================================

export const WORKSPACE_LIMITS = {
  maxFiles: 100,
  maxFileBytes: 200 * 1024,        // 200 Ko par fichier
  maxTotalBytes: 5 * 1024 * 1024,  // 5 Mo par compte
  maxJournalEntries: 100,
  maxNameLength: 120,
};

// Extensions texte/code autorisées. Tout le reste est refusé :
// pas de binaire, pas d'exécutable, pas d'archive dans le PC v1.
const ALLOWED_EXTENSIONS = new Set([
  'txt', 'md', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'json', 'html', 'htm',
  'css', 'py', 'php', 'java', 'c', 'h', 'cpp', 'cs', 'go', 'rs', 'rb',
  'sh', 'yml', 'yaml', 'toml', 'xml', 'csv', 'sql', 'env.example',
]);

export function byteLength(text) {
  return new TextEncoder().encode(String(text ?? '')).length;
}

// Assainit un nom de fichier : plat, sans traversée de chemin,
// sans caractère de contrôle, extension texte/code uniquement.
// Retourne null si le nom est inacceptable.
export function sanitizeFileName(raw) {
  let name = String(raw ?? '').trim().replace(/\\/g, '/');
  // Ne garder que le dernier segment : "a/b/c.js" devient "c.js",
  // "../secret.js" devient "secret.js". Aucun dossier dans le PC v1.
  name = name.split('/').filter(Boolean).pop() || '';
  name = name.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!name || name === '.' || name === '..') return null;
  if (name.length > WORKSPACE_LIMITS.maxNameLength) return null;
  if (name.startsWith('.')) return null; // pas de fichier caché (.env…)
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  const compound = name.slice(name.indexOf('.') + 1).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext) && !ALLOWED_EXTENSIONS.has(compound)) return null;
  // Caractères sûrs uniquement, pour éviter toute surprise d'encodage.
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._ -]*$/u.test(name)) return null;
  return name;
}

export function validateFileContent(content) {
  if (typeof content !== 'string') return 'Contenu texte requis.';
  if (content.includes('\x00')) return 'Contenu binaire refusé : texte uniquement.';
  if (byteLength(content) > WORKSPACE_LIMITS.maxFileBytes) {
    return `Fichier trop grand : ${Math.round(WORKSPACE_LIMITS.maxFileBytes / 1024)} Ko maximum.`;
  }
  return null;
}

// Vérifie les quotas avant création ou remplacement.
// files : métadonnées existantes [{id, name, size}].
export function checkQuota(files, { replacingId = null, newSize = 0 } = {}) {
  const others = files.filter(f => f.id !== replacingId);
  if (!replacingId && others.length >= WORKSPACE_LIMITS.maxFiles) {
    return `Limite atteinte : ${WORKSPACE_LIMITS.maxFiles} fichiers maximum dans ton PC.`;
  }
  const total = others.reduce((sum, f) => sum + (Number(f.size) || 0), 0) + newSize;
  if (total > WORKSPACE_LIMITS.maxTotalBytes) {
    return `Espace plein : ${Math.round(WORKSPACE_LIMITS.maxTotalBytes / 1024 / 1024)} Mo maximum par compte.`;
  }
  return null;
}

export function publicFileMeta(file) {
  return {
    id: file.id,
    name: file.name,
    size: Number(file.size) || byteLength(file.content || ''),
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
  };
}

// Journal d'actions : types fermés, détail tronqué, jamais de
// contenu de fichier, jamais de secret.
export const JOURNAL_ACTIONS = new Set([
  'file_created', 'file_updated', 'file_deleted', 'file_read',
  'code_run', 'code_run_error', 'code_run_timeout', 'action_proposed',
]);

export function sanitizeJournalEntry(raw) {
  const action = String(raw?.action || '');
  if (!JOURNAL_ACTIONS.has(action)) return null;
  const fileName = sanitizeFileName(raw?.fileName || '') || '';
  const detail = String(raw?.detail || '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 200)
    .trim();
  return { action, fileName, detail };
}

// Instruction donnée au modèle : il peut PROPOSER des actions PC,
// l'utilisateur les confirme dans l'interface. Rien ne s'exécute
// ni ne s'écrit sans ce clic, et le modèle ne doit jamais prétendre
// qu'une action proposée a déjà eu lieu.
export const PC_ACTIONS_PROMPT = [
  'PC NEXUS AI (espace de travail de l\'utilisateur)',
  "- L'utilisateur possède un espace de fichiers texte/code isolé dans l'app, et peut y exécuter du JavaScript dans un bac à sable du navigateur (2 secondes maximum, aucun réseau, aucune bibliothèque externe).",
  "- Quand l'utilisateur demande de créer, modifier ou exécuter un fichier, propose l'action dans un bloc JSON étiqueté nexus-pc-actions, sans markdown à l'intérieur, avec cette forme exacte : {\"actions\":[{\"type\":\"create_file\",\"name\":\"script.js\",\"content\":\"...\"},{\"type\":\"run_js\",\"name\":\"script.js\",\"code\":\"...\"}]}. Types autorisés : create_file, update_file (name + content), run_js (code, name optionnel).",
  "- Explique brièvement en texte normal ce que tu proposes, puis le bloc. Ne dis jamais que le fichier est créé ou que le code a tourné : l'utilisateur confirme chaque action dans l'interface, et seul le résultat affiché par l'app fait foi.",
  "- Ne propose jamais de supprimer un fichier, ni d'action réseau, ni de commande système : le PC ne sait pas le faire.",
].join('\n');
