// ===============================================================
//  NEXUS AI — PC : bac à sable d'exécution JavaScript
// ---------------------------------------------------------------
//  Ce Worker dédié exécute le code de l'utilisateur hors de la
//  page : aucun accès au DOM, au localStorage (donc aucun jeton
//  de session), aux cookies ou aux fichiers du serveur.
//  Les API réseau sont neutralisées avant l'exécution, la sortie
//  est bornée, et l'interface termine le Worker après 2 secondes
//  (boucle infinie comprise). Ce n'est pas une machine virtuelle :
//  c'est un bac à sable navigateur, et l'interface le dit.
// ===============================================================
'use strict';

var MAX_OUTPUT_CHARS = 8000;
var MAX_CODE_CHARS = 50000;

// Neutralise le réseau et les accès sensibles du Worker lui-même,
// pour qu'un code qui contournerait les paramètres masqués ne
// trouve quand même ni fetch, ni importScripts, ni stockage.
['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts',
 'indexedDB', 'caches', 'Worker', 'SharedWorker', 'navigator',
].forEach(function (name) {
  try {
    Object.defineProperty(self, name, {
      value: undefined, writable: false, configurable: false,
    });
  } catch (e) { try { self[name] = undefined; } catch (e2) {} }
});

function formatValue(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.name + ': ' + value.message;
  try {
    var json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch (e) {
    return String(value);
  }
}

self.onmessage = function (event) {
  var code = String((event.data && event.data.code) || '');
  var lines = [];
  var outputChars = 0;
  var truncated = false;

  function pushLine(text) {
    if (truncated) return;
    outputChars += text.length + 1;
    if (outputChars > MAX_OUTPUT_CHARS) {
      lines.push(text.slice(0, Math.max(0, MAX_OUTPUT_CHARS - (outputChars - text.length))));
      lines.push('[sortie tronquée à ' + MAX_OUTPUT_CHARS + ' caractères]');
      truncated = true;
      return;
    }
    lines.push(text);
  }

  var sandboxConsole = {
    log: function () { pushLine([].map.call(arguments, formatValue).join(' ')); },
    info: function () { pushLine([].map.call(arguments, formatValue).join(' ')); },
    warn: function () { pushLine('[warn] ' + [].map.call(arguments, formatValue).join(' ')); },
    error: function () { pushLine('[error] ' + [].map.call(arguments, formatValue).join(' ')); },
    debug: function () { pushLine([].map.call(arguments, formatValue).join(' ')); },
  };

  if (code.length > MAX_CODE_CHARS) {
    self.postMessage({
      ok: false, output: '', truncated: false,
      error: 'Code trop long : ' + MAX_CODE_CHARS + ' caractères maximum.',
    });
    return;
  }

  try {
    // Paramètres masqués : le code utilisateur ne voit ni réseau,
    // ni système de fichiers, ni process, ni require/import.
    var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    var run = new AsyncFunction(
      'console', 'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource',
      'importScripts', 'require', 'process', 'module', 'exports',
      'globalThis', 'self', 'postMessage', 'Worker', 'indexedDB',
      'caches', 'navigator', 'location', 'document', 'window',
      'localStorage', 'sessionStorage',
      '"use strict";\n' + code + '\n;return undefined;'
    );
    var result = run(
      sandboxConsole, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined
    );
    Promise.resolve(result).then(function (value) {
      if (value !== undefined) pushLine('=> ' + formatValue(value));
      self.postMessage({ ok: true, output: lines.join('\n'), truncated: truncated, error: null });
    }, function (error) {
      self.postMessage({
        ok: false, output: lines.join('\n'), truncated: truncated,
        error: formatValue(error),
      });
    });
  } catch (error) {
    self.postMessage({
      ok: false, output: lines.join('\n'), truncated: truncated,
      error: formatValue(error),
    });
  }
};
